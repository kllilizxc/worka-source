/** Shared live data copy: SQLite online backups and absolute path relocation. */
import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, cpSync, existsSync, lstatSync, openSync, readSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';

const DATABASES = ['state.sqlite', 'executions.sqlite'];
const MAX_TEXT_BYTES = 4 * 1024 * 1024;
export function pathRewriter(from, to) {
  from = resolve(from); to = resolve(to);
  const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`${escaped}(?=$|[^A-Za-z0-9._-])`, 'g');
  return text => text.replace(pattern, () => to);
}

/** True only for the source path itself or a path below it, not a sibling prefix. */
export function containsSource(value, source, final = true) {
  const bytes = Buffer.isBuffer(value) || value instanceof Uint8Array ? Buffer.from(value) : Buffer.from(String(value));
  const needle = Buffer.from(source); let index = -1;
  while ((index = bytes.indexOf(needle, index + 1)) >= 0) {
    const end = index + needle.length;
    const next=bytes[end];
    const nameChar=next === 45 || next === 46 || next === 95 || (next >= 48 && next <= 57) || (next >= 65 && next <= 90) || (next >= 97 && next <= 122);
    if (end === bytes.length ? final : !nameChar) return true;
  }
  return false;
}

/** Clone one SQLite database without copying its WAL/SHM. JSONB remains JSONB. */
export async function cloneDatabase(from, to, repath = value => value, forbidden, strict = true) {
  mkdirSync(resolve(to, '..'), { recursive: true });
  const source = new DatabaseSync(from, { readOnly: true, timeout: 10000 });
  try { await backup(source, to); } finally { source.close(); }
  const db = new DatabaseSync(to, { timeout: 10000 });
  let rows = 0;
  try {
    db.exec('begin');
    const q = name => `"${name.replaceAll('"', '""')}"`;
    for (const { name: table } of db.prepare("select name from sqlite_master where type = 'table'").all()) {
      const columns = db.prepare(`pragma table_info(${q(table)})`).all();
      let identity = 'rowid';
      try { db.prepare(`select rowid from ${q(table)} limit 0`).all(); }
      catch { identity = ''; }
      const keys = identity ? [] : columns.filter(column => column.pk).sort((a,b) => a.pk-b.pk).map(column=>column.name);
      // WITHOUT ROWID tables always have a primary key; otherwise refuse in strict mode.
      if (!identity && !keys.length) { if (strict) throw Error(`Cannot safely identify rows in ${table}`); continue; }
      const selectKeys = identity ? 'rowid AS "__worka_rowid"' : keys.map((key,i)=>`${q(key)} AS "__worka_key_${i}"`).join(',');
      const where = identity ? 'rowid = ?' : keys.map(key=>`${q(key)} IS ?`).join(' AND ');
      const ids = row => identity ? [row.__worka_rowid] : keys.map((_,i)=>row[`__worka_key_${i}`]);
      for (const { name: column } of columns) {
        const filter = forbidden ? ` and instr(cast(${q(column)} as blob), cast(? as blob)) > 0` : '';
        const select = db.prepare(`select ${selectKeys}, ${q(column)} as "__worka_value", typeof(${q(column)}) as "__worka_type" from ${q(table)} where typeof(${q(column)}) in ('text','blob')${filter}`);
        const found = forbidden ? select.all(forbidden) : select.all();
        if (!found.length) continue;
        const update = db.prepare(`update ${q(table)} set ${q(column)} = ? where ${where}`);
        const updateJsonb = db.prepare(`update ${q(table)} set ${q(column)} = jsonb(?) where ${where}`);
        for (const row of found) {
          const value = row.__worka_value;
          if (row.__worka_type === 'text') {
            const next = repath(value);
            if (next !== value) { update.run(next, ...ids(row)); rows++; }
            if (forbidden && strict && containsSource(next,forbidden)) throw Error(`Unrelocated source path in ${table}.${column}; cannot safely clone`);
          } else {
            let json;
            try { const converted = db.prepare('SELECT CASE WHEN json_valid(?, 8) THEN json(?) END as value').get(value, value); json=converted?.value; } catch { /* Opaque binary is checked below. */ }
            if (typeof json === 'string') {
              const next = repath(json);
              if (next !== json) { updateJsonb.run(next, ...ids(row)); rows++; }
              if (forbidden && strict && containsSource(next,forbidden)) throw Error(`Unrelocated source path in ${table}.${column}; cannot safely clone`);
            } else if (forbidden && strict && containsSource(value,forbidden)) throw Error(`Unrelocated source path in ${table}.${column}; cannot safely clone`);
          }
        }
      }
    }
    db.exec('commit');
  } finally { db.close(); }
  return rows;
}
function rewriteFiles(directory, repath, strict = false) {
  let files = 0;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) { if (strict || entry.name !== 'node_modules') files += rewriteFiles(path, repath, strict); continue; }
    if (!entry.isFile() || statSync(path).size > MAX_TEXT_BYTES) continue;
    const bytes = readFileSync(path);
    if (bytes.includes(0)) continue;
    const text = bytes.toString('utf8');
    if (!Buffer.from(text).equals(bytes)) continue;
    const next = repath(text);
    if (next !== text) { writeFileSync(path, next); files++; }
  }
  return files;
}


