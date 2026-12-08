import type {RemoteJson} from '../../sdk/remote-access/src';
import {resourceKey} from '../../sdk/runtime/src/resources';
export interface SharedResourceNote {
 state:RemoteJson;stateRevision:string|null;stateResources?:readonly string[];
}
/** Authored aliases expose the already-projected state, never execute a host
 * query. Any input (including forged note IDs) is rejected for these aliases. */
export function sharedResourceSnapshot(noteId:string,note:SharedResourceNote|undefined,resource:unknown,epoch:string,version:number){
 if(!resource||typeof resource!=='object'||Array.isArray(resource))throw Error('共享资源请求无效');
 const request=resource as Record<string,unknown>;
 if(Object.keys(request).some(key=>!['name','input','displayContract','retentionId'].includes(key))||typeof request.name!=='string'
  ||request.displayContract!==undefined&&request.displayContract!==1
  ||request.retentionId!==undefined&&(typeof request.retentionId!=='string'||!request.retentionId||request.retentionId.length>128))throw Error('共享资源请求无效');
 const input=request.input??{};
 if(!input||typeof input!=='object'||Array.isArray(input))throw Error('共享资源输入无效');
 let data:RemoteJson;
 if(request.name==='state'){
  if(Object.keys(input).some(key=>key!=='ref'))throw Error('共享状态输入无效');
  const ref=(input as Record<string,unknown>).ref;
  if(ref&&typeof ref==='object'&&(Array.isArray(ref)||Object.keys(ref).some(key=>key!=='id')))throw Error('共享状态引用无效');
  const id=typeof ref==='string'?ref:ref&&typeof ref==='object'?(ref as Record<string,unknown>).id:undefined;
  if(id!==`${noteId}:state`&&id!==`${noteId}:config`)throw Error('不能访问其他便笺状态');
  data={value:id===`${noteId}:config`?{}:note?.state??{},revision:id===`${noteId}:config`?'shared-config':note?.stateRevision??'empty'};
 }else{
  if(!note?.stateResources?.includes(request.name)||Object.keys(input).length)throw Error('此资源未获共享授权');
  data=note.state;
 }
 return {key:resourceKey(request.name,input as RemoteJson),epoch,version,stale:false,data};
}
