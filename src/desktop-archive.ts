import { HttpError } from './http/status-error';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';
import { crc32, inflateRaw } from 'node:zlib';
import { DESKTOP_ARCHIVE_MAX_BYTES, DESKTOP_ARCHIVE_MAX_EXPANDED_BYTES, DESKTOP_ARCHIVE_MAX_ENTRIES, DESKTOP_ARCHIVE_REQUEST_ID } from './desktop-archive-contract';

const inflate = promisify(inflateRaw);
const utf8 = new TextDecoder('utf-8', { fatal: true });
type Entry = { path: string; directory: boolean; start: number; size: number; expanded: number; checksum: number; compression: number; mode: number };
const invalid = (message: string): never => { throw new HttpError(400, `桌面 ZIP 无效：${message}`, 'invalid-desktop-archive'); };

function portablePath(path: string, directory: boolean) {
  const parts = (directory ? path.slice(0, -1) : path).split('/');
  if (!path || /[\\:<>"|?*\x00-\x1f\x7f]/.test(path) || parts.some(part => !part || part === '.' || part === '..'
    || /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) invalid('文件路径不安全');
  return parts.join('/');
}

/** Read the ZIP32 stored/deflated format emitted by desktopArchive. No ZIP64, links or encrypted entries. */
function entries(bytes: Buffer): Entry[] {
  if (bytes.length < 22 || bytes.length > DESKTOP_ARCHIVE_MAX_BYTES) invalid('文件为空、损坏或超过 512 MiB');
  let end = bytes.length - 22;
  const first = Math.max(0, end - 65535);
  while (end >= first && (bytes.readUInt32LE(end) !== 0x06054b50 || end + 22 + bytes.readUInt16LE(end + 20) !== bytes.length)) end--;
  if (end < first) invalid('找不到 ZIP 目录');
  const count = bytes.readUInt16LE(end + 10), start = bytes.readUInt32LE(end + 16), length = bytes.readUInt32LE(end + 12);
  if (bytes.readUInt16LE(end + 4) || bytes.readUInt16LE(end + 6) || count !== bytes.readUInt16LE(end + 8)
    || count === 65535 || count > DESKTOP_ARCHIVE_MAX_ENTRIES || start + length !== end) invalid('不支持分卷、ZIP64 或过多文件');
  const result: Entry[] = [], paths = new Map<string, boolean>(), ranges: { start: number; end: number }[] = [];
  const spelling = new Map<string, string>();
  let cursor = start, total = 0;
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > end || bytes.readUInt32LE(cursor) !== 0x02014b50) invalid('目录损坏');
    const flags = bytes.readUInt16LE(cursor + 8), compression = bytes.readUInt16LE(cursor + 10);
    const size = bytes.readUInt32LE(cursor + 20), expanded = bytes.readUInt32LE(cursor + 24);
    const nameLength = bytes.readUInt16LE(cursor + 28), extraLength = bytes.readUInt16LE(cursor + 30), commentLength = bytes.readUInt16LE(cursor + 32);
    const mode = bytes.readUInt32LE(cursor + 38) >>> 16, local = bytes.readUInt32LE(cursor + 42);
    const next = cursor + 46 + nameLength + extraLength + commentLength;
    if (next > end || bytes.readUInt16LE(cursor + 34) || size === 0xffffffff || expanded === 0xffffffff || local === 0xffffffff) invalid('目录损坏或不支持 ZIP64');
    if (flags & ~(0x800 | 8 | 6) || ![0, 8].includes(compression)) invalid('不支持加密或这种压缩方式');
    const rawName = bytes.subarray(cursor + 46, cursor + 46 + nameLength);
    let name: string;
    try { name = utf8.decode(rawName); } catch { return invalid('文件名不是 UTF-8'); }
    const directory = name.endsWith('/'), path = portablePath(name, directory), kind = mode & 0xf000;
    if (kind && kind !== (directory ? 0x4000 : 0x8000)) invalid('不支持符号链接或特殊文件');
    // Include implicit parents: Dir/a and dir/b also collide on common Mac/Windows filesystems.
    const parts = path.split('/');
    for (let depth = 1; depth <= parts.length; depth++) {
      const prefix = parts.slice(0, depth).join('/'), canonical = prefix.normalize('NFC').toLowerCase();
      const previous = spelling.get(canonical);
      if (previous !== undefined && previous !== prefix) invalid('文件路径重复或大小写冲突');
      spelling.set(canonical, prefix);
    }
    const key = path.normalize('NFC').toLowerCase();
    if (paths.has(key)) invalid('文件路径重复或大小写冲突');
    paths.set(key, directory);
    total += expanded;
    if (total > DESKTOP_ARCHIVE_MAX_EXPANDED_BYTES) invalid('解压内容超过 512 MiB');
    if (compression === 0 && size !== expanded || directory && expanded !== 0) invalid('文件大小不一致');
    if (local + 30 > start || bytes.readUInt32LE(local) !== 0x04034b50
      || bytes.readUInt16LE(local + 6) !== flags || bytes.readUInt16LE(local + 8) !== compression) invalid('文件头与目录不一致');
    const localNameLength = bytes.readUInt16LE(local + 26), localExtraLength = bytes.readUInt16LE(local + 28);
    const data = local + 30 + localNameLength + localExtraLength;
    if (data + size > start || !bytes.subarray(local + 30, local + 30 + localNameLength).equals(rawName)) invalid('文件位置或名称不一致');
    const checksum = bytes.readUInt32LE(cursor + 16);
    if (!(flags & 8) && (bytes.readUInt32LE(local + 14) !== checksum || bytes.readUInt32LE(local + 18) !== size || bytes.readUInt32LE(local + 22) !== expanded)) invalid('文件校验声明不一致');
    ranges.push({ start: local, end: data + size });
    result.push({ path, directory, start: data, size, expanded, checksum, compression, mode });
    cursor = next;
  }
  if (cursor !== end) invalid('目录长度不一致');
  ranges.sort((a, b) => a.start - b.start);
  if (ranges.some((range, index) => index > 0 && range.start < ranges[index - 1]!.end)) invalid('文件数据重叠');
  for (const key of paths.keys()) {
    const parts = key.split('/');
    for (let index = 1; index < parts.length; index++) if (paths.get(parts.slice(0, index).join('/')) === false) invalid('文件与目录冲突');
  }
  // Worka exports a root manifest. A single enclosing folder is also accepted.
  const rootManifest = result.some(entry => entry.path === 'desktop.json' && !entry.directory);
  if (!rootManifest) {
    const roots = new Set(result.map(entry => entry.path.split('/')[0]));
    const root = [...roots][0];
    if (roots.size !== 1 || !result.some(entry => entry.path === `${root}/desktop.json` && !entry.directory)) invalid('缺少 desktop.json');
    return result.filter(entry => entry.path !== root).map(entry => ({ ...entry, path: entry.path.slice(root!.length + 1) }));
  }
  return result;
}

