import {AdmissionOwner} from '../lifecycle/admission-owner';
import {createHash,randomUUID} from 'node:crypto';
import {RemoteAccessError,type RemotePrincipal} from '../../sdk/remote-access/src';
import type {RemoteAccessAuthority} from './authority';
import type {ManagedPreviewTarget} from '../preview/managed-target';

export interface PreviewConnectionHandle {
 connect():Promise<unknown>;
 issue(bearer:string,signal:AbortSignal,path:string):Promise<{url:string;expiresAt:number}>;
 /** Authenticated requests can outlive the launch that opened the preview. */
 hasActivitySince?(cutoff: number): boolean;
 close():Promise<void>;
}
export interface PreviewConnectionPorts {
 authority:Pick<RemoteAccessAuthority,'acquire'>;
 validate(noteId:string,target:ManagedPreviewTarget,principal:RemotePrincipal,signal:AbortSignal):Promise<void>;
 /** Identity is random per allocation, including after host restart. Never use a
  * note ID, candidate key, or local port as the tunnel's persistent identity. */
 create(identity:string,noteId:string,target:ManagedPreviewTarget):PreviewConnectionHandle;
 watch(listener:()=>void):()=>void;
}
type Entry={
 target:ManagedPreviewTarget;
 handle:PreviewConnectionHandle;
 ready:Promise<unknown>;
 settled:boolean;
 waiters:number;
 lastUsedAt:number;
 release():void;
 closing?:Promise<void>;
};

/** Browser origin isolation is per authorization AND execution. Two visitors
 * cannot share cookies/storage/service workers just because their grants point
 * at the same candidate. A caller cancelling does not cancel other waiters. */
export class PreviewConnections {
 private readonly admission=new AdmissionOwner('remote previews',()=>new RemoteAccessError('closed','远程预览已关闭'));
 private readonly entries=new Map<string,Entry>();
 private readonly slotWaiters = new Set<() => void>();
 private readonly shutdown=new AbortController();
 private unwatch:()=>void=()=>{};
 private idleTimer?:ReturnType<typeof setInterval>;
 private closing?:Promise<void>;
 private readonly failures:unknown[]=[];
 constructor(
  private readonly ports:PreviewConnectionPorts,
  private readonly capacity=16,
  private readonly idleMs=30*60_000,
  private readonly now=Date.now,
 ){
  this.unwatch=ports.watch(()=>this.sweep());
  if(idleMs>0){
   this.idleTimer=setInterval(()=>this.sweep(),Math.min(idleMs,60_000));
   this.idleTimer.unref?.();
  }
 }
 private sweep(){
  const cutoff=this.idleMs>0?this.now()-this.idleMs:-Infinity;
  for(const [key,entry] of this.entries){
   const idle = entry.settled && entry.lastUsedAt <= cutoff && !entry.handle.hasActivitySince?.(cutoff);
   if (!entry.target.alive() || idle) void this.retire(key, entry);
  }
 }
 private retire(key:string,entry:Entry){
  if(!entry.closing)entry.closing=Promise.resolve().then(()=>entry.handle.close()).catch(error=>{this.failures.push(error)}).finally(()=>{
   entry.release();
   if (this.entries.get(key) === entry) {
    this.entries.delete(key);
    for (const wake of this.slotWaiters) wake();
   }
  });
  return entry.closing;
 }
 open(noteId:string,target:ManagedPreviewTarget,bearer:string,caller:AbortSignal){
  return this.admission.run(()=>this.openAccepted(noteId,target,bearer,caller));
 }
 private async openAccepted(noteId:string,target:ManagedPreviewTarget,bearer:string,caller:AbortSignal){
  const lease=await this.ports.authority.acquire(bearer,{kind:'preview',noteId});
  const signal=AbortSignal.any([caller,lease.signal,this.shutdown.signal]);
  let retained=false;
  try{
   const key=createHash('sha256').update(JSON.stringify([noteId,target.key,target.executionId,bearer])).digest('hex');
   let entry: Entry | undefined;
   for (;;) {
    signal.throwIfAborted();
    await this.ports.validate(noteId,target,lease.principal,signal);
    signal.throwIfAborted();
    if (!target.alive()) throw new RemoteAccessError('closed','预览已停止');
    this.sweep();
    entry = this.entries.get(key);
    if (entry?.closing) {
     await wait(entry.closing, signal);
     continue;
    }
    if (entry || this.entries.size < this.capacity) break;
    // Rotation changes the key. A retiring transport still owns its slot until close completes.
    if (![...this.entries.values()].some(item => item.closing)) throw new RemoteAccessError('capacity','同时打开的远程预览过多');
    const {promise, resolve: wake} = Promise.withResolvers<void>();
    this.slotWaiters.add(wake);
    try { await wait(promise, signal); }
    finally { this.slotWaiters.delete(wake); }
   }
   if(!entry){
    const handle=this.ports.create(randomUUID(),noteId,target);
    const allocated:Entry={
     target,handle,ready:Promise.resolve().then(()=>handle.connect()),
     settled:false,waiters:0,lastUsedAt:this.now(),
     release:()=>{lease.signal.removeEventListener('abort',revoked);lease.release()},
    };
    entry=allocated;
    this.entries.set(key,entry);
    const revoked=()=>{void this.retire(key,allocated)};
    lease.signal.addEventListener('abort',revoked,{once:true});retained=true;
    void entry.ready.then(()=>{allocated.settled=true;allocated.lastUsedAt=this.now()},()=>this.retire(key,allocated));
   }
   entry.waiters++;
   try{
    await wait(entry.ready,signal);
   }finally{
    entry.waiters--;
    // Initial connection retries can outlive every request that wanted this preview.
    if(!entry.settled && entry.waiters===0)void this.retire(key,entry);
   }
   signal.throwIfAborted();
   if(entry.closing||!target.alive())throw new RemoteAccessError('closed','预览已停止');
   entry.lastUsedAt=this.now();
   return await entry.handle.issue(bearer,signal,target.path);
  }finally{if(!retained)lease.release()}
 }
 close():Promise<void>{
  if(!this.closing){
   this.shutdown.abort();this.unwatch();
   if(this.idleTimer){clearInterval(this.idleTimer);this.idleTimer=undefined}
   this.closing=Promise.all([this.admission.close(),...([...this.entries].map(([key,entry])=>this.retire(key,entry)))]).then(()=>{
    if(this.failures.length)throw new AggregateError(this.failures,'远程预览关闭失败');
   });
  }
  return this.closing;
 }
}
function wait<T>(promise:Promise<T>,signal:AbortSignal):Promise<T>{
 signal.throwIfAborted();
 return new Promise((resolve,reject)=>{
  const abort=()=>{signal.removeEventListener('abort',abort);reject(signal.reason)};
  signal.addEventListener('abort',abort,{once:true});
  promise.then(value=>{signal.removeEventListener('abort',abort);resolve(value)},error=>{signal.removeEventListener('abort',abort);reject(error)});
 });
}
