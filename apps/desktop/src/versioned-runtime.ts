import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, readFile, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { newerVersion } from '../../../src/updates/sources';
import { cloneFile } from '../../../scripts/update-safety.mjs';

export interface RuntimeManifestFile {
  path: string;
  sha256?: string;
  size?: number;
  mode?: number;
  link?: string;
  asset?: string;
  zipOffset?: number;
  zipSize?: number;
  zipCompression?: number;
}

export interface RuntimeManifest {
  format: 1;
  version: string;
  edition: 'internal' | 'external';
  arch: 'arm64' | 'x64';
  tag: string;
  shellSha256: string;
  files: RuntimeManifestFile[];
}

export class RuntimeManifestIntegrityError extends Error {
  constructor() { super('Invalid signed runtime contents'); }
}

async function syncRuntimeDirectory(path: string): Promise<void> {
  try {
    const directory = await open(path, 'r');
    try { await directory.sync(); } finally { await directory.close(); }
  } catch (error) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EINVAL', 'ENOTSUP', 'EISDIR', 'EBADF'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}

async function writeRuntimeMarker(path: string, value: string): Promise<void> {
  const file = await open(path, 'wx', 0o600);
  try { await file.writeFile(value); await file.sync(); } finally { await file.close(); }
}

/** Do not let an earlier link, including an alias recognized only by the
 * filesystem, turn mkdir into a write outside this fresh staging directory. */
async function prepareRuntimeSymlinkParents(root: string, path: string): Promise<void> {
  let parent = root;
  for (const part of path.split('/').slice(0, -1)) {
    parent = join(parent, part);
    try { await mkdir(parent); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const info = await lstat(parent);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new RuntimeManifestIntegrityError();
  }
}

/** Resolve the created links using the filesystem's actual alias rules. Expand
 * each link before interpreting a following `..`; realpath alone cannot check
 * a deliberately broken link that could escape once its target is created. */
async function verifyStagedRuntimeSymlinks(root: string, entries: RuntimeManifestFile[]): Promise<void> {
  for (const entry of entries) {
    const path = join(root, entry.path), info = await lstat(path);
    if (!info.isSymbolicLink() || await readlink(path) !== entry.link) throw new RuntimeManifestIntegrityError();
    const queue = [...entry.path.split('/').slice(0, -1), ...entry.link!.split('/')];
    const resolved: string[] = []; let followed = 0;
    while (queue.length) {
      const part = queue.shift()!;
      if (!part || part === '.') continue;
      if (part === '..') { if (!resolved.length) throw new RuntimeManifestIntegrityError(); resolved.pop(); continue; }
      resolved.push(part);
      const current = join(root, ...resolved);
      const state = await lstat(current).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      });
      if (state?.isSymbolicLink()) {
        if (++followed > 64) throw new RuntimeManifestIntegrityError();
        const target = await readlink(current);
        if (!target || isAbsolute(target) || target.includes('\\') || /[\x00-\x1f\x7f]/.test(target)) throw new RuntimeManifestIntegrityError();
        resolved.pop(); queue.unshift(...target.split('/'));
      } else if (state && !state.isDirectory() && queue.length) throw new RuntimeManifestIntegrityError();
    }
  }
}

/** Flush newly created directory entries from leaves to root before publishing
 * the runtime name. File contents are already synced by their writers. */
async function syncStagedRuntimeDirectories(root: string, files: RuntimeManifestFile[]): Promise<void> {
  const directories = new Set<string>(['']);
  for (const entry of files) {
    const parts = entry.path.split('/');
    while (parts.length > 1) { parts.pop(); directories.add(parts.join('/')); }
  }
  const ordered = [...directories].sort((a, b) => a.split('/').length - b.split('/').length);
  for (const directory of ordered) {
    const info = await lstat(join(root, directory));
    if (!info.isDirectory() || info.isSymbolicLink()) throw new RuntimeManifestIntegrityError();
  }
  for (const directory of ordered.reverse()) await syncRuntimeDirectory(join(root, directory));
}

/** A manifest is a tree of leaves. In particular, no later entry may traverse
 * an earlier symlink, including case/normalization aliases on default APFS. */
