import { ciKey, ciWorkflows, type CiBuild } from './ci';
import { type Config, type Repo, type Target, type Feature, type Snapshot, type PullRequest, type Deployment, type Relation, type DeploymentRecord, type Observation, prKey, repoKey, targetKey, relationKey, observe, primary, deploymentSha, parsePr, parseCompare } from './core';

const activeQueries = new Set<ReturnType<typeof Bun.spawn>>();
export function stopQueries() { for (const child of activeQueries) child.kill('SIGKILL'); }

export interface Sources {
  pr(repo: Repo, number: number): Promise<PullRequest>;
  ci?(repo: Repo, commit: string, branch: string): Promise<CiBuild>;
  deployment(config: Config, target: Target): Promise<Deployment>;
  compare(repo: Repo, mergeSha: string, deployedSha: string): Promise<Relation>;
}

async function query(command: string[]): Promise<string> {
  const child = Bun.spawn(command, { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, GH_PROMPT_DISABLED: '1' } });
  activeQueries.add(child);
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, 60_000);
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (timedOut) throw new Error('查询超时（60 秒）');
    if (code !== 0) throw new Error(stderr.trim().slice(0, 600) || `${command[0]} 退出码 ${code}`);
    return stdout;
  } finally { clearTimeout(timer); activeQueries.delete(child); }
}

export async function github(repo: Repo, path: string): Promise<any> {
  return JSON.parse(await query(['gh', 'api', '--method', 'GET', '--hostname', repo.host, `repos/${repo.owner}/${repo.name}/${path}`]));
}

// The instance is per refresh, so discovery is shared without hiding later mapping changes.
export function liveSources(readGithub = github): Sources {
  const repoPulls = new Map<string, Promise<any[]>>();
  return {
    ci: async (repo, commit, branch) => {
      if (!repo.ci) throw new Error('未配置 GitHub Actions');
      const payload = await readGithub(repo, `actions/runs?head_sha=${encodeURIComponent(commit)}&branch=${encodeURIComponent(branch)}&per_page=100`);
      const runs = ciWorkflows(repo, branch).map(spec => {
        const row = (payload.workflow_runs ?? []).filter((r: any) => r.head_sha === commit && r.head_branch === branch && r.path === spec).sort((a: any, b: any) => b.run_number - a.run_number || b.run_attempt - a.run_attempt)[0];
        return { spec, id: row ? String(row.id) : null, number: row?.run_number ?? null, status: !row ? 'missing' : row.status === 'completed' ? 'complete' : row.status === 'in_progress' ? 'running' : row.status, result: row?.conclusion?.toUpperCase() ?? null, startedAt: row?.run_started_at ?? null, url: row?.html_url ?? `https://${repoKey(repo)}/actions` };
      });
      return { commit, branch, projectUrl: `https://${repoKey(repo)}/actions`, runs };

    },
    pr: async (repo, number) => {
      const key = repoKey(repo);
      if (!repoPulls.has(key)) repoPulls.set(key, readGithub(repo, 'pulls?state=all&sort=updated&direction=desc&per_page=100'));
      const list = await repoPulls.get(key)!;
      if (!Array.isArray(list)) throw new Error('GitHub PR 列表格式无效');
      return parsePr(list.find(p => p.number === number) ?? await readGithub(repo, `pulls/${number}`));
    },
    compare: async (repo, a, b) => {
      if (a === b) return { kind: 'included', status: 'identical', url: `https://${repoKey(repo)}/commit/${b}`, mergeSha: a, deployedSha: b };
      return parseCompare(await readGithub(repo, `compare/${a}...${b}`), a, b);
    },
    async deployment(config, target) {
      const repo = config.repos[target.repo]!;
      const deployments = await readGithub(repo, `deployments?environment=${encodeURIComponent(target.githubEnvironment!)}&per_page=20`);
      const rows: DeploymentRecord[] = [];
      for (const deployment of deployments) {
        if (deployment.environment !== target.githubEnvironment) continue;
        const statuses = await readGithub(repo, `deployments/${deployment.id}/statuses?per_page=1`);
        const status = statuses[0]?.state;
        rows.push({ image: String(deployment.id), commit: `https://${repoKey(repo)}/commit/${deployment.sha}`, status: status === 'success' ? 'PRIMARY' : ['queued','pending','in_progress'].includes(status) ? 'Deploying' : status ?? 'unknown', running: status === 'success' ? 1 : 0, build: null, approval: null });
        // Use the latest deployment record; do not invent current runtime health.
        break;
      }
      return { rows, limit: 20, url: `https://${repoKey(repo)}/deployments` };

    },
  };
}

