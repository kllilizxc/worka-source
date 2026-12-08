import type {RemoteJson} from '../../sdk/remote-access/src';
import {sharedResourceSnapshot} from '../remote-web/shared-resource';

export {sharedResourceSnapshot};
export type {SharedResourceNote} from '../remote-web/shared-resource';

/** Share-page ownership follows the current SDK bridge without exposing host queries. */
export function handleSharedResource(method:string,params:unknown,scope:{
  subscriptions:Map<string,RemoteJson>;retentions:Map<string,string>;
  snapshot(resource:unknown):ReturnType<typeof sharedResourceSnapshot>;
  publish(id:string,value:ReturnType<typeof sharedResourceSnapshot>):void;
}):RemoteJson|undefined {
 const input=params&&typeof params==='object'&&!Array.isArray(params)?params as Record<string,any>:{};
 if(method==='resources.release'){
  if(typeof input.retentionId!=='string'||!input.retentionId||input.retentionId.length>128)throw Error('无效资源保留');
  scope.retentions.delete(input.retentionId);
  for(const [id,resource] of scope.subscriptions)if(resource&&typeof resource==='object'&&!Array.isArray(resource)&&resource.retentionId===input.retentionId)scope.subscriptions.delete(id);
  return {accepted:true};
 }
 if(method==='resources.unsubscribe'){
  if(typeof input.subscriptionId!=='string'||!input.subscriptionId||input.subscriptionId.length>160)throw Error('无效共享订阅');
  scope.subscriptions.delete(input.subscriptionId);return {accepted:true};
 }
 if(!['resources.retain','resources.read','resources.revalidate','resources.subscribe'].includes(method))return undefined;
 if(input.displayContract!==1||input.resource?.displayContract!==1)throw Error('当前便笺资源需要 displayContract 1');
 const value=scope.snapshot(input.resource),id=input.resource.retentionId;
 if(method==='resources.retain'){
  if(typeof id!=='string'||!id||id.length>128||scope.retentions.has(id)||scope.retentions.size>=128)throw Error('共享资源保留过多或无效');
  scope.retentions.set(id,value.key);return {accepted:true};
 }
 if(id!==undefined&&scope.retentions.get(id)!==value.key)throw Error('无效资源保留');
 if(method==='resources.read'||method==='resources.revalidate')return value;
 const subscriptionId=input.subscriptionId,resource=input.resource as RemoteJson;
 if(typeof subscriptionId!=='string'||!subscriptionId||subscriptionId.length>160||scope.subscriptions.has(subscriptionId)||scope.subscriptions.size>=128)throw Error('共享订阅过多或无效');
 scope.subscriptions.set(subscriptionId,resource);
 queueMicrotask(()=>{if(scope.subscriptions.get(subscriptionId)===resource)scope.publish(subscriptionId,value)});
 return {accepted:true};
}
