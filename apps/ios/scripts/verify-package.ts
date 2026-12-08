/** Opt-in local archive acceptance. Owns a disposable DSH profile; no model calls. */
import {spawn} from 'node:child_process';
import {mkdir,mkdtemp,readFile,writeFile,open} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {createServer} from 'node:net';
import {pathToFileURL} from 'node:url';
const root=resolve(import.meta.dir,'../../..');
const archive=process.argv[2] && resolve(process.argv[2]);
if(!archive?.endsWith('.tgz'))throw new Error('Supply the local connector .tgz archive');
const workaArgument=process.argv.indexOf('--worka-archive');
const workaArchive=workaArgument<0?undefined:resolve(process.argv[workaArgument+1]??'');
if(workaArchive&&!workaArchive.endsWith('.tgz'))throw new Error('Supply a Worka .tgz after --worka-archive');
await mkdir(join(root,'.verification'),{recursive:true});
const base=await mkdtemp(join(root,'.verification/ios-package-'));
const home=join(base,'dsh-home'),data=join(base,'data'),workspace=join(base,'workspace');
for(const directory of [home,data,workspace])await mkdir(directory,{recursive:true});
const env={PATH:process.env.PATH,TMPDIR:process.env.TMPDIR,LANG:process.env.LANG,DSH_HOME:home,WORKA_UPDATE_DEFAULTS:join(base,'no-update-defaults.json'),WORKA_REPLAY:'',
  npm_config_fetch_timeout:'15000',npm_config_fetch_retries:'1',
  ...(process.env.WORKA_PACKAGE_OFFLINE==='1'?{npm_config_offline:'true'}:{})};