async function parallel(jobs: (() => Promise<void>)[]) {
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(4, jobs.length) }, async () => { while (index < jobs.length) await jobs[index++]!(); }));
}

export async function synchronize(c: Config, features: Feature[], previous: Snapshot, sources: Sources = liveSources(), progress?: (value: Snapshot) => void): Promise<Snapshot> {
  const next: Snapshot = { startedAt: new Date().toISOString(), finishedAt: null, prs: {}, targets: {}, relations: {}, ci: {} };
  // `features` already arrives newest-first, and the newest release is the one being
  // watched. So resolve one feature end to end — its PRs and deployment targets, then its CI
  // runs and ancestry compares — before moving to the next. Draining every PR, then every
  // target, then every CI across all features would leave the newest row's deployment
  // verdict blank until the whole sweep finished. Archived features never issue requests
  // and are carried over at the end.
  const seenPrs = new Set<string>(), seenTargets = new Set<string>();

  for (const feature of features.filter(f => !f.archived)) {
    const pull: (() => Promise<void>)[] = [];
    const follow: (() => Promise<void>)[] = [];
    const pairs: { repo: Repo; pr: string; target: string }[] = [];

    for (const link of feature.links) {
      const repo = c.repos[link.repo]!;
      const linkPrs: string[] = [], linkTargets: string[] = [];
      for (const n of link.prs) {
        const key = prKey(repo, n);
        linkPrs.push(key);
        if (seenPrs.has(key)) continue;
        seenPrs.add(key);
        pull.push(async () => { next.prs[key] = await observe(previous.prs[key], () => sources.pr(repo, n)); progress?.(next); });
      }
      for (const id of link.targets) {
        const target = c.targets[id]!;
        const key = targetKey(c, target);
        linkTargets.push(key);
        if (seenTargets.has(key)) continue;
        seenTargets.add(key);
        pull.push(async () => { next.targets[key] = await observe(previous.targets[key], () => sources.deployment(c, target)); progress?.(next); });
      }
      // Ancestry is only meaningful inside one repo, so pair per link, never across links.
      for (const pr of linkPrs) for (const target of linkTargets) pairs.push({ repo, pr, target });
    }

    await parallel(pull);

    for (const link of feature.links) {
      const repo = c.repos[link.repo]!;
      for (const n of link.prs) {
        const p = next.prs[prKey(repo, n)];
        if (!p?.data?.mergeSha || p.data.state !== 'merged' || !ciWorkflows(repo, p.data.base).length) continue;
        const { mergeSha, base } = p.data, key = ciKey(repo, mergeSha, base);
        if (next.ci![key]) continue;
        if (p.error) {
          next.ci![key] = { data: previous.ci?.[key]?.data ?? null, checkedAt: previous.ci?.[key]?.checkedAt ?? null, attemptedAt: new Date().toISOString(), error: 'PR 查询失败，CI 提交关联待核实' };
        } else follow.push(async () => {
          next.ci![key] = await observe(previous.ci?.[key], () => {
            if (!sources.ci) throw new Error('CI reader unavailable');
            return sources.ci(repo, mergeSha, base);
          });
          progress?.(next);
        });
      }
    }

    for (const { repo, pr, target } of pairs) {
      const p = next.prs[pr], d = next.targets[target];
      const current = primary(d?.data);
      if (!p?.data?.mergeSha || p.data.state !== 'merged' || !current) continue;
      let sha: string;
      try { sha = deploymentSha(current.commit, repo); } catch { continue; } // UI reports the precise provenance failure from the same data.
      const mergeSha = p.data.mergeSha, rk = relationKey(pr, mergeSha, sha);
      if (next.relations[rk]) continue;
      if (p.error || d?.error) {
        next.relations[rk] = { data: previous.relations[rk]?.data ?? null, checkedAt: previous.relations[rk]?.checkedAt ?? null, attemptedAt: new Date().toISOString(), error: '来源查询失败，当前关系未重新核实' };
        continue;
      }
      follow.push(async () => { next.relations[rk] = await observe(previous.relations[rk], () => sources.compare(repo, mergeSha, sha)); progress?.(next); });
    }

    await parallel(follow);
  }

  // Archive retains the last evidence while stopping background requests.
  for (const f of features.filter(f => f.archived)) for (const l of f.links) {
    const repo = c.repos[l.repo]!;
    for (const n of l.prs) {
      const k = prKey(repo, n);
      if (!next.prs[k] && previous.prs[k]) next.prs[k] = previous.prs[k]!;
      const p = next.prs[k]?.data;
      if (p?.mergeSha && repo.ci) {
        const rk = ciKey(repo, p.mergeSha, p.base);
        if (!next.ci![rk] && previous.ci?.[rk]) next.ci![rk] = previous.ci[rk]!;
      }
    }
    for (const id of l.targets) { const k = targetKey(c, c.targets[id]!); if (!next.targets[k] && previous.targets[k]) next.targets[k] = previous.targets[k]!; }
    for (const n of l.prs) for (const id of l.targets) {
      const pk = prKey(repo, n), p = next.prs[pk]?.data, d = primary(next.targets[targetKey(c, c.targets[id]!)]?.data);
      if (!p?.mergeSha || !d) continue;
      try {
        const rk = relationKey(pk, p.mergeSha, deploymentSha(d.commit, repo));
        if (!next.relations[rk] && previous.relations[rk]) next.relations[rk] = previous.relations[rk]!;
      } catch { /* An archived row with missing provenance remains explicitly unknown. */ }
    }
  }
  next.finishedAt = new Date().toISOString();
  return next;
}

