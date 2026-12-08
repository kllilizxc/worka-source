import { discoverRepo } from './discover';
import { mkdir, readdir, rename, rm, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfig, parseFeature, repoKey, type Config } from './core';

export type Run = (args: string[]) => Promise<string>;
export const runGh: Run = async args => {
  const child = Bun.spawn(['gh', ...args], { stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`gh 失败：${err.trim()}`);
  return out.trim();
};
function mappedRepo(c: Config, identity: string) {
  const matches = Object.entries(c.repos).filter(([, repo]) => repoKey(repo).toLowerCase() === identity.toLowerCase());
  if (matches.length !== 1) throw new Error(`仓库映射必须唯一：${identity}（找到 ${matches.length} 项），未登记`);
  return matches[0]!;
}
function parseUrl(value: string) {
  const url = new URL(value), match = /^\/([^/]+)\/([^/]+)\/pull\/([1-9]\d*)\/?$/.exec(url.pathname);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || !match) throw new Error('需要完整的 HTTPS GitHub PR URL');
  return { identity: `${url.host}/${match[1]}/${match[2]}`, number: Number(match[3]) };
}
async function featureFile(home: string, id: string, create = false) {
  const matches: string[] = [];
  for (const name of await readdir(join(home, 'features'))) {
    if (!name.endsWith('.md')) continue;
    const path = join(home, 'features', name);
    if (!(await lstat(path)).isFile()) continue;
    const text = await Bun.file(path).text();
    const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
    if (!front) continue;
    let meta: any;
    try { meta = Bun.YAML.parse(front[1]!); } catch { continue; }
    if (meta?.id === id) matches.push(path);
  }
  if (matches.length === 0 && create) return join(home, 'features', id + '.md');
  if (matches.length !== 1) throw new Error(`feature 必须已存在且唯一：${id}（找到 ${matches.length} 项）`);
  return matches[0]!;
}
export async function withFeature<T>(home: string, id: string, work: (file: string) => Promise<T>, create = false, readOnly = false): Promise<T> {
  const file = await featureFile(home, id, create);
  // Feature writes publish by atomic rename. Readers see one complete version
  // without creating a write lock or interfering with a concurrent edit.
  if (readOnly) return work(file);
  const lock = `${file}.lock`;
  try { await mkdir(lock); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`feature 正在登记，稍后重试；若进程异常退出，请核实后清理 ${lock}`);
    throw e;
  }
  try { return await work(file); } finally { await rm(lock, { recursive: true }); }
}
async function attach(file: string, c: Config, id: string, url: string, run: Run, expected?: { base: string; head: string }) {
  const parsed = parseUrl(url), [repoId, repo] = mappedRepo(c, parsed.identity);
  const pr = JSON.parse(await run(['api', '--hostname', repo.host, `repos/${repo.owner}/${repo.name}/pulls/${parsed.number}`]));
  if (pr.number !== parsed.number || pr.base?.repo?.full_name?.toLowerCase() !== `${repo.owner}/${repo.name}`.toLowerCase() || pr.html_url?.toLowerCase() !== url.replace(/\/$/, '').toLowerCase()) throw new Error('GitHub PR 身份与请求不一致');
  if (!['dev', 'pre', 'main'].includes(pr.base?.ref) || typeof pr.head?.ref !== 'string' || !pr.head.ref) throw new Error('PR 分支信息无效；当前只支持 dev/pre/main');
  if (expected && (pr.base.ref !== expected.base || pr.head.ref !== expected.head)) throw new Error('PR 源分支或目标分支与创建请求不一致');
  const original = await Bun.file(file).text();
  parseFeature(original, file, c);
  const match = /^---\r?\n([\s\S]*?)\r?\n---((?:\r?\n|$)[\s\S]*)$/.exec(original)!;
  const meta = Bun.YAML.parse(match[1]!) as any, before = JSON.stringify(meta);
  let link = meta.links.find((item: any) => item.repo === repoId);
  if (!link) { link = { repo: repoId, prs: [], branches: [], prBranches: {} }; meta.links.push(link); }
  link.prs = [...new Set([...link.prs, parsed.number])];
  link.branches = [...new Set([...(link.branches ?? []), pr.head.ref])];
  link.prBranches = { ...link.prBranches, [parsed.number]: pr.base.ref };
  const changed = before !== JSON.stringify(meta);
  if (changed) {
    const next = `---\n${JSON.stringify(meta)}\n---${match[2]}`;
    parseFeature(next, file, c);
    const temp = `${file}.${crypto.randomUUID()}.tmp`;
    try { await Bun.write(temp, next); await rename(temp, file); }
    finally { await rm(temp, { force: true }); }
  }
  return { feature: id, url: pr.html_url, repo: repoId, base: pr.base.ref, registered: true, changed };
}
async function ensureMapping(home: string, identity: string) {
  let config = await loadConfig(home);
  if (!Object.values(config.repos).some(repo => repoKey(repo).toLowerCase() === identity.toLowerCase())) {
    await discoverRepo(home, process.cwd(), identity);
    config = await loadConfig(home);
  }
  return config;
}
export async function registerPr(home: string, id: string, url: string, run: Run = runGh) {
  const c = await ensureMapping(home, parseUrl(url).identity);
  return withFeature(home, id, file => attach(file, c, id, url, run));
}
export type CreateOptions = { feature: string; repo: string; base: string; head: string; title: string; bodyFile: string; draft?: boolean };
export async function createPr(home: string, o: CreateOptions, run: Run = runGh) {
  const c = await ensureMapping(home, o.repo);
  mappedRepo(c, o.repo);
  if (!['dev', 'pre', 'main'].includes(o.base) || !o.head || !o.title) throw new Error('需要 base=dev/pre/main、head、title');
  await Bun.file(o.bodyFile).text();
  return withFeature(home, o.feature, async file => {
    parseFeature(await Bun.file(file).text(), file, c);
    const find = async () => {
      const rows = JSON.parse(await run(['pr', 'list', '--repo', o.repo, '--state', 'all', '--base', o.base, '--head', o.head, '--json', 'url']));
      if (!Array.isArray(rows) || rows.length > 1) throw new Error('同一 head/base 有多个 PR，需使用 register-pr 指定 URL');
      return rows[0]?.url as string | undefined;
    };
    let url = await find(), reused = !!url;
    if (!url) {
      try { url = await run(['pr', 'create', '--repo', o.repo, '--base', o.base, '--head', o.head, '--title', o.title, '--body-file', o.bodyFile, ...(o.draft ? ['--draft'] : [])]); }
      catch (error) { url = await find(); if (!url) throw error; reused = true; }
    }
    try { return { ...await attach(file, c, o.feature, url!, run, o), reused }; }
    catch (error) { throw new Error(`PR 已存在：${url}\n登记失败：${(error as Error).message}\n恢复：register-pr --feature ${o.feature} --url ${url}`); }
  });
}
export function options(args: string[], allowed: string[], optional: string[] = []) {
  const result: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!;
    if (!allowed.includes(key) || key in result) throw new Error(`无效或重复参数：${key}`);
    if (key === '--draft') result[key] = 'true';
    else { const value = args[++i]; if (!value || value.startsWith('--')) throw new Error(`缺少参数值：${key}`); result[key] = value; }
  }
  for (const key of allowed.filter(key => key !== '--draft' && !optional.includes(key))) if (!result[key]) throw new Error(`需要参数：${key}`);
  return result;
}