export function assertRuntimeManifestPaths(files: RuntimeManifestFile[]): void {
  const identity = (path: string) => path.normalize('NFD').toLowerCase();
  const entries = new Map<string, RuntimeManifestFile>();
  for (const entry of files) {
    let path: string;
    try { path = normalizeRuntimeRelativePath(entry.path); } catch { throw new RuntimeManifestIntegrityError(); }
    const key = identity(path);
    if (entries.has(key) || /[\x00-\x1f\x7f]/.test(path)) throw new RuntimeManifestIntegrityError();
    if (entry.link !== undefined && (typeof entry.link !== 'string' || !entry.link || isAbsolute(entry.link)
      || entry.link.includes('\\') || /[\x00-\x1f\x7f]/.test(entry.link))) throw new RuntimeManifestIntegrityError();
    entries.set(key, entry);
  }
  for (const [path, entry] of entries) {
    const parents = path.split('/');
    while (parents.length > 1) { parents.pop(); if (entries.has(parents.join('/'))) throw new RuntimeManifestIntegrityError(); }
    if (entry.link === undefined) continue;
    // Process `..` after expanding a preceding link: lexical normalization of
    // `alias/..` is unsafe when alias itself points at the runtime root.
    const queue = [...entry.path.split('/').slice(0, -1), ...entry.link.split('/')];
    const resolved: string[] = []; let followed = 0;
    while (queue.length) {
      const part = queue.shift()!;
      if (!part || part === '.') continue;
      if (part === '..') { if (!resolved.length) throw new RuntimeManifestIntegrityError(); resolved.pop(); continue; }
      resolved.push(part);
      const referenced = entries.get(identity(resolved.join('/')));
      if (referenced?.link !== undefined) {
        if (++followed > 64) throw new RuntimeManifestIntegrityError();
        resolved.pop(); queue.unshift(...referenced.link.split('/'));
      } else if (referenced && queue.length) throw new RuntimeManifestIntegrityError();
    }
  }
}

/** A source can change after diffing. Authenticate the cloned bytes, not only
 * the source read that selected this optimization. This precedes downloads. */
export async function cloneVerifiedRuntimeFile(source: string, target: string, entry: RuntimeManifestFile): Promise<void> {
  await cloneFile(source, target);
  const info = await lstat(target);
  if (!info.isFile() || info.isSymbolicLink() || info.size !== entry.size) throw new RuntimeManifestIntegrityError();
  const hash = createHash('sha256'); let size = 0;
  for await (const chunk of createReadStream(target)) { hash.update(chunk); size += chunk.length; }
  if (size !== entry.size || hash.digest('hex') !== entry.sha256) throw new RuntimeManifestIntegrityError();
  await chmod(target, entry.mode ?? 0o644);
  const file = await open(target, 'r+'); try { await file.sync(); } finally { await file.close(); }
}

function inside(target: string, root: string): boolean {
  const rel = relative(root, target);
  return rel !== '' && !rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel);
}

function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function normalizeRuntimeRelativePath(entryPath: string): string {
  if (typeof entryPath !== 'string' || !entryPath || /[\x00-\x1f\x7f]/.test(entryPath) || entryPath.includes('\\') || entryPath.startsWith('/')) {
    throw new Error(`Invalid runtime file path: ${entryPath}`);
  }
  const identity = entryPath.normalize('NFD').toLowerCase();
  if (['.worka-shell-sha256', '.staging-lock.json', 'bin/.electron-path'].some(reserved => identity === reserved || identity.startsWith(reserved + '/'))) {
    throw new Error(`Invalid runtime file path: ${entryPath}`);
  }
  const normalized = posix.normalize(entryPath);
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized !== entryPath) {
    throw new Error(`Invalid runtime file path: ${entryPath}`);
  }
  return normalized;
}

export { computeElectronShellSha256 } from '../../../scripts/release/shell-hash.mjs';
import { computeElectronShellSha256 } from '../../../scripts/release/shell-hash.mjs';

