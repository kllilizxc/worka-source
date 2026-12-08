import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { closeSync,mkdtempSync,mkdirSync,openSync,readFileSync,rmSync,symlinkSync,writeFileSync,existsSync,lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { saveAppSnapshot,restoreAppSnapshot,validateAppSnapshot,selectedAppModel } from './app-snapshot-lib.mjs';
import { personaAppFingerprint } from './persona-app-bundle.mjs';

test('App snapshot preserves owned data and relay bindings, excludes credentials, and validates installed storage workers',async t=>{
  const base=mkdtempSync(join(tmpdir(),'worka-app-snapshot-'));t.after(()=>rmSync(base,{recursive:true,force:true}));
  const app=join(base,'fixture.app'),runtime=join(app,'Contents/Resources/runtime'),root=join(base,'instance'),store=join(base,'snapshots');
  for(const d of ['bin','node_modules/@realiz3r/worka/dist','node_modules/@deepseek-ai/dsh-session-format'])mkdirSync(join(runtime,d),{recursive:true});
  mkdirSync(join(runtime,'node_modules/relay-dsh-plugin-codex/lib'),{recursive:true});
  writeFileSync(join(app,'Contents/Info.plist'),'plist');writeFileSync(join(app,'Contents/Resources/app.asar'),'asar');
  writeFileSync(join(runtime,'node_modules/@realiz3r/worka/dist/plugin.js'),'plugin');writeFileSync(join(runtime,'node_modules/relay-dsh-plugin-codex/package.json'),'{}');writeFileSync(join(runtime,'node_modules/relay-dsh-plugin-codex/lib/host-plugin.js'),'relay');
  symlinkSync(process.execPath,join(runtime,'bin/node'));
  writeFileSync(join(runtime,'release.json'),JSON.stringify({version:'1',dataVersion:1}));
  writeFileSync(join(runtime,'node_modules/@realiz3r/worka/package.json'),JSON.stringify({version:'1',workaDesktop:{dataVersion:1}}));
  writeFileSync(join(runtime,'node_modules/@deepseek-ai/dsh-session-format/package.json'),JSON.stringify({version:'1'}));
  writeFileSync(join(runtime,'node_modules/@realiz3r/worka/dist/record-worker-runtime.js'),`import {DatabaseSync} from 'node:sqlite'; export class SqliteRecordRuntime { constructor(path) {this.db=new DatabaseSync(path); if(this.db.prepare('PRAGMA user_version').get().user_version!==1) throw Error('unsupported');} close(){this.db.close()} }`);
  writeFileSync(join(runtime,'node_modules/@realiz3r/worka/dist/execution-worker-runtime.js'),`import {DatabaseSync} from 'node:sqlite'; let db; export function openExecutionWorkerRuntime(path){db=new DatabaseSync(path);if(db.prepare('PRAGMA user_version').get().user_version!==2)throw Error('unsupported');} export function closeExecutionWorkerRuntime(){db.close()}`);
  for(const d of ['dsh/workbench','dsh/sessions','dsh/storages','dsh/profiles/web','relay','codex-home/sessions','workspace','runtime-app'])mkdirSync(join(root,d),{recursive:true});
  const db=new DatabaseSync(join(root,'dsh/workbench/state.sqlite')); db.exec("PRAGMA user_version=1; CREATE TABLE units(name TEXT,version INTEGER); INSERT INTO units VALUES('workbench',2); CREATE TABLE worka_record_storage_meta(id INTEGER,version INTEGER); INSERT INTO worka_record_storage_meta VALUES(1,3); CREATE TABLE paths(value TEXT); CREATE TABLE u_workbench_states(key TEXT PRIMARY KEY,value TEXT);");db.prepare('INSERT INTO paths VALUES(?)').run(root+'/workspace/item');db.close();
  const exec=new DatabaseSync(join(root,'dsh/workbench/executions.sqlite'));exec.exec('PRAGMA user_version=2;');exec.close();
  writeFileSync(join(root,'preferences.json'),JSON.stringify({modelSelected:true}));
  writeFileSync(join(root,'desktop.patch.json'),'[]');
  writeFileSync(join(root,'dsh/profiles/web/cordis.patch.yml'),'- id: agent-default-model\n  config:\n    provider: relay-codex\n    model: gpt-6.1-terra\n    reasoningEffort: high\n');
  writeFileSync(join(root,'instance.json'),JSON.stringify({version:1,surface:'app',instance:root,pid:99999999,appPath:app,appFingerprint:personaAppFingerprint(app),cdpPort:1234}));
  writeFileSync(join(root,'dsh/workbench/authoring.md'),`[template](${root}/runtime-app/Worka.app/template.ts)`);
  writeFileSync(join(root,'dsh/.credentials.yaml'),'credential');writeFileSync(join(root,'codex-home/auth.json'),'credential');
  writeFileSync(join(root,'dsh/workbench/auth.json'),'credential');writeFileSync(join(root,'dsh/workbench/.npmrc'),'credential');writeFileSync(join(root,'dsh/workbench/tokens.css'),'body {}');
  writeFileSync(join(root,'runtime-app/marker'),'regenerated runtime');
  writeFileSync(join(root,'Preferences'),'browser secret');writeFileSync(join(root,'relay/codex-dsh-links.json'),JSON.stringify({thread:'thread-1'}));
  writeFileSync(join(root,'relay/claude-dsh-links.json'),JSON.stringify({thread:'claude-1'}));
  const offer={current:'1.0.0',status:'available',target:'1.0.1',checkedAt:123};
  writeFileSync(join(root,'app-update.json'),JSON.stringify({offer:{...offer,unexpectedSecret:'must not copy'}}));
  const codex=new DatabaseSync(join(root,'codex-home/state_5.sqlite'));codex.exec('CREATE TABLE threads(cwd TEXT)');codex.prepare('INSERT INTO threads VALUES(?)').run(root+'/workspace');codex.close();
  writeFileSync(join(root,'codex-home/sessions/one.jsonl'),JSON.stringify({cwd:root+'/workspace',payload:'x'.repeat(4*1024*1024)}));
  await assert.rejects(saveAppSnapshot({store:join(root,'nested'),name:'unsafe',instance:root}),/overlap/);
  const stale=join(store,'maya',`checkpoint.tmp-${process.pid}`);mkdirSync(stale,{recursive:true});writeFileSync(join(stale,'sentinel'),'preserve');
  await assert.rejects(saveAppSnapshot({store,name:'maya/checkpoint',instance:root}),/Temporary snapshot already exists/);
  assert.equal(readFileSync(join(stale,'sentinel'),'utf8'),'preserve');rmSync(stale,{recursive:true});
  symlinkSync(join(base,'missing'),stale);
  await assert.rejects(saveAppSnapshot({store,name:'maya/checkpoint',instance:root}),/Temporary snapshot already exists/);
  assert.equal(lstatSync(stale).isSymbolicLink(),true);rmSync(stale);
  await saveAppSnapshot({store,name:'maya/checkpoint',instance:root});
  await saveAppSnapshot({store,name:'maya/session',instance:root,sessionModel:'relay-codex/session-model/high',sessionId:'session-123'});
  writeFileSync(join(root,'app-update.json'),JSON.stringify({offer,intent:{id:'pending',status:'ready'}}));
  await saveAppSnapshot({store,name:'maya/pending',instance:root});
  assert.equal(existsSync(join(store,'maya/pending/app-update.json')),false);
  const cli=spawnSync(process.execPath,[resolve('scripts/snapshot-cli.mjs'),'--app','save','maya/cli','--instance',root,'--session-model','relay-codex/session-model/high','--session-id','session-123'],{encoding:'utf8',env:{...process.env,WORKA_SNAPSHOT_DIR:store}});
  assert.equal(cli.status,0,cli.stderr);assert.equal(JSON.parse(readFileSync(join(store,'maya/cli/manifest.json'),'utf8')).modelSource,'home-session-reported');
  // A restore must not stop or replace another checkout's instance, nor one
  // whose legacy metadata cannot establish ownership.
  const metadata=join(root,'instance.json'), original=readFileSync(metadata,'utf8');
  for(const owner of [undefined,join(base,'another-checkout')]) {
    const info=JSON.parse(original);if(owner)info.checkout=owner;
    writeFileSync(metadata,JSON.stringify(info));
    const attempted=spawnSync(process.execPath,[resolve('scripts/snapshot-cli.mjs'),'--app','load','maya/cli','--instance',root],{encoding:'utf8',env:{...process.env,WORKA_SNAPSHOT_DIR:store}});
    assert.notEqual(attempted.status,0);
    assert.match(attempted.stderr,owner ? /Cross-checkout/ : /without a checkout owner/);
    assert.equal(readFileSync(join(root,'runtime-app/marker'),'utf8'),'regenerated runtime');
    assert.deepEqual(JSON.parse(readFileSync(metadata,'utf8')),info);
  }
  const owned={...JSON.parse(original),checkout:resolve('.'),started:'old process'};
  writeFileSync(metadata,JSON.stringify(owned));
  const held=openSync(join(root,'runtime-app/marker'),'r');
  try {
    const attempted=spawnSync(process.execPath,[resolve('scripts/snapshot-cli.mjs'),'--app','load','maya/cli','--instance',root],{encoding:'utf8',env:{...process.env,WORKA_SNAPSHOT_DIR:store}});
    assert.notEqual(attempted.status,0);assert.match(attempted.stderr,/instance files are closed/);
    assert.equal(readFileSync(join(root,'runtime-app/marker'),'utf8'),'regenerated runtime');
    assert.deepEqual(JSON.parse(readFileSync(metadata,'utf8')),owned);
  } finally {closeSync(held);}
  writeFileSync(metadata,original);
  const sessionManifest=JSON.parse(readFileSync(join(store,'maya/session/manifest.json'),'utf8'));
  assert.equal(sessionManifest.model,'relay-codex/session-model/high');assert.equal(sessionManifest.modelSource,'home-session-reported');assert.equal(sessionManifest.modelSessionId,'session-123');
  const snapshot=join(store,'maya/checkpoint');
  assert.deepEqual(JSON.parse(readFileSync(join(snapshot,'app-update.json'),'utf8')),{offer});
  const savedManifest=JSON.parse(readFileSync(join(snapshot,'manifest.json'),'utf8'));assert.equal(savedManifest.model,'relay-codex/gpt-6.1-terra/high');assert.equal(savedManifest.modelSource,'desktop-default');
  assert.equal(existsSync(join(snapshot,'dsh/.credentials.yaml')),false);assert.equal(existsSync(join(snapshot,'codex-home/auth.json')),false);assert.equal(existsSync(join(snapshot,'Preferences')),false);assert.equal(existsSync(join(snapshot,'runtime-app')),false);assert.equal(existsSync(join(snapshot,'dsh/workbench/auth.json')),false);assert.equal(existsSync(join(snapshot,'dsh/workbench/.npmrc')),false);assert.equal(readFileSync(join(snapshot,'dsh/workbench/tokens.css'),'utf8'),'body {}');
  const first=join(base,'first'),second=join(base,'second');await restoreAppSnapshot({store,name:'maya/checkpoint',instance:first});await restoreAppSnapshot({store,name:'maya/checkpoint',instance:second});
  assert.deepEqual(JSON.parse(readFileSync(join(first,'app-update.json'),'utf8')),{offer});
  assert.equal(readFileSync(join(first,'dsh/workbench/authoring.md'),'utf8'),`[template](${first}/runtime-app/Worka.app/template.ts)`);
  assert.equal(JSON.parse(readFileSync(join(first,'relay/codex-dsh-links.json'))).thread,'thread-1');
  assert.equal(JSON.parse(readFileSync(join(first,'codex-home/sessions/one.jsonl'))).cwd,first+'/workspace');
  assert.equal(JSON.parse(readFileSync(join(first,'relay/claude-dsh-links.json'))).thread,'claude-1');
  const copiedCodex=new DatabaseSync(join(first,'codex-home/state_5.sqlite'),{readOnly:true});assert.equal(copiedCodex.prepare('SELECT cwd FROM threads').get().cwd,first+'/workspace');copiedCodex.close();
  writeFileSync(join(first,'relay/codex-dsh-links.json'),'{}');assert.equal(JSON.parse(readFileSync(join(second,'relay/codex-dsh-links.json'))).thread,'thread-1');
  const corruptCodex=new DatabaseSync(join(snapshot,'codex-home/state_5.sqlite'));corruptCodex.exec('CREATE TABLE unexpected(value TEXT)');corruptCodex.close();
  await assert.rejects(validateAppSnapshot({store,name:'maya/checkpoint'}),/Codex database formats differ/);
  const resetCodex=new DatabaseSync(join(snapshot,'codex-home/state_5.sqlite'));resetCodex.exec('DROP TABLE unexpected');resetCodex.close();
  const altered=new DatabaseSync(join(snapshot,'dsh/workbench/state.sqlite'));altered.exec('PRAGMA user_version=9');altered.close();
  const manifestPath=join(snapshot,'manifest.json'), manifest=JSON.parse(readFileSync(manifestPath,'utf8'));manifest.format.dshSqlite=9;writeFileSync(manifestPath,JSON.stringify(manifest));
  await assert.rejects(validateAppSnapshot({store,name:'maya/checkpoint'}),/Installed App rejected/);
  const reset=new DatabaseSync(join(snapshot,'dsh/workbench/state.sqlite'));reset.exec('PRAGMA user_version=1');reset.close();manifest.format.dshSqlite=1;writeFileSync(manifestPath,JSON.stringify(manifest));
  writeFileSync(join(runtime,'node_modules/@realiz3r/worka/dist/record-worker-runtime.js'),'changed');
  await assert.rejects(validateAppSnapshot({store,name:'maya/checkpoint'}),/format differs/);
});

test('saving a running or unmanaged app is refused before snapshot creation',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'worka-app-stopped-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const source=join(dir,'instance'),store=join(dir,'snapshots');mkdirSync(source);
  await assert.rejects(saveAppSnapshot({store,name:'case/unmanaged',instance:source}),/Not a managed Desktop instance/);
  writeFileSync(join(source,'instance.json'),JSON.stringify({version:1,surface:'app',instance:source,pid:process.pid,appPath:'/unused'}));
  await assert.rejects(saveAppSnapshot({store,name:'case/live',instance:source}),/still running/);
  assert.equal(existsSync(join(store,'case/live')),false);
});

