import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { cleanOrphanStaging, removeStagingDirectory } from './custom-app-staging';
import { createSwapGuard, readJson, running, validateTransaction, type Transaction } from './app-update-helper';
import { resolveActiveRuntime, rollbackVersionedRuntime } from './versioned-runtime';
import { readUpdateCommit, UpdateRound } from './update-round';
import { durableJson } from '../../../scripts/app-backup.mjs';
import { newerVersion } from '../../../src/updates/sources';
const sleep=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
type RuntimeReceipt = { version: string; edition: 'internal' | 'external' };
function validRuntime(value: any, tx: Transaction): value is RuntimeReceipt {
 return /^\d+\.\d+\.\d+$/.test(value?.version ?? '') && value?.edition === tx.edition;
}
function restoredRuntime(tx: Transaction, state: any, receipt: any, runtime: string) {
 if(!validRuntime(receipt,tx) || !newerVersion(tx.version,receipt.version))return false;
 if(state?.restoredVersion!==undefined && state.restoredVersion!==receipt.version)return false;
 if(tx.mode==='runtime')return tx.previousVersion===null
  ? runtime===join(tx.target,'Contents/Resources/runtime') : receipt.version===tx.previousVersion;
 return true;
}
/** Old cleanup receipts must not claim ownership of a later committed install.
 * A current journal still has to identify that later commit exactly. */
