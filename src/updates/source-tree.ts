import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { cp, lstat, open, opendir, readdir, readlink, realpath } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { isPrivateSourcePath } from '../note-publication';
const generated = new Set(['node_modules', '.sdk', '.git', '.build', 'output', '.browser-profile']);
export const authorFile = (root: string, path: string) => {
  const parts = relative(root,path).split(/[\\/]/);
  // Published output is part of the imported author tree. Preserving it grants no
  // execution authority: activation still validates the artifact and source hash.
  return parts[0] === 'worka-prebuilt' || !parts.some(part => generated.has(part));
};
/** Hash author links themselves; their targets are not part of the source snapshot. */
export async function sourceFingerprint(root: string, includeOutput = false): Promise<string> {
  const digest = createHash('sha256');
  async function visit(directory: string, prefix = '', artifact = false) {
    for (const entry of (await readdir(directory,{withFileTypes:true})).sort((a,b) => a.name < b.name ? -1 : 1)) {
      const generatedRoot = prefix === '' && (entry.name === 'worka-prebuilt' || includeOutput && entry.name === 'output');
      if (!artifact && generated.has(entry.name) && !generatedRoot) continue;
      const name = prefix + entry.name;
      if (entry.isDirectory()) await visit(resolve(directory,entry.name),name+'/',artifact || generatedRoot);
      else if (entry.isFile()) {
        const file = await open(resolve(directory, entry.name), constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const before = await file.stat(); let bytes = 0;
          digest.update(JSON.stringify([name, before.size]));
          for await (const chunk of file.createReadStream({ autoClose: false })) { bytes += chunk.length; digest.update(chunk); }
          const after = await file.stat();
          if (bytes !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) throw new Error('读取期间源码已变化，请重试');
        } finally { await file.close(); }
      }
      else if (entry.isSymbolicLink() && !artifact && !generatedRoot) digest.update(JSON.stringify([name, 'symlink', await readlink(resolve(directory, entry.name))]));
      else if (entry.isSymbolicLink()) throw new Error(`构建产物不能包含链接：${name}`);
      else throw new Error(`源码包含不支持的文件类型：${name}`);
    }
  }
  await visit(root); return digest.digest('hex');
}
export async function snapshotSource(root: string, destination: string) {
  const before = await sourceFingerprint(root);
  // Keep candidate edits independent of the author tree, even when the filesystem shares extents.
  await cp(root,destination,{recursive:true,verbatimSymlinks:true,mode:constants.COPYFILE_FICLONE,filter:path=>authorFile(root,path)});
  if (await sourceFingerprint(root) !== before || await sourceFingerprint(destination) !== before) throw new Error('复制期间草稿或资源已变化，请重新准备候选');
  return before;
}

/** Text visibility is separate from source identity; unknown extensions are ordinary author files. */
export function sourceText(bytes: Uint8Array): string | undefined {
  if (bytes.includes(0)) return undefined;
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return undefined; }
}
export const binaryToken = (bytes: Uint8Array): string => '\0sha256:' + createHash('sha256').update(bytes).digest('hex');
export interface OmittedSourceFile { path: string; bytes: number; reason: 'binary' | 'budget' | 'private' | 'symlink' }
export async function sourceTextFiles(root: string, onOmitted?: (file: OmittedSourceFile) => void, options: { unbounded?: boolean; includePrivate?: boolean; includeBinary?: boolean } = {}): Promise<Array<{ path: string; content: string }>> {
  const files: Array<{ path: string; content: string }> = [];
  // Internal three-way merges need every source file; only model-facing reads are budgeted.
  let remaining = options.unbounded ? Infinity : 4 * 1024 * 1024;
  const omit = (file: OmittedSourceFile) => {
    if (onOmitted) onOmitted(file);
    else if (file.reason === 'budget') throw new Error(`源码正文超过读取预算，请在作者目录分段读取：${file.path}`);
  };
  async function visit(directory: string, prefix = '') {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a,b) => a.name.localeCompare(b.name))) {
      if (generated.has(entry.name)) continue;
      const path = prefix + entry.name, absolute = resolve(directory, entry.name);
      // Only internal merge input opts in; display budgets never grant private-file visibility.
      if (!options.includePrivate && isPrivateSourcePath(path)) {
        if (entry.isFile()) omit({ path, bytes: (await lstat(absolute)).size, reason: 'private' });
        continue;
      }
      if (entry.isDirectory()) await visit(absolute, path + '/');
      else if (entry.isFile()) {
        const file = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const bytes = (await file.stat()).size, limit = options.unbounded ? Infinity : Math.min(1024 * 1024, remaining);
          if (bytes > limit) { omit({ path, bytes, reason: 'budget' }); continue; }
          const buffer = Buffer.alloc(bytes + 1);
          let bytesRead = 0;
          while (bytesRead < buffer.length) {
            const next = await file.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
            if (next.bytesRead === 0) break;
            bytesRead += next.bytesRead;
          }
          if (bytesRead !== bytes) throw new Error('读取期间源码已变化，请重试');
          const value = buffer.subarray(0, bytesRead);
          const content = sourceText(value) ?? (options.includeBinary ? binaryToken(value) : undefined);
          if (content === undefined) omit({ path, bytes, reason: 'binary' });
          else { remaining -= bytes; files.push({ path, content }); }
        } finally { await file.close(); }
      } else if (entry.isSymbolicLink()) omit({ path, bytes: (await lstat(absolute)).size, reason: 'symlink' });
      else throw new Error(`源码包含不支持的文件类型：${path}`);
    }
  }
  await visit(root); return files;
}


