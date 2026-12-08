import { afterAll, expect, test } from 'bun:test';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Separate Bun and native processes; the native test hook pauses after GO,
// before the atomic rename while the transaction lock is still held.
const source=resolve(import.meta.dir,'../src/app-update-helper.ts');
const recovery=resolve(import.meta.dir,'../src/custom-app-recovery.ts');
const compileDir=await mkdtemp(join(tmpdir(),'worka-swap-race-bin-'));
const binary=join(compileDir,'swap');
const compile=Bun.spawnSync(['/usr/bin/cc','-DWORKA_TESTING','-DWORKA_TEST_GATE="/private"','-DWORKA_TEST_LIFE="/private/var"',resolve(import.meta.dir,'../src/app-update-swap.c'),'-o',binary]);
if(compile.exitCode!==0)throw new Error(compile.stderr.toString());
afterAll(async()=>{await rm(compileDir,{recursive:true,force:true});});
async function waitFile(path:string) {for(let i=0;i<150;i++){try{return await readFile(path,'utf8');}catch{await Bun.sleep(20);}}throw new Error('Timed out: '+path);}
async function fixture(){
 const base=await mkdtemp(join(tmpdir(),'worka-swap-race-'));
 const target=join(base,'Worka.app'), staging=join(base,'.worka-update-AAAAAA'), candidate=join(staging,'Worka.app'),root=join(base,'data'),swap=join(staging,'app-update-swap'),journal=join(root,'worka-maintenance.json');
 for(const path of [join(target,'Contents/Resources/runtime'),join(candidate,'Contents/Resources/runtime'),root])await mkdir(path,{recursive:true});
 await copyFile(binary,swap);
 await writeFile(join(target,'Contents/Resources/runtime/release.json'),JSON.stringify({version:'1.0.0',edition:'external'}));
 await writeFile(join(candidate,'Contents/Resources/runtime/release.json'),JSON.stringify({version:'1.2.0',edition:'external'}));
 await writeFile(journal,JSON.stringify({kind:'app',started:true,plan:{version:'1.2.0',edition:'external'}}));
 const tx={target,candidate,backup:candidate,swap,journal,pid:2147483647,version:'1.2.0',edition:'external',root};
 await writeFile(join(staging,'transaction.json'),JSON.stringify(tx));
 return {base,target,candidate,staging,root,tx,cleanup:()=>rm(base,{recursive:true,force:true})};
}
function guardProcess(tx:unknown, acquired:string, go:boolean, env:Record<string,string|undefined>={}) {
 const script=`import {createSwapGuard} from ${JSON.stringify(source)};import {writeFile} from 'node:fs/promises';const guard=await createSwapGuard(${JSON.stringify(tx)});if(!guard)throw Error('busy');if(!await guard.exclusive())throw Error('lifecycle busy');await writeFile(${JSON.stringify(acquired)},'ready');${go?'await guard.swap(); await guard.close();':'await new Promise(()=>{});'}`;
 return Bun.spawn([process.execPath,'-e',script],{stdout:'pipe',stderr:'pipe',env:{...process.env,...env}});
}
function recoveryProcess(target:string,root:string){
 const script=`import {recoverCustomAppUpdate} from ${JSON.stringify(recovery)};console.log(await recoverCustomAppUpdate(${JSON.stringify(target)},${JSON.stringify(root)}));`;
 return Bun.spawn([process.execPath,'-e',script],{stdout:'pipe',stderr:'pipe',env:{...process.env,WORKA_SWAP_TEST_PAUSE:undefined}});
}