// The signed shell cannot change while this process holds the update lifecycle lock.
// Share the asynchronous computation across startup, recovery, and update checks.
const shellHashes = new Map<string, Promise<string>>();
export function memoizedElectronShellSha256(appPath: string): Promise<string> {
  const path = resolve(appPath);
  let hash = shellHashes.get(path);
  if (!hash) { hash = computeElectronShellSha256(path); shellHashes.set(path, hash); }
  return hash;
}

/** Index byte offsets of `Worka.app/Contents/Resources/runtime/*` entries inside a macOS update ZIP. */
export async function indexRuntimeZipEntries(archivePath: string): Promise<Map<string, { zipOffset: number; zipSize: number; zipCompression: number }>> {
  const result = new Map<string, { zipOffset: number; zipSize: number; zipCompression: number }>();
  const fh = await open(archivePath, 'r');
  try {
    const info = await fh.stat();
    if (!info.isFile() || info.size < 22) return result;
    const tailLen = Math.min(info.size, 65557);
    const tail = Buffer.allocUnsafe(tailLen);
    await fh.read(tail, 0, tailLen, info.size - tailLen);
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) return result;
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOffset = tail.readUInt32LE(eocd + 16);
    if (cdOffset === 0xffffffff || cdSize === 0xffffffff || cdOffset + cdSize > info.size) return result;
    const cd = Buffer.allocUnsafe(cdSize);
    await fh.read(cd, 0, cdSize, cdOffset);
    const prefix = 'Worka.app/Contents/Resources/runtime/';
    const localHdr = Buffer.allocUnsafe(30);
    let pos = 0;
    while (pos + 46 <= cd.byteLength) {
      if (cd.readUInt32LE(pos) !== 0x02014b50) break;
      const compression = cd.readUInt16LE(pos + 10);
      const compressedSize = cd.readUInt32LE(pos + 20);
      const nameLen = cd.readUInt16LE(pos + 28);
      const extraLen = cd.readUInt16LE(pos + 30);
      const commentLen = cd.readUInt16LE(pos + 32);
      const localHeaderOffset = cd.readUInt32LE(pos + 42);
      const name = cd.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
      pos += 46 + nameLen + extraLen + commentLen;
      if (!name.startsWith(prefix) || name.endsWith('/')) continue;
      if (compression !== 0 && compression !== 8) continue;
      if (localHeaderOffset === 0xffffffff || compressedSize === 0xffffffff) continue;
      await fh.read(localHdr, 0, 30, localHeaderOffset);
      if (localHdr.readUInt32LE(0) !== 0x04034b50) continue;
      const localNameLen = localHdr.readUInt16LE(26);
      const localExtraLen = localHdr.readUInt16LE(28);
      const zipOffset = localHeaderOffset + 30 + localNameLen + localExtraLen;
      result.set(name.slice(prefix.length), { zipOffset, zipSize: compressedSize, zipCompression: compression });
    }
    return result;
  } finally {
    await fh.close();
  }
}

/** Build a complete manifest of every file and symlink in a runtime directory. */
export async function buildRuntimeFileManifest(
  runtimeRoot: string,
  options: { appPath?: string; archive?: string; shellSha256?: string; version?: string; edition?: 'internal' | 'external'; arch?: 'arm64' | 'x64' } = {},
): Promise<RuntimeManifest> {
  const release = JSON.parse(await readFile(resolve(runtimeRoot, 'release.json'), 'utf8'));
  const version = options.version ?? release.version;
  const edition = options.edition ?? release.edition;
  const arch = options.arch ?? release.arch ?? 'arm64';
  const shellSha256 = options.shellSha256 ?? (options.appPath ? await computeElectronShellSha256(options.appPath) : '');
  if (!/^\d+\.\d+\.\d+$/.test(version) || !['internal', 'external'].includes(edition) || !['arm64', 'x64'].includes(arch) || !/^[a-f0-9]{64}$/.test(shellSha256)) {
    throw new Error('Invalid runtime manifest identity');
  }
  const zipIndex = options.archive ? await indexRuntimeZipEntries(options.archive) : new Map();
  const files: RuntimeManifestFile[] = [];
  const walk = async (dir: string, relDir = ''): Promise<void> => {
    const entries = (await readdir(dir)).sort();
    for (const name of entries) {
      if (relDir === 'bin' && name === '.electron-path') continue;
      const rel = relDir ? `${relDir}/${name}` : name;
      const full = join(dir, name);
      const info = await lstat(full);
      if (info.isSymbolicLink()) {
        const target = await readlink(full);
        const resolved = resolve(dirname(full), target);
        if (resolved !== runtimeRoot && !inside(resolved, runtimeRoot)) {
          throw new Error(`Runtime symlink escapes runtime root: ${rel} -> ${target}`);
        }
        files.push({ path: rel, link: target });
      } else if (info.isDirectory()) {
        await walk(full, rel);
      } else if (info.isFile()) {
        const bytes = await readFile(full);
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const executable = (info.mode & 0o111) !== 0;
        const zipEntry = zipIndex.get(rel);
        files.push({
          path: rel,
          sha256,
          size: bytes.byteLength,
          ...(executable ? { mode: 0o755 } : {}),
          ...(zipEntry ? zipEntry : {}),
        });
      }
    }
  };
  await walk(runtimeRoot);
  return { format: 1, version, edition, arch, tag: `v${version}`, shellSha256, files };
}