/** Omit common credential files and all external links in snapshot copies. */
export function credentialFile(name) {
  return /^(?:\.env(?:\..*)?|\.credentials(?:\..*)?|credentials(?:\..*)?|auth\.json|github-auth\.json|\.npmrc|\.netrc|\.git-credentials|connection\.json|.*\.(?:pem|key|p12|pfx))$/i.test(name);
}
/** Update recovery generations are caches, not instance-owned business data. */
function managedUpdateBackup(source, dataRoot, stat) {
  const parts = relative(dataRoot, source).split(sep);
  if (parts.length !== 3 || parts[0] !== 'updates' || !/^[a-f0-9-]{36}$/.test(parts[1])) return false;
  if (parts[2].startsWith('app-backup-')) return true;
  // A note update recovery point is created under updates/<round>/<note>.
  // Source is written before note.json, so also omit interrupted backups.
  return stat.isDirectory() && (existsSync(join(source, 'note.json')) || existsSync(join(source, 'source')));
}
function sqliteFile(path) {
  try {
    const fd=openSync(path,'r'), header=Buffer.alloc(16);
    try { return readSync(fd,header,0,16,0)===16 && header.equals(Buffer.from('SQLite format 3\0')); }
    finally {closeSync(fd);}
  } catch (error) { if(error.code==='ENOENT')return false; throw error; }
}
/** A ready dependency cache is reusable only if all links survive isolation. */
function portableDependencyCache(source, fromRoot) {
  if (!existsSync(join(source, 'ready.json'))) return false;
  for (const name of ['tailwindcss', 'react', '@realiz3r/worka-ui', '@realiz3r/worka-react', '@dsh-workbench/runtime'])
    if (!existsSync(join(source, 'node_modules', name))) return false;
  const root = physicalPath(fromRoot);
  const inside = path => path === root || path.startsWith(root + '/');
  const visit = path => {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) {
      const resolved = resolve(dirname(path), readlinkSync(path));
      return existsSync(resolved) && inside(physicalPath(resolved));
    }
    return !stat.isDirectory() || readdirSync(path).every(name => visit(join(path, name)));
  };
  return visit(source);
}
async function safeCopy(source, target, fromRoot, toRoot, dataRoot, repath, databases) {
  if (credentialFile(basename(source))) return;
  const stat = lstatSync(source);
  if (managedUpdateBackup(source, dataRoot, stat)) return;
  const parts = relative(dataRoot, source).split(sep);
  if (parts.length === 2 && parts[0] === 'deps' && /^[a-f0-9]{64}(?:\.tmp-[a-f0-9-]+)?$/.test(parts[1])
    && (!stat.isDirectory() || parts[1].includes('.tmp-') || !portableDependencyCache(source, fromRoot))) return;
  if (stat.isSymbolicLink()) {
    const resolved = resolve(dirname(source), readlinkSync(source));
    const physicalRoot = physicalPath(fromRoot), physicalTarget = physicalPath(resolved);
    const inside = (root, path) => path === root || path.startsWith(root + '/');
    if ((inside(fromRoot,resolved) || inside(physicalRoot,resolved)) && inside(physicalRoot,physicalTarget)) symlinkSync(repath(resolved), target);
  } else if (stat.isDirectory()) {
    mkdirSync(target, { recursive: true, mode: stat.mode });
    for (const name of readdirSync(source)) await safeCopy(join(source, name), join(target, name), fromRoot, toRoot, dataRoot, repath, databases);
  } else if (stat.isFile()) {
    if (/(?:-wal|-shm)$/.test(source) && sqliteFile(source.replace(/(?:-wal|-shm)$/, ''))) return;
    if (sqliteFile(source)) {
      await cloneDatabase(source, target, repath, fromRoot);
      chmodSync(target, stat.mode & 0o777);
      databases.add(target);
    } else cpSync(source, target);
  }
}