test('helper killed after GO cannot race recovery while native swap holds lock',async()=>{
 const f=await fixture(),prefix=join(f.base,'pause'),marker=join(f.base,'acquired');let owner:ReturnType<typeof guardProcess>|undefined, recovered:ReturnType<typeof recoveryProcess>|undefined;
 try{
  owner=guardProcess(f.tx,marker,true,{WORKA_SWAP_TEST_PAUSE:prefix});await waitFile(marker);await waitFile(prefix+'.ready');
  await writeFile(join(f.staging,'state.json'),JSON.stringify({state:'swapping',helperPid:owner.pid}));owner.kill(9);await owner.exited;
  recovered=recoveryProcess(f.target,f.root);let done=false;recovered.exited.then(()=>{done=true;});await Bun.sleep(250);
  // The running recovery may wait or explicitly report busy. In neither case
  // may it claim a completed recovery before the lock is released.
  if(done){const out=await new Response(recovered.stdout).text();expect(out.trim()).toBe('busy');}
  expect(JSON.parse(await readFile(join(f.target,'Contents/Resources/runtime/release.json'),'utf8')).version).toBe('1.0.0');
  await writeFile(prefix+'.continue','go');
  if(!done){const code=await recovered.exited;expect(code).toBe(0);expect((await new Response(recovered.stdout).text()).trim()).toBe('true');}
  else {let result='busy';for(let i=0;i<50 && result==='busy';i++){await Bun.sleep(30);const retry=recoveryProcess(f.target,f.root);const code=await retry.exited;expect(code).toBe(0);result=(await new Response(retry.stdout).text()).trim();}expect(result).toBe('true');}
  expect(JSON.parse(await readFile(join(f.target,'Contents/Resources/runtime/release.json'),'utf8')).version).toBe('1.0.0');
 }finally{owner?.kill(9);recovered?.kill(9);await f.cleanup();}
},15_000);

test('native guard receiving EOF before GO cannot swap',async()=>{
 const f=await fixture(),marker=join(f.base,'acquired');let owner:ReturnType<typeof guardProcess>|undefined;
 try{
  owner=guardProcess(f.tx,marker,false);await waitFile(marker);owner.kill(9);await owner.exited;
  // Wait for the native guard to observe the closed pipe, release its lock,
  // and exit. The old and candidate bundles remain in their original places.
  await Bun.sleep(300);
  expect(JSON.parse(await readFile(join(f.target,'Contents/Resources/runtime/release.json'),'utf8')).version).toBe('1.0.0');
  expect(JSON.parse(await readFile(join(f.candidate,'Contents/Resources/runtime/release.json'),'utf8')).version).toBe('1.2.0');
 }finally{owner?.kill(9);await f.cleanup();}
},10_000);

test('concurrent recovery attempts cannot swap the same candidate twice',async()=>{
 const f=await fixture(),marker=join(f.base,'acquired');let owner:ReturnType<typeof guardProcess>|undefined;
 try{
  owner=guardProcess(f.tx,marker,true);await waitFile(marker);expect(await owner.exited).toBe(0);
  await writeFile(join(f.staging,'state.json'),JSON.stringify({state:'starting-candidate',helperPid:owner.pid}));
  const first=recoveryProcess(f.target,f.root),second=recoveryProcess(f.target,f.root);
  const [one,two]=await Promise.all([first.exited,second.exited]);expect([one,two]).toEqual([0,0]);
  const results=await Promise.all([new Response(first.stdout).text(),new Response(second.stdout).text()]);
  expect(results.filter(value=>value.trim()==='true')).toHaveLength(1);
  expect(results.every(value=>['true','false','busy'].includes(value.trim()))).toBe(true);
  expect(JSON.parse(await readFile(join(f.target,'Contents/Resources/runtime/release.json'),'utf8')).version).toBe('1.0.0');
 } finally {owner?.kill(9);await f.cleanup();}
},10_000);