export interface SourceFileEntry { path: string; revision: string }
const sourceFileRevision = (stat: Awaited<ReturnType<typeof lstat>>) =>
  [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');

/** Resolve author paths without following a private/generated component or a symlink. */
async function visibleSourcePath(root: string, path: string, directory = false): Promise<string | undefined> {
  const parts = path.split('/');
  // Colon components can switch Windows drives or address an NTFS stream.
  if (!path || path.includes('\\') || parts.some(part => !part || part.includes(':') || part === '.' || part === '..'
    || generated.has(part) || ['.dsh-tailwind.css', '.dsh-tailwind-input.css'].includes(part)) || isPrivateSourcePath(path)) return;
  let absolute = root;
  for (const [index, part] of parts.entries()) {
    absolute = resolve(absolute, part);
    const stat = await lstat(absolute).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (!stat || stat.isSymbolicLink() || (index < parts.length - 1 || directory ? !stat.isDirectory() : !stat.isFile())) return;
  }
  return absolute;
}

/** One file identity, without reading its bytes. */
export async function sourceFileEntry(root: string, path: string): Promise<SourceFileEntry | undefined> {
  const absolute = await visibleSourcePath(root, path);
  if (!absolute) return;
  const stat = await lstat(absolute);
  return stat.isFile() ? { path, revision: sourceFileRevision(stat) } : undefined;
}

/** File names and filesystem identities only. Binary files remain discoverable like native glob. */
export async function sourceFileEntries(root: string, limit: number, signal?: AbortSignal, prefix = '', keep?: (path: string) => boolean): Promise<SourceFileEntry[]> {
  const files: SourceFileEntry[] = [];
  let visited = 0;
  async function visit(directory: string, prefix = ''): Promise<void> {
    for await (const entry of await opendir(directory)) {
      signal?.throwIfAborted();
      if (++visited > 4096) throw new Error('源码目录超过枚举预算，请缩小读取范围');
      const path = prefix + entry.name;
      if (entry.name.includes(':') || generated.has(entry.name) || isPrivateSourcePath(path) || ['.dsh-tailwind.css', '.dsh-tailwind-input.css'].includes(entry.name)) continue;
      if (entry.isDirectory()) await visit(resolve(directory, entry.name), path + '/');
      else if (entry.isFile()) {
        if (keep && !keep(path)) continue;
        if (files.length >= limit) throw new Error('源码目录超过枚举预算，请按具体文件读取');
        const file = await sourceFileEntry(root, path);
        if (file) files.push(file);
      }
    }
  }
  if (prefix) {
    const file = await sourceFileEntry(root, prefix);
    if (file) return !keep || keep(file.path) ? [file] : [];
    const directory = await visibleSourcePath(root, prefix, true);
    if (!directory) return [];
    await visit(directory, prefix + '/');
  } else await visit(root);
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

/** Read only the requested text file, keeping the same private/symlink and 1 MiB display boundary. */
export async function sourceTextFile(root: string, path: string): Promise<string | undefined> {
  const absolute = await visibleSourcePath(root, path);
  if (!absolute) throw new Error('源码文件不存在或不可读取');
  const canonicalRoot = await realpath(root);
  if (await realpath(absolute) !== resolve(canonicalRoot, path)) throw new Error('源码路径已变化，请重试');
  const file = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await file.stat();
    const oversized = before.size > 1024 * 1024;
    // A large binary asset must not stop text searches. Inspect only a bounded prefix.
    const bytes = Buffer.alloc(oversized ? 64 * 1024 : before.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const read = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!read.bytesRead) break;
      offset += read.bytesRead;
    }
    const after = await file.stat();
    const current = await sourceFileEntry(root, path);
    if (offset !== (oversized ? bytes.length : before.size) || sourceFileRevision(before) !== sourceFileRevision(after)
      || current?.revision !== sourceFileRevision(after) || await realpath(absolute) !== resolve(canonicalRoot, path))
      throw new Error('读取期间源码已变化，请重试');
    if (oversized) {
      if (bytes.includes(0)) return undefined;
      // A multibyte character crossing the prefix boundary is still valid text.
      try { new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: true }); } catch { return undefined; }
      throw new Error('源码正文超过读取预算，请在作者目录分段读取');
    }
    return sourceText(bytes.subarray(0, offset));
  } finally { await file.close(); }
}
