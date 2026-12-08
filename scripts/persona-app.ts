/** Launch a checkout-built Desktop App with an instance-owned data and native-session home. */
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, cpSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createServer } from 'node:net';
import { clearPersonaCredential, refreshPersonaCredential, writePersonaGitHubCredential } from './persona-credentials';
import { personaAppFingerprint } from './persona-app-bundle.mjs';
import { personaRelayEnvironment } from './persona-relay';
import { assertPersonaInstanceLocation } from './persona-instance-path';

type Meta={version:1;surface:'app';instance:string;checkout?:string;pid:number;started:string;port:number;cdpPort:number;appPath:string;appVersion:string;appFingerprint:string;runtimeRoot:string;model?:string};
const checkout=resolve(import.meta.dir,'..');
const actualHome=homedir();
function plist(appPath:string,key:string) { const p=spawnSync('plutil',['-extract',key,'raw',join(appPath,'Contents/Info.plist')],{encoding:'utf8'}); if(p.status!==0) throw Error(`Invalid Desktop bundle: ${key}`);return p.stdout.trim(); }
export function checkoutApp() {return join(checkout,'artifacts/desktop/mac-arm64/Worka.app');}
function started(pid:number) { const p=spawnSync('ps',['-p',String(pid),'-o','lstart='],{encoding:'utf8'}); return p.status===0 ? p.stdout.trim() : ''; }
function running(meta:Meta) { const p=spawnSync('ps',['-p',String(meta.pid),'-o','lstart=','-o','command='],{encoding:'utf8'}); const roots=[meta.instance,physicalPath(meta.instance)]; return p.status===0 && !!meta.started && p.stdout.trimStart().startsWith(meta.started) && roots.some(root=>p.stdout.includes(join(root,'runtime-app/Worka.app/Contents/MacOS/'))); }
function readMeta(dir:string):Meta|undefined { const path=join(dir,'instance.json'); return existsSync(path) ? JSON.parse(readFileSync(path,'utf8')) : undefined; }
function assertCheckout(meta:Meta) {if(meta.checkout && resolve(meta.checkout)!==checkout)throw Error('Desktop instance belongs to another checkout');}
function ownedDirectory(path:string) {
  if(existsSync(path) && lstatSync(path).isSymbolicLink()) throw Error(`Instance directory must not be a symlink: ${path}`);
  mkdirSync(path,{recursive:true,mode:0o700});
}
function inside(root:string,path:string) {const rel=relative(root,path);return rel==='' || (!rel.startsWith('..'+sep) && rel!=='..' && !rel.startsWith(sep));}
function physicalPath(path:string):string {
  if(existsSync(path))return realpathSync(path);
  const parent=dirname(path);return parent===path ? path : join(physicalPath(parent),basename(path));
}
export function verifyWorkspace(instance:string) {
  const path=join(instance,'preferences.json'); if(!existsSync(path))return;
  const workspace=JSON.parse(readFileSync(path,'utf8')).workspace;
  const physicalRoot=realpathSync(instance), selected=workspace ? resolve(workspace) : '';
  if(workspace && (!(inside(instance,selected) || inside(physicalRoot,selected)) || !inside(physicalRoot,physicalPath(selected))))
    throw Error('Desktop workspace must be inside the isolated instance');
}
/** Child agents receive no ambient state paths or credentials. */
export function personaAppEnvironment(instance:string,ambient:NodeJS.ProcessEnv=process.env):NodeJS.ProcessEnv {
  const home=join(instance,'home');
  // Keep only basic process/locale settings and the two explicitly supported
  // verification modes. Provider keys and configuration overrides must not
  // redirect this Desktop to another identity or data directory.
  const allowed=['PATH','LANG','LANGUAGE','LC_ALL','LC_CTYPE','TZ','WORKA_DIAGNOSTICS_ONLY','WORKA_REPLAY'];
  const inherited=Object.fromEntries(allowed.filter(key=>ambient[key]!==undefined).map(key=>[key,ambient[key]]));
  if (ambient.WORKA_DIAGNOSTICS_ONLY==='1' && ambient.WORKA_DIAGNOSTICS_RESUME_UPDATES==='1') inherited.WORKA_DIAGNOSTICS_RESUME_UPDATES='1';
  const env:NodeJS.ProcessEnv={...personaRelayEnvironment(instance,inherited), HOME:home, DSH_HOME:join(instance,'dsh'),
    WORKA_DESKTOP_DATA_DIR:instance,CODEX_HOME:join(instance,'codex-home'),CLAUDE_CONFIG_DIR:join(instance,'claude-home'),
    TMPDIR:join(home,'tmp'),XDG_CONFIG_HOME:join(home,'config'),XDG_CACHE_HOME:join(home,'cache'),XDG_DATA_HOME:join(home,'data')};
  const localFeedRoot=ambient.WORKA_UPDATE_E2E_LOCAL_FEED_DIR;
  if (localFeedRoot) {
    if (!isAbsolute(localFeedRoot)) throw Error('Isolated local update feed root must be an absolute path');
    env.WORKA_UPDATE_E2E_LOCAL_FEED_DIR=localFeedRoot;
  }
  if (ambient.WORKA_PERSONA_HTTP_PROXY) {
    const proxy=new URL(ambient.WORKA_PERSONA_HTTP_PROXY);
    if ((ambient.WORKA_DIAGNOSTICS_ONLY!=='1' && !localFeedRoot) || proxy.protocol!=='http:' || proxy.hostname!=='127.0.0.1' || !proxy.port || proxy.username || proxy.password || proxy.pathname!=='/' || proxy.search || proxy.hash) throw Error('Isolated network fault proxy must be loopback in diagnostic mode');
    env.HTTPS_PROXY=proxy.origin;env.NODE_USE_ENV_PROXY='1';env.NO_PROXY=localFeedRoot ? '127.0.0.1,localhost,::1,chatgpt.com,api.openai.com' : '127.0.0.1,localhost,::1';
    if (localFeedRoot && ambient.WORKA_PERSONA_EXTRA_CA_CERTS) {
      const caCert=resolve(ambient.WORKA_PERSONA_EXTRA_CA_CERTS);
      if (!inside(resolve(localFeedRoot),caCert)) throw Error('Isolated local feed CA certificate must be inside the local feed directory');
      env.NODE_EXTRA_CA_CERTS=caCert;
    }
  }
  return env;
}
async function freePort() {return new Promise<number>((ok,fail)=>{const s=createServer();s.once('error',fail);s.listen(0,'127.0.0.1',()=>{const a=s.address();if(!a||typeof a==='string')return fail(Error('No debugging port'));s.close(()=>ok(a.port));});});}
/** A reachable CDP endpoint is not sufficient: it must be this App's listener. */
export function appOwnsCdpPort(pid:number,port:number):boolean {
  if(!Number.isSafeInteger(pid)||pid<1||!Number.isInteger(port)||port<1||port>65535)throw Error('Invalid CDP listener identity');
  const result=spawnSync('/usr/sbin/lsof',['-nP',`-iTCP:${port}`,'-sTCP:LISTEN','-Fp'],{encoding:'utf8',timeout:10000});
  if(result.status===1 && !result.stdout.trim() && !result.stderr.trim())return false;
  if(result.status!==0 || result.stderr.trim())throw Error('Cannot verify CDP listener ownership');
  const pids=result.stdout.split('\n').filter(line=>line.startsWith('p')).map(line=>Number(line.slice(1)));
  if(!pids.length || pids.some(value=>!Number.isSafeInteger(value)||value<1))throw Error('Cannot verify CDP listener ownership');
  if(pids.some(value=>value!==pid))throw Error(`CDP port ${port} is owned by another process`);
  return true;
}
function alive(pid:number) {try {process.kill(pid,0);return true;}catch(error){if((error as NodeJS.ErrnoException).code==='ESRCH')return false;throw error;}}
function hostRunning(dir:string) {
  const result=spawnSync('ps',['-Ao','pid=,ppid=,command='],{encoding:'utf8'});
  if(result.status!==0)throw Error('Cannot inspect Desktop host processes');
  const patches=[dir,physicalPath(dir)].map(root=>join(root,'desktop.patch.json'));
  return result.stdout.split('\n').some(line=>patches.some(patch=>line.includes(patch)) && line.includes('dsh/lib/bin.js'));
}
export function instanceFilesClosed(dir:string) {
  const open=spawnSync('lsof',['+D',dir],{encoding:'utf8',timeout:120_000});
  return !open.error && open.status===1 && !open.stdout?.trim() && !open.stderr?.trim();
}
export async function waitInstanceFilesClosed(dir:string, check=()=>instanceFilesClosed(dir), attempts=60, delayMs=250) {
  for(let i=0;i<attempts;i++) {
    if(check())return;
    await Bun.sleep(delayMs);
  }
  if(!check())throw Error('Cannot verify all instance files are closed; refusing snapshot or replacement');
}
async function quitPid(pid:number,dir:string) {
  const quit=spawnSync('osascript',['-l','JavaScript','-e',`Application(${pid}).quit()`],{encoding:'utf8',timeout:15000});
  // A process that exits during Apple Event delivery can briefly remain
  // observable while the child-exit event is being reaped.
  if(quit.status!==0) {
    for(let i=0;i<10 && alive(pid);i++) await Bun.sleep(50);
    if(alive(pid))throw Error(`Desktop quit request failed: ${quit.stderr.trim()}`);
  }
  for(let i=0;i<240 && alive(pid);i++) {
    if(i>=20 && !hostRunning(dir)) {
      try {process.kill(pid,i>=28 ? 'SIGKILL' : 'SIGTERM');} catch {}
    }
    await Bun.sleep(250);
  }
  if(alive(pid))throw Error('Desktop did not quit; wait for active work and dismiss any quit dialog');
  if(hostRunning(dir))throw Error('Desktop host remains active; refusing snapshot');
}
async function stop(dir:string) {
  const meta=readMeta(dir); if(!meta || meta.surface!=='app' || resolve(meta.instance)!==dir) throw Error('Missing or invalid app instance metadata');
  assertCheckout(meta);
  if(!Number.isSafeInteger(meta.pid) || meta.pid<=1 || !meta.started)throw Error('Missing or invalid Desktop process identity');
  if(running(meta)) {
    // Target the verified process, rather than the bundle ID shared by app copies.
    await quitPid(meta.pid,dir);
    await waitInstanceFilesClosed(dir);
  } else {
    // An Electron crash can leave the separately detached DSH host alive. Do
    // not let a restore replace its directory, or signal a recycled PID.
    if(alive(meta.pid))throw Error('Desktop process identity does not match; refusing to stop or replace the instance');
    if(hostRunning(dir))throw Error('Desktop host remains active after the App exited; refusing to replace the instance');
  }
  const marker=join(dir,'.persona-app-starting');
  if(existsSync(marker))unlinkSync(marker);
}
export function findUpdatedAppProcesses(output:string, executables:string[]) {
  return output.split('\n').map(line=>/^\s*(\d+)\s+(.*)$/.exec(line)).filter((match):match is RegExpExecArray=>!!match)
    .filter(match=>executables.some(executable=>match[2]===executable || match[2]!.startsWith(executable+' --remote-debugging-port='))).map(match=>Number(match[1]));
}
async function refresh(dir:string, source:string, adopt=false) {
  const previous=readMeta(dir); if(!previous || previous.surface!=='app' || resolve(previous.instance)!==dir)throw Error('Missing or invalid app instance metadata');
  assertCheckout(previous);
  if(!source)throw Error('Refreshing an updated App requires --app with its verified cached bundle');
  const appPath=realpathSync(source), bundle=join(dir,'runtime-app/Worka.app');
  if(!existsSync(bundle) || personaAppFingerprint(bundle)!==personaAppFingerprint(appPath))throw Error('Running and cached updated App bundles differ');
  if(plist(appPath,'CFBundleIdentifier')!=='org.worka.desktop')throw Error('Selected bundle is not Worka Desktop');
  const executable=join(bundle,'Contents/MacOS',plist(bundle,'CFBundleExecutable'));
  const processes=spawnSync('ps',['-Ao','pid=,command='],{encoding:'utf8'}); if(processes.status!==0)throw Error('Cannot inspect Desktop processes');
  const matches=findUpdatedAppProcesses(processes.stdout,[executable,realpathSync(executable)]);
  if(matches.length!==1)throw Error(`Expected one running updated Desktop process; found ${matches.length}`);
  const pid=matches[0]!, startedAt=started(pid); if(!startedAt)throw Error('Updated Desktop process identity is not verified');
  const ownsDebugPort=appOwnsCdpPort(pid,previous.cdpPort);
  if (!adopt && !ownsDebugPort) throw Error('Updated Desktop debugging endpoint is not ready');
  if (ownsDebugPort) {
    const responding=await fetch(`http://127.0.0.1:${previous.cdpPort}/json/version`,{signal:AbortSignal.timeout(5000)}); if(!responding.ok)throw Error('Updated Desktop debugging endpoint is not ready');
  } else {
    if (existsSync(join(dir,'worka-maintenance.json'))) throw Error('Updated Desktop candidate has not completed its health check');
    const connection=JSON.parse(readFileSync(join(dir,'dsh/workbench/connection.json'),'utf8'));
    const url=new URL(connection.url);
    if (url.protocol!=='http:' || !['127.0.0.1','localhost','[::1]'].includes(url.hostname) || !url.port || realpathSync(connection.runtimeRoot)!==realpathSync(join(bundle,'Contents/Resources/runtime/node_modules/@realiz3r/worka'))) throw Error('Updated Desktop host identity is not verified');
    const response=await fetch(url,{method:'POST',headers:{'content-type':'application/json','x-workbench-token':connection.token,origin:url.origin},body:JSON.stringify({protocolVersion:connection.protocolVersion,method:'hostUpdates.get',input:{}}),signal:AbortSignal.timeout(5000)});
    const result=await response.json() as any;
    if (!response.ok || result?.ok!==true || result.data?.current!==plist(bundle,'CFBundleShortVersionString')) throw Error('Updated Desktop host version is not verified');
  }
  const meta:Meta={...previous,pid,started:startedAt,appPath,appVersion:plist(bundle,'CFBundleShortVersionString'),appFingerprint:personaAppFingerprint(bundle),runtimeRoot:join(bundle,'Contents/Resources/runtime')};
  writeFileSync(join(dir,'instance.json'),JSON.stringify(meta,null,2)+'\n',{mode:0o600}); console.log(`Desktop ${dir} adopted updated App ${meta.appVersion}, pid ${pid}`);
}
async function main() {
  const [command,...args]=process.argv.slice(2); let instance='',app='',cdpPort:number|undefined;
  for(let i=0;i<args.length;i++) {const arg=args[i],value=args[++i];if(!value)throw Error(`${arg} needs a value`);if(arg==='--instance')instance=resolve(value);else if(arg==='--app')app=resolve(value);else if(arg==='--cdp-port')cdpPort=Number(value);else throw Error(`Unknown option ${arg}`);}
  if(!instance || !['start','stop','refresh','adopt'].includes(command??''))throw Error('Usage: persona-app.ts start|stop|refresh|adopt --instance DIR [--app BUNDLE] [--cdp-port N]');
  if(command==='stop')return stop(instance);
  if(command==='refresh' || command==='adopt')return refresh(instance,app,command==='adopt');
  assertPersonaInstanceLocation(instance);
  const previous=readMeta(instance); if(previous && (previous.surface!=='app'||resolve(previous.instance)!==instance))throw Error('Invalid app instance metadata');
  if(previous) {
    assertCheckout(previous);
    if(!Number.isSafeInteger(previous.pid)||previous.pid<=1||!previous.started)throw Error('Missing or invalid Desktop process identity');
    if(running(previous))throw Error('Desktop instance is already running');
    if(alive(previous.pid))throw Error('Desktop process identity does not match; refusing to start the instance');
  }
  if(hostRunning(instance))throw Error('Desktop host remains active; refusing to start another host for this instance');
  const source=app || previous?.appPath || checkoutApp();
  if(!existsSync(source))throw Error(`Checkout Desktop App not found at ${source}; run bun run app:build first, or pass --app <bundle>`);
  const appPath=realpathSync(source);
  if(plist(appPath,'CFBundleIdentifier')!=='org.worka.desktop')throw Error('Selected bundle is not Worka Desktop');
  if(!readFileSync(join(appPath,'Contents/Resources/app.asar')).includes(Buffer.from('WORKA_DESKTOP_DATA_DIR')))
    throw Error('Selected Desktop bundle does not support the isolated data-root override');
  const codexSource=resolve(process.env.CODEX_HOME ?? join(actualHome,'.codex'));
  const normalData=join(actualHome,'Library','Application Support',plist(appPath,'CFBundleName'));
  const sharedPaths=[codexSource,join(actualHome,'.codex'),resolve(process.env.DSH_HOME ?? join(actualHome,'.dsh')),
    join(actualHome,'.dsh'),join(actualHome,'.relay'),normalData,
    ...['RELAY_CODEX_LINK_PATH','RELAY_CLAUDE_LINK_PATH'].flatMap(key=>process.env[key]?[resolve(process.env[key]!)]:[])];
  for(const protectedRoot of sharedPaths) {
    const protectedPath=physicalPath(protectedRoot), instancePath=physicalPath(instance);
    if(inside(protectedPath,instancePath) || inside(instancePath,protectedPath))throw Error('Instance directory overlaps shared App, DSH, Codex or Relay data');
  }
  if(inside(physicalPath(instance),appPath))throw Error('Source Desktop bundle must be outside the instance');
  cdpPort ??= previous?.cdpPort ?? await freePort();
  if(!Number.isInteger(cdpPort)||cdpPort<1||cdpPort>65535)throw Error('Invalid CDP port');
  // Refuse every existing listener, including one owned by this launcher.
  if(appOwnsCdpPort(process.pid,cdpPort))throw Error(`CDP port ${cdpPort} is already in use`);
  ownedDirectory(instance);
  for(const name of ['codex-home','relay','dsh','workspace','claude-home','home','runtime-app'])ownedDirectory(join(instance,name));
  for(const name of ['tmp','config','cache','data'])ownedDirectory(join(instance,'home',name));
  verifyWorkspace(instance);
  if (process.env.WORKA_PERSONA_MODEL_FREE === '1') clearPersonaCredential(join(instance,'codex-home/auth.json'));
  else refreshPersonaCredential(join(codexSource,'auth.json'),join(instance,'codex-home/auth.json'));
  const githubOrigin=process.env.WORKA_PERSONA_GITHUB_ORIGIN;
  if(githubOrigin) {
    const credential=spawnSync('gh',['auth','token','--hostname',new URL(githubOrigin).hostname],{encoding:'utf8'});
    if(credential.status!==0 || !credential.stdout.trim())throw Error('No credential for the explicitly selected isolated GitHub site');
    writePersonaGitHubCredential(join(instance,'dsh/.credentials.yaml'),githubOrigin,credential.stdout.trim());
  }
  const bundle=join(instance,'runtime-app/Worka.app'), appFingerprint=personaAppFingerprint(appPath);
  if(!existsSync(bundle)) {
    if(process.platform==='darwin') {
      const cloned=spawnSync('/bin/cp',['-cR',appPath,bundle],{encoding:'utf8'});
      if(cloned.status!==0)throw Error(`Could not clone Desktop bundle: ${cloned.stderr.trim()}`);
    } else cpSync(appPath,bundle,{recursive:true,verbatimSymlinks:true,errorOnExist:true});
  }
  if(lstatSync(bundle).isSymbolicLink() || !lstatSync(bundle).isDirectory() || !inside(realpathSync(instance),realpathSync(bundle)))
    throw Error('Owned Desktop bundle must be an instance-owned directory');
  if(personaAppFingerprint(bundle)!==appFingerprint)throw Error('Owned Desktop bundle differs from its source; use a fresh instance to rebuild');
  const runtimeRoot=join(bundle,'Contents/Resources/runtime'), executable=join(bundle,'Contents/MacOS',plist(bundle,'CFBundleExecutable'));
  if(!inside(realpathSync(bundle),realpathSync(executable)))throw Error('Desktop executable must be inside the instance-owned bundle');
  const appVersion=plist(bundle,'CFBundleShortVersionString'), marker=join(instance,'.persona-app-starting');
  writeFileSync(marker,'startup in progress\n',{mode:0o600,flag:'wx'});
  const launched=Date.now(), log=openSync(join(instance,'persona-app.log'),'a',0o600);
  let child;
  try {child=spawn(executable,[`--remote-debugging-port=${cdpPort}`,'--remote-debugging-address=127.0.0.1'],{detached:true,stdio:['ignore',log,log],env:personaAppEnvironment(instance)});}
  catch(error) {unlinkSync(marker);throw error;} finally {closeSync(log);}
  if(!child.pid){child.once('error',()=>{});unlinkSync(marker);throw Error('Desktop process did not start');}
  child.once('error',()=>{}); // Startup errors are reported below after cleanup.
  const meta:Meta={version:1,surface:'app',instance,checkout,pid:child.pid,started:started(child.pid),port:0,cdpPort,appPath,appVersion,appFingerprint,runtimeRoot};
  try {
    if(!meta.started)throw Error('Cannot verify Desktop process identity');
    writeFileSync(join(instance,'instance.json'),JSON.stringify(meta,null,2)+'\n',{mode:0o600});child.unref();
    for(let i=0;i<240;i++) {
      if(!running(meta))throw Error('Desktop exited before readiness; inspect persona-app.log');
      let port=0;
      try {const path=join(instance,'dsh/workbench/connection.json'), c=JSON.parse(readFileSync(path,'utf8'));const url=new URL(c.url);
        if(statSync(path).mtimeMs>=launched && ['127.0.0.1','localhost','[::1]'].includes(url.hostname) && (await fetch(url.origin+'/workbench/')).ok)port=Number(url.port);
      } catch { /* Host connection may still be starting. */ }
      if(port && appOwnsCdpPort(meta.pid,cdpPort)) {
        let responding=false;
        try {responding=(await fetch(`http://127.0.0.1:${cdpPort}/json/version`,{signal:AbortSignal.timeout(2000)})).ok;} catch { /* CDP may still be starting. */ }
        if(responding && running(meta) && appOwnsCdpPort(meta.pid,cdpPort)) {meta.port=port;writeFileSync(join(instance,'instance.json'),JSON.stringify(meta,null,2)+'\n',{mode:0o600});unlinkSync(marker);console.log(`Desktop ${instance} ready on ${meta.port}, CDP ${cdpPort}`);return;}
      }
      await Bun.sleep(250);
    }
    throw Error('Desktop did not become ready; inspect persona-app.log');
  } catch(error) {
    try {if(alive(child.pid))await quitPid(child.pid,instance);else if(hostRunning(instance))throw Error('Desktop host remains active');}
    catch(cleanup) {throw Error(`${String(error)}; Desktop startup cleanup failed (${String(cleanup)}). Preserve ${instance} and stop its processes before retrying.`);}
    unlinkSync(marker);
    throw error;
  }
}
if(import.meta.main)main().catch(error=>{console.error(`persona-app: ${error instanceof Error?error.message:String(error)}`);process.exitCode=1;});