/** Record the Electron binary path in userData (`<root>/runtimes/.electron-path` and versioned runtime `bin/.electron-path`) without touching the signed App bundle. */
export async function recordElectronExecutablePath(root: string, electronPath: string, activeRuntime?: string): Promise<void> {
  if (!electronPath || !isAbsolute(electronPath)) return;
  const runtimesDir = resolve(root, 'runtimes');
  await mkdir(runtimesDir, { recursive: true, mode: 0o700 });
  const rootMarker = resolve(runtimesDir, '.electron-path');
  const tmpMarker = `${rootMarker}.tmp-${randomUUID()}`;
  await writeRuntimeMarker(tmpMarker, electronPath + '\n');
  await rename(tmpMarker, rootMarker);
  await syncRuntimeDirectory(runtimesDir);
  if (activeRuntime && inside(activeRuntime, runtimesDir)) {
    const binMarker = resolve(activeRuntime, 'bin/.electron-path');
    const tmpBin = `${binMarker}.tmp-${randomUUID()}`;
    try {
      await writeRuntimeMarker(tmpBin, electronPath + '\n');
      await rename(tmpBin, binMarker);
      await syncRuntimeDirectory(dirname(binMarker));
    } catch {
      await rm(tmpBin, { force: true }).catch(() => {});
    }
  }
}

/** Resolve the active runtime directory (either `<root>/runtimes/current` or the App's bundled runtime). */
export async function resolveActiveRuntime(root: string, bundledRuntime: string): Promise<{ runtime: string; version: string; edition?: 'internal' | 'external'; shellSha256?: string }> {
  let bundledRelease: any = {};
  try {
    bundledRelease = JSON.parse(readFileSync(resolve(bundledRuntime, 'release.json'), 'utf8'));
  } catch {}
  const bundledVersion = typeof bundledRelease.version === 'string' ? bundledRelease.version : '0.0.0';
  const currentLink = resolve(root, 'runtimes/current');
  try {
    if (existsSync(currentLink) && lstatSync(currentLink).isSymbolicLink()) {
      const targetName = readlinkSync(currentLink);
      if (/^\d+\.\d+\.\d+$/.test(targetName)) {
        const candidateRuntime = resolve(root, 'runtimes', targetName);
        const candidateRelease = JSON.parse(readFileSync(resolve(candidateRuntime, 'release.json'), 'utf8'));
        const sameEdition = !bundledRelease.edition || candidateRelease.edition === bundledRelease.edition;
        const marker = readFileSync(resolve(candidateRuntime, '.worka-shell-sha256'), 'utf8').trim();
        const appPath = resolve(bundledRuntime, '../../..');
        const sameShell = appPath.endsWith('.app') && /^[a-f0-9]{64}$/.test(marker) && marker === await memoizedElectronShellSha256(appPath);
        const notOlder = candidateRelease.version === bundledVersion || newerVersion(candidateRelease.version, bundledVersion);
        if (candidateRelease.version === targetName && sameEdition && sameShell && notOlder) {
          return {
            runtime: candidateRuntime,
            version: candidateRelease.version,
            edition: candidateRelease.edition,
            shellSha256: marker,
          };
        }
      }
    }
  } catch {}
  return {
    runtime: bundledRuntime,
    version: bundledVersion,
    edition: bundledRelease.edition,
  };
}

