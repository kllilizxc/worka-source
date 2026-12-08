import { readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createSwapGuard, readJson, validateTransaction, type SwapGuard, type Transaction } from './app-update-helper';
import { recoverCustomAppUpdate } from './custom-app-recovery';
import { cleanOrphanStaging } from './custom-app-staging';
import { resolveActiveRuntime } from './versioned-runtime';
const sleep=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
type Candidate={tx:Transaction;directory:string;pid:number;token:string;gate:number;life:number};
export type Lifecycle={kind:'normal';guard:SwapGuard}|{kind:'candidate';candidate:Candidate}|{kind:'restart'}|{kind:'busy'};
async function transactions(target:string,root:string) {
 const parent=dirname(target), found:Array<{tx:Transaction;directory:string}>=[];
 for(const name of await readdir(parent)) {
  if(!name.startsWith('.worka-update-'))continue;
  const directory=join(parent,name),file=join(directory,'transaction.json');
  try {const tx=await readJson(file) as Transaction;validateTransaction(tx,file);if(tx.target===target && tx.root===root)found.push({tx,directory});}catch{}
 }
 return found;
}
/** Acquire a lifetime shared lock before reading mutable application resources. */
export async function beginCustomAppLifecycle(target:string,root:string,probe:string,version:string,candidate?:{pid:number;token?:string;gate?:number;life?:number}):Promise<Lifecycle> {
 const bundledRuntime=join(target,'Contents/Resources/runtime');
 const stub={swap:probe,target,candidate:target};let guard=await createSwapGuard(stub,'SH');
 if(!guard){
  if(!candidate?.token || !/^[a-f0-9]{64}$/.test(candidate.token) || !Number.isSafeInteger(candidate.gate) || !Number.isSafeInteger(candidate.life) || candidate.gate!<3 || candidate.life!<3 || candidate.gate===candidate.life)return {kind:'busy'};
  for(let attempt=0;attempt<30;attempt++){
   const activeVersion=(await resolveActiveRuntime(root,bundledRuntime)).version||version;
   for(const item of await transactions(target,root)){
    const state=await readJson(join(item.directory,'state.json')).catch(()=>undefined);
    if(state?.state==='starting-candidate' && state.candidatePid===candidate.pid && state.candidateToken===candidate.token && item.tx.version===activeVersion) {
     const journal=await readJson(item.tx.journal);if(journal?.kind==='app' && journal.plan?.version===activeVersion && !journal.started && !journal.failed){ const inherited={gate:candidate.gate!,life:candidate.life!};const verify=await createSwapGuard(stub,'VERIFY',inherited);if(!verify) return {kind:'busy'};await verify.close();return {kind:'candidate',candidate:{...item,pid:candidate.pid,token:candidate.token,...inherited}}; }
    }
   }
   await sleep(100);
  }
  return {kind:'busy'};
 }
 await cleanOrphanStaging(target,root);
 const found=await transactions(target,root);
 if(found.length){
  await guard.close();const recovered=await recoverCustomAppUpdate(target,root);
  if(recovered==='busy')return {kind:'busy'};if(recovered)return {kind:'restart'};
  guard=await createSwapGuard(stub,'SH');if(!guard)return {kind:'busy'};
 }
 try {
  const activeRuntime=await resolveActiveRuntime(root,bundledRuntime);
  const receipt=JSON.parse(await readFile(join(activeRuntime.runtime,'release.json'),'utf8'));
  if(receipt.version!==version){await guard.close();return {kind:'restart'};}
  return {kind:'normal',guard};
 } catch(error){await guard.close();throw error;}
}
async function marker(path:string,candidate:Candidate){await writeFile(path+'.tmp',JSON.stringify({candidatePid:candidate.pid,candidateToken:candidate.token}),{mode:0o600});await rename(path+'.tmp',path);}
/** The candidate owns inherited EX locks even if the helper dies. */
export async function transferCandidateLock(candidate:Candidate,probe:string):Promise<{guard:SwapGuard;adopted:SwapGuard}> {
 const stub={swap:probe,target:candidate.tx.target,candidate:candidate.tx.candidate};
 const adopted=await createSwapGuard(stub,'ADOPT',{gate:candidate.gate,life:candidate.life});if(!adopted)throw new Error('Unable to adopt update locks');
 try {
  const guard=await createSwapGuard(stub,'CANDIDATE');if(!guard)throw new Error('Unable to acquire candidate shared lock');
  try {await marker(join(candidate.directory,'candidate-shared.json'),candidate);return {guard,adopted};} catch(error){await guard.close();throw error;}
 } catch(error){await adopted.close();throw error;}
}
