/** Snapshot storage primitives. Snapshots contain only the owned instance data. */
import { execFileSync } from 'node:child_process';
import { closeSync, cpSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assertNoSourcePaths, cloneData, cloneDatabase, containsSource, credentialFile, pathRewriter } from './clone-data-lib.mjs';

import { relocateSession } from './snapshot-zstd.mjs';

const root = resolve(import.meta.dirname, '..');
export const defaultStore = join(root, '.workbench-snapshots');
export function snapshotPath(store, name) {
  if (!/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(name)) throw new Error('Invalid snapshot name');
  return join(resolve(store), name);
}
function numberFrom(source, pattern) {
  const match = readFileSync(join(root, source), 'utf8').match(pattern);
  if (!match) throw new Error(`Cannot identify host data format in ${source}`);
  return Number(match[1]);
}
export function hostFormat() {
  return {
    record: numberFrom('src/core/record-worker-runtime.ts', /const SCHEMA_VERSION = (\d+)/),
    unit: numberFrom('src/core/record-worker-runtime.ts', /unit\.version !== (\d+)/),
    dshSqlite: numberFrom('src/core/record-worker-runtime.ts', /version !== 0 && version !== (\d+)/),
    execution: numberFrom('src/core/execution-worker-runtime.ts', /const SCHEMA_VERSION = (\d+)/),
    dshSession: JSON.parse(readFileSync(join(root, 'node_modules/@deepseek-ai/dsh-session-format/package.json'), 'utf8')).version,
  };
}
export function dataFormat(data) {
  const state = new DatabaseSync(join(data, 'state.sqlite'), { readOnly: true, timeout: 10000 });
  try {
    const has = name => !!state.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
    return {
      dshSqlite: Number(state.prepare('PRAGMA user_version').get().user_version),
      unit: has('units') ? Number(state.prepare("SELECT version FROM units WHERE name='workbench'").get()?.version ?? 0) : 0,
      record: has('worka_record_storage_meta') ? Number(state.prepare('SELECT version FROM worka_record_storage_meta WHERE id=1').get()?.version ?? 0) : 0,
      execution: existsSync(join(data, 'executions.sqlite')) ? readVersion(join(data, 'executions.sqlite')) : 0,
    };
  } finally { state.close(); }
}
function readVersion(path) { const db = new DatabaseSync(path, { readOnly: true, timeout: 10000 }); try { return Number(db.prepare('PRAGMA user_version').get().user_version); } finally { db.close(); } }
function assertFormat(actual, host) {
  for (const key of ['record', 'unit', 'dshSqlite', 'execution']) {
    if (actual[key] !== host[key]) throw new Error(`Snapshot ${key} format ${actual[key]} does not match host ${host[key]}; replay the story to rebuild this snapshot.`);
  }
  if (actual.dshSession !== host.dshSession) throw new Error('Snapshot DSH session format package differs from host; replay the story to rebuild this snapshot.');
}
function assertStopped(instance) {
  const metadata = join(instance, 'instance.json');
  if (!existsSync(metadata)) throw new Error(`${instance} has no instance.json`);
  const info = JSON.parse(readFileSync(metadata, 'utf8'));
  if (resolve(info.instance) !== resolve(instance) || info.version !== 1) throw new Error('Invalid instance metadata');
  if (info.checkout && resolve(info.checkout) !== root) throw new Error('Cross-checkout instances cannot be snapshotted until target-checkout provenance is supported');
  if (Number.isInteger(info.pid) && info.pid > 0) {
    try { process.kill(info.pid, 0); } catch (error) { if (error.code === 'ESRCH') return info; throw error; }
    throw new Error(`Instance PID ${info.pid} is still running; wait for all work to settle and stop the instance before saving.`);
  }
  return info;
}
const excluded = credentialFile;
/** Copy owned DSH/workspace trees only. SQLite databases use online backup. */
// DSH's JSONL backend groups sessions by an encoded absolute cwd. Keep that
// physical directory in sync with the relocated header identity.
export function projectKey(cwd) {
  let readable = '', separator = false;
  for (let i = 0; i < cwd.length; i++) {
    const ch = cwd[i];
    if (ch === '/' || ch === '\\' || ch === ':') { if (!separator) readable += '-'; separator = true; }
    else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) { readable += ch; separator = false; }
    else { readable += '~' + cwd.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0'); separator = false; }
  }
  return (readable.replace(/^-+/, '') || 'root');
}
function physicalPath(path) {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  if (parent === path) return path;
  return join(physicalPath(parent), basename(path));
}
export async function copyTree(from, to, fromRoot, toRoot, options = {}) {
  if (!existsSync(from)) return;
  mkdirSync(to, { recursive: true });
  const physicalFrom = physicalPath(fromRoot), physicalTo = physicalPath(toRoot);
  const direct = pathRewriter(fromRoot, toRoot), physical = pathRewriter(physicalFrom, physicalTo);
  const repath = text => direct(physical(text));
  for (const name of readdirSync(from)) {
    // This derived index contains byte offsets, hashes, inode identities and
    // encoded session paths. Rewriting its text leaves it inconsistent with
    // relocated session frames; the history reader rebuilds it on demand.
    const sessions = options.sessionDirectory ?? join(fromRoot, 'dsh-home', 'sessions');
    if (name === '.worka-history-v1' && from.startsWith(sessions + '/')) continue;
    if (excluded(name) || /(?:-wal|-shm)$/.test(name) || options.exclude?.(join(from,name))) continue;
    let targetName = name;
    if (from === (options.sessionDirectory ?? join(fromRoot, 'dsh-home', 'sessions')) && name.startsWith('--')) {
      const oldKey = projectKey(physicalFrom), newKey = projectKey(physicalTo);
      if (name === `--${oldKey}--`) targetName = `--${newKey}--`;
      else if (name.startsWith(`--${oldKey}-`)) {
        if (name.length >= 255) throw new Error('Truncated DSH project key cannot be relocated safely');
        targetName = `--${newKey}${name.slice(oldKey.length + 2)}`;
        if (targetName.length > 255) throw new Error('Relocated DSH project key is too long');
      }
    }
    const source = join(from, name), target = join(to, targetName), stat = lstatSync(source);
    if (stat.isSymbolicLink()) {
      const link = readlinkSync(source);
      // Never capture external links (especially profile credentials); they are recreated by the launcher.
      const resolved = resolve(dirname(source), link);
      const physicalTarget = physicalPath(resolved);
      const inside = (root, path) => path === root || path.startsWith(root + '/');
      if ((inside(fromRoot,resolved) || inside(physicalFrom,resolved)) && inside(physicalFrom,physicalTarget)) symlinkSync(repath(resolved), target);
    } else if (stat.isDirectory()) await copyTree(source, target, fromRoot, toRoot, options);
    else if (stat.isFile()) {
      const fd = openSync(source, 'r'), headerBytes = Buffer.alloc(16);
      try { readSync(fd, headerBytes, 0, 16, 0); } finally { closeSync(fd); }
      const header = headerBytes.toString('ascii');
      if (header === 'SQLite format 3\u0000') await cloneDatabase(source, target, repath, fromRoot);
      else if (name.endsWith('.jsonl.zstd')) {
        const relocated = relocateSession(readFileSync(source), repath, physicalFrom);
        writeFileSync(target, relocated, { mode: stat.mode });
      }
      else if (stat.size <= 4 * 1024 * 1024 || name.endsWith('.jsonl')) {
        const bytes = readFileSync(source), text = bytes.toString('utf8');
        if (!bytes.includes(0) && Buffer.from(text).equals(bytes)) writeFileSync(target, repath(text), { mode: stat.mode });
        else cpSync(source, target);
      } else cpSync(source, target);
      if (header !== 'SQLite format 3\u0000' && !name.endsWith('.jsonl.zstd')) {
        // Reject binary or oversized files with stale source paths.
        const bytes = readFileSync(target);
        if (containsSource(bytes, fromRoot) || (physicalFrom !== fromRoot && containsSource(bytes, physicalFrom))) throw new Error(`Unrelocated source path in ${source}; cannot safely clone`);
      }
    }
  }
}
async function copyInstance(from, to, pathTo = to) {
  await cloneData(join(from, 'data'), join(to, 'data'), { omitConnection: true, pathFrom: from, pathTo });
  for (const name of ['sessions', 'storages', 'attachments']) await copyTree(join(from, 'dsh-home', name), join(to, 'dsh-home', name), from, pathTo);
  // Relay bindings refer to Codex threads. Keep the same durable session data
  // as App snapshots, but omit authentication and regenerable runtime caches.
  const codex = join(from, 'codex-home');
  await copyTree(codex, join(to, 'codex-home'), from, pathTo, {
    exclude: path => !/^(?:sessions|archived_sessions|state_\d+\.sqlite|session_index\.jsonl|dsh-input-images|visualizations)$/.test(relative(codex, path).split('/')[0]),
  });
  await copyTree(join(from, 'workspace'), join(to, 'workspace'), from, pathTo);
  await copyTree(join(from, 'relay'), join(to, 'relay'), from, pathTo);
}
export async function saveSnapshot({ store = defaultStore, name, instance, persona, step, note, parent }) {
  instance = resolve(instance); const info = assertStopped(instance);
  const dest = snapshotPath(store, name);
  if (existsSync(dest)) throw new Error(`Snapshot ${name} already exists`);
  mkdirSync(dirname(dest), { recursive: true });
  const temporary = `${dest}.tmp-${process.pid}`;
  try { lstatSync(temporary); throw new Error(`Temporary snapshot already exists: ${temporary}`); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  try {
    await copyInstance(instance, temporary, dest);
    const actual = dataFormat(join(temporary, 'data')), format = { ...actual, dshSession: hostFormat().dshSession };
    assertFormat(format, hostFormat());
    const manifest = { version: 1, commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(), format,
      model: info.model, persona: persona ?? null, step: step ?? null, note: note ?? null, createdAt: new Date().toISOString(), parent: parent ?? null };
    writeFileSync(join(temporary, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    renameSync(temporary, dest);
    return manifest;
  } catch (error) { rmSync(temporary, { recursive: true, force: true }); throw error; }
}
export function validateSnapshot({ store = defaultStore, name }) {
  const from = snapshotPath(store, name);
  const manifest = JSON.parse(readFileSync(join(from, 'manifest.json'), 'utf8'));
  if (manifest.version !== 1) throw new Error('Unsupported snapshot format; replay the story to rebuild this snapshot.');
  assertFormat(manifest.format, hostFormat());
  const actual = dataFormat(join(from, 'data'));
  assertFormat({ ...actual, dshSession: manifest.format.dshSession }, hostFormat());
  return manifest;
}
export async function restoreSnapshot({ store = defaultStore, name, instance }) {
  const from = snapshotPath(store, name); instance = resolve(instance);
  const manifest = validateSnapshot({ store, name });
  if (existsSync(instance)) throw new Error(`${instance} already exists; restore requires a fresh instance directory`);
  if (instance === from || instance.startsWith(from + '/') || from.startsWith(instance + '/')) throw new Error('Instance and snapshot directories overlap');
  try { await copyInstance(from, instance); } catch (error) { rmSync(instance, { recursive: true, force: true }); throw error; }
  return manifest;
}
export function listSnapshots(store = defaultStore) {
  const output = [];
  function visit(directory) {
    if (!existsSync(directory)) return;
    const isSnapshot = existsSync(join(directory, 'manifest.json'));
    const manifest=isSnapshot ? JSON.parse(readFileSync(join(directory,'manifest.json'),'utf8')) : undefined;
    if (isSnapshot) output.push({ name: relative(resolve(store), directory), ...manifest });
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.includes('.tmp-') || (isSnapshot && [...(manifest.surface==='app' ? ['dsh','workspace','desktops','relay','codex-home','agents','components'] : ['data','dsh-home','workspace','relay'])].includes(entry.name))) continue;
      visit(join(directory, entry.name));
    }
  }
  visit(resolve(store)); return output;
}
