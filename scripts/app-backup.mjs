import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, rename, rm, rmdir } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';

export const APP_BACKUP_FORMAT = 2;
export const BUILD_SEAL = '.build/backup-seal.json';
export const BUILD_METADATA = '.build/author-candidate.json';
const caches = new Set(['node_modules', 'package-cache', '.cache']);
const disposable = new Set(['session-refs.sqlite', 'session-refs.sqlite-wal', 'session-refs.sqlite-shm', 'session-refs.sqlite-journal']);
const portable = path => path.split(sep).join('/');
const contained = path => typeof path === 'string' && path.length > 0 && !path.includes('\\') && !path.includes(':')
  && path.split('/').every(part => part && part !== '.' && part !== '..' && !part.includes('\0'));
const buildPath = path => contained(path) && /^builds\/[^/]+\/[^/]+$/.test(path);

/** One root-relative policy serves sizing, copying, and restore deletion. */
export function appBackupPath(path, references = []) {
  path = portable(path);
  const parts = path.split('/');
  // Mutable author drafts under updates/authors are copied separately; never
  // traverse the enclosing transaction/backup tree into its own snapshot.
  if (parts[0] === 'updates' && parts[1] !== 'authors' || parts.some(part => caches.has(part))
    || path === 'deps/.download-cache' || path.startsWith('deps/.download-cache/')) return 'preserve';
  if (parts.length === 1 && disposable.has(path)) return 'discard';
  const reference = references.find(item => path.startsWith(item.path + '/'));
  if (reference) {
    const child = path.slice(reference.path.length + 1);
    // Only this receipt can change after a build is sealed. Its absence is also
    // snapshotted, so a candidate-created receipt is removed during rollback.
    if (child !== '.build' && child !== BUILD_METADATA) return 'preserve';
  }
  return 'copy';
}

export async function durableJson(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  let file;
  try {
    file = await open(temporary, 'wx', 0o600);
    await file.writeFile(JSON.stringify(value)); await file.sync(); await file.close(); file = undefined;
    await rename(temporary, path);
    if (process.platform !== 'win32') {
      const parent = await open(dirname(path), 'r');
      try { await parent.sync(); } finally { await parent.close(); }
    }
  } finally { await file?.close(); await rm(temporary, { force: true }); }
}

async function optionalJson(path) {
  const info = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (!info) return;
  if (!info.isFile() || info.isSymbolicLink() || info.size > 8 * 1024 * 1024) throw Error('Invalid App backup metadata');
  return JSON.parse(await readFile(path, 'utf8'));
}

/** A completed build has no mutable executable/source bytes. Only its author
 * candidate receipt is mutable; it is copied with every App snapshot. */
async function buildContents(directory) {
  const root = await lstat(directory);
  if (!root.isDirectory() || root.isSymbolicLink()) throw Error('Build is not an ordinary directory');
  const hash = createHash('sha256'); let files = 0, bytes = 0;
  const visit = async (path, prefix = '') => {
    for (const entry of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : 1)) {
      const name = prefix + entry.name;
      if (name === BUILD_SEAL || name === BUILD_METADATA) continue;
      const absolute = resolve(path, entry.name);
      if (entry.isDirectory()) { hash.update(JSON.stringify([name, 'directory'])); await visit(absolute, name + '/'); }
      else if (entry.isFile()) {
        const file = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const before = await file.stat(); let size = 0;
          hash.update(JSON.stringify([name, before.size]));
          for await (const chunk of file.createReadStream({ autoClose: false })) { hash.update(chunk); size += chunk.length; }
          const after = await file.stat();
          if (size !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs)
            throw Error('Build changed while sealing');
          files++; bytes += size;
        } finally { await file.close(); }
      } else throw Error('A linked or special build cannot be retained by reference');
    }
  };
  await visit(directory);
  return { sha256: hash.digest('hex'), files, bytes };
}

export async function readBuildSeal(directory) {
  const seal = await optionalJson(resolve(directory, BUILD_SEAL));
  if (seal === undefined) return;
  if (seal?.format !== 1 || !/^[a-f0-9]{64}$/.test(seal.sha256) || !Number.isSafeInteger(seal.files) || seal.files < 0
    || !Number.isSafeInteger(seal.bytes) || seal.bytes < 0) throw Error('Invalid build seal');
  return seal;
}

/** Called only after unique-version build output, author snapshot and dependency
 * cleanup have finished. Existing builds are never retroactively declared sealed. */
export async function sealNoteBuild(directory) {
  if (await readBuildSeal(directory)) throw Error('A sealed build version cannot be resealed');
  await mkdir(resolve(directory, '.build'), { recursive: true });
  await durableJson(resolve(directory, BUILD_SEAL), { format: 1, ...await buildContents(directory) });
}

async function verifiedBuild(directory, seal) {
  const actual = await buildContents(directory);
  if (actual.sha256 !== seal.sha256 || actual.files !== seal.files || actual.bytes !== seal.bytes) throw Error('Referenced build content has changed');
}

