import {execFile} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdir, rm, stat} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {promisify} from 'node:util';
import {PreviewFailure} from './failure';
import type {PreviewCommandRunner} from '../preview';
interface WorkspaceExecution {runCommand?: PreviewCommandRunner; signal?: AbortSignal}

const run = promisify(execFile);
const git = async (cwd: string, args: string[], timeout = 120_000, execution: WorkspaceExecution = {}) => {
  execution.signal?.throwIfAborted();
  const result = await (execution.runCommand ?? run)('git', args, {cwd, signal: execution.signal, timeout, maxBuffer: 16 * 1024 * 1024, env: {...process.env, GIT_TERMINAL_PROMPT: '0'}});
  execution.signal?.throwIfAborted();
  return result.stdout.trim();
};

export interface RepoSource {readonly repo: string; readonly commit: string}
export interface Workspace {readonly dir: string; readonly commit: string; readonly repo: string}

const safe = (value: string) => value.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 96) || '_';

export function workspaceRoot(dataRoot: string) {return join(dataRoot, 'preview', 'workspaces');}
export function candidateWorkspace(dataRoot: string, noteId: string, key: string) {return join(workspaceRoot(dataRoot), safe(noteId), safe(key));}
export function runtimeDir(dataRoot: string, noteId: string, key: string) {return join(dataRoot, 'preview', 'runtime', safe(noteId), safe(key));}

/** Resolves any checkout (main or linked worktree) to its main repository directory. */
export async function repositoryOf(path: string, execution: WorkspaceExecution = {}): Promise<string> {
  if (!existsSync(path)) throw new PreviewFailure(`找不到仓库：${path}`, {owner: 'project'});
  try {
    // --path-format=absolute is unavailable in Git 2.30 and older versions can
    // echo it as a successful rev-parse argument. Resolve the common dir here.
    const common = resolve(path, await git(path, ['rev-parse', '--git-common-dir'], 120000, execution));
    return common.endsWith('/.git') ? dirname(common) : common;
  } catch (error) {
    execution.signal?.throwIfAborted();
    throw new PreviewFailure(`不是 git 仓库：${path}`, {owner: 'project', cause: error});
  }
}

/** Full commit id; fetches once when the commit is not available locally. */
export async function resolveCommit(repo: string, commit: string, execution: WorkspaceExecution = {}): Promise<string> {
  const verify = () => git(repo, ['rev-parse', '--verify', '--quiet', `${commit}^{commit}`], 120000, execution);
  try {return await verify();} catch {/* not local yet */}
  try {await git(repo, ['fetch', '--quiet', '--no-tags', 'origin'], 300_000, execution);} catch {/* fall through to a precise error */}
  if (/^[0-9a-f]{40}$/.test(commit)) try {await git(repo, ['fetch', '--quiet', '--no-tags', 'origin', commit], 300_000, execution);} catch {/* unavailable */}
  try {return await verify();}
  catch {execution.signal?.throwIfAborted(); throw new PreviewFailure(`仓库 ${repo} 中找不到提交 ${commit}`, {owner: 'project'});}
}

/**
 * Ensures a Worka-owned detached worktree for one repository role at an exact
 * commit. A deleted directory, a stale registration, or a moved commit are
 * repaired here; nothing else ever writes into these directories.
 */
export async function ensureWorkspace(dir: string, source: RepoSource, execution: WorkspaceExecution = {}): Promise<Workspace> {
  const repo = await repositoryOf(source.repo, execution);
  const commit = await resolveCommit(repo, source.commit, execution);
  if (existsSync(join(dir, '.git'))) {
    const head = await git(dir, ['rev-parse', 'HEAD'], 120000, execution).catch(() => '');
    if (head === commit && !await hasImplicitCrlfConversion(dir, execution)) return {dir, commit, repo};
    try {
      if (head !== commit) {
        await git(dir, ['-c', 'core.autocrlf=false', 'checkout', '--quiet', '--force', '--detach', commit], 120000, execution);
        await rm(join(dir, 'node_modules'), {recursive: true, force: true});
        if (!await hasImplicitCrlfConversion(dir, execution)) return {dir, commit, repo};
      }
    } catch {/* broken worktree: recreate below */}
  }
  execution.signal?.throwIfAborted();
  await removeWorktree(repo, dir, execution);
  await mkdir(dirname(dir), {recursive: true});
  try {
    // Preview checks compare candidate file bytes, so the owner's Git line-ending
    // preference must not rewrite text files while materializing a worktree.
    await git(repo, ['-c', 'core.autocrlf=false', 'worktree', 'add', '--quiet', '--force', '--detach', dir, commit], 300_000, execution);
  } catch (error) {
    execution.signal?.throwIfAborted();
    throw new PreviewFailure(`无法在 ${repo} 创建预览工作区：${String((error as {stderr?: string}).stderr ?? error).trim()}`, {owner: 'framework', retryable: true, cause: error});
  }
  return {dir, commit, repo};
}

/** Repair workspaces created before checkout line endings were fixed. */
async function hasImplicitCrlfConversion(dir: string, execution: WorkspaceExecution = {}): Promise<boolean> {
  const rows = await git(dir, ['ls-files', '--eol'], 120000, execution).catch(() => '');
  return rows.split('\n').some(row => {
    const meta = row.split('\t', 1)[0] ?? '';
    return /^i\/lf\s+w\/crlf\s+attr\//.test(meta) && !/\beol=crlf\b/.test(meta);
  });
}

/** Removes one of our worktrees and its registration; never touches other paths. */
export async function removeWorktree(repo: string, dir: string, execution: WorkspaceExecution = {}): Promise<void> {
  const target = resolve(dir);
  const listed = await git(repo, ['worktree', 'list', '--porcelain'], 120000, execution).catch(() => '');
  const registered = listed.split('\n').some(line => line === `worktree ${target}`);
  if (registered) await git(repo, ['worktree', 'remove', '--force', target], 120000, execution).catch(async () => {
    // A registration whose directory is gone can only be pruned.
    if (!existsSync(target)) await git(repo, ['worktree', 'prune', '--expire', 'now']).catch(() => undefined);
  });
  execution.signal?.throwIfAborted();
  if (existsSync(target) && (await stat(target)).isDirectory()) await rm(target, {recursive: true, force: true});
}

export async function removeCandidateWorkspaces(dataRoot: string, noteId: string, key: string, repos: Iterable<{repo: string; dir: string}>) {
  for (const item of repos) await removeWorktree(item.repo, item.dir).catch(() => undefined);
  await rm(candidateWorkspace(dataRoot, noteId, key), {recursive: true, force: true});
  await rm(runtimeDir(dataRoot, noteId, key), {recursive: true, force: true});
}

export const workspaceDir = (dataRoot: string, noteId: string, key: string, role: string) => join(candidateWorkspace(dataRoot, noteId, key), safe(role));