test('a reused helper PID does not block recovery when the coordinator lock is free',async()=>{
 const f=await fixture(),marker=join(f.base,'acquired');let owner:ReturnType<typeof guardProcess>|undefined;
 try{
  owner=guardProcess(f.tx,marker,true);await waitFile(marker);expect(await owner.exited).toBe(0);
  const script=`import {recoverCustomAppUpdate} from ${JSON.stringify(recovery)};import {writeFile} from 'node:fs/promises';await writeFile(${JSON.stringify(join(f.staging,'state.json'))},JSON.stringify({state:'starting-candidate',helperPid:process.pid}));console.log(await recoverCustomAppUpdate(${JSON.stringify(f.target)},${JSON.stringify(f.root)}));`;
  const child=Bun.spawn([process.execPath,'-e',script],{stdout:'pipe',stderr:'pipe'});expect(await child.exited).toBe(0);expect((await new Response(child.stdout).text()).trim()).toBe('true');
  expect(JSON.parse(await readFile(join(f.target,'Contents/Resources/runtime/release.json'),'utf8')).version).toBe('1.0.0');
 }finally{owner?.kill(9);await f.cleanup();}
},10_000);

test('a reused candidate PID without the matching one-time token cannot bypass an occupied lock',async()=>{
 const f=await fixture(),marker=join(f.base,'acquired');let owner:ReturnType<typeof guardProcess>|undefined;
 try{
  owner=guardProcess(f.tx,marker,false);await waitFile(marker);
  await writeFile(join(f.root,'worka-maintenance.json'),JSON.stringify({kind:'app',started:false,plan:{version:'1.2.0',edition:'external'}}));
  const script=`import {recoverCustomAppUpdate} from ${JSON.stringify(recovery)};import {writeFile} from 'node:fs/promises';await writeFile(${JSON.stringify(join(f.staging,'state.json'))},JSON.stringify({state:'starting-candidate',candidatePid:process.pid,candidateToken:'a'.repeat(64)}));console.log(await recoverCustomAppUpdate(${JSON.stringify(f.target)},${JSON.stringify(f.root)},{pid:process.pid,token:'b'.repeat(64)}));`;
  const child=Bun.spawn([process.execPath,'-e',script],{stdout:'pipe',stderr:'pipe'});expect(await child.exited).toBe(0);expect((await new Response(child.stdout).text()).trim()).toBe('busy');
  expect(JSON.parse(await readFile(join(f.target,'Contents/Resources/runtime/release.json'),'utf8')).version).toBe('1.0.0');
 }finally{owner?.kill(9);await owner?.exited;await f.cleanup();}
},10_000);

