import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync, existsSync, symlinkSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { copyTree, dataFormat, hostFormat, projectKey, restoreSnapshot, saveSnapshot } from './snapshot-lib.mjs';
import { cloneData } from './clone-data-lib.mjs';

test('owned canonical symlink targets survive an aliased instance snapshot, external targets do not',async t=>{
  const base=mkdtempSync(join(tmpdir(),'worka-snapshot-alias-')); t.after(()=>rmSync(base,{recursive:true,force:true}));
  const instance=join(base,'real'), alias=join(base,'alias'), outside=join(base,'outside'), snapshot=join(base,'snapshot');
  mkdirSync(join(instance,'dsh/workbench/deps'),{recursive:true}); mkdirSync(join(instance,'runtime-app/package'),{recursive:true}); mkdirSync(outside);
  symlinkSync(instance,alias); symlinkSync(join(realpathSync(instance),'runtime-app/package'),join(instance,'dsh/workbench/deps','owned'));
  symlinkSync(outside,join(instance,'dsh/workbench/deps','external'));
  symlinkSync(join(realpathSync(instance),'runtime-app/package'),join(instance,'workspace-link'));
  const key='b'.repeat(64), cached=join(instance,'dsh/workbench/deps',key);
  mkdirSync(join(cached,'node_modules/@realiz3r'),{recursive:true}); mkdirSync(join(cached,'node_modules/@dsh-workbench'),{recursive:true});
  writeFileSync(join(cached,'ready.json'),'{}');
  for (const name of ['tailwindcss','react','@realiz3r/worka-ui','@realiz3r/worka-react','@dsh-workbench/runtime'])
    symlinkSync(join(realpathSync(instance),'runtime-app/package'),join(cached,'node_modules',name));
  const mixedKey='c'.repeat(64), mixed=join(instance,'dsh/workbench/deps',mixedKey);
  mkdirSync(join(mixed,'node_modules/@realiz3r'),{recursive:true}); mkdirSync(join(mixed,'node_modules/@dsh-workbench'),{recursive:true});
  writeFileSync(join(mixed,'ready.json'),'{}');
  for (const name of ['tailwindcss','react','@realiz3r/worka-ui','@realiz3r/worka-react','@dsh-workbench/runtime'])
    symlinkSync(join(realpathSync(instance),'runtime-app/package'),join(mixed,'node_modules',name));
  symlinkSync(outside,join(mixed,'node_modules/external'));
  db(join(instance,'dsh/workbench/state.sqlite'),'CREATE TABLE units(name TEXT)');
  await copyTree(alias,snapshot,alias,snapshot,{exclude:path=>path.startsWith(join(alias,'dsh'))});
  await cloneData(join(alias,'dsh/workbench'),join(snapshot,'dsh/workbench'),{omitConnection:true,pathFrom:alias,pathTo:snapshot});
  const expected=join(realpathSync(snapshot),'runtime-app/package');
  assert.equal(readlinkSync(join(snapshot,'workspace-link')),expected);
  assert.equal(readlinkSync(join(snapshot,'dsh/workbench/deps/owned')),expected);
  assert.equal(readlinkSync(join(snapshot,'dsh/workbench/deps',key,'node_modules/tailwindcss')),expected);
  assert.equal(existsSync(join(snapshot,'dsh/workbench/deps',key,'ready.json')),true);
  assert.equal(existsSync(join(snapshot,'dsh/workbench/deps',mixedKey)),false);
  assert.equal(existsSync(join(snapshot,'dsh/workbench/deps/external')),false);
});

