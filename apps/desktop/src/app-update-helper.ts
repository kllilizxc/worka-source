import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { activateVersionedRuntime, pruneVersionedRuntimes, rollbackVersionedRuntime } from './versioned-runtime';
import { removeStagingDirectory } from './staging-removal';
import { durableJson } from '../../../scripts/app-backup.mjs';
import { readUpdateCommit, UpdateRound, type UpdateStage } from './update-round';
export type Transaction = {target:string;candidate:string;backup:string;swap:string;journal:string;pid:number;version:string;edition:'internal'|'external';root:string;mode?:'app'|'runtime';previousVersion?:string|null;roundId?:string};
const sleep = (ms:number) => new Promise(resolve => setTimeout(resolve,ms));
export async function readJson(path:string) { try { return JSON.parse(await readFile(path,'utf8')); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; } }
export function running(pid:number) { try { process.kill(pid,0); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; throw error; } }
async function waitExit(pid:number, timeout:number) { const end=Date.now()+timeout; while (running(pid) && Date.now()<end) await sleep(250); return !running(pid); }
function launch(path:string, root:string) {
 const env:NodeJS.ProcessEnv={...process.env,WORKA_DESKTOP_DATA_DIR:root};
 // This helper runs under ELECTRON_RUN_AS_NODE. A restored GUI must not
 // inherit that mode or the IPC and candidate-only state of its parent.
 for(const name of ['ELECTRON_RUN_AS_NODE','NODE_CHANNEL_FD','NODE_CHANNEL_SERIALIZATION_MODE','WORKA_UPDATE_CANDIDATE_TOKEN','WORKA_UPDATE_GATE_FD','WORKA_UPDATE_LIFE_FD'])delete env[name];
 const child=spawn(join(path,'Contents/MacOS/Worka'),[],{detached:true,stdio:'ignore',env});child.on('error',()=>{});child.unref();return child;
}
export type SwapGuard={swap():Promise<void>;exclusive():Promise<boolean>;downgrade():Promise<void>;launchCandidate(token:string):Promise<number>;candidateAlive():Promise<boolean>;terminateCandidate():Promise<void>;close():Promise<void>;alive():boolean};
/** Kernel lock is bound to the native process, never a reusable PID. */
export async function createSwapGuard(tx:Pick<Transaction,'swap'|'target'|'candidate'>, mode:'EX'|'SH'|'CANDIDATE'|'ADOPT'|'VERIFY'='EX', inherited?:{gate:number;life:number}):Promise<SwapGuard|undefined> {
 const stdio: ['pipe','pipe','ignore'] | ['pipe','pipe','ignore',number,number] = (mode==='ADOPT' || mode==='VERIFY') && inherited ? ['pipe','pipe','ignore',inherited.gate,inherited.life] : ['pipe','pipe','ignore'];
 const child=spawn(tx.swap,mode==='EX' ? [mode,tx.target,tx.candidate] : [mode],{stdio,env:process.env});
 const input=child.stdin!, output=child.stdout!; input.on('error',()=>{});
 const lines=createInterface({input:output}); const queue:string[]=[]; let wake:((line:string)=>void)|undefined, ended=false;
 const failure=()=>{ended=true;if(wake){const complete=wake;wake=undefined;complete('EXIT');}};
 lines.on('line',line=>{if(wake){const complete=wake;wake=undefined;complete(line);}else queue.push(line);});
 child.on('error',failure);child.on('close',failure);
 const next=()=>new Promise<string>((resolve,reject)=>{
  if(queue.length)return resolve(queue.shift()!);if(ended)return resolve('EXIT');
  const timer=setTimeout(()=>{wake=undefined;reject(new Error('Swap coordinator timed out'));},30_000);
  wake=line=>{clearTimeout(timer);resolve(line);};
 });
 const status=await next().catch(error=>{child.kill();throw error;});
 if(status==='BUSY')return undefined;
 if(status!=='READY')throw new Error('Unable to start swap coordinator');
 return {
  alive:()=>!ended,
  async exclusive(){if(ended)throw new Error('Swap coordinator exited');await new Promise<void>((resolve,reject)=>input.write('A\n',error=>error?reject(error):resolve()));const response=await next();if(response==='BUSY')return false;if(response!=='OK')throw new Error('Unable to acquire application lock');return true;},
  async downgrade(){if(ended)throw new Error('Swap coordinator exited');await new Promise<void>((resolve,reject)=>input.write('D\n',error=>error?reject(error):resolve()));if(await next()!=='OK')throw new Error('Unable to transfer application lock');},
  async swap(){if(ended)throw new Error('Swap coordinator exited');await new Promise<void>((resolve,reject)=>input.write('S\n',error=>error?reject(error):resolve()));if(await next()!=='OK')throw new Error('Atomic application exchange failed');},
  async launchCandidate(token){if(!/^[a-f0-9]{64}$/.test(token))throw new Error('Invalid candidate token');await new Promise<void>((resolve,reject)=>input.write(`L ${token}\n`,error=>error?reject(error):resolve()));const response=await next();const match=/^PID ([1-9][0-9]*)$/.exec(response);if(!match)throw new Error('Candidate launch failed');return Number(match[1]);},
  async candidateAlive(){await new Promise<void>((resolve,reject)=>input.write('P\n',error=>error?reject(error):resolve()));const response=await next();if(response==='ALIVE')return true;if(response==='EXIT')return false;throw new Error('Candidate status unavailable');},
  async terminateCandidate(){await new Promise<void>((resolve,reject)=>input.write('T\n',error=>error?reject(error):resolve()));const response=await next();if(response!=='ALIVE' && response!=='EXIT')throw new Error('Candidate stop failed');},
  async close(){if(!ended){input.end('Q\n');await new Promise<void>(resolve=>{if(ended)return resolve();const timer=setTimeout(()=>{child.kill();resolve();},5000);child.once('close',()=>{clearTimeout(timer);resolve();});});}lines.close();},
 };
}
export function validateTransaction(tx:Transaction, file:string) {
 const staging=dirname(file);
 const validTarget = tx?.mode === 'runtime'
   ? tx.candidate === tx.target && tx.backup === tx.target
   : tx?.candidate === join(staging, 'Worka.app') && tx.backup === tx.candidate;
 if (!tx || basename(file)!=='transaction.json' || basename(tx.target)!=='Worka.app' || dirname(staging)!==dirname(tx.target) || !basename(staging).startsWith('.worka-update-') || !validTarget || (tx.mode !== undefined && tx.mode !== 'app' && tx.mode !== 'runtime') || (tx.mode === 'runtime' && !(tx.previousVersion === null || typeof tx.previousVersion === 'string' && /^\d+\.\d+\.\d+$/.test(tx.previousVersion) && tx.previousVersion !== tx.version)) || tx.swap!==join(staging,'app-update-swap') || tx.journal!==join(tx.root,'worka-maintenance.json') || !/^\d+\.\d+\.\d+$/.test(tx.version) || !['internal','external'].includes(tx.edition) || !Number.isSafeInteger(tx.pid) || tx.pid<=1) throw new Error('Invalid installation transaction');
 if (tx.roundId !== undefined && !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(tx.roundId)) throw new Error('Invalid installation round');
}
/** The admission gate blocks new clients while all existing shared owners drain. */
export async function runTransaction(file:string, opts: {waitMs?:number; healthMs?:number; pollMs?:number; removeStaging?: (path:string)=>Promise<void>} = {}) {
 const tx=await readJson(file) as Transaction, staging=dirname(file); validateTransaction(tx,file);
 let guard=await createSwapGuard(tx);if(!guard)throw new Error('Another application update is active');
 const stateFile=join(staging,'state.json');
 const record=async (state:string,candidatePid?:number,candidateToken?:string)=>durableJson(stateFile,{state,helperPid:process.pid,...(candidatePid?{candidatePid,candidateToken}:{})});
 const timing=async (stage:UpdateStage)=>{if(tx.roundId)await new UpdateRound(tx.root,tx.roundId).mark(stage,{method:tx.mode==='runtime'?'mac-runtime':'mac-full'}).catch(()=>{});};
 const decision=async()=>{
  if(!tx.roundId)return;
  const value=await readUpdateCommit(tx.root,tx.roundId);
  if(value && (value.version!==tx.version || value.edition!==tx.edition))throw new Error('Update commit does not match transaction');
  return value;
 };
 const acquire=async (timeout:number)=>{const end=Date.now()+timeout;while(Date.now()<end){if(await guard!.exclusive())return true;await sleep(250);}return false;};
 const release=async()=>{await guard?.close();guard=undefined;};
 try {
  await record('waiting'); process.send?.({ready:true});
  if (!await waitExit(tx.pid,opts.waitMs??60_000)) {await record('parent-still-running');return;}
  if(!await acquire(opts.waitMs??60_000)){const journal=await readJson(tx.journal);await writeFile(join(tx.root,'custom-update-failure.json'),JSON.stringify({code:'other-instances',roundId:journal?.roundId,version:tx.version}),{mode:0o600});await record('other-instances');await release();launch(tx.target,tx.root);return;}
  const initial=await readJson(tx.journal);
  if (initial?.kind!=='app' || initial.plan?.version!==tx.version || initial.plan?.edition!==tx.edition || initial.started || initial.failed || tx.roundId && initial.roundId!==tx.roundId) {await record('invalid-maintenance-journal');return;}
  let candidatePid:number|undefined,committed=false;
  try {
   await record('swapping');
   if (tx.mode === 'runtime') {
    await activateVersionedRuntime(tx.root, tx.version, tx.previousVersion!);
   } else {
    await guard!.swap();
   }
   await timing('files-switched');
   await record('starting-candidate'); const candidateToken=randomBytes(32).toString('hex'); candidatePid=await guard!.launchCandidate(candidateToken);
   await timing('candidate-started');
   await record('starting-candidate',candidatePid,candidateToken);
   const end=Date.now()+(opts.healthMs??180_000); let shared=false,healthy=false;
   while(Date.now()<end) {
    const receipt=await decision();
    if(receipt)committed=true;
    if(!guard!.alive() || !await guard!.candidateAlive())break;
    if(!shared){const ack=await readJson(join(staging,'candidate-shared.json'));shared=ack?.candidatePid===candidatePid && ack.candidateToken===candidateToken;}
    const state=await readJson(tx.journal);if(!state && shared && (!tx.roundId || receipt?.releasedAt!==undefined)){healthy=true;break;}if(state?.failed && !committed)break;
    await sleep(opts.pollMs??500);
   }
   if(!healthy)throw new Error('Candidate health check failed');
   // Health confirmation commits the candidate. Cleanup may partially remove
   // the old App, so a later cleanup error must never swap that backup back.
   committed=true;
   if (tx.mode !== 'runtime') {
    await rm(join(tx.root, 'runtimes/current'), { force: true });
    await rm(join(tx.root, 'runtimes/previous'), { force: true });
   }
   await timing('cleanup-started');
   await pruneVersionedRuntimes(tx.root);
   await record('healthy');await (opts.removeStaging ?? removeStagingDirectory)(staging);
   await timing('cleanup-finished');
  } catch {
   // Re-read even if the candidate died between the last poll and its durable
   // decision. Nothing after this decision may restore old program/data files.
   if(committed || await decision()){await record('cleanup-pending').catch(()=>{});await timing('cleanup-pending');return;}
   await timing('rollback-started');
   // A live candidate can complete independently after its coordinator dies.
   // Do not invalidate its nonce or signal a process by a potentially reused PID.
   if(candidatePid) {
    if(!guard!.alive())return;
    try { await guard!.terminateCandidate(); } catch { return; }
    await record('restoring');const end=Date.now()+30_000;
    try { while(await guard!.candidateAlive() && Date.now()<end)await sleep(250);
      if(await guard!.candidateAlive()){await record('candidate-still-running');return;}
    } catch { return; }
   } else await record('restoring');
   if(!guard!.alive()){await release();guard=await createSwapGuard(tx);if(!guard)return;}
   if(!await acquire(30_000)){await record('other-instances');return;}
   // Stopping the candidate and acquiring EX can race its last fsync. Check
   // again after every candidate writer has stopped, immediately before undo.
   if(await decision()){await record('cleanup-pending').catch(()=>{});await timing('cleanup-pending');return;}
   if (tx.mode === 'runtime') {
    await rollbackVersionedRuntime(tx.root, tx.version);
   } else {
    const current=await readJson(join(tx.target,'Contents/Resources/runtime/release.json'));
    if(current?.version===tx.version && current?.edition===tx.edition)await guard!.swap();
   }
   await record('restored');await timing('rollback-finished');await release();launch(tx.target,tx.root);
  }
 } finally {await guard?.close();}
}
if (process.argv[1] && basename(process.argv[1]) === 'app-update-helper.cjs') runTransaction(resolve(process.argv[2] ?? '')).catch(() => { process.exitCode=1; });