/** Compute which files in `manifest` differ from `currentRuntime`. */
export async function diffRuntimeManifest(
  currentRuntime: string,
  manifest: RuntimeManifest,
): Promise<{ unchanged: RuntimeManifestFile[]; changed: RuntimeManifestFile[]; symlinks: RuntimeManifestFile[]; downloadBytes: number }> {
  assertRuntimeManifestPaths(manifest.files);
  const unchanged: RuntimeManifestFile[] = [];
  const changed: RuntimeManifestFile[] = [];
  const symlinks: RuntimeManifestFile[] = [];
  let downloadBytes = 0;
  const seen = new Set<string>();
  for (const entry of manifest.files) {
    const rel = normalizeRuntimeRelativePath(entry.path);
    if (seen.has(rel)) throw new Error(`Duplicate runtime manifest path: ${rel}`);
    seen.add(rel);
    if (entry.link !== undefined) {
      if (typeof entry.link !== 'string' || !entry.link || entry.sha256 !== undefined || entry.size !== undefined) {
        throw new Error(`Invalid symlink entry in runtime manifest: ${rel}`);
      }
      symlinks.push(entry);
      continue;
    }
    if (typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256) || !Number.isSafeInteger(entry.size) || entry.size! < 0) {
      throw new Error(`Invalid regular file entry in runtime manifest: ${rel}`);
    }
    const existingPath = resolve(currentRuntime, rel);
    let same = false;
    try {
      const info = await lstat(existingPath);
      if (info.isFile() && !info.isSymbolicLink() && info.size === entry.size) {
        const hash = createHash('sha256');
        for await (const chunk of createReadStream(existingPath)) hash.update(chunk);
        const digest = hash.digest('hex');
        same = digest === entry.sha256;
      }
    } catch {}
    if (same) {
      unchanged.push(entry);
    } else {
      changed.push(entry);
      downloadBytes += entry.zipSize ?? entry.size!;
    }
  }
  return { unchanged, changed, symlinks, downloadBytes };
}