export function relationView(repo: Repo, key: string, p: Observation<PullRequest> | undefined, d: Observation<Deployment> | undefined, snapshot: Snapshot) {
  if (!p?.data) return { kind: 'unknown', detail: 'PR 尚未查询成功' };
  if (p.error || d?.error) return { kind: 'unknown', detail: '来源查询失败，不能确认当前版本关系' };
  if (p.data.state !== 'merged') return { kind: 'unknown', detail: p.data.state === 'closed' ? 'PR 已关闭，未合并' : 'PR 尚未合并' };
  if (!p.data.mergeSha) return { kind: 'unknown', detail: 'GitHub 缺少合并提交' };
  const current = primary(d?.data);
  if (!current) return { kind: 'unknown', detail: '当前成功部署记录无法唯一确定' };
  let sha: string;
  try { sha = deploymentSha(current.commit, repo); } catch (e) { return { kind: 'unknown', detail: (e as Error).message }; }
  const relation = snapshot.relations[relationKey(key, p.data.mergeSha, sha)];
  if (!relation?.data || relation.error) return { kind: 'unknown', detail: relation?.error || '版本关系等待查询' };
  return { kind: relation.data.kind, comparison: relation.data.status, detail: relation.data.kind === 'included' ? '最新成功部署记录的源码历史包含合并结果' : relation.data.status === 'behind' ? '最新部署记录早于此 PR 的合并提交' : '源码历史已分叉，无法仅凭祖先关系确认是否包含此改动', url: relation.data.url, checkedAt: relation.checkedAt };
}