/** Resolve existing ancestors even when the destination has not been created yet. */
function physicalPath(path) {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  return parent === path ? path : join(physicalPath(parent), basename(path));
}

/** Clone Worka data, omitting recovery generations and optionally ephemeral connection credentials. */
export async function cloneData(from, to, { patch, omitConnection = false, pathFrom = from, pathTo = to } = {}) {
  from = resolve(from); to = resolve(to);
  if (!existsSync(join(from, 'state.sqlite'))) throw new Error(`${from} has no state.sqlite`);
  if (existsSync(to)) throw new Error(`${to} already exists`);
  const direct = pathRewriter(pathFrom, pathTo), physical = pathRewriter(physicalPath(resolve(pathFrom)), physicalPath(resolve(pathTo)));
  const repath = text => direct(physical(text));
  const managedSnapshots = new Set();
  for (const entry of readdirSync(from)) {
    if (!entry.endsWith('.manifest.json')) continue;
    let manifest; try { manifest = JSON.parse(readFileSync(join(from, entry), 'utf8')); } catch { continue; }
    if (manifest.format === 'worka-managed-backup-v1' && manifest.verified === true
      && DATABASES.some(name => manifest.source === join(from, name))
      && typeof manifest.file === 'string' && basename(manifest.file) === manifest.file
      && entry === manifest.file + '.manifest.json') { managedSnapshots.add(manifest.file); managedSnapshots.add(entry); }
  }
  mkdirSync(to, { recursive: true });
  const databases = new Set();
  for (const entry of readdirSync(from)) {
    if (managedSnapshots.has(entry) || (omitConnection && entry === 'connection.json')) continue;
    if (DATABASES.some(name => entry === name || entry === `${name}-wal` || entry === `${name}-shm`)) continue;
    const source = join(from, entry), target = join(to, entry);
    if (omitConnection) await safeCopy(source, target, resolve(pathFrom), resolve(pathTo), from, repath, databases);
    else {
      const cloned = process.platform === 'darwin' && spawnSync('cp', ['-cR', source, target]).status === 0;
      if (!cloned) cpSync(source, target, { recursive: true });
    }
  }
  let rows = 0, files = 0;
  for (const name of DATABASES) if (existsSync(join(from, name))) {
    const target=join(to,name); rows += await cloneDatabase(join(from, name), target, repath, resolve(pathFrom), omitConnection);
    databases.add(target);
  }
  if (omitConnection) files += rewriteFiles(to, repath, true);
  else for (const directory of ['builds', 'notes', 'memory']) if (existsSync(join(to, directory))) files += rewriteFiles(join(to, directory), repath);
  if (omitConnection) assertNoSourcePaths(to, resolve(pathFrom), databases);
  if (patch) writeFileSync(`${to}.patch.yml`, repath(readFileSync(patch, 'utf8')));
  return { rows, files };
}

/** Refuse copies that still contain an absolute source path in opaque or large files. */
export function assertNoSourcePaths(directory, source, skipPaths = new Set()) {
  const needle = Buffer.from(source);
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) { assertNoSourcePaths(path, source, skipPaths); continue; }
    if (!entry.isFile() || skipPaths.has(path)) continue;
    const fd = openSync(path, 'r'), buffer = Buffer.alloc(1024 * 1024);
    let tail = Buffer.alloc(0), count;
    try {
      while ((count = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
        const chunk = Buffer.concat([tail, buffer.subarray(0, count)]);
        if (containsSource(chunk, source, false)) throw new Error(`Unrelocated source path in ${path}; cannot safely clone`);
        tail = chunk.subarray(Math.max(0, chunk.length - needle.length));
      }
      if (containsSource(tail, source)) throw new Error(`Unrelocated source path in ${path}; cannot safely clone`);
    } finally { closeSync(fd); }
  }
}