test('saving refuses an instance held open despite stopped metadata',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'worka-app-open-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const source=join(dir,'instance'),store=join(dir,'snapshots');mkdirSync(source);
  writeFileSync(join(source,'instance.json'),JSON.stringify({version:1,surface:'app',instance:source,pid:1,appPath:'/unused'}));
  const path=join(source,'open');writeFileSync(path,'keep');const fd=openSync(path,'r');
  try {await assert.rejects(saveAppSnapshot({store,name:'case/open',instance:source}),/instance files are closed/);}
  finally {closeSync(fd);}
  assert.equal(existsSync(join(store,'case/open')),false);
});

test('rejects symlinked owned directories',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'worka-app-owned-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const source=join(dir,'instance');mkdirSync(source);symlinkSync(dir,join(source,'codex-home'));
  await assert.rejects(saveAppSnapshot({store:join(dir,'snapshots'),name:'x',instance:source}),/must not be a symlink/);
});

test('App snapshot records only an explicitly selected default and ignores stale Home preferences',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'worka-app-model-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  mkdirSync(join(dir,'dsh/workbench'),{recursive:true});mkdirSync(join(dir,'dsh/profiles/web'),{recursive:true});
  const db=new DatabaseSync(join(dir,'dsh/workbench/state.sqlite'));db.exec('CREATE TABLE u_workbench_states(key TEXT PRIMARY KEY,value TEXT)');
  writeFileSync(join(dir,'desktop.patch.json'),'[]');
  writeFileSync(join(dir,'dsh/profiles/web/cordis.patch.yml'),'- id: agent-default-model\n  config:\n    provider: relay-codex\n    model: default-model\n    reasoningEffort: high\n');
  writeFileSync(join(dir,'preferences.json'),JSON.stringify({modelSelected:false}));
  assert.equal(selectedAppModel(dir),null);
  writeFileSync(join(dir,'preferences.json'),JSON.stringify({modelSelected:true}));
  assert.equal(selectedAppModel(dir),'relay-codex/default-model/high');
  db.prepare('INSERT INTO u_workbench_states VALUES (?,?)').run('desktop-home-agent',JSON.stringify({value:{modelSelection:{provider:'relay-codex',model:'home-model',reasoningEffort:'low'}}}));
  assert.equal(selectedAppModel(dir),'relay-codex/default-model/high');
  db.prepare('UPDATE u_workbench_states SET value=?').run(JSON.stringify({value:{modelSelection:{provider:'relay-codex',model:'not safe credential value'}}}));
  assert.equal(selectedAppModel(dir),'relay-codex/default-model/high');
  db.close();
});

test('reported session model requires a safe model and session identity together', async () => {
  const base={store:'/unused',name:'x',instance:'/unused'};
  await assert.rejects(saveAppSnapshot({...base,sessionModel:'relay-codex/model/high'}),/required together/);
  await assert.rejects(saveAppSnapshot({...base,sessionModel:'relay-codex/model/high',sessionId:'../escape'}),/Invalid reported/);
  await assert.rejects(saveAppSnapshot({...base,sessionModel:'relay-codex/model?key=secret/high',sessionId:'session-1'}),/Invalid reported/);
});
