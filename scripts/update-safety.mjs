import { copyFile, cp, lstat, readdir, rename, rm, statfs } from 'node:fs/promises';
import { constants } from 'node:fs';
import { execFile } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';

const execute = promisify(execFile);

/** Clone a single file using APFS copy-on-write (COPYFILE_FICLONE) when supported, falling back to regular copy. */
export async function cloneFile(source, target) {
  if (process.platform === 'darwin') {
    try {
      await copyFile(source, target, constants.COPYFILE_FICLONE);
      return;
    } catch (error) {
      if (!['ENOTSUP', 'EXDEV', 'EINVAL'].includes(error?.code)) throw error;
    }
  }
  await copyFile(source, target);
}

/** Clone a directory tree using APFS copy-on-write (`cp -cR` / COPYFILE_FICLONE) on macOS, falling back on cross-volume or non-APFS. */
export async function cloneTree(source, target, options = {}) {
  if (process.platform === 'darwin' && !options.filter) {
    const existing = await lstat(target).catch(error => { if (error.code !== 'ENOENT') throw error; return undefined; });
    if (existing && options.errorOnExist) throw Object.assign(new Error(`EEXIST: file already exists, cp '${target}'`), { code: 'EEXIST' });
    // BSD cp nests the source in an existing directory, unlike fs.cp. Only use
    // its fast path for a new destination, which is also safe to remove on failure.
    if (!existing) {
      try {
        await execute('/bin/cp', ['-cR', source, target]);
        return;
      } catch {
        await rm(target, { recursive: true, force: true }).catch(() => {});
      }
    }
  }
  await cp(source, target, {
    recursive: true,
    verbatimSymlinks: true,
    ...(process.platform === 'darwin' ? { mode: constants.COPYFILE_FICLONE } : {}),
    ...options,
  });
}

/** Count exactly the tree being copied, honoring exclusions without following symlinks. */
export async function backupSize(path, exclude = [], excludeRoot = [], filter) {
  const excluded = new Set(exclude);
  const visit = async (entry, depth = 0) => {
    // Apply root-relative policies before stat/readdir: excluded cache trees can
    // contain tens of thousands of files and must never be traversed.
    if (filter && !await filter(entry)) return 0;
    const info = await lstat(entry);
    if (!info.isDirectory()) return info.size;
    let bytes = 0;
    for (const child of await readdir(entry)) if (!excluded.has(child) && (depth !== 0 || !excludeRoot.includes(child))) bytes += await visit(resolve(entry, child), depth + 1);
    return bytes;
  };
  return visit(path);
}
export async function assertBackupSpace(destination, sources, filesystem = statfs) {
  const estimated = (await Promise.all(sources.map(source => backupSize(source.path, source.exclude, source.excludeRoot, source.filter)))).reduce((a, b) => a + b, 0);
  let existing = resolve(destination);
  while (true) {
    try { await lstat(existing); break; }
    catch (error) { if (error.code !== 'ENOENT' || dirname(existing) === existing) throw error; existing = dirname(existing); }
  }
  const info = await filesystem(existing, { bigint: true });
  const available = BigInt(info.bavail) * BigInt(info.bsize), required = BigInt(estimated) * 2n + 500n * 1024n * 1024n;
  if (available < required) throw new Error(`磁盘可用空间不足：更新备份需要至少 ${Number((required + 1048575n) / 1048576n)} MB，可用 ${Number(available / 1048576n)} MB；尚未修改原文件。`);
  return estimated;
}
/** Fully copy first; retain the previous directory until the replacement is in place. */
export async function restoreDirectory(source, target) {
  const staged = target + '.restore-' + randomUUID(), previous = target + '.previous-' + randomUUID();
  let moved = false, published = false;
  try {
    await cloneTree(source, staged, { errorOnExist: true, force: false });
    try { await rename(target, previous); moved = true; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    try { await rename(staged, target); published = true; }
    catch (error) { if (moved) await rename(previous, target); throw error; }
  } finally {
    await rm(staged, { recursive: true, force: true });
    if (published && moved) await rm(previous, { recursive: true, force: true });
  }
}