function db(path, statements) { const d = new DatabaseSync(path); d.exec(statements); d.close(); }
test('round trip relocates owned paths, excludes credentials and forks independently', async t => {
  const base = mkdtempSync(join(tmpdir(), 'worka-snapshot-')); t.after(() => rmSync(base, { recursive: true, force: true }));
  const source = join(base, 'source'), store = join(base, 'source-reports', 'snapshots'), data = join(source, 'data');
  mkdirSync(join(data, 'notes'), { recursive: true }); mkdirSync(join(source, 'dsh-home', 'sessions'), { recursive: true });
  mkdirSync(join(source, 'relay'), { recursive: true });
  mkdirSync(join(source, 'codex-home', 'sessions'), { recursive: true });
  writeFileSync(join(source, 'codex-home', 'auth.json'), 'secret');
  mkdirSync(join(source, 'codex-home', 'cache'));
  writeFileSync(join(source, 'codex-home', 'cache', 'discard'), 'cache');
  writeFileSync(join(source, 'codex-home', 'sessions', 'thread.jsonl'), JSON.stringify({ cwd: `${source}/workspace` }) + '\n');
  db(join(source, 'codex-home', 'state_5.sqlite'), `CREATE TABLE threads(cwd TEXT, rollout_path TEXT); INSERT INTO threads VALUES('${source}/workspace','${source}/codex-home/sessions/thread.jsonl');`);
  writeFileSync(join(source, 'relay', 'codex-dsh-links.json'), JSON.stringify({session:{threadId:'fixture-thread'}}));
  writeFileSync(join(source, 'relay', 'claude-dsh-links.json'), JSON.stringify({session:{threadId:'claude-thread'}}));
  mkdirSync(join(source, 'dsh-home', 'storages'), { recursive: true }); mkdirSync(join(source, 'workspace'), { recursive: true });
  const format = hostFormat();
  db(join(data, 'state.sqlite'), `PRAGMA user_version=${format.dshSqlite}; CREATE TABLE units(name TEXT,version INTEGER); INSERT INTO units VALUES('workbench',${format.unit}); CREATE TABLE worka_record_storage_meta(id INTEGER,version INTEGER); INSERT INTO worka_record_storage_meta VALUES(1,${format.record}); CREATE TABLE paths(value TEXT); INSERT INTO paths VALUES('${source}/workspace/item'); INSERT INTO paths VALUES('${realpathSync(source)}/workspace/physical');`);
  db(join(data, 'executions.sqlite'), `PRAGMA user_version=${format.execution}; CREATE TABLE events(value TEXT);`);
  db(join(source, 'dsh-home', 'storages', 'store.db'), `CREATE TABLE paths(value TEXT); INSERT INTO paths VALUES('${source}/workspace/item');`);
  writeFileSync(join(data, 'notes', 'path.txt'), `${source}/workspace/item`);
  const dependencyKey = 'a'.repeat(64);
  mkdirSync(join(data, 'deps', dependencyKey, 'node_modules'), { recursive: true });
  writeFileSync(join(data, 'deps', dependencyKey, 'ready.json'), '{}');
  symlinkSync(base, join(data, 'deps', dependencyKey, 'node_modules', 'external'));
  writeFileSync(join(data, 'connection.json'), 'secret'); writeFileSync(join(data, 'notes', '.env'), 'secret');
  writeFileSync(join(source, 'dsh-home', 'sessions', 'session.jsonl'), `${source}/workspace/item`);
  const { zstdCompressSync } = await import('node:zlib');
  const sessionDir = join(source, 'dsh-home', 'sessions', `--${projectKey(join(realpathSync(source), 'workspace'))}--`, 'session-id');
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(join(sessionDir, 'session.v4.jsonl.zstd'), zstdCompressSync(JSON.stringify({ cwd: join(realpathSync(source), 'workspace') }) + '\n'));
  const cache = join(sessionDir, '.worka-history-v1');
  mkdirSync(join(cache, 'index'), { recursive: true });
  writeFileSync(join(cache, 'latest.json'), JSON.stringify({ indexDirectory: join(cache, 'index') }));
  writeFileSync(join(cache, 'index', 'events.jsonl'), JSON.stringify({ path: source + '/workspace/item' }) + '\n');
  writeFileSync(join(cache, 'index', 'offsets.bin'), Buffer.from([0, 0, 0, 0]));
  mkdirSync(join(source, 'workspace', '.worka-history-v1'));
  writeFileSync(join(source, 'workspace', '.worka-history-v1', 'owned.txt'), 'keep');
  writeFileSync(join(source, 'workspace', 'credentials.json'), 'secret');
  symlinkSync(join(source, 'workspace', 'credentials.json'), join(data, 'notes', 'credentials.json'));
  writeFileSync(join(source, 'instance.json'), JSON.stringify({ version: 1, instance: source, port: 12345, model: 'test' }));
  const stale=join(store,'maya',`day1.tmp-${process.pid}`);mkdirSync(join(store,'maya'),{recursive:true});symlinkSync(join(base,'missing'),stale);
  await assert.rejects(saveSnapshot({store,name:'maya/day1',instance:source}),/Temporary snapshot already exists/);
  assert.equal(lstatSync(stale).isSymbolicLink(),true);rmSync(stale);
  await saveSnapshot({ store, name: 'maya/day1', instance: source, persona: 'maya', step: 'day1' });
  const snap = join(store, 'maya/day1');
  const savedSessionDir = join(snap, 'dsh-home', 'sessions', `--${projectKey(join(realpathSync(snap), 'workspace'))}--`, 'session-id');
  assert.equal(existsSync(join(savedSessionDir, '.worka-history-v1')), false);
  // A legacy snapshot can still contain the invalid index: loading drops it.
  mkdirSync(join(savedSessionDir, '.worka-history-v1'), { recursive: true });
  writeFileSync(join(savedSessionDir, '.worka-history-v1', 'latest.json'), JSON.stringify({ indexDirectory: join(cache, 'index') }));
  assert.equal(existsSync(join(snap, 'data', 'connection.json')), false);
  assert.equal(existsSync(join(snap, 'data', 'deps', dependencyKey)), false);
  // Older snapshots can contain a ready marker after external links were omitted.
  mkdirSync(join(snap, 'data', 'deps', dependencyKey), { recursive: true });
  writeFileSync(join(snap, 'data', 'deps', dependencyKey, 'ready.json'), '{}');
  assert.equal(existsSync(join(snap, 'data', 'notes', '.env')), false);
  assert.equal(existsSync(join(snap, 'workspace', 'credentials.json')), false);
  assert.equal(existsSync(join(snap, 'codex-home', 'auth.json')), false);
  assert.equal(existsSync(join(snap, 'codex-home', 'cache')), false);
  const first = join(base, 'first'), second = join(base, 'second');
  await restoreSnapshot({ store, name: 'maya/day1', instance: first });
  await restoreSnapshot({ store, name: 'maya/day1', instance: second });
  for (const dir of [first, second]) {
    assert.equal(existsSync(join(dir, 'data', 'deps', dependencyKey)), false);
    assert.equal(JSON.parse(readFileSync(join(dir, 'relay', 'codex-dsh-links.json'),'utf8')).session.threadId, 'fixture-thread');
    assert.equal(JSON.parse(readFileSync(join(dir, 'relay', 'claude-dsh-links.json'),'utf8')).session.threadId, 'claude-thread');
    assert.equal(JSON.parse(readFileSync(join(dir, 'codex-home', 'sessions', 'thread.jsonl'), 'utf8')).cwd, `${dir}/workspace`);
    const codex = new DatabaseSync(join(dir, 'codex-home', 'state_5.sqlite'), { readOnly: true });
    assert.deepEqual({ ...codex.prepare('SELECT cwd, rollout_path FROM threads').get() }, { cwd: `${dir}/workspace`, rollout_path: `${dir}/codex-home/sessions/thread.jsonl` });
    codex.close();
    const state = new DatabaseSync(join(dir, 'data/state.sqlite'), { readOnly: true });
    const paths=state.prepare('SELECT value FROM paths ORDER BY rowid').all().map(row=>row.value);
    assert.equal(paths[0], `${dir}/workspace/item`);
    assert.equal(paths[1], `${realpathSync(dir)}/workspace/physical`); state.close();
    const storage = new DatabaseSync(join(dir, 'dsh-home/storages/store.db'), { readOnly: true });
    assert.equal(storage.prepare('SELECT value FROM paths').get().value, `${dir}/workspace/item`); storage.close();
    assert.equal(readFileSync(join(dir, 'dsh-home/sessions/session.jsonl'), 'utf8'), `${dir}/workspace/item`);
    const session = join(dir, 'dsh-home', 'sessions', `--${projectKey(join(realpathSync(dir), 'workspace'))}--`, 'session-id', 'session.v4.jsonl.zstd');
    assert.equal(existsSync(join(session, '..', '.worka-history-v1')), false);
    assert.equal(readFileSync(join(dir, 'workspace', '.worka-history-v1', 'owned.txt'), 'utf8'), 'keep');
    const { zstdDecompressSync } = await import('node:zlib');
    assert.equal(JSON.parse(zstdDecompressSync(readFileSync(session)).toString()).cwd, join(realpathSync(dir), 'workspace'));
    assert.equal(readFileSync(join(dir, 'data/notes/path.txt'), 'utf8'), `${dir}/workspace/item`);
  }
  writeFileSync(join(first, 'relay', 'codex-dsh-links.json'), '{}');
  assert.equal(JSON.parse(readFileSync(join(second, 'relay', 'codex-dsh-links.json'),'utf8')).session.threadId,'fixture-thread');
  writeFileSync(join(first, 'data/notes/path.txt'), 'changed');
  assert.equal(readFileSync(join(second, 'data/notes/path.txt'), 'utf8'), `${second}/workspace/item`);
  const manifestPath = join(snap, 'manifest.json'), manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.format.record++; writeFileSync(manifestPath, JSON.stringify(manifest));
  await assert.rejects(restoreSnapshot({ store, name: 'maya/day1', instance: join(base, 'invalid') }), /replay the story/);
});

