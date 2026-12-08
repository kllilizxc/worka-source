import {ExecutionAdmission} from '../execution/serial-lanes';
import type {AccessRepository} from './authority';

export const OFFICIAL_RELAY_ORIGIN = 'https://relay.wor-ka.top';

export interface RemoteConfigurationState {relayOrigin:string|null;clientAvailable:boolean;configured:boolean}
export interface RemoteConnectionGroup {close():Promise<void>}
export function relayAddress(input:unknown):string|null {
 if(input===null||input==='')return null;
 if(typeof input!=='string'||input.length>2048)throw Error('请输入连接服务的 HTTPS 地址');
 let url:URL;try{url=new URL(input.trim())}catch{throw Error('请输入连接服务的 HTTPS 地址')}
 if(url.protocol!=='https:'||url.username||url.password||url.port||url.pathname!=='/'||url.search||url.hash||!url.hostname||url.hostname.includes(':'))throw Error('连接服务地址只包含 HTTPS 和域名，不含端口或路径');
 return url.origin;
}
/** The composition root fixes the relay for this installation. Only explicit
 * connection intent is mutable; constructing a group never opens a transport. */
export class RemoteConfiguration<T extends RemoteConnectionGroup> {
 private readonly admission=new ExecutionAdmission('连接设置已关闭');
 private group?:T;
 private readonly origin:string;
 private desiredConnected=false;
 private closing?:Promise<void>;
 readonly ready:Promise<void>;
 constructor(origin:string,private readonly clientAvailable:boolean,
  private readonly create:(origin:string)=>Promise<T>|T,private readonly publish:(group:T|undefined)=>void,
  private readonly intentRepository:AccessRepository){
  const normalized=relayAddress(origin);
  if(!normalized)throw Error('连接服务地址不可为空');
  this.origin=normalized;
  this.ready=this.admission.enqueue('configuration',async()=>{
   const intent=await intentRepository.read();
   if(intent!==undefined){
    if(!intent||typeof intent!=='object'||Array.isArray(intent)||Object.keys(intent).sort().join()!=='connected,relayOrigin,version'
      ||(intent as any).version!==1||typeof (intent as any).connected!=='boolean')throw Error('连接意图记录损坏，未重置现有设置');
    const saved=relayAddress((intent as {relayOrigin:unknown}).relayOrigin);
    if((intent as {connected:boolean}).connected&&!saved)throw Error('连接意图缺少服务地址');
    this.desiredConnected=saved===this.origin&&(intent as {connected:boolean}).connected;
   }
   if(this.origin&&this.clientAvailable){this.group=await this.create(this.origin);this.publish(this.group)}
  });
 }
 async status():Promise<RemoteConfigurationState>{await this.ready;return {relayOrigin:this.origin,clientAvailable:this.clientAvailable,configured:!!this.group}}
 async shouldRestore():Promise<boolean>{await this.ready;return this.desiredConnected&&!!this.group}
 rememberConnection(connected:boolean,expectedOrigin:string|null,isCurrent:()=>boolean=()=>true):Promise<void>{
  return this.admission.enqueue('configuration',async()=>{
   await this.ready;
   if(expectedOrigin!==this.origin||!isCurrent()||connected&&!this.group)throw Error('连接设置已变化，请重试');
   await this.intentRepository.update(()=>({version:1,relayOrigin:this.origin,connected}));
   this.desiredConnected=connected;
  });
 }
 close():Promise<void>{
  return this.closing??=(async()=>{
   this.admission.close();await this.admission.drain();
   if(this.group){await this.group.close();this.group=undefined;this.publish(undefined)}
  })();
 }
}
