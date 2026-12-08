/** Snapshot an isolated installed-Desktop instance while its app and host are stopped. */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync } from 'node:fs';
import { backup, DatabaseSync } from 'node:sqlite';
import { cloneData, credentialFile } from './clone-data-lib.mjs';
import { copyTree, dataFormat, snapshotPath } from './snapshot-lib.mjs';
import { personaAppFingerprint } from './persona-app-bundle.mjs';
import { parseDocument } from 'yaml';
const repoRoot=resolve(import.meta.dirname,'..');
const excluded=new Set(['Cache','Code Cache','Cookies','Cookies-journal','Session Storage','Local Storage','Local State','GPUCache','DawnGraphiteCache','DawnWebGPUCache','blob_storage','IndexedDB','WebStorage','Shared Dictionary','Network Persistent State','Trust Tokens','Trust Tokens-journal','DIPS','DIPS-wal','SingletonCookie','SingletonLock','SingletonSocket','desktop.log','persona-app.log','instance.json','.worka-lifecycle-probe','auth.json','config.toml','.npmrc','.netrc','.git-credentials','github-auth.json','worka-bundle-backups','app-downloads']);
function shouldExclude(root,path) {
  const rel=relative(root,path), segments=rel.split('/'), name=basename(path);
  const allowed=new Set(['dsh','workspace','desktops','relay','codex-home','agents','components','preferences.json','release.json','desktop-sources.json']);
  if(!allowed.has(segments[0]))return true;
  if(segments.some(s=>excluded.has(s)) || credentialFile(name))return true;
  if(rel==='dsh/workbench' || rel.startsWith('dsh/profiles/web/node_modules'))return true;
  if(segments[0]==='codex-home' && segments.length>1 && !/^(?:sessions|archived_sessions|state_\d+\.sqlite|session_index\.jsonl|dsh-input-images|visualizations)$/.test(segments[1]))return true;
  return false;
}
function bundle(appPath) {
  const read=path=>JSON.parse(readFileSync(path,'utf8'));
  const runtime=join(appPath,'Contents/Resources/runtime');
  const release=read(join(runtime,'release.json')), worka=read(join(runtime,'node_modules/@realiz3r/worka/package.json'));
  const dsh=read(join(runtime,'node_modules/@deepseek-ai/dsh-session-format/package.json'));
  const files=['node_modules/@realiz3r/worka/dist/record-worker-runtime.js','node_modules/@realiz3r/worka/dist/execution-worker-runtime.js'];
  const hashes=Object.fromEntries(files.map(file=>[file,createHash('sha256').update(readFileSync(join(runtime,file))).digest('hex')]));
  return {releaseVersion:release.version,dataVersion:release.dataVersion,workaVersion:worka.version,workaDesktop:worka.workaDesktop,dshSession:dsh.version,hashes};
}
/** Record native session database format without recording any row contents. */
function codexFormats(root) {
  const home=join(root,'codex-home');
  if(!existsSync(home))return {};
  return Object.fromEntries(readdirSync(home).filter(name=>/^state_\d+\.sqlite$/.test(name)).sort().map(name=>{
    const db=new DatabaseSync(join(home,name),{readOnly:true,timeout:10000});
    try {
      const schema=db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type,name").all();
      return [name,{userVersion:Number(db.prepare('PRAGMA user_version').get().user_version),applicationId:Number(db.prepare('PRAGMA application_id').get().application_id),schemaHash:createHash('sha256').update(JSON.stringify(schema)).digest('hex')}];
    } finally {db.close();}
  }));
}
/** Read only the explicitly selected Desktop default, not an effective session selection. */
export function selectedAppModel(instance) {
  const valid = value => {
    const part = x => typeof x === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(x);
    if (!value || !part(value.provider) || !part(value.model)
      || (value.reasoningEffort !== undefined && !part(value.reasoningEffort))) return null;
    return [value.provider, value.model, value.reasoningEffort].filter(Boolean).join('/');
  };
  try {
    const preferences=JSON.parse(readFileSync(join(instance,'preferences.json'),'utf8'));
    if(preferences.modelSelected !== true) return null;
    const desktopPatch=JSON.parse(readFileSync(join(instance,'desktop.patch.json'),'utf8'));
    if(!Array.isArray(desktopPatch) || desktopPatch.some(entry=>entry?.id==='agent-default-model'))return null;
    const doc=parseDocument(readFileSync(join(instance,'dsh/profiles/web/cordis.patch.yml'),'utf8'),{uniqueKeys:true});
    if(doc.errors.length || doc.warnings.length)return null;
    const entries=doc.toJS();
    if(!Array.isArray(entries))return null;
    const rows=entries.filter(entry=>entry?.id==='agent-default-model');
    if(rows.length!==1 || rows[0].disabled===true)return null;
    return valid(rows[0].config);
  } catch { return null; }
}
/** Probe the selected installed App's actual storage workers against disposable copies.
 * Any schema change is rejected: snapshots are caches and are never migrated.
 */