test('relocates each DSH session frame and rejects a corrupt frame', async () => {
  const { constants, zstdCompressSync, zstdDecompressSync } = await import('node:zlib');
  const { relocateSession } = await import('./snapshot-zstd.mjs');
  const { pathRewriter } = await import('./clone-data-lib.mjs');
  const options = { params: { [constants.ZSTD_c_checksumFlag]: 1 } };
  const first = zstdCompressSync('{"header":1}\n', options);
  const second = zstdCompressSync('{"path":"/old/root/file"}\n', options);
  const result = relocateSession(Buffer.concat([first, second]), pathRewriter('/old/root', '/new/root'), '/old/root');
  assert.equal(zstdDecompressSync(result.subarray(0, first.length)).toString(), '{"header":1}\n');
  assert.equal(zstdDecompressSync(result.subarray(first.length)).toString(), '{"path":"/new/root/file"}\n');
  assert.throws(() => relocateSession(Buffer.concat([first, second.subarray(0, -1)]), x => x), /Incomplete/);
  const corrupt = Buffer.from(second); corrupt[0] = 0;
  assert.throws(() => relocateSession(corrupt, x => x), /Invalid/);
});

test('relocates SQLite JSONB and rowid-less records without rejecting sibling path prefixes', async t => {
  const { cloneDatabase } = await import('./clone-data-lib.mjs');
  const { pathRewriter } = await import('./clone-data-lib.mjs');
  const base = mkdtempSync(join(tmpdir(),'worka-jsonb-')); t.after(() => rmSync(base,{recursive:true,force:true}));
  const from=join(base,'instance'), to=join(base,'instance-report','snapshots');
  mkdirSync(from,{recursive:true}); mkdirSync(to,{recursive:true});
  const source=join(from,'state.sqlite'), target=join(to,'state.sqlite');
  const db=new DatabaseSync(source);
  db.exec('CREATE TABLE docs(key TEXT PRIMARY KEY,value BLOB) WITHOUT ROWID; CREATE TABLE textpaths(key TEXT PRIMARY KEY,value TEXT);');
  db.prepare('INSERT INTO docs VALUES (?,jsonb(?))').run('one',JSON.stringify({cwd:`${from}/workspace`}));
  db.prepare('INSERT INTO textpaths VALUES (?,?)').run('one',JSON.stringify({cwd:`${from}/workspace`})); db.close();
  await cloneDatabase(source,target,pathRewriter(from,to),from);
  const copy=new DatabaseSync(target,{readOnly:true});
  assert.equal(copy.prepare("SELECT json_extract(value,'$.cwd') AS cwd FROM docs").get().cwd,`${to}/workspace`);
  assert.equal(copy.prepare('SELECT typeof(value) AS type FROM docs').get().type,'blob');
  assert.equal(JSON.parse(copy.prepare('SELECT value FROM textpaths').get().value).cwd,`${to}/workspace`);
  copy.close();
});

