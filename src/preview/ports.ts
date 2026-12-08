import {randomUUID} from 'node:crypto';
import {mkdir,readFile,rename,rm,stat,writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';

export type PortRange={base:number;size:number};
export const DEFAULT_PORT_RANGE:PortRange={base:20000,size:10000};
const defaultRegistry=()=>process.env.WORKA_PREVIEW_PORT_REGISTRY||join(tmpdir(),'worka-preview-ports');
type Registry=Record<string,Record<string,number>>;
const registryQueues=new Map<string,Promise<unknown>>();

export function validPortRange(range:unknown):range is PortRange{
 const r=range as PortRange;
 return Boolean(r)&&Number.isInteger(r.base)&&Number.isInteger(r.size)&&r.base>=1024&&r.size>=1&&r.base+r.size<=65536;
}

/** A port is free only when neither loopback nor wildcard listeners hold it. */
export async function portFree(port:number):Promise<boolean>{
 for(const host of ['127.0.0.1','::']){
  const free=await new Promise<boolean>((resolve,reject)=>{
   const server=createServer();
   server.once('error',(error:NodeJS.ErrnoException)=>{
    if(error.code==='EPERM'||error.code==='EACCES'){reject(Object.assign(new Error(`当前环境不允许监听本机端口（${error.code}），请在允许本机监听的环境重试`),{code:error.code}));return;}
    resolve(error.code==='EADDRNOTAVAIL'||error.code==='EAFNOSUPPORT');
   });
   server.listen({host,port,exclusive:true},()=>server.close(()=>resolve(true)));
  });
  if(!free)return false;
 }
 return true;
}

/** Serialize this process before acquiring the shared filesystem lock. */
async function locked<T>(dir:string,fn:()=>Promise<T>):Promise<T>{
 const key=resolve(dir),previous=registryQueues.get(key)??Promise.resolve();
 const operation=previous.catch(()=>{}).then(()=>lockedFile(key,fn));
 registryQueues.set(key,operation);
 try{return await operation;}finally{if(registryQueues.get(key)===operation)registryQueues.delete(key);}
}
/** Cross-process registry lock; a dead owner's or an ownerless stale lock is reclaimed. */
async function lockedFile<T>(dir:string,fn:()=>Promise<T>):Promise<T>{
 await mkdir(dir,{recursive:true});
 const lock=join(dir,'lock'),deadline=Date.now()+30_000;
 while(true){
  try{await mkdir(lock);await writeFile(join(lock,'owner'),String(process.pid));break;}
  catch(error){
   const code=(error as NodeJS.ErrnoException).code;
   if(code==='ENOENT')continue;
   if(code!=='EEXIST')throw error;
   if(await reclaim(lock))continue;
   if(Date.now()>deadline)throw Error('预览端口登记正忙，请稍后重试');
   await new Promise(resolve=>setTimeout(resolve,50));
  }
 }
 try{return await fn();}finally{await rm(lock,{recursive:true,force:true});}
}
/** A lock is stale when its owner died, or when no owner appeared within a grace window after the lock was created. */
async function stale(lock:string):Promise<boolean>{
 const pid=Number(await readFile(join(lock,'owner'),'utf8').catch(()=>''));
 if(pid){try{process.kill(pid,0);return false;}catch(e){return (e as NodeJS.ErrnoException).code==='ESRCH';}}
 const entry=await stat(lock).catch(error=>{if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw error;});
 return entry!==undefined&&Date.now()-entry.mtimeMs>5_000;
}
/** Reclaim moves the lock aside with an atomic rename; only the winner may delete it, and a lock that proves live is put back. */
async function reclaim(lock:string):Promise<boolean>{
 if(!await stale(lock))return false;
 const grave=`${lock}.${process.pid}.${Date.now()}`;
 try{await rename(lock,grave);}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return false;throw e;}
 if(await stale(grave)){await rm(grave,{recursive:true,force:true});return true;}
 await rename(grave,lock).catch(()=>{});
 return false;
}
async function read(dir:string):Promise<Registry>{
 try{return JSON.parse(await readFile(join(dir,'registry.json'),'utf8'));}
 catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return {};throw error;}
}
async function write(dir:string,value:Registry){
 const temp=join(dir,`registry.json.${process.pid}.${randomUUID()}`);
 try{await writeFile(temp,JSON.stringify(value),{flag:'wx'});await rename(temp,join(dir,'registry.json'));}
 finally{await rm(temp,{force:true}).catch(()=>{});}
}

/**
 * Assigns every named port for one owner. A known port is kept while it is free,
 * or while the owner still runs (its own services hold it); otherwise the next
 * free, unreserved port in the range replaces it. A busy port is kept only
 * when one of this owner's own services holds it (`owned`).
 */
export async function allocatePorts(owner:string,names:readonly string[],options:{range?:PortRange;preferred?:Record<string,number>;owned?:ReadonlySet<number>;keepBusy?:boolean;registryDir?:string}={}):Promise<Record<string,number>>{
 const range=options.range??DEFAULT_PORT_RANGE;
 if(!owner||new Set(names).size!==names.length||names.some(name=>!name)||!validPortRange(range))throw Error('预览端口请求无效');
 const dir=options.registryDir??defaultRegistry();
 return locked(dir,async()=>{
  const registry=await read(dir);
  const reserved=new Set(Object.entries(registry).filter(([other])=>other!==owner).flatMap(([,ports])=>Object.values(ports)));
  const known={...options.preferred,...registry[owner]};
  const inRange=(port:number)=>Number.isInteger(port)&&port>=range.base&&port<range.base+range.size;
  const ports:Record<string,number>={};
  const taken=new Set<number>();
  // Keep every usable known port first, so one replacement never displaces a sibling.
  for(const name of names){
   const port=known[name];
   if(inRange(port)&&!reserved.has(port)&&!taken.has(port)&&(options.keepBusy||options.owned?.has(port)||await portFree(port))){ports[name]=port;taken.add(port);}
  }
  const siblings=new Set(Object.values(known));
  for(const name of names){
   if(name in ports)continue;
   let next:number|undefined;
   for(let candidate=range.base;candidate<range.base+range.size;candidate++){
    if(reserved.has(candidate)||taken.has(candidate)||siblings.has(candidate))continue;
    if(await portFree(candidate)){next=candidate;break;}
   }
   if(next===undefined)throw Error(`预览端口段 ${range.base}–${range.base+range.size-1} 没有空闲端口`);
   ports[name]=next;taken.add(next);
  }
  registry[owner]=ports;await write(dir,registry);
  return ports;
 });
}

export async function releasePorts(owner:string,registryDir=defaultRegistry()){
 await locked(registryDir,async()=>{
  const registry=await read(registryDir);
  if(!(owner in registry))return;
  delete registry[owner];await write(registryDir,registry);
 });
}