export async function assertHostCompatibility(data,appPath) {
  const tmp=mkdtempSync(join(tmpdir(),'worka-app-schema-'));
  try {
    for(const name of ['state.sqlite','executions.sqlite']) {
      const source=join(data,name); if(!existsSync(source))throw Error(`App snapshot has no ${name}; replay the story`);
      const db=new DatabaseSync(source,{readOnly:true,timeout:10000});
      try {await backup(db,join(tmp,name));}finally{db.close();}
    }
    const before=dataFormat(tmp), runtime=join(appPath,'Contents/Resources/runtime');
    const program=`import {pathToFileURL} from 'node:url';
const [r,e,d]=process.argv.slice(1);
const a=await import(pathToFileURL(r)); const b=await import(pathToFileURL(e));
const record=new a.SqliteRecordRuntime(d+'/state.sqlite'); record.close();
b.openExecutionWorkerRuntime(d+'/executions.sqlite'); b.closeExecutionWorkerRuntime();`;
    const nodeBinary=existsSync(join(runtime,'bin/node')) ? join(runtime,'bin/node') : join(appPath,'Contents/MacOS/Worka');
    const probe=spawnSync(nodeBinary,['--input-type=module','-e',program,join(runtime,'node_modules/@realiz3r/worka/dist/record-worker-runtime.js'),join(runtime,'node_modules/@realiz3r/worka/dist/execution-worker-runtime.js'),tmp],{encoding:'utf8',timeout:30000,env:{...process.env,ELECTRON_RUN_AS_NODE:'1'}});
    if(probe.status!==0)throw Error('Installed App rejected snapshot data format; replay the story with this App');
    if(JSON.stringify(before)!==JSON.stringify(dataFormat(tmp)))throw Error('Installed App would migrate snapshot data; replay the story with this App');
  }finally{rmSync(tmp,{recursive:true,force:true});}
}
function stopped(instance) {
  for(const path of [instance,join(instance,'dsh'),join(instance,'dsh/workbench'),join(instance,'codex-home'),join(instance,'relay')]) {
    try {if(lstatSync(path).isSymbolicLink())throw Error(`Desktop state directory must not be a symlink: ${path}`);}
    catch(error) {if(error.code!=='ENOENT')throw error;}
  }
  if(!existsSync(join(instance,'instance.json')))throw Error('Not a managed Desktop instance; refusing snapshot');
  const meta=JSON.parse(readFileSync(join(instance,'instance.json'),'utf8'));
  if(meta.surface!=='app'||meta.version!==1||resolve(meta.instance)!==instance)throw Error('Invalid Desktop instance metadata');
  if(meta.pid>1)try {process.kill(meta.pid,0);throw Error('Desktop is still running; stop it before saving');}catch(e){if(e.code!=='ESRCH')throw e;}
  const processList=spawnSync('ps',['-Ao','pid=,command='],{encoding:'utf8'});
  if(processList.status!==0 || processList.stdout.split('\n').some(line=>line.includes(join(instance,'desktop.patch.json')) && line.includes('dsh/lib/bin.js')))throw Error('Desktop host may still be running; refusing snapshot');
  const open=spawnSync('lsof',['+D',instance],{encoding:'utf8',timeout:120000});
  if(open.error || open.status!==1 || open.stdout.trim() || open.stderr.trim())throw Error('Cannot verify all instance files are closed; refusing snapshot');
  return meta;
}
async function copyApp(from,to,pathTo=to) {
  await copyTree(from,to,from,pathTo,{sessionDirectory:join(from,'dsh/sessions'),exclude:path=>shouldExclude(from,path)});
  await cloneData(join(from,'dsh/workbench'),join(to,'dsh/workbench'),{omitConnection:true,pathFrom:from,pathTo});
  // Preserve only a settled, non-sensitive discovery result. A pending App
  // intent depends on excluded downloads and recovery artifacts and must not
  // be silently replayed in another instance.
  const update=join(from,'app-update.json');
  if (existsSync(update)) {
    const entry=lstatSync(update);
    if (!entry.isFile() || entry.isSymbolicLink() || entry.size>8192) throw Error('Invalid App update snapshot state');
    const state=JSON.parse(readFileSync(update,'utf8')), offer=state?.offer;
    const version=value=>typeof value==='string' && /^\d+\.\d+\.\d+$/.test(value);
    if (!state?.intent && offer && version(offer.current) && ['current','available','completed'].includes(offer.status)
      && (offer.target===undefined || version(offer.target)) && (offer.status!=='available' || version(offer.target))
      && (offer.checkedAt===undefined || Number.isSafeInteger(offer.checkedAt) && offer.checkedAt>=0)) {
      const saved={current:offer.current,status:offer.status,...(offer.target ? {target:offer.target} : {}),...(offer.checkedAt!==undefined ? {checkedAt:offer.checkedAt} : {})};
      writeFileSync(join(to,'app-update.json'),JSON.stringify({offer:saved})+'\n',{mode:0o600});
    }
  }
}
export async function saveAppSnapshot({store,name,instance,persona,step,note,parent,sessionModel,sessionId}) {
  if ((sessionModel === undefined) !== (sessionId === undefined)) throw Error('Both --session-model and --session-id are required together');
  if (sessionModel !== undefined && (!/^[A-Za-z0-9._-]{1,128}\/[A-Za-z0-9._-]{1,128}(?:\/[A-Za-z0-9._-]{1,128})?$/.test(sessionModel) || !/^[A-Za-z0-9._:-]{1,128}$/.test(sessionId))) throw Error('Invalid reported session model or session ID');
  instance=resolve(instance);const meta=stopped(instance), target=snapshotPath(store,name);
  if(existsSync(target))throw Error(`Snapshot ${name} already exists`);
  if(target===instance||target.startsWith(instance+'/')||instance.startsWith(target+'/'))throw Error('App and snapshot directories overlap');
  mkdirSync(dirname(target),{recursive:true});const tmp=`${target}.tmp-${process.pid}`;
  try { lstatSync(tmp); throw Error(`Temporary snapshot already exists: ${tmp}`); }
  catch(error) { if(error.code!=='ENOENT')throw error; }
  try {
    await copyApp(instance,tmp,target);
    const format=dataFormat(join(tmp,'dsh/workbench'));
    const actualApp=meta.runtimeRoot ? resolve(meta.runtimeRoot,'../../..') : meta.appPath;
    const appIdentity=bundle(actualApp), fingerprint=personaAppFingerprint(actualApp);
    if(!meta.appFingerprint || meta.appFingerprint!==fingerprint || personaAppFingerprint(meta.appPath)!==fingerprint || JSON.stringify(bundle(meta.appPath))!==JSON.stringify(appIdentity))throw Error('The source or running App bundle changed; retain the original bundle to snapshot safely');
    await assertHostCompatibility(join(tmp,'dsh/workbench'),actualApp);
    const selectedDefault=selectedAppModel(instance), model=sessionModel ?? selectedDefault;
    const manifest={version:1,surface:'app',app:appIdentity,appFingerprint:fingerprint,format,codexFormats:codexFormats(tmp),model,modelSource:sessionModel ? 'home-session-reported' : selectedDefault ? 'desktop-default' : null,...(sessionId ? {modelSessionId:sessionId} : {}),persona:persona??null,step:step??null,note:note??null,parent:parent??null,createdAt:new Date().toISOString(),commit:execFileSync('git',['rev-parse','HEAD'],{cwd:repoRoot,encoding:'utf8'}).trim(),appPath:meta.appPath,cdpPort:meta.cdpPort};
    writeFileSync(join(tmp,'manifest.json'),JSON.stringify(manifest,null,2)+'\n',{mode:0o600});renameSync(tmp,target);return manifest;
  }catch(error){rmSync(tmp,{recursive:true,force:true});throw error;}
}
export async function validateAppSnapshot({store,name,appPath}) {
  const source=snapshotPath(store,name),m=JSON.parse(readFileSync(join(source,'manifest.json'),'utf8'));
  if(m.version!==1||m.surface!=='app')throw Error('Not an App snapshot; replay the story');
  if(!m.appFingerprint || personaAppFingerprint(appPath??m.appPath)!==m.appFingerprint || JSON.stringify(bundle(appPath??m.appPath))!==JSON.stringify(m.app))throw Error('Installed App format differs; replay the story with this App');
  if(JSON.stringify(dataFormat(join(source,'dsh/workbench')))!==JSON.stringify(m.format))throw Error('Snapshot database formats differ; replay the story');
  if(!m.codexFormats || JSON.stringify(codexFormats(source))!==JSON.stringify(m.codexFormats))throw Error('Snapshot Codex database formats differ; replay the story');
  await assertHostCompatibility(join(source,'dsh/workbench'),appPath??m.appPath);
  return m;
}
export async function restoreAppSnapshot({store,name,instance,appPath}) {
  const m=await validateAppSnapshot({store,name,appPath}), from=snapshotPath(store,name);instance=resolve(instance);
  if(existsSync(instance))throw Error('App restore requires a fresh instance directory');
  if(instance===from||instance.startsWith(from+'/')||from.startsWith(instance+'/'))throw Error('App and snapshot directories overlap');
  try{await copyApp(from,instance);}catch(error){rmSync(instance,{recursive:true,force:true});throw error;}
  return m;
}
