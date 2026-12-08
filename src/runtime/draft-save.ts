import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';

export interface DraftFileChange { path: string; content?: string | Uint8Array; symlink?: string; expectedHash?: string | null }
interface Snapshot { bytes: Buffer; dev: number; ino: number; mode: number; mtimeMs: number; ctimeMs: number }
interface PlannedChange {
  name: string; path: string; content?: Buffer; symlink?: string; before?: Snapshot; staged?: Snapshot;
  backup: string; replacement: string; moved?: boolean; published?: boolean;
}
export class DraftSaveRecoveryError extends AggregateError {
  constructor(errors: unknown[], readonly recoveryDirectory: string) {
    super(errors, `草稿保存失败，部分文件无法安全回退；已保留原文件，请检查恢复目录：${recoveryDirectory}`);
  }
}

/** Stage every byte first; a failed batch undoes only files it still owns.
 * This is in-process error recovery, not a crash-safe or cross-process transaction.
 * A conflicting external edit or failed undo keeps the backups for manual recovery.
 */
export async function saveDraftFiles<T>(directory: string, changes: DraftFileChange[], finish: () => Promise<T>, signal?: AbortSignal, options: { publishedArtifacts?: boolean; symbolicLinks?: boolean } = {}): Promise<T> {
  signal?.throwIfAborted();
  const root = await fs.realpath(directory);
  const planned: PlannedChange[] = [];
  const identities = new Set<string>();
  // No mkdir, write or delete occurs until every target and expected asset hash passes.
  for (const change of changes) {
    if (!change || typeof change.path !== 'string' || !change.path.trim()) throw new Error('path 必须为非空文本');
    if (change.content !== undefined && typeof change.content !== 'string' && !(change.content instanceof Uint8Array)) throw new Error('文件内容必须为文本或已核验资源');
    if (change.symlink !== undefined && (!options.symbolicLinks || typeof change.symlink !== 'string' || change.content !== undefined)) throw new Error('符号链接必须由源码提交提供');
    const path = await targetPath(root, change.path, options.publishedArtifacts, options.symbolicLinks);
    if (change.content === undefined && !(options.publishedArtifacts && relative(root, path).startsWith('worka-prebuilt' + sep)) && relative(root, path).split(sep).some(part => ['.sdk', 'output', '.build'].includes(part))) throw new Error('不能删除生成目录');
    if (planned.some(other => overlaps(other.path, path))) throw new Error('同一路径不能重复写入、删除或与父路径冲突');
    const before = await snapshot(path);
    if (before) {
      const identity = `${before.dev}:${before.ino}`;
      if (identities.has(identity)) throw new Error('同一文件不能通过多个路径重复修改');
      identities.add(identity);
    }
    if (change.expectedHash !== undefined) {
      const actual = before ? createHash('sha256').update(before.bytes).digest('hex') : null;
      if (actual !== change.expectedHash) throw new Error('资源已变化，请重新准备更新：' + change.path);
    }
    planned.push({ name: change.path, path, before, content: change.content === undefined ? undefined : Buffer.from(change.content), symlink: change.symlink, backup: '', replacement: '' });
  }
  signal?.throwIfAborted();
  if (!planned.length) return finish();
  // A sibling keeps temporary files out of draft revisions/build inputs and on the same filesystem.
  const stage = await fs.mkdtemp(resolve(dirname(root), '.worka-draft-save-'));
  const directories: string[] = [];
  let preserve = false;
  try {
    for (const [index, change] of planned.entries()) {
      change.backup = resolve(stage, `original-${index}`);
      change.replacement = resolve(stage, `replacement-${index}`);
      if (change.content !== undefined) {
        const mode = change.before && (change.before.mode & constants.S_IFMT) === constants.S_IFREG ? change.before.mode : undefined;
        await fs.writeFile(change.replacement, change.content, { flag: 'wx', mode: mode ?? 0o666 });
        if (mode !== undefined) await fs.chmod(change.replacement, mode);
      } else if (change.symlink !== undefined) await fs.symlink(change.symlink, change.replacement);
      if (change.content !== undefined || change.symlink !== undefined) change.staged = await snapshot(change.replacement);
    }
    await fs.writeFile(resolve(stage, 'recovery.json'), JSON.stringify({ directory: root, files: planned.map(change => ({ path: change.path, original: change.backup, replacement: change.replacement })) }, null, 2), { flag: 'wx' });
    // Recheck the entire batch after staging, before changing the first author file.
    for (const change of planned) await unchanged(root, change, options.publishedArtifacts, options.symbolicLinks);
    // Cancellation owns admission until the first author mutation. Once started,
    // finish the transaction and report its real result rather than pretend it was undone.
    let writing = false;
    for (const change of planned) {
      if (change.content === undefined && change.symlink === undefined && !change.before) continue;
      if (!writing) signal?.throwIfAborted();
      await ensureDirectory(root, dirname(change.path), directories);
      await unchanged(root, change, options.publishedArtifacts, options.symbolicLinks);
      if (!writing) { signal?.throwIfAborted(); writing = true; }
      if (change.before) {
        await fs.rename(change.path, change.backup);
        change.moved = true;
        // A writer racing the move keeps its actual bytes, rather than a stale before-image.
        if (!same(change.before, await snapshot(change.backup))) throw new Error('保存期间文件已变化：' + change.name);
      }
      if (change.content !== undefined || change.symlink !== undefined) {
        // Exclusive publication cannot replace a file created after the original was moved.
        await linkEntry(change.replacement, change.path);
        change.published = true;
        if (change.symlink !== undefined) change.staged = await snapshot(change.path);
      }
    }
    const result = await finish();
    for (const change of planned) {
      if (!change.moved || change.published) continue;
      let dir = dirname(change.path);
      while (dir !== root && dir.startsWith(root + sep)) {
        try { await fs.rmdir(dir); } catch { break; }
        dir = dirname(dir);
      }
    }
    return result;
  } catch (error) {
    const failures: unknown[] = [];
    for (const [index, change] of [...planned.entries()].reverse()) {
      if (!change.moved && !change.published) continue;
      try {
        if (await targetPath(root, relative(root, change.path), options.publishedArtifacts, options.symbolicLinks) !== change.path) throw new Error('回退路径已变化：' + change.name);
        if (change.published) {
          const current = await snapshot(change.path);
          if (!current && !change.before) continue;
          if (!same(change.staged, current)) throw new Error('已保留后续文件修改：' + change.name);
          const undo = resolve(stage, `undo-${index}`);
          await fs.rename(change.path, undo);
          if (!same(change.staged, await snapshot(undo))) {
            await linkEntry(undo, change.path);
            throw new Error('已保留回退期间的文件修改：' + change.name);
          }
        }
        if (change.moved) await linkEntry(change.backup, change.path);
      } catch (reason) { failures.push(reason); }
    }
    for (const directory of directories.reverse()) {
      try { await fs.rmdir(directory); } catch (reason) {
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(code(reason) ?? '')) failures.push(reason);
      }
    }
    if (failures.length) { preserve = true; throw new DraftSaveRecoveryError([error, ...failures], stage); }
    throw error;
  } finally {
    if (!preserve) {
      // Cleanup must not turn a committed save into a reported rejection.
      try { await fs.rm(stage, { recursive: true, force: true }); }
      catch (error) { console.error('Draft save temporary-file cleanup failed:', stage, error); }
    }
  }
}