async function superseded(tx: Transaction, receipt: any, journal?: any, allowSameVersion=false) {
 if(!validRuntime(receipt,tx) || !(newerVersion(receipt.version,tx.version) || allowSameVersion && receipt.version===tx.version))return false;
 const matches=async(id:string)=>{
  if(id===tx.roundId)return false;
  const commit=await readUpdateCommit(tx.root,id);
  return commit?.version===receipt.version && commit.edition===receipt.edition;
 };
 if(journal) {
  if(journal.kind!=='app' || journal.roundId===tx.roundId || journal.plan?.version!==receipt.version || journal.plan?.edition!==receipt.edition)return false;
  return matches(journal.roundId);
 }
 const names=await readdir(join(tx.root,'update-rounds')).catch(error=>{if(error.code==='ENOENT')return [];throw error;});
 for(const name of names) {
  const match=/^([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\.commit\.json$/.exec(name);
  if(!match)continue;
  // An unrelated damaged receipt cannot prove that this transaction is stale.
  try {if(await matches(match[1]!))return true;}catch{}
 }
 return false;
}
async function markRestored(directory:string, state:any, receipt:RuntimeReceipt) {
 await durableJson(join(directory,'state.json'),{...state,state:'restored',restoredVersion:receipt.version});
}

/** Recover only this installation's interrupted transaction before host startup. */
export async function recoverCustomAppUpdate(target:string, root:string, candidate?:{pid:number;token?:string}): Promise<boolean|'busy'> {
 await cleanOrphanStaging(target,root);
 const parent=dirname(target);
 for (const name of await readdir(parent)) {
  if (!name.startsWith('.worka-update-')) continue;
  const directory=join(parent,name), file=join(directory,'transaction.json');
  let tx:Transaction; try { tx=await readJson(file); validateTransaction(tx,file); } catch { continue; }
  if(tx.target!==target || tx.root!==root) continue;
  const guard=await createSwapGuard(tx);
  if(!guard){
   // The only process allowed through a held lock is the helper's own candidate.
   // A nonce prevents an independently launched process with a reused PID from matching.
   if(candidate?.token && /^[a-f0-9]{64}$/.test(candidate.token)) {
    for(let attempt=0;attempt<30;attempt++){
     const state=await readJson(join(directory,'state.json')).catch(()=>undefined);
     if(state?.state==='starting-candidate' && state.candidatePid===candidate.pid && state.candidateToken===candidate.token) {
      const journal=await readJson(tx.journal);if(journal?.kind==='app' && journal.plan?.version===tx.version && !journal.started && !journal.failed)return false;
     }
     if(state?.state!=='starting-candidate')break;
     await sleep(100);
    }
   }
   return 'busy';
  }
  try {
   if(!await guard.exclusive())return 'busy';
   const journal=await readJson(tx.journal);
   const state=await readJson(join(directory,'state.json'));
   const activeRuntime=await resolveActiveRuntime(root,join(target,'Contents/Resources/runtime'));
   const receipt=await readJson(join(activeRuntime.runtime,'release.json'));
   const isCandidate=receipt?.version===tx.version && receipt?.edition===tx.edition;
   const committed=tx.roundId ? await readUpdateCommit(root,tx.roundId) : undefined;
   if (committed) {
    if(committed.version!==tx.version || committed.edition!==tx.edition || !isCandidate && !await superseded(tx,receipt,journal)) throw new Error('已提交的更新与当前 App 不一致');
    // The next host can finish a journal left after the decision. Old program
    // cleanup waits until business startup, including on a restart.
    continue;
   }
   if (!journal) {
    if(tx.roundId && !(state?.state==='restored' && (restoredRuntime(tx,state,receipt,activeRuntime.runtime) || await superseded(tx,receipt,undefined,true))))
     throw new Error('更新提交记录缺失；已保留恢复材料');
    continue; // Terminal restoration or legacy success: background cleanup owns it.
   }
   if (journal.kind!=='app' || journal.plan?.version!==tx.version || journal.plan?.edition!==tx.edition || tx.roundId && journal.roundId!==tx.roundId) continue;
   if (!isCandidate) {
    if(!restoredRuntime(tx,state,receipt,activeRuntime.runtime))throw new Error('恢复的 App 与更新事务不一致');
    // The helper may already have restored the old program, or never swapped it.
    // Persist that terminal fact before maintenance removes the data journal.
    await markRestored(directory,state,receipt);
    continue;
   }
   if(state?.state==='restored')throw new Error('恢复的 App 与更新事务不一致');
   if (journal.started || journal.failed) {
    if (tx.mode === 'runtime') {
     await rollbackVersionedRuntime(root, tx.version);
     const restored=await resolveActiveRuntime(root,join(target,'Contents/Resources/runtime'));
     const prior=await readJson(join(restored.runtime,'release.json'));
     if(!restoredRuntime(tx,undefined,prior,restored.runtime))throw new Error('恢复的 App 与更新事务不一致');
     await markRestored(directory,state,prior);
     return true;
    }
    const oldReceipt=JSON.parse(await readFile(join(tx.candidate,'Contents/Resources/runtime/release.json'),'utf8'));
    if (!restoredRuntime(tx,undefined,oldReceipt,join(target,'Contents/Resources/runtime'))) throw new Error('更新恢复点无效；请保留备份并联系支持。');
    await guard.swap();
    const restored=await resolveActiveRuntime(root,join(target,'Contents/Resources/runtime'));
    const prior=await readJson(join(restored.runtime,'release.json'));
    if(!restoredRuntime(tx,undefined,prior,restored.runtime))throw new Error('恢复的 App 与更新事务不一致');
    await markRestored(directory,state,prior); return true;
   }
  } finally {await guard.close();}
 }
 return false;
}

/** Run after host startup; committed and restored rounds never wait for old-tree deletion. */
export async function cleanupCommittedCustomAppUpdates(target: string, root: string) {
 const parent=dirname(target);
 for(const name of await readdir(parent)) {
  if(!name.startsWith('.worka-update-'))continue;
  const directory=join(parent,name);let tx:Transaction;
  try {tx=await readJson(join(directory,'transaction.json'));validateTransaction(tx,join(directory,'transaction.json'));}catch{continue;}
  if(tx.target!==target || tx.root!==root)continue;
  const state=await readJson(join(directory,'state.json'));
  if(Number.isSafeInteger(state?.helperPid) && state.helperPid>1 && running(state.helperPid))continue;
  if(await readJson(tx.journal))continue;
  const committed=tx.roundId ? await readUpdateCommit(root,tx.roundId) : undefined;
  if(tx.roundId) {
   if(committed) {if(committed.version!==tx.version || committed.edition!==tx.edition || committed.releasedAt===undefined)continue;}
   else {
    if(state?.state!=='restored')continue;
    const active=await resolveActiveRuntime(root,join(target,'Contents/Resources/runtime'));
    const receipt=await readJson(join(active.runtime,'release.json'));
    if(!restoredRuntime(tx,state,receipt,active.runtime) && !await superseded(tx,receipt,undefined,true))continue;
   }
  }
  const round=tx.roundId ? new UpdateRound(root,tx.roundId) : undefined;
  await round?.mark('cleanup-started',{owner:'mac-staging'}).catch(()=>{});
  try {await removeStagingDirectory(directory);await round?.mark('cleanup-finished',{owner:'mac-staging'}).catch(()=>{});}
  catch(error){await round?.mark('cleanup-pending',{owner:'mac-staging'}).catch(()=>{});throw error;}
 }
}