test('rewrites delimited source paths without confusing sibling names', async () => {
  const { pathRewriter, containsSource } = await import('./clone-data-lib.mjs');
  const from='/tmp/worka-source', to='/tmp/worka-copy';
  const text=`cd ${from} && printf ${from}\\n; x=${from}:y, end=${from}) sibling=${from}-report`;
  const next=pathRewriter(from,to)(text);
  assert.equal(next,`cd ${to} && printf ${to}\\n; x=${to}:y, end=${to}) sibling=${from}-report`);
  assert.equal(containsSource(next,from),false);
  for (const suffix of [' ', '\\n', ':', ',', ')']) assert.equal(containsSource(from+suffix,from),true);
});

test('clones nested SQLite databases online and relocates their paths independently', async t => {
  const { cloneData } = await import('./clone-data-lib.mjs');
  const base=mkdtempSync(join(tmpdir(),'worka-nested-sqlite-'));t.after(()=>rmSync(base,{recursive:true,force:true}));
  const source=join(base,'source'),target=join(base,'target');mkdirSync(join(source,'notes','one'),{recursive:true});
  db(join(source,'state.sqlite'),'CREATE TABLE records(value TEXT);');
  const nested=new DatabaseSync(join(source,'notes/one/state.sqlite'));
  nested.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE paths(value TEXT);');
  nested.prepare('INSERT INTO paths VALUES(?)').run(source+'/workspace/item');
  try {
    await cloneData(source,target,{omitConnection:true});
    const copy=new DatabaseSync(join(target,'notes/one/state.sqlite'));
    assert.equal(copy.prepare('SELECT value FROM paths').get().value,target+'/workspace/item');
    copy.prepare('UPDATE paths SET value=?').run('changed in copy');copy.close();
    assert.equal(nested.prepare('SELECT value FROM paths').get().value,source+'/workspace/item');
  } finally {nested.close();}
});