const lifecycle=resolve(import.meta.dir,'../src/custom-app-lifecycle.ts');
test('candidate waits for PID, transfers its lifecycle lock and keeps it after helper exits',async()=>{
 const f=await fixture(),marker=join(f.base,'gate'),accepted=join(f.base,'accepted'),stop=join(f.base,'stop'),exited=join(f.base,'candidate-exited'),pidFile=join(f.base,'candidate-pid'),token='a'.repeat(64);
 let owner:ReturnType<typeof guardProcess>|undefined,candidatePid=0;
 try{
  await writeFile(join(f.root,'worka-maintenance.json'),JSON.stringify({kind:'app',started:false,plan:{version:'1.2.0',edition:'external'}}));
  const candidateScript=`import {beginCustomAppLifecycle,transferCandidateLock} from ${JSON.stringify(lifecycle)};import {writeFile,rm,access} from 'node:fs/promises';import {closeSync} from 'node:fs';const gate=Number(process.env.WORKA_UPDATE_GATE_FD),life=Number(process.env.WORKA_UPDATE_LIFE_FD);const v=await beginCustomAppLifecycle(${JSON.stringify(f.target)},${JSON.stringify(f.root)},${JSON.stringify(f.tx.swap)},'1.2.0',{pid:process.pid,token:process.env.WORKA_UPDATE_CANDIDATE_TOKEN,gate,life});if(v.kind!=='candidate')throw Error('not candidate '+v.kind);const pair=await transferCandidateLock(v.candidate,${JSON.stringify(f.tx.swap)});await rm(${JSON.stringify(f.tx.journal)});closeSync(gate);closeSync(life);await pair.adopted.close();await writeFile(${JSON.stringify(accepted)},'accepted');for(;;){try{await access(${JSON.stringify(stop)});break}catch{}await Bun.sleep(25)}await pair.guard.close();await writeFile(${JSON.stringify(exited)},'done');`;
  const scriptPath=join(f.base,'candidate.ts');await writeFile(scriptPath,candidateScript);
  const executable=join(f.candidate,'Contents/MacOS/Worka');await mkdir(join(f.candidate,'Contents/MacOS'),{recursive:true});await writeFile(executable,`#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}\n`,{mode:0o755});
  const ownerScript=`import {createSwapGuard} from ${JSON.stringify(source)};import {writeFile,readFile,rename} from 'node:fs/promises';const tx=${JSON.stringify(f.tx)},dir=${JSON.stringify(f.staging)},gate=${JSON.stringify(marker)};const g=await createSwapGuard(tx);if(!g||!await g.exclusive())throw Error('busy');await g.swap();const put=async(v)=>{await writeFile(dir+'/state.json.tmp',JSON.stringify(v));await rename(dir+'/state.json.tmp',dir+'/state.json');};await put({state:'starting-candidate'});await writeFile(gate,'ready');const pid=await g.launchCandidate(${JSON.stringify(token)});await writeFile(${JSON.stringify(pidFile)},String(pid));await Bun.sleep(150);await put({state:'starting-candidate',candidatePid:pid,candidateToken:${JSON.stringify(token)}});let seen=false;for(let i=0;i<300;i++){try{const ack=JSON.parse(await readFile(dir+'/candidate-shared.json','utf8'));if(ack.candidatePid===pid&&ack.candidateToken===${JSON.stringify(token)}){seen=true;break}}catch{}await Bun.sleep(20)}if(!seen)throw Error('no candidate shared ack');await g.close();`;
  owner=Bun.spawn([process.execPath,'-e',ownerScript],{stdout:'pipe',stderr:'pipe'});await waitFile(marker);candidatePid=Number(await waitFile(pidFile));await waitFile(accepted);expect(await owner.exited).toBe(0);
  const probeScript=`import {createSwapGuard} from ${JSON.stringify(source)};const guard=await createSwapGuard(${JSON.stringify(f.tx)});if(!guard){console.log('gate-busy')}else{console.log(await guard.exclusive()?'exclusive':'shared-active');await guard.close()}`;
  const probe=Bun.spawn([process.execPath,'-e',probeScript],{stdout:'pipe',stderr:'pipe'});expect(await probe.exited).toBe(0);expect((await new Response(probe.stdout).text()).trim()).toBe('shared-active');
  await writeFile(stop,'stop');await waitFile(exited);candidatePid=0;
 } finally {owner?.kill(9);if(candidatePid)try{process.kill(candidatePid,'SIGKILL');}catch{}await f.cleanup();}
},15_000);

test('occupied gate rejects a mismatched nonce or different data root',async()=>{
 const f=await fixture(),marker=join(f.base,'gate'),token='c'.repeat(64);let owner:ReturnType<typeof guardProcess>|undefined;
 try{
  await writeFile(join(f.root,'worka-maintenance.json'),JSON.stringify({kind:'app',started:false,plan:{version:'1.2.0',edition:'external'}}));
  owner=guardProcess(f.tx,marker,false);await waitFile(marker);
  for(const root of [f.root,join(f.base,'other-root')]) {
   const script=`import {beginCustomAppLifecycle} from ${JSON.stringify(lifecycle)};import {writeFile} from 'node:fs/promises';await writeFile(${JSON.stringify(join(f.staging,'state.json'))},JSON.stringify({state:'starting-candidate',candidatePid:process.pid,candidateToken:${JSON.stringify(token)}}));console.log((await beginCustomAppLifecycle(${JSON.stringify(f.target)},${JSON.stringify(root)},${JSON.stringify(f.tx.swap)},'1.2.0',{pid:process.pid,token:${JSON.stringify(root===f.root?'d'.repeat(64):token)},gate:3,life:4})).kind);`;
   const child=Bun.spawn([process.execPath,'-e',script],{stdout:'pipe',stderr:'pipe'});expect(await child.exited).toBe(0);expect((await new Response(child.stdout).text()).trim()).toBe('busy');
  }
 } finally {owner?.kill(9);await owner?.exited;await f.cleanup();}
},15_000);

