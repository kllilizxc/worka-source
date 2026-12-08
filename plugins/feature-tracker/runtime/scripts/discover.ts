import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { atomicJson, initialize, loadConfig, repoKey, withProjectsLock } from './core';
const execute = promisify(execFile);
async function git(cwd: string, ...args: string[]) { return (await execute('git', ['-C', cwd, ...args])).stdout.trim(); }
export function remoteIdentity(remote: string) {
  const scp = /^(?:[^@/]+@)?([^:/]+):([^/]+)\/([^/]+)$/.exec(remote);
  const url = scp ? new URL(`ssh://${scp[1]}/${scp[2]}/${scp[3]}`) : new URL(remote);
  const parts = url.pathname.replace(/^\/|\/$/g, '').split('/');
  if (!['https:', 'http:', 'ssh:'].includes(url.protocol) || parts.length !== 2 || !parts.every(v => /^[\w.-]+$/.test(v))) throw Error('Git remote 不是可识别的 host/owner/repo 地址');
  return { host: url.hostname, owner: parts[0]!, name: parts[1]!.replace(/\.git$/, '') };
}
/** Inspect only the explicit workspace. Configured mappings remain authoritative. */
export async function discoverRepo(home: string, cwd: string, expected?: string) {
  const root = await git(resolve(cwd), 'rev-parse', '--show-toplevel');
  const names = (await git(root, 'remote')).split('\n').filter(Boolean);
  const candidates = [];
  for (const remote of names) {
    try { const repo = remoteIdentity(await git(root, 'remote', 'get-url', remote)); candidates.push({remote, repo}); } catch { /* Local filesystem remotes cannot identify a hosted repository. */ }
  }
  const unique = [...new Map(candidates.map(v => [repoKey(v.repo).toLowerCase(), v])).values()];
  const selected = expected ? unique.filter(v => repoKey(v.repo).toLowerCase() === expected.toLowerCase()) : unique;
  if (selected.length !== 1) throw Error(`无法唯一确定仓库，请明确 host/owner/repo。候选：${unique.map(v => repoKey(v.repo)).join(', ') || '无可用远程'}`);
  const repo = selected[0]!.repo;
  const deploymentMappings = new Map<string, string>();
  const workflowBranches: Record<string, string[]> = {};
  const workflows: string[] = [], environments = new Set<string>(), unresolved: string[] = [];
  let files: string[] = [];
  try { files = await readdir(join(root, '.github/workflows')); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  for (const file of files.filter(f => /\.ya?ml$/.test(f)).sort()) {
    const path = `.github/workflows/${file}`;
    let doc: any;
    try { doc = Bun.YAML.parse(await Bun.file(join(root, path)).text()); } catch { unresolved.push(`${path}: YAML 无法解析`); continue; }
    // This tracker checks post-merge builds. PR-only/manual workflows are not
    // required runs of the base branch's merge commit.
    const events = doc?.on;
    const hasPush = events === 'push' || (Array.isArray(events) && events.includes('push')) || (events && typeof events === 'object' && Object.hasOwn(events, 'push'));
    if (!hasPush) { workflowBranches[path] = []; unresolved.push(`${path}: 不由 push 触发，未登记为合并后 CI`); continue; }
    const push = events && typeof events === 'object' && !Array.isArray(events) ? events.push : null;
    const branches = push?.branches;
    if (push?.paths || push?.['paths-ignore'] || push?.['branches-ignore'] || (branches !== undefined && (!Array.isArray(branches) || branches.some((branch: unknown) => typeof branch !== 'string' || !/^[\w./-]+$/.test(branch))))) {
      unresolved.push(`${path}: 条件触发范围需确认，未自动登记`); continue;
    }
    // A workflow that only pushes tags does not run on merged branches.
    if (push?.tags && branches === undefined) { workflowBranches[path] = []; unresolved.push(`${path}: 仅 tag 触发，未登记为合并后 CI`); continue; }
    workflows.push(path);
    if (branches) workflowBranches[path] = branches;
    for (const job of Object.values(doc?.jobs ?? {}) as any[]) {
      const environment = typeof job?.environment === 'string' ? job.environment : job?.environment?.name;
      if (typeof environment === 'string' && environment && !environment.includes('${{')) {
        environments.add(environment);
        const branches = doc?.on?.push?.branches;
        if (Array.isArray(branches) && branches.length === 1 && ['dev','pre','main'].includes(branches[0])) { const prior = deploymentMappings.get(environment); deploymentMappings.set(environment, prior === undefined || prior === branches[0] ? branches[0] : ''); }
        else unresolved.push(`${path}: CD 环境 ${environment} 的分支映射需确认`);
      }
      else if (environment) unresolved.push(`${path}: 动态 environment 需确认`);
    }
  }
  await initialize(home);
  return withProjectsLock(home, async () => {
    const config = await loadConfig(home);
    const matches = Object.entries(config.repos).filter(([, r]) => repoKey(r).toLowerCase() === repoKey(repo).toLowerCase());
    if (matches.length > 1) throw Error('同一仓库存在重复映射，请先合并');
    const mappingPath = (await Bun.file(join(home, 'config.json')).json()).projectMap;
    const file = mappingPath ? resolve(home, mappingPath) : join(home, 'projects.json');
    const mapping = await Bun.file(file).json();
    const id = matches[0]?.[0] ?? repoKey(repo).replace(/[^\w.-]/g, '--');
    if (!matches.length && mapping.repos[id]) throw Error('生成的项目标识已被其他仓库占用');
    const before = JSON.stringify(mapping);
    const entry = mapping.repos[id] ??= repo;
    if (workflows.length && !entry.ci) entry.ci = { provider: 'github-actions', workflows, branches: workflowBranches };
    // Fill missing scope metadata for previously discovered paths without
    // replacing the user's workflow list or any explicit branch override.
    if (entry.ci?.provider === 'github-actions') for (const path of entry.ci.workflows) {
      if (workflowBranches[path] && !Object.hasOwn(entry.ci.branches ?? {}, path)) (entry.ci.branches ??= {})[path] = workflowBranches[path];
    }
    if (environments.size && !entry.cd) entry.cd = { provider: 'github-actions', environments: [...environments].sort() };
    for (const [environment, branch] of deploymentMappings) {
      if (!branch) { unresolved.push(`CD 环境 ${environment} 对应多个分支，需明确映射`); continue; }
      if (Object.values(mapping.targets).some((t: any) => t.repo === id && t.githubEnvironment === environment)) continue;
      const targetId = `${id}--${environment.replace(/[^\w.-]/g, '-')}`;
      if (!mapping.targets[targetId]) mapping.targets[targetId] = { repo: id, provider: 'github', githubEnvironment: environment, environment: ({ dev: 'dev', pre: 'pre-prod', main: 'prod' } as Record<string,string>)[branch] };
    }
    if (JSON.stringify(mapping) !== before) await atomicJson(file, mapping);
    return { registered: true, changed: JSON.stringify(mapping) !== before, repo: id, identity: repoKey(repo), evidence: { remote: selected[0]!.remote, workflows }, ci: entry.ci ?? null, cd: entry.cd ?? null, unresolved: [...unresolved, ...(!workflows.length ? ['未发现 GitHub Actions 工作流；其他 CI/CD 平台需按真实配置登记'] : []), ...(!environments.size && !entry.cd ? ['未发现静态部署环境，未猜测 CD 目标'] : [])] };
  });
}