/** All paths and size declarations are checked before creating an owned temporary directory. */
export async function extractDesktopArchive(archive: Uint8Array, destination: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const bytes = Buffer.from(archive.buffer, archive.byteOffset, archive.byteLength);
  const files = entries(bytes);
  let created = false;
  try {
    await mkdir(destination, { mode: 0o700 });
    created = true;
    for (const entry of files) {
      signal?.throwIfAborted();
      if (entry.directory) {
        await mkdir(resolve(destination, entry.path), { recursive: true, mode: 0o755 });
        continue;
      }
      const compressed = bytes.subarray(entry.start, entry.start + entry.size);
      // Cap the actual output, not just the attacker-controlled directory size.
      let content: Uint8Array;
      try { content = entry.compression === 0 ? compressed : await inflate(compressed, { maxOutputLength: Math.max(1, entry.expanded) }); }
      catch { signal?.throwIfAborted(); return invalid('压缩内容损坏或文件大小不一致'); }
      signal?.throwIfAborted();
      if (content.length !== entry.expanded || crc32(content) !== entry.checksum) invalid('文件内容校验失败');
      const target = resolve(destination, entry.path);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, content, { flag: 'wx', mode: entry.mode & 0o111 ? 0o755 : 0o644 });
    }
    signal?.throwIfAborted();
    return destination;
  } catch (error) {
    if (created) await rm(destination, { recursive: true, force: true });
    throw error;
  }
}

/** Request-scoped or bounded disk-staged archive input; jobs, progress, receipts and rollback remain in DesktopTemplates. */
export class DesktopArchiveInputs {
  private readonly inputs = new Map<string, { address: string; bytes: Uint8Array; users: number }>();
  private readonly staged = new Map<string, { address: string; directory: string; timer: ReturnType<typeof setTimeout> }>();
  private readonly staging = new Map<string, { address: string; promise: Promise<{ address: string }> }>();