test('candidate inherited locks survive coordinator SIGKILL and prevent recovery until candidate exits',async()=>{
 const f=await fixture(),coordinatorFile=join(f.base,'coordinator-pid'),candidateFile=join(f.base,'candidate-pid'),marker=join(f.base,'candidate-locked'),token='e'.repeat(64);let owner:ReturnType<typeof guardProcess>|undefined,candidatePid=0,coordinatorPid=0;
 try {
  await writeFile(join(f.root,'worka-maintenance.json'),JSON.stringify({kind:'app',started:false,plan:{version:'1.2.0',edition:'external'}}));
  const executable=join(f.candidate,'Contents/MacOS/Worka');await mkdir(join(f.candidate,'Contents/MacOS'),{recursive:true});
  await writeFile(executable,`#!/usr/bin/python3\nimport os,time,json\ngate=int(os.environ['WORKA_UPDATE_GATE_FD']);life=int(os.environ['WORKA_UPDATE_LIFE_FD']);os.fstat(gate);os.fstat(life)\nopen(${JSON.stringify(marker)},'w').write(str(os.getpid()))\nopen(${JSON.stringify(f.tx.journal)},'w').write(json.dumps({'kind':'app','started':True,'plan':{'version':'1.2.0','edition':'external'}}))\ntime.sleep(30)\n`,{mode:0o755});
  const script=`import {createSwapGuard} from ${JSON.stringify(source)};import {writeFile} from 'node:fs/promises';const tx=${JSON.stringify(f.tx)},g=await createSwapGuard(tx);if(!g||!await g.exclusive())throw Error('busy');await g.swap();const pid=await g.launchCandidate(${JSON.stringify(token)});await writeFile(${JSON.stringify(candidateFile)},String(pid));await writeFile(${JSON.stringify(join(f.staging,'state.json'))},JSON.stringify({state:'starting-candidate',candidatePid:pid,candidateToken:${JSON.stringify(token)}}));await new Promise(()=>{});`;
  owner=Bun.spawn([process.execPath,'-e',script],{stdout:'pipe',stderr:'pipe',env:{...process.env,WORKA_SWAP_TEST_PID_FILE:coordinatorFile}});
  coordinatorPid=Number(await waitFile(coordinatorFile));candidatePid=Number(await waitFile(candidateFile));await waitFile(marker);
  expect(coordinatorPid).toBeGreaterThan(1);expect(candidatePid).toBeGreaterThan(1);
  process.kill(coordinatorPid,'SIGKILL');coordinatorPid=0;owner.kill(9);await owner.exited;
  const first=recoveryProcess(f.target,f.root);expect(await first.exited).toBe(0);expect((await new Response(first.stdout).text()).trim()).toBe('busy');
  expect(JSON.parse(await readFile(join(f.target,'Contents/Resources/runtime/release.json'),'utf8')).version).toBe('1.2.0');
  process.kill(candidatePid,'SIGKILL');candidatePid=0;
  let result='busy';for(let i=0;i<50&&result==='busy';i++){await Bun.sleep(30);const retry=recoveryProcess(f.target,f.root);expect(await retry.exited).toBe(0);result=(await new Response(retry.stdout).text()).trim();}
  expect(result).toBe('true');expect(JSON.parse(await readFile(join(f.target,'Contents/Resources/runtime/release.json'),'utf8')).version).toBe('1.0.0');
 }finally{owner?.kill(9);if(candidatePid)try{process.kill(candidatePid,'SIGKILL');}catch{}if(coordinatorPid)try{process.kill(coordinatorPid,'SIGKILL');}catch{}await f.cleanup();}
},15_000);
