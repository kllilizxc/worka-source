import { access, link, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';

export type Repo = { host: string; owner: string; name: string; prOnly?: boolean; ci?: { provider: "github-actions"; workflows: string[]; branches?: Record<string, string[]> }; cd?: { provider: "github-actions"; environments: string[] } };
export type Target = { provider: 'github'; githubEnvironment: string; repo: string; environment: 'dev' | 'pre-prod' | 'prod' };
export type Config = {
  port: number; intervalSeconds: number; deployingIntervalSeconds: number;
  repos: Record<string, Repo>; targets: Record<string, Target>;
};
export type FeatureLink = { repo: string; prs: number[]; targets: string[]; branches?: string[]; prBranches?: Record<string, string> };
export type Feature = { execution?:{noteId:string;delegationId:string}; createdAt?: string; id: string; title: string; summary: string; next: string; archived: boolean; links: FeatureLink[]; body: string; file: string };
export type PullRequest = { number: number; title: string; url: string; state: 'open' | 'closed' | 'merged'; draft: boolean; base: string; head: string; mergeSha: string | null; mergedAt: string | null; mergedBy: string | null };
export type DeploymentRecord = { image: string; commit: string | null; status: string | null; running: number | null; build: string | null; approval: string | number | null };
export type Deployment = { rows: DeploymentRecord[]; url: string; limit: number };
export type Relation = { kind: 'included' | 'unproven'; status: string; url: string; mergeSha: string; deployedSha: string };
export type Observation<T> = { data: T | null; checkedAt: string | null; attemptedAt: string; error: string | null };
export type Snapshot = { ci?: Record<string, Observation<import('./ci').CiBuild>>; startedAt: string | null; finishedAt: string | null; prs: Record<string, Observation<PullRequest>>; targets: Record<string, Observation<Deployment>>; relations: Record<string, Observation<Relation>> };

export const dataHome = () => resolve(process.env.FEATURE_TRACKER_HOME || join(homedir(), '.local/share/worka-official-feature-tracker'));
export const defaults: Config = { port: 47831, intervalSeconds: 300, deployingIntervalSeconds: 30, repos: {}, targets: {} };
export const emptySnapshot = (): Snapshot => ({ startedAt: null, finishedAt: null, prs: {}, targets: {}, relations: {}, ci: {} });
export const repoKey = (r: Repo) => `${r.host}/${r.owner}/${r.name}`;
export const prKey = (r: Repo, n: number) => `https://${repoKey(r)}/pull/${n}`;
export const targetKey = (c: Config, t: Target) => JSON.stringify([t.provider, t.githubEnvironment, repoKey(c.repos[t.repo]!), t.environment]);
export const relationKey = (pr: string, mergeSha: string, deployedSha: string) => JSON.stringify([pr, mergeSha, deployedSha]);
export const message = (e: unknown) => e instanceof Error ? e.message : String(e);

/** Upgrade only the cache projection used before the official edition fork. */
export function restoreSnapshot(saved: Snapshot): Snapshot {
  const targets: Snapshot['targets'] = {};
  for (const [key, value] of Object.entries(saved.targets)) {
    const parts = JSON.parse(key);
    const currentKey = Array.isArray(parts) && parts.length === 7 && parts[0] === 'github'
      ? JSON.stringify([parts[0], parts[1], parts[3], parts[4]]) : key;
    targets[currentKey] = value;
  }
  return { ...saved, targets, ci: saved.ci ?? {} };
}

function writeJson(path: string, data: unknown) {
  return writeFile(path, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

export async function atomicJson(path: string, data: unknown) {
  const temp = `${path}.${process.pid}.tmp`;
  await writeJson(temp, data);
  await rename(temp, path);
}

export async function withProjectsLock<T>(home: string, work: () => Promise<T>): Promise<T> {
  const lock = join(home, 'projects.json.lock');
  await mkdir(lock);
  try { return await work(); }
  finally { await rm(lock, { recursive: true }); }
}

async function initializeJson(path: string, data: unknown) {
  try { await access(path); return; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }

  // Publish complete defaults only if another initializer or import hasn't populated the file.
  const temp = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    await writeJson(temp, data);
    await link(temp, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  } finally {
    await rm(temp, { force: true });
  }
}

export async function initialize(home: string) {
  await mkdir(join(home, 'features'), { recursive: true });
  await initializeJson(join(home, 'projects.json'), { repos: {}, targets: {} });
  await initializeJson(join(home, 'config.json'), { port: defaults.port, intervalSeconds: defaults.intervalSeconds, deployingIntervalSeconds: defaults.deployingIntervalSeconds });
}

export async function loadConfig(home: string): Promise<Config> {
  const settings = JSON.parse(await readFile(join(home, 'config.json'), 'utf8'));
  if ('repos' in settings || 'targets' in settings) throw new Error('请将 config.json 的 repos/targets 迁移到 data directory projects.json');
  const mapping = JSON.parse(await readFile(settings.projectMap ? resolve(home, settings.projectMap) : join(home, 'projects.json'), 'utf8'));
  const c = { ...defaults, ...settings, repos: mapping.repos, targets: mapping.targets } as Config;
  if (!Number.isInteger(c.port) || c.port < 1024 || c.port > 65535) throw new Error('port 必须是 1024–65535');
  if (!(c.intervalSeconds >= 10) || !(c.deployingIntervalSeconds >= 10)) throw new Error('同步间隔至少 10 秒');
  for (const [id, r] of Object.entries(c.repos)) {
    if (!/^[\w.-]+$/.test(r.host) || !/^[\w.-]+$/.test(r.owner) || !/^[\w.-]+$/.test(r.name)) throw new Error(`仓库 ${id} 的 host/owner/name 无效`);
  }
  for (const [id, repo] of Object.entries(c.repos)) {
    if (repo.ci && (repo.ci.provider !== 'github-actions' || !Array.isArray(repo.ci.workflows) || repo.ci.workflows.some(path => typeof path !== 'string' || !path.startsWith('.github/workflows/')))) throw new Error(`仓库 ${id} 的 GitHub Actions 映射无效`);
  }
  for (const [id, t] of Object.entries(c.targets)) {
    if (t.provider !== 'github' || !c.repos[t.repo] || !['dev', 'pre-prod', 'prod'].includes(t.environment) || !t.githubEnvironment) throw new Error(`部署目标 ${id} 需要 GitHub environment 映射；其他提供方请使用对应版本`);
  }
  return c;
}

export function parseFeature(text: string, file: string, c: Config): Feature {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(text);
  if (!match) throw new Error('缺少 YAML frontmatter');
  const meta = parseYaml(match[1]!) as Record<string, unknown>;
  if (!meta || typeof meta.id !== 'string' || !meta.id || typeof meta.title !== 'string' || !meta.title) throw new Error('需要 id 和 title');
  if (!Array.isArray(meta.links)) throw new Error('links 必须为数组（可为空）');
  const links = (meta.links as FeatureLink[]).map(link => {
    if (Object.prototype.hasOwnProperty.call(link, 'targets')) throw new Error('feature 不再登记 targets，请使用项目映射');
    return { ...link, targets: Object.entries(c.targets).filter(([, target]) => target.repo === link.repo).map(([id]) => id) };
  });
  for (const link of links) {
    if (!c.repos[link.repo]) throw new Error(`未配置仓库 ${link.repo}`);
    if (!Array.isArray(link.prs) || link.prs.some(n => !Number.isInteger(n) || n <= 0)) throw new Error('prs 必须是正整数数组');
    if (link.prBranches && Object.entries(link.prBranches).some(([n, b]) => !link.prs.includes(Number(n)) || !['dev', 'pre', 'main'].includes(b))) throw new Error('prBranches 必须引用已登记的 PR 与 dev/pre/main 分支');
    if (!Array.isArray(link.targets) || link.targets.some(id => !c.targets[id] || c.targets[id]!.repo !== link.repo)) throw new Error('target 不存在或属于其他仓库');
    if (link.branches !== undefined && (!Array.isArray(link.branches) || link.branches.some(b => typeof b !== 'string'))) throw new Error('branches 必须是字符串数组');
  }
  for (const key of ['summary', 'next']) if (meta[key] !== undefined && typeof meta[key] !== 'string') throw new Error(`${key} 必须是字符串`);
  if (meta.archived !== undefined && typeof meta.archived !== 'boolean') throw new Error('archived 必须是布尔值');
  if (meta.createdAt !== undefined && (typeof meta.createdAt !== 'string' || !Number.isFinite(Date.parse(meta.createdAt)))) throw new Error('createdAt 必须是有效的 ISO 时间');
  const execution=meta.execution;
  if(execution!==undefined && (!execution || typeof execution!=='object' || Array.isArray(execution) || typeof (execution as any).noteId!=='string' || !(execution as any).noteId || typeof (execution as any).delegationId!=='string' || !(execution as any).delegationId))throw Error('execution 需要 noteId 和 delegationId');
  return { ...(execution?{execution:execution as Feature['execution']}:{}), createdAt: meta.createdAt as string | undefined, id: meta.id, title: meta.title, summary: (meta.summary as string) || '', next: (meta.next as string) || '', archived: meta.archived === true, links, body: match[2]!.trim(), file };
}

export async function loadFeatures(home: string, c: Config) {
  const features: Feature[] = [], errors: { file: string; error: string }[] = [], ids = new Set<string>();
  for (const name of (await readdir(join(home, 'features'))).filter(n => n.endsWith('.md')).sort()) {
    const file = join(home, 'features', name);
    try {
      const f = parseFeature(await readFile(file, 'utf8'), file, c);
      if (ids.has(f.id)) throw new Error(`重复 feature id: ${f.id}`);
      if (!f.createdAt) {
        const info = await stat(file);
        if (info.birthtimeMs > 0) f.createdAt = info.birthtime.toISOString();
      }
      ids.add(f.id); features.push(f);
    } catch (e) { errors.push({ file, error: message(e) }); }
  }
  features.sort((a, b) => (Date.parse(b.createdAt || '') || 0) - (Date.parse(a.createdAt || '') || 0) || a.id.localeCompare(b.id));
  return { features, errors };
}

export async function observe<T>(previous: Observation<T> | undefined, read: () => Promise<T>, now = () => new Date().toISOString()): Promise<Observation<T>> {
  const attemptedAt = now();
  try { return { data: await read(), checkedAt: now(), attemptedAt, error: null }; }
  catch (e) { return { data: previous?.data ?? null, checkedAt: previous?.checkedAt ?? null, attemptedAt, error: message(e) }; }
}

export function primary(d: Deployment | null | undefined): DeploymentRecord | null {
  const rows = d?.rows.filter(r => r.status === 'PRIMARY') ?? [];
  return rows.length === 1 ? rows[0]! : null;
}

export function deploymentSha(commit: string | null, repo: Repo): string {
  if (!commit) throw new Error('部署记录未提供源码链接');
  let url: URL;
  try { url = new URL(commit); } catch { throw new Error('部署记录未提供可核对仓库的源码链接'); }
  const parts = url.pathname.split('/').filter(Boolean);
  if (url.hostname.toLowerCase() !== repo.host.toLowerCase() || parts[0]?.toLowerCase() !== repo.owner.toLowerCase() || parts[1]?.toLowerCase() !== repo.name.toLowerCase() || parts[2] !== 'commit') throw new Error('部署记录源码仓库与目标配置不一致');
  if (!/^[a-f0-9]{40,64}$/i.test(parts[3] || '')) throw new Error('部署记录源码提交不完整');
  return parts[3]!.toLowerCase();
}

export function parsePr(p: any): PullRequest {
  if (!Number.isInteger(p.number) || !['open', 'closed'].includes(p.state) || typeof p.html_url !== 'string') throw new Error('GitHub PR 响应缺少必要字段');
  return { number: p.number, title: p.title, url: p.html_url, state: p.merged_at ? 'merged' : p.state, draft: !!p.draft, base: p.base.ref, head: p.head.ref, mergeSha: p.merged_at ? p.merge_commit_sha : null, mergedAt: p.merged_at || null, mergedBy: p.merged_by?.login || null };
}

export function parseCompare(p: any, mergeSha: string, deployedSha: string): Relation {
  if (!['identical', 'ahead', 'behind', 'diverged'].includes(p.status)) throw new Error('GitHub compare 返回未知关系');
  if (typeof p.html_url !== 'string') throw new Error('GitHub compare 缺少证据链接');
  return { kind: p.status === 'identical' || p.status === 'ahead' ? 'included' : 'unproven', status: p.status, url: p.html_url, mergeSha, deployedSha };
}