const children = path => readdir(path, { withFileTypes: true }).catch(error => { if (error.code !== 'ENOENT') throw error; return []; });

/** Both updater endpoints must advertise format 2 before any build copy is
 * omitted. A missing/invalid seal always falls back to the complete copy. */
export async function collectBuildReferences(dataRoot, targetBackupFormat) {
  if (targetBackupFormat !== APP_BACKUP_FORMAT) return [];
  const references = [], root = resolve(dataRoot, 'builds');
  const info = await lstat(root).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (!info?.isDirectory() || info.isSymbolicLink()) return references;
  for (const note of await children(root)) {
    if (!note.isDirectory() || note.isSymbolicLink()) continue;
    for (const build of await children(resolve(root, note.name))) {
      if (!build.isDirectory() || build.isSymbolicLink()) continue;
      const path = `builds/${note.name}/${build.name}`;
      if (!buildPath(path)) continue;
      try {
        const directory = resolve(dataRoot, path), seal = await readBuildSeal(directory);
        if (!seal) continue;
        await verifiedBuild(directory, seal);
        references.push({ path, sha256: seal.sha256, files: seal.files, bytes: seal.bytes });
      } catch { /* Unsealed, edited, or unreadable builds remain copied. */ }
    }
  }
  return references;
}

export async function readAppBackupManifest(backup) {
  const manifest = await optionalJson(resolve(backup, 'backup.json'));
  // Backups from older Apps contain data/profile directly without a manifest.
  if (manifest === undefined) return;
  if (manifest?.format !== APP_BACKUP_FORMAT || typeof manifest.complete !== 'boolean' || manifest.authors !== undefined && typeof manifest.authors !== 'boolean'
    || !Array.isArray(manifest.copied) || !manifest.copied.every(contained)
    || !Array.isArray(manifest.references) || manifest.references.some(item => !buildPath(item?.path)
      || !/^[a-f0-9]{64}$/.test(item.sha256) || !Number.isSafeInteger(item.files) || item.files < 0 || !Number.isSafeInteger(item.bytes) || item.bytes < 0)
    || new Set(manifest.references.map(item => item.path)).size !== manifest.references.length) throw Error('Invalid App backup manifest');
  return manifest;
}

/** Verify all retained bytes before profile, database or author source restore. */
export async function verifyBuildReferences(dataRoot, references) {
  for (const reference of references) {
    if (!buildPath(reference.path)) throw Error('Invalid App backup reference');
    let path = resolve(dataRoot);
    for (const part of reference.path.split('/')) {
      path = resolve(path, part);
      const info = await lstat(path);
      if (!info.isDirectory() || info.isSymbolicLink()) throw Error('Referenced build directory is unavailable');
    }
    const seal = await readBuildSeal(path);
    if (!seal || seal.sha256 !== reference.sha256 || seal.files !== reference.files || seal.bytes !== reference.bytes)
      throw Error('Referenced build seal has changed');
    await verifiedBuild(path, seal);
  }
}

/** Backup manifests are the durable retention index. Removing an expired round
 * releases its pins without a second index that could get out of sync. */
export async function pinnedBuilds(dataRoot) {
  const pins = new Set(), root = resolve(dataRoot, 'updates');
  const info = await lstat(root).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (!info) return pins;
  if (!info.isDirectory() || info.isSymbolicLink()) throw Error('Invalid App backup root');
  for (const round of await children(root)) {
    if (!round.isDirectory() || round.isSymbolicLink() || !/^[a-f0-9-]{36}$/.test(round.name)) continue;
    for (const backup of await children(resolve(root, round.name))) {
      if (!backup.isDirectory() || backup.isSymbolicLink() || !/^app-backup-\d+$/.test(backup.name)) continue;
      const manifest = await readAppBackupManifest(resolve(root, round.name, backup.name));
      for (const reference of manifest?.references ?? []) pins.add(resolve(dataRoot, reference.path));
    }
  }
  return pins;
}

/** A deleted note may still be needed by a retained App rollback. */
export async function removeUnpinnedNoteBuilds(dataRoot, noteId) {
  if (!contained(noteId) || noteId.includes('/')) throw Error('Invalid note build directory');
  const root = resolve(dataRoot, 'builds'), info = await lstat(root).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (!info) return;
  if (!info.isDirectory() || info.isSymbolicLink()) throw Error('Invalid note build root');
  const directory = resolve(root, noteId), pins = await pinnedBuilds(dataRoot);
  const retained = [...pins].filter(path => dirname(path) === directory);
  if (!retained.length) { await rm(directory, { recursive: true, force: true }); return; }
  const note = await lstat(directory);
  if (!note.isDirectory() || note.isSymbolicLink()) throw Error('Pinned note build directory is unavailable');
  for (const entry of await children(directory)) {
    const path = resolve(directory, entry.name);
    if (!pins.has(path)) await rm(path, { recursive: true, force: true });
  }
  await rmdir(directory).catch(error => { if (!['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes(error.code)) throw error; });
}