// Hard-linking a symbolic link can follow its target on macOS. Recreate only
// the link text, exclusively, so dangling links and outside targets stay untouched.
async function linkEntry(source: string, target: string) {
  if ((await fs.lstat(source)).isSymbolicLink()) await fs.symlink(await fs.readlink(source), target);
  else await fs.link(source, target);
}
function code(error: unknown) { return (error as NodeJS.ErrnoException)?.code; }
function contains(root: string, path: string) { const suffix = relative(root, path); return !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith(`..${sep}`); }
function overlaps(a: string, b: string) { return a === b || a.startsWith(b + sep) || b.startsWith(a + sep); }
async function targetPath(root: string, name: string, publishedArtifacts = false, symbolicLinks = false) {
  const path = resolve(root, name);
  if (isAbsolute(name) || path === root || !contains(root, path) || blocked(relative(root, path), publishedArtifacts)) throw new Error('文件路径超出作者目录');
  let ancestor = path;
  while (true) {
    try {
      const entry = await fs.lstat(ancestor);
      // Source commits replace the link entry without resolving or writing its target.
      if (ancestor === path && entry.isSymbolicLink() && symbolicLinks) { ancestor = dirname(path); continue; }
      if (ancestor === path && !entry.isFile()) throw new Error('保存需要普通文件，不能修改目录或文件链接');
      if (ancestor !== path && !entry.isDirectory() && !entry.isSymbolicLink()) throw new Error('文件父路径不是目录');
      const actual = ancestor === path ? resolve(await fs.realpath(dirname(path)), basename(path)) : await fs.realpath(ancestor);
      if (!contains(root, actual)) throw new Error('文件链接超出作者目录');
      const target = resolve(actual, relative(ancestor, path));
      if (blocked(relative(root, target), publishedArtifacts)) throw new Error('不能修改生成目录');
      return target;
    } catch (error) {
      if (code(error) !== 'ENOENT') throw error;
      // A dangling symbolic link must fail rather than be treated as an absent directory.
      try { if ((await fs.lstat(ancestor)).isSymbolicLink()) throw new Error('文件链接目标不存在'); } catch (reason) { if (code(reason) !== 'ENOENT') throw reason; }
      if (ancestor === root) throw error;
      ancestor = dirname(ancestor);
    }
  }
}
async function snapshot(path: string): Promise<Snapshot | undefined> {
  try {
    const entry = await fs.lstat(path);
    if (entry.isSymbolicLink()) return { bytes: Buffer.from(await fs.readlink(path)), dev: entry.dev, ino: entry.ino, mode: entry.mode, mtimeMs: entry.mtimeMs, ctimeMs: entry.ctimeMs };
  } catch (error) { if (code(error) === 'ENOENT') return undefined; throw error; }
  let file;
  try { file = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (error) { if (code(error) === 'ENOENT') return undefined; throw error; }
  try {
    const before = await file.stat();
    if (!before.isFile()) throw new Error('保存需要普通文件');
    const bytes = await file.readFile();
    const after = await file.stat();
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error('读取期间文件已变化：' + path);
    return { bytes, dev: after.dev, ino: after.ino, mode: after.mode, mtimeMs: after.mtimeMs, ctimeMs: after.ctimeMs };
  } finally { await file.close(); }
}
function same(a: Snapshot | undefined, b: Snapshot | undefined) {
  // Rename/link change ctime; compare identity, content and mtime instead.
  return a === undefined || b === undefined ? a === b : a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.mtimeMs === b.mtimeMs && a.bytes.equals(b.bytes);
}
async function unchanged(root: string, change: PlannedChange, publishedArtifacts = false, symbolicLinks = false) {
  if (await fs.realpath(root) !== root || await targetPath(root, change.name, publishedArtifacts, symbolicLinks) !== change.path || !same(change.before, await snapshot(change.path))) throw new Error('保存期间文件已变化：' + change.name);
}
async function ensureDirectory(root: string, directory: string, created: string[]): Promise<void> {
  if (directory === root) return;
  await ensureDirectory(root, dirname(directory), created);
  try { await fs.mkdir(directory); created.push(directory); } catch (error) { if (code(error) !== 'EEXIST') throw error; }
  if (await fs.realpath(directory) !== directory) throw new Error('保存期间目录链接已变化');
}

function blocked(path: string, publishedArtifacts: boolean) {
  const parts = path.split(sep);
  return !(publishedArtifacts && parts[0] === 'worka-prebuilt') && parts.some(part => ['node_modules', '.git', '.sdk', '.build', 'output', '.browser-profile'].includes(part));
}