/** Stage a new versioned runtime in `<root>/runtimes/<version>` using APFS clones for unchanged files and verified downloads for changed files. */
export async function stageDifferentialRuntime(options: {
  root: string;
  currentRuntime: string;
  manifest: RuntimeManifest;
  fetchChangedFiles: (entries: RuntimeManifestFile[], staging: string, onProgress: (bytes: number) => void) => Promise<void>;
  onProgress?: (transferred: number, total: number) => void;
  electronPath?: string;
}): Promise<{ runtimePath: string; clonedFiles: number; downloadedFiles: number; downloadedBytes: number }> {
  const { root, currentRuntime, manifest, fetchChangedFiles, onProgress, electronPath } = options;
  const { unchanged, changed, symlinks, downloadBytes } = await diffRuntimeManifest(currentRuntime, manifest);
  const runtimesDir = resolve(root, 'runtimes');
  await mkdir(runtimesDir, { recursive: true, mode: 0o700 });
  await syncRuntimeDirectory(dirname(runtimesDir));
  const staging = resolve(runtimesDir, `.staging-${manifest.version}-${randomUUID()}`);
  const lockFile = resolve(staging, '.staging-lock.json');
  const target = resolve(runtimesDir, manifest.version);
  await mkdir(staging, { recursive: true, mode: 0o755 });
  await writeFile(lockFile, JSON.stringify({ pid: process.pid, version: manifest.version, createdAt: Date.now() }), { mode: 0o600 });
  try {
    // 1. Clone all unchanged regular files via APFS clonefile (`cp -c` / COPYFILE_FICLONE).
    for (const entry of unchanged) {
      const src = resolve(currentRuntime, entry.path);
      const dst = resolve(staging, entry.path);
      if (!inside(dst, staging)) throw new Error(`Unsafe runtime target path: ${entry.path}`);
      await mkdir(dirname(dst), { recursive: true });
      await cloneVerifiedRuntimeFile(src, dst, entry);
    }
    // 2. Download and verify only changed regular files.
    let transferred = 0;
    onProgress?.(0, downloadBytes);
    await fetchChangedFiles(changed, staging, bytes => {
      transferred += bytes;
      onProgress?.(transferred, downloadBytes);
    });
    // 3. Recreate all relative symlinks and verify none escape the staging runtime.
    for (const entry of symlinks) {
      const dst = resolve(staging, entry.path);
      if (!inside(dst, staging)) throw new Error(`Unsafe runtime symlink path: ${entry.path}`);
      const resolvedTarget = resolve(dirname(dst), entry.link!);
      if (resolvedTarget !== staging && !inside(resolvedTarget, staging)) {
        throw new RuntimeManifestIntegrityError();
      }
      await prepareRuntimeSymlinkParents(staging, entry.path);
      try { await symlink(entry.link!, dst); }
      catch (error) {
        if (['EEXIST', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw new RuntimeManifestIntegrityError();
        throw error;
      }
    }
    await verifyStagedRuntimeSymlinks(staging, symlinks);
    // 4. Verify staged release.json identity.
    let stagedRelease: any;
    try { stagedRelease = JSON.parse(await readFile(resolve(staging, 'release.json'), 'utf8')); }
    catch { throw new RuntimeManifestIntegrityError(); }
    if (stagedRelease.version !== manifest.version || stagedRelease.edition !== manifest.edition) {
      throw new RuntimeManifestIntegrityError();
    }
    await writeRuntimeMarker(resolve(staging, '.worka-shell-sha256'), manifest.shellSha256 + '\n');
    await rm(lockFile, { force: true });
    await syncStagedRuntimeDirectories(staging, manifest.files);
    await rm(target, { recursive: true, force: true });
    await rename(staging, target);
    await syncRuntimeDirectory(runtimesDir);
    const recordedElectron = electronPath
      || await readFile(resolve(runtimesDir, '.electron-path'), 'utf8').then(s => s.trim(), () => '')
      || (process.versions.electron ? process.execPath : '');
    if (recordedElectron) await recordElectronExecutablePath(root, recordedElectron, target);
    return {
      runtimePath: target,
      clonedFiles: unchanged.length,
      downloadedFiles: changed.length,
      downloadedBytes: downloadBytes,
    };
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

async function atomicSymlink(targetValue: string, linkPath: string): Promise<void> {
  const temp = `${linkPath}.tmp-${randomUUID()}`;
  await rm(temp, { force: true });
  await symlink(targetValue, temp);
  await rename(temp, linkPath);
  await syncRuntimeDirectory(dirname(linkPath));
}

/** Atomically switch the runtime pointer. Cleanup belongs after the startup commit. */
export async function activateVersionedRuntime(root: string, version: string, previousVersion: string | null): Promise<void> {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Invalid runtime version: ${version}`);
  const runtimesDir = resolve(root, 'runtimes');
  const nextDir = resolve(runtimesDir, version);
  const info = await lstat(nextDir).catch(() => undefined);
  if (!info?.isDirectory() || info.isSymbolicLink()) throw new Error(`Missing staged runtime version: ${version}`);
  const currentLink = resolve(runtimesDir, 'current');
  const previousLink = resolve(runtimesDir, 'previous');
  if (previousVersion === null) {
    // The prior runtime came from the signed App, even if a stale directory
    // happens to have the same version number.
    await rm(previousLink, { force: true });
    await syncRuntimeDirectory(runtimesDir);
  } else {
    if (!/^\d+\.\d+\.\d+$/.test(previousVersion) || previousVersion === version) throw new Error('Invalid previous runtime version');
    const priorInfo = await lstat(resolve(runtimesDir, previousVersion)).catch(() => undefined);
    if (!priorInfo?.isDirectory() || priorInfo.isSymbolicLink()) throw new Error(`Missing previous runtime version: ${previousVersion}`);
    await atomicSymlink(previousVersion, previousLink);
  }
  const recordedElectron = await readFile(resolve(runtimesDir, '.electron-path'), 'utf8').then(s => s.trim(), () => '')
    || (process.versions.electron ? process.execPath : '');
  if (recordedElectron) await recordElectronExecutablePath(root, recordedElectron, nextDir);
  await atomicSymlink(version, currentLink);
}

/** Atomically roll back `<root>/runtimes/current` from `failedVersion` to `previous` (or bundled runtime) and remove `failedVersion`. */
export async function rollbackVersionedRuntime(root: string, failedVersion: string): Promise<string | undefined> {
  const runtimesDir = resolve(root, 'runtimes');
  const runtimeInfo = await lstat(runtimesDir).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  });
  // A full-App installation need never have created a versioned runtime. Do
  // not treat that no-op as a failed directory flush after a pointer change.
  if (!runtimeInfo) return undefined;
  if (!runtimeInfo.isDirectory() || runtimeInfo.isSymbolicLink()) throw new RuntimeManifestIntegrityError();
  const currentLink = resolve(runtimesDir, 'current');
  const previousLink = resolve(runtimesDir, 'previous');
  const currentTarget = await readlink(currentLink).catch(() => undefined);
  const previousTarget = await readlink(previousLink).catch(() => undefined);
  let restoredVersion: string | undefined;
  if (currentTarget === failedVersion) {
    if (previousTarget && previousTarget !== failedVersion && /^\d+\.\d+\.\d+$/.test(previousTarget)) {
      const prevDir = resolve(runtimesDir, previousTarget);
      const prevInfo = await lstat(prevDir).catch(() => undefined);
      if (prevInfo?.isDirectory() && !prevInfo.isSymbolicLink()) {
        await atomicSymlink(previousTarget, currentLink);
        await rm(previousLink, { force: true });
        restoredVersion = previousTarget;
      } else {
        await rm(currentLink, { force: true });
      }
    } else {
      await rm(currentLink, { force: true });
    }
  }
  if (/^\d+\.\d+\.\d+$/.test(failedVersion)) {
    await rm(resolve(runtimesDir, failedVersion), { recursive: true, force: true });
  }
  await syncRuntimeDirectory(runtimesDir);
  await pruneVersionedRuntimes(root);
  return restoredVersion;
}

/** Keep `current`, `previous`, any pending/staged version in `app-update.json` or `worka-maintenance.json`, and active `.staging-*` directories. */
export async function pruneVersionedRuntimes(root: string, extraKeep: Iterable<string> = []): Promise<string[]> {
  const runtimesDir = resolve(root, 'runtimes');
  const entries = await readdir(runtimesDir).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  });
  if (!entries.length) return [];
  const currentTarget = await readlink(resolve(runtimesDir, 'current')).catch(() => undefined);
  const previousTarget = await readlink(resolve(runtimesDir, 'previous')).catch(() => undefined);
  const keep = new Set<string>(['current', 'previous', '.electron-path', ...extraKeep]);
  if (currentTarget) keep.add(currentTarget);
  if (previousTarget) keep.add(previousTarget);
  for (const stateFile of ['app-update.json', 'worka-maintenance.json']) {
    try {
      const data = JSON.parse(await readFile(resolve(root, stateFile), 'utf8'));
      for (const candidateVersion of [data?.intent?.version, data?.offer?.target, data?.plan?.version]) {
        if (typeof candidateVersion === 'string' && /^\d+\.\d+\.\d+$/.test(candidateVersion)) {
          keep.add(candidateVersion);
        }
      }
    } catch {}
  }
  const removed: string[] = [];
  for (const name of entries) {
    if (keep.has(name) || name.startsWith('.electron-path.tmp-')) continue;
    if (name.startsWith('.staging-')) {
      try {
        const lock = JSON.parse(await readFile(resolve(runtimesDir, name, '.staging-lock.json'), 'utf8'));
        if (processAlive(lock?.pid)) continue;
      } catch {}
    }
    await rm(resolve(runtimesDir, name), { recursive: true, force: true });
    removed.push(name);
  }
  if (removed.length) await syncRuntimeDirectory(runtimesDir);
  return removed;
}
