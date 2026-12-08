import type {PreviewRecord} from '../preview';

export interface ManagedPreviews {
 get(key:string):Promise<{readonly value:PreviewRecord}|undefined>;
 list():Promise<readonly {readonly value:PreviewRecord}[]>;
 isLive(key:string,executionId:string):boolean;
}
export interface ManagedPreviewTarget {
 readonly key:string;
 readonly executionId:string;
 readonly upstream:URL;
 readonly path:string;
 alive():boolean;
}
function localUrl(raw:string){
 const url=new URL(raw);
 if(!['http:','https:'].includes(url.protocol)||url.username||url.password||!['127.0.0.1','localhost','[::1]'].includes(url.hostname))throw Error('只能发布工作台管理的本机网页预览');
 return url;
}
/** Resolve from the managed process binding, never from a visitor-supplied URL.
 * The execution identity remains pinned even when the same key/port restarts. */
export async function managedPreviewTarget(previews:ManagedPreviews,noteId:string,selection:{key:string}|{url:string}):Promise<ManagedPreviewTarget>{
 let record:PreviewRecord|undefined;
 let requested:URL|undefined;
 if('key' in selection)record=(await previews.get(selection.key))?.value;
 else {
  requested=localUrl(selection.url);
  const rows=await previews.list();
  record=rows.map(row=>row.value).find(value=>{
   if(value.noteId!==noteId||!previews.isLive(value.key,value.executionId))return false;
   try{return localUrl(value.url).origin===requested!.origin}catch{return false}
  });
 }
 if(!record||record.noteId!==noteId||!previews.isLive(record.key,record.executionId))throw Error('当前便笺的预览服务未运行，或目标不属于已登记候选');
 const registered=localUrl(record.url),url=requested??registered;
 if(url.origin!==registered.origin)throw Error('预览地址已变化');
 const key=record.key,executionId=record.executionId;
 const target={key,executionId,upstream:new URL(registered.origin),path:url.pathname+url.search+url.hash,alive:()=>previews.isLive(key,executionId)};
 if(!target.alive())throw Error('候选已停止，请重新启动');
 return target;
}