const cli=join(root,'node_modules/@deepseek-ai/dsh/lib/bin.js');
async function command(args:string[],logName:string,executable='node',extraEnv:Record<string,string>={}){
  const log=await open(join(base,logName),'a',0o600);
  try {
    const child=spawn(executable,args,{cwd:workspace,env:{...env,...extraEnv},detached:true,stdio:['ignore',log.fd,log.fd]});
    const code=await new Promise<number|null>((done,fail)=>{
      const timer=setTimeout(()=>{if(child.pid)try{process.kill(-child.pid,'SIGKILL')}catch{}},120000);
      child.once('error',error=>{clearTimeout(timer);fail(error)});
      child.once('exit',code=>{clearTimeout(timer);done(code)});
    });
    if(code!==0)throw new Error(`${logName} failed (${code}); inspect private log`);
  }finally{await log.close();}
}
const port=await new Promise<number>((done,fail)=>{const server=createServer();server.on('error',fail);server.listen(0,'127.0.0.1',()=>{const port=(server.address() as {port:number}).port;server.close(()=>done(port));});});
const patch=join(base,'patch.json');
await writeFile(patch,JSON.stringify(workaArchive?[
  {id:'workbench-sqlite',config:{path:join(data,'state.sqlite')}},
  {id:'workbench',config:{dataRoot:data,workspaceRoot:workspace,bunPath:process.execPath,desktopNotifications:false}},
  {id:'workbench-extensions',config:{bunPath:process.execPath}},
]:[{insert:[
  {id:'workbench-sqlite',name:join(root,'node_modules/@deepseek-ai/dsh-storage-sqlite/lib/index.js'),config:{path:join(data,'state.sqlite')}},
  {id:'workbench',name:join(root,'dist/plugin.js'),config:{dataRoot:data,workspaceRoot:workspace,bunPath:process.execPath,desktopNotifications:false}},
  {id:'workbench-extensions',name:join(root,'dist/bundled.js'),config:{bunPath:process.execPath}},
]}]));
let child:ReturnType<typeof spawn>|undefined,log:Awaited<ReturnType<typeof open>>|undefined, logPath:string|undefined;
const alive=()=>!!child && child.exitCode===null && child.signalCode===null;
async function stop(){
  if(child?.pid && alive()){
    process.kill(-child.pid,'SIGTERM');
    const end=Date.now()+15000;
    while(alive()&&Date.now()<end)await Bun.sleep(100);
    if(alive()){process.kill(-child.pid,'SIGKILL');throw new Error('Host did not shut down cleanly');}
  }
  await log?.close();log=undefined;
  if(logPath){const path=logPath;logPath=undefined;const output=await readFile(path,'utf8');if(/fatal load failure|CoreStoreClosedError/.test(output))throw new Error('Host shutdown reported a fatal error; inspect private stage log');}
}
async function rpc(method:string,input:unknown){
  const connection=JSON.parse(await readFile(join(data,'connection.json'),'utf8'));
  const response=await fetch(connection.url,{method:'POST',headers:{'content-type':'application/json','x-workbench-token':connection.token},body:JSON.stringify({protocolVersion:connection.protocolVersion,method,input})});
  if(!response.ok)throw new Error(`RPC ${method} failed: ${response.status}`);
  const result=await response.json();return result.data;
}
async function boot(stage:string){
  logPath=join(base,`${stage}.log`);log=await open(logPath,'a',0o600);
  child=spawn('node',[cli,'--profile','web','--patch',patch,'--port',String(port),'--no-open'],{cwd:workspace,env,detached:true,stdio:['ignore',log.fd,log.fd]});
  const end=Date.now()+120000;
  while(Date.now()<end){
    if(!alive())throw new Error(`${stage} host exited`);
    try{if(Array.isArray(await rpc('desktop.list',{})))return;}catch{}
    await Bun.sleep(300);
  }
  throw new Error(`${stage} readiness timeout`);
}
const check=(value:unknown,message:string)=>{if(!value)throw new Error(message);};
try{
  console.log(JSON.stringify({base,stage:'installing'}));
  await command([cli,'plugin','--profile','web','add',archive,...(workaArchive?[workaArchive]:[])],'install.log');
  const profile=join(home,'profiles/web');
  const pkg=JSON.parse(await readFile(join(profile,'node_modules/@worka-local/mobile/package.json'),'utf8'));
  check(pkg.exports==='./dist/index.js','Installed entry is not compiled JavaScript');
  await boot('installed');
  const desktop=await rpc('desktop.create',{name:'Mobile package acceptance'});
  const note=await rpc('note.create',{desktopId:desktop.id,name:'Mobile package persistence',initialState:{installationFixture:true}});
  await writeFile(join(base,'note.json'),JSON.stringify(note));
  if(process.argv.includes('--rapid-close')){
    await stop();
    const result={base,workaArchiveInstalled:!!workaArchive,rapidClose:true,shutdownClean:true,modelConfigured:false};
    await writeFile(join(base,'result.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result));
  }else{
  const installedRoot=join(profile,'node_modules/@worka-local/mobile');
  const manifest=JSON.parse(await readFile(join(installedRoot,'worka.json'),'utf8'));
  const files=await Promise.all(manifest.files.map(async(path:string)=>({path:path.replace(/^template\//,''),content:await readFile(join(installedRoot,path),'utf8')})));
  const initialCode=await rpc('code.get',{noteId:note.id});
  await rpc('code.save',{activate:false,noteId:note.id,files,baseVersion:initialCode.draftVersion});
  await rpc('code.activate',{noteId:note.id});
  const activeCode=await rpc('code.get',{noteId:note.id});
  check(activeCode.status==='ready'&&activeCode.activeVersion,'Installed template did not activate');
  console.log(JSON.stringify({stage:'template-active',base}));
  const credentialFile=join(base,'credential.json');
  await command([join(profile,'node_modules/@worka-local/mobile/dist/admin.js'),'enroll-fake',join(data,'worka-mobile/ledger.sqlite'),note.id,credentialFile],'enroll.log');
  const credential=JSON.parse(await readFile(credentialFile,'utf8'));
  const info=async()=>{const response=await fetch(`http://127.0.0.1:${port}/worka-mobile/v1/info`,{headers:{authorization:`Bearer ${credential.token}`}});return {status:response.status,value:response.ok?await response.json():undefined};};
  const first=await info();check(first.status===200&&first.value.noteId===note.id,'Installed native route not bound to enrolled note');
  // Synthetic evidence is restricted to this owned fixture. It does not certify
  // real user-message authorization, which remains a separate model-backed gate.
  const fixture=join(base,'native-fixture.json'),seed=join(base,'seed.mjs');
  await writeFile(seed,`
    import {readFileSync,writeFileSync} from 'node:fs';
    import {MobileLedger} from ${JSON.stringify(pathToFileURL(join(installedRoot,'dist/ledger.js')).href)};
    const credential=JSON.parse(readFileSync(${JSON.stringify(credentialFile)},'utf8'));
    const ledger=new MobileLedger(${JSON.stringify(join(data,'worka-mobile/ledger.sqlite'))});
    try{
      ledger.setScope(credential.deviceId,'fake-list');
      const dueAt=new Date(Math.floor((Date.now()+3600000)/1000)*1000).toISOString().replace('.000Z','Z');
      const action=ledger.authorizeAndEnqueue(credential.deviceId,'package-synthetic-request',{title:'Synthetic reinstall test',dueAt,timeZone:'UTC',listRef:'fake-list'},{sessionId:'synthetic-session',messageId:'synthetic-message',kind:'explicit-request'});
      writeFileSync(${JSON.stringify(fixture)},JSON.stringify({url:${JSON.stringify(`http://127.0.0.1:${port}`)},token:credential.token,requestId:action.requestId,localDataPath:${JSON.stringify(join(base,'native-client'))}}),{mode:0o600,flag:'wx'});
    }finally{ledger.close();}
  `);
  await command([seed],'seed.log');
  await command(['test','--package-path',join(root,'apps/ios'),'--filter','NativeHTTPTests'],'native-before.log','swift',{WORKA_MOBILE_TEST_CONFIG:fixture});
  const fixtureData=JSON.parse(await readFile(fixture,'utf8'));
  const readAction=async()=>{const response=await fetch(`http://127.0.0.1:${port}/worka-mobile/v1/actions/${fixtureData.requestId}`,{headers:{authorization:`Bearer ${credential.token}`}});check(response.ok,'Action read failed');return response.json();};
  const saved=await readAction();check(saved.status==='succeeded','Native Fake receipt was not accepted');

  await stop();await boot('restarted');
  const second=await info();check(second.status===200&&second.value.deviceId===first.value.deviceId,'Device binding did not survive restart');
  check((await rpc('note.read',{noteId:note.id})).id===note.id,'Note missing after restart');
  check((await rpc('code.get',{noteId:note.id})).activeVersion===activeCode.activeVersion,'Active template changed after restart');
  await stop();await command([cli,'plugin','--profile','web','remove','@worka-local/mobile'],'remove.log');
  await boot('removed');
  check((await info()).status===404,'Removed plugin route is still mounted');
  check((await rpc('note.read',{noteId:note.id})).id===note.id,'Package removal deleted the note');
  check((await rpc('code.get',{noteId:note.id})).activeVersion===activeCode.activeVersion,'Package removal erased activated source');
  await stop();
  await command([cli,'plugin','--profile','web','add',archive],'reinstall.log');
  await boot('reinstalled');
  const restored=await readAction();
  check(restored.status==='succeeded'&&restored.attemptId===saved.attemptId,'Reinstall changed the execution result or attempt');
  await command(['test','--package-path',join(root,'apps/ios'),'--filter','NativeHTTPTests'],'native-after.log','swift',{WORKA_MOBILE_TEST_CONFIG:fixture,WORKA_MOBILE_TEST_REPLAY:'1'});
  check((await rpc('code.get',{noteId:note.id})).activeVersion===activeCode.activeVersion,'Reinstall changed the note source');
  await stop();
  const result={base,reinstalled:true,successfulActionPreserved:true,nativeFakeObjectCount:1,workaArchiveInstalled:!!workaArchive,installed:true,templateActivated:true,restarted:true,removed:true,notePreserved:true,devicePreserved:true,shutdownClean:true,modelConfigured:false};
  await writeFile(join(base,'result.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result));
  }
}finally{await stop();}
