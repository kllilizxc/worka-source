import {ExecutionAdmission} from '../execution/serial-lanes';
import type {AccessRepository} from './authority';

export interface RemoteConfigurationState {relayOrigin:string|null;clientAvailable:boolean;configured:boolean}
export interface RemoteConnectionGroup {close():Promise<void>}
export function relayAddress(input:unknown):string|null {
 if(input===null||input==='')return null;
 if(typeof input!=='string'||input.length>2048)throw Error('请输入连接服务的 HTTPS 地址');
 let url:URL;try{url=new URL(input.trim())}catch{throw Error('请输入连接服务的 HTTPS 地址')}
 if(url.protocol!=='https:'||url.username||url.password||url.port||url.pathname!=='/'||url.search||url.hash||!url.hostname||url.hostname.includes(':'))throw Error('连接服务地址只包含 HTTPS 和域名，不含端口或路径');
 return url.origin;
}
/** Serializes configuration replacement with teardown. Creating a group prepares
 * ports only; explicit owner connect remains the sole operation starting tunnels. */
export class ShareConfiguration<T extends RemoteConnectionGroup> {
 private readonly admission=new ExecutionAdmission('连接设置已关闭');
 private group?:T;
 private origin:string|null=null;
 private closing?:Promise<void>;
 readonly ready:Promise<void>;
 constructor(private readonly repository:AccessRepository,private readonly clientAvailable:boolean,
  private readonly create:(origin:string)=>Promise<T>|T,private readonly publish:(group:T|undefined)=>void,
  fallback?:string){
  this.ready=this.admission.enqueue('configuration',async()=>{
   const value=await repository.read();
   if(value!==undefined&&(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join()!=='relayOrigin,version'||(value as any).version!==1))throw Error('连接设置损坏，未重置现有身份');
   this.origin=relayAddress(value===undefined?fallback??null:(value as {relayOrigin:unknown}).relayOrigin);
   if(this.origin&&this.clientAvailable){this.group=await this.create(this.origin);this.publish(this.group)}
  });
 }
 async status():Promise<RemoteConfigurationState>{await this.ready;return {relayOrigin:this.origin,clientAvailable:this.clientAvailable,configured:!!this.group}}
 set(value:unknown):Promise<RemoteConfigurationState>{
  // Invalid input cannot tear down an otherwise working connection.
  let next:string|null;try{next=relayAddress(value)}catch(error){return Promise.reject(error)}
  return this.admission.enqueue('configuration',async()=>{
   await this.ready;
   if(next&&!this.clientAvailable)throw Error('当前安装缺少连接客户端，请更新 Worka 应用');
   if(next===this.origin&&!!this.group===!!next){
    await this.repository.update(()=>({version:1,relayOrigin:next}));return this.status();
   }
   if(this.group){
    const previous=this.group;
    // Keep the old group published if teardown fails, so no new group can open
    // alongside a potentially still-live old listener. A later set retries close.
    await previous.close();this.group=undefined;this.publish(undefined);
   }
   await this.repository.update(()=>({version:1,relayOrigin:next}));
   this.origin=next;
   if(next){
    const group=await this.create(next);
    this.group=group;this.publish(group);
   }
   return this.status();
  });
 }
 close():Promise<void>{
  return this.closing??=(async()=>{
   this.admission.close();await this.admission.drain();
   if(this.group){await this.group.close();this.group=undefined;this.publish(undefined)}
  })();
 }
}