  async with<T>(bytes: Uint8Array, requestId: string, operation: (address: string) => Promise<T>): Promise<T> {
    if (!DESKTOP_ARCHIVE_REQUEST_ID.test(requestId)) throw new HttpError(400, '无效导入请求 ID');
    if (bytes.byteLength < 22 || bytes.byteLength > DESKTOP_ARCHIVE_MAX_BYTES) invalid('文件为空、损坏或超过 512 MiB');
    const address = `zip:sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const current = this.inputs.get(requestId);
    const existingStage = this.staged.get(requestId) ?? this.staging.get(requestId);
    if ((current && current.address !== address) || (existingStage && existingStage.address !== address))
      throw new HttpError(409, '导入请求 ID 已用于其他来源');
    const input = current ?? { address, bytes, users: 0 };
    input.users++; this.inputs.set(requestId, input);
    try { return await operation(address); }
    finally { if (--input.users === 0) this.inputs.delete(requestId); }
  }

  read(requestId: string, address: string) {
    const input = this.inputs.get(requestId);
    if (!input || input.address !== address) throw new HttpError(409, 'ZIP 上传已结束，请重新选择文件');
    return input.bytes;
  }

  async stage(bytes: Uint8Array, requestId: string, stagingRoot: string, signal?: AbortSignal, ttlMs = 15 * 60_000): Promise<{ address: string }> {
    signal?.throwIfAborted();
    if (!DESKTOP_ARCHIVE_REQUEST_ID.test(requestId)) throw new HttpError(400, '无效导入请求 ID');
    if (bytes.byteLength < 22 || bytes.byteLength > DESKTOP_ARCHIVE_MAX_BYTES) invalid('文件为空、损坏或超过 512 MiB');
    const address = `zip:sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const inMemory = this.inputs.get(requestId);
    if (inMemory && inMemory.address !== address) throw new HttpError(409, '导入请求 ID 已用于其他来源');
    const inflight = this.staging.get(requestId);
    if (inflight) {
      if (inflight.address !== address) throw new HttpError(409, '导入请求 ID 已用于其他来源');
      return inflight.promise;
    }
    const existing = this.staged.get(requestId);
    if (existing) {
      if (existing.address !== address) throw new HttpError(409, '导入请求 ID 已用于其他来源');
      clearTimeout(existing.timer);
      existing.timer = setTimeout(() => { void this.discard(requestId); }, ttlMs);
      existing.timer.unref?.();
      return { address };
    }
    if (this.staged.size + this.staging.size >= 8)
      throw new HttpError(429, '请先完成或取消正在进行的 ZIP 导入');
    const directory = resolve(stagingRoot, requestId);
    const promise = (async () => {
      await mkdir(stagingRoot, { recursive: true, mode: 0o700 });
      await rm(directory, { recursive: true, force: true });
      await extractDesktopArchive(bytes, directory, signal);
      const timer = setTimeout(() => { void this.discard(requestId); }, ttlMs);
      timer.unref?.();
      this.staged.set(requestId, { address, directory, timer });
      return { address };
    })();
    this.staging.set(requestId, { address, promise });
    try { return await promise; }
    finally { this.staging.delete(requestId); }
  }

  async takeStaged(requestId: string, address: string, destination: string): Promise<string | undefined> {
    const inflight = this.staging.get(requestId);
    if (inflight) {
      if (inflight.address !== address) throw new HttpError(409, '导入请求 ID 已用于其他来源');
      await inflight.promise;
    }
    const entry = this.staged.get(requestId);
    if (!entry) return undefined;
    if (entry.address !== address) throw new HttpError(409, '导入请求 ID 已用于其他来源');
    clearTimeout(entry.timer);
    this.staged.delete(requestId);
    await mkdir(dirname(destination), { recursive: true });
    await rm(destination, { recursive: true, force: true });
    await rename(entry.directory, destination);
    return destination;
  }

  async discard(requestId: string) {
    const entry = this.staged.get(requestId);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.staged.delete(requestId);
    await rm(entry.directory, { recursive: true, force: true });
  }

  async close() {
    await Promise.allSettled([...this.staging.values()].map(item => item.promise));
    const entries = [...this.staged.keys()];
    await Promise.all(entries.map(id => this.discard(id)));
  }
}

/** Bounded disk-staged export ZIP registry so large archives stream over HTTP instead of JSON/base64 strings. */
export class DesktopExportArchives {
  private readonly staged = new Map<string, { filePath: string; name: string; size: number; timer: ReturnType<typeof setTimeout> }>();

  async stage(bytes: Uint8Array, name: string, stagingRoot: string, ttlMs = 30 * 60_000, maxEntries = 8): Promise<{ downloadId: string; size: number }> {
    if (bytes.byteLength < 22 || bytes.byteLength > DESKTOP_ARCHIVE_MAX_BYTES) invalid('文件为空、损坏或超过 512 MiB');
    await mkdir(stagingRoot, { recursive: true, mode: 0o700 });
    while (this.staged.size >= maxEntries) {
      const oldest = this.staged.keys().next().value;
      if (!oldest) break;
      await this.discard(oldest);
    }
    const downloadId = randomUUID();
    const filePath = resolve(stagingRoot, `${downloadId}.zip`);
    await writeFile(filePath, bytes, { mode: 0o600 });
    const timer = setTimeout(() => { void this.discard(downloadId); }, ttlMs);
    timer.unref?.();
    this.staged.set(downloadId, { filePath, name, size: bytes.byteLength, timer });
    return { downloadId, size: bytes.byteLength };
  }

  read(downloadId: string, ttlMs = 30 * 60_000): { path: string; name: string; size: number } {
    if (!DESKTOP_ARCHIVE_REQUEST_ID.test(downloadId)) throw new HttpError(400, '无效导出下载 ID');
    const entry = this.staged.get(downloadId);
    if (!entry) throw new HttpError(404, '导出预览已过期，请重新打开导出预览后再下载', 'export-archive-expired');
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => { void this.discard(downloadId); }, ttlMs);
    entry.timer.unref?.();
    return { path: entry.filePath, name: entry.name, size: entry.size };
  }

  async discard(downloadId: string) {
    const entry = this.staged.get(downloadId);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.staged.delete(downloadId);
    await rm(entry.filePath, { force: true });
  }

  async close() {
    const ids = [...this.staged.keys()];
    await Promise.all(ids.map(id => this.discard(id)));
  }
}
