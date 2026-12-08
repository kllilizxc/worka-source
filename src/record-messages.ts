import {createHash} from 'node:crypto';
import type {CoreStore} from './core/store';
import type {RecordResolver} from './record-resolver';
import type {HarnessAdapter} from './harness';
import type {AnnotationPin,ConversationReference,RecordMessageRoute} from './conversation-reference-contract';
import type {ReferencePromptPart} from './application/reference-submission';
import {HomeAttentionLog, type AttentionEvent} from './home-attention-log';
import {listedRecordOwners} from './record-session-lookup';
import {CloudControlError} from './cloud-control';
type Entry={sourceSessionId:string;requestId:string;targetSessionId:string;route?:RecordMessageRoute;label:string;desktopId?:string;sentAt?:number;annotations?:Pick<ConversationReference,'referenceId'|'body'|'context'>[];fixed?:string[];accepted?:boolean;outcome?:boolean;reply?:string};
const PREFIX='record-message:';
const summary=(text:string)=>text.replace(/[\r\n]+/g,' ').slice(0,500);
/** The existing native request receipt owns delivery; this journal fixes its destination across retries. */
export class RecordMessages {
 private log:HomeAttentionLog;private dispose:()=>void=()=>{};private started=false;
 private paused=false;private closed=false;private deferredSessions=new Set<string>();
 private work=new Set<Promise<unknown>>();
 constructor(private core:CoreStore,private native:Pick<HarnessAdapter,'prepareConversation'|'admitReferencePrompt'|'referenceReceipt'|'requestResult'|'onTurnEnd'|'logger'>,
  private resolver:()=>Pick<RecordResolver,'resolve'>,private prepare:(input:Record<string,unknown>)=>Promise<{sessionId:string}>){
  this.log=new HomeAttentionLog(core);

 }
 pause():void{this.paused=true;}
 resume():void{
  if(!this.paused)return;
  this.paused=false;
  if(this.closed){this.deferredSessions.clear();return;}
  for(const id of [...this.deferredSessions]){this.deferredSessions.delete(id);this.trackObserve(id);}
 }
 isIdle():boolean{return this.work.size===0&&this.deferredSessions.size===0;}
 private trackObserve(id:string){
  const work=this.observe(id).catch(error=>this.native.logger.warn(String(error)));
  this.work.add(work);void work.finally(()=>this.work.delete(work));
 }
 private start(){if(this.started)return;this.started=true;this.dispose=this.native.onTurnEnd(id=>{if(this.paused){this.deferredSessions.add(id);return;}this.trackObserve(id);});}
 private key(sourceSessionId:string,requestId:string){return PREFIX+createHash('sha256').update(JSON.stringify([sourceSessionId,requestId])).digest('hex');}
 async receipt(sourceSessionId:string,requestId:string){
  const row=await this.core.readRecord<Entry>('records',this.key(sourceSessionId,requestId));
  if(!row)return undefined;
  const receipt=await this.native.referenceReceipt(row.value.targetSessionId,requestId);
  if(receipt&&!row.value.accepted)await this.accept(row.key,row.value,row.value.annotations?.map(value=>value.body).join(' ')??'');
  return receipt;
 }
 private async accept(key:string,entry:Entry,text:string){
  if(entry.route)for(const [index,route] of [entry.route,...entry.route.additional??[]].entries())await this.log.append({object:{noteId:route.record.noteId,...(route.record.recordId?{itemId:route.record.recordId}:{})},line:summary(`Message to ${entry.label}: ${text}`),at:Date.now(),caller:'user'},key+':sent'+(index?`:${index}`:''));
  await this.core.updateRecord<Entry>('records',key,current=>({...current!,accepted:true}));
  await this.observe(entry.targetSessionId);
 }
 async prepareRoute(sourceSessionId:string,requestId:string,route?:RecordMessageRoute,references?:ConversationReference[]){
  const key=this.key(sourceSessionId,requestId);let row=await this.core.readRecord<Entry>('records',key);
  if(!row){
   if(route?.additional?.length&&!references?.length)throw Error('Grouped routes require annotations');
   const source=(await this.core.getSession(sourceSessionId))?.value;
   if(!source)throw Error('Composer session does not exist');
   const note=route?(await this.core.getNote(route.record.noteId))?.value:undefined;
   if(route&&(!note||note.desktopId!==source.desktopId))throw Error('Record message is outside the composer desktop');
   if(references?.some(reference=>reference.owner.desktopId!==source.desktopId))throw Error('Annotation is outside the composer desktop');
   let target=sourceSessionId,label='Desktop';
   if(route){
   const routes=[route,...route.additional??[]];
   if(routes.length>32)throw Error('Too many annotations in one message');
   for(const [index,item] of routes.entries()){
    const itemNote=index===0?note:(await this.core.getNote(item.record.noteId))?.value;
    if(!itemNote||itemNote.desktopId!==source.desktopId)throw Error('Record message is outside the composer desktop');
    if(references&&!references.some(ref=>ref.context.surfaces.some(surface=>surface.noteId===item.record.noteId)&&(!item.record.recordId||ref.context.record?.source.noteId===item.record.noteId&&ref.context.record.source.recordId===item.record.recordId)))throw Error('Record is outside the annotations');
    const resolution=item.record.recordId?await this.resolver().resolve({noteId:item.record.noteId,recordId:item.record.recordId}):{records:[],owners:[]};
    if(index===0)label=resolution.records.find(record=>record.noteId===itemNote.id&&record.recordId===item.record.recordId)?.label??item.record.recordId??itemNote.name;
    const owners=await listedRecordOwners(this.core,resolution,itemNote.desktopId);
    const destination=item.target==='note'?(await this.prepare({noteId:itemNote.id})).sessionId
     :item.target==='owner'&&owners.length===1?owners[0]!.session.id
     :(await this.prepare({desktopId:itemNote.desktopId,newSession:true,creationRequestId:`home:${itemNote.desktopId}`,recordMessageHome:true})).sessionId;
    if(index===0)target=destination;else if(destination!==target)throw Error('Annotation owners changed; review the targets again');
   }
   }
   const targetRecord=(await this.core.getSession(target))?.value;
   if(!targetRecord||targetRecord.desktopId!==source.desktopId)throw Error('Owner session is outside the record desktop');
   target=await this.native.prepareConversation(target);
   const annotations=references?.map(({referenceId,body,context})=>({referenceId,body,context}));
   await this.core.writeRecord('records',key,{sourceSessionId,requestId,targetSessionId:target,...(route?{route}:{}),label,desktopId:source.desktopId,sentAt:Date.now(),...(annotations?.length?{annotations}:{})} satisfies Entry,{expectedRevision:null});
   row=(await this.core.readRecord<Entry>('records',key))!;
  }
  const entry=row.value;
  if(JSON.stringify(entry.route)!==JSON.stringify(route))throw Error('Record message request has a different target');
  return entry;
 }
 async admit(sourceSessionId:string,requestId:string,content:ReferencePromptPart[],mode:'queue'|'steer',route?:RecordMessageRoute,receiptSessionId=sourceSessionId,references?:ConversationReference[]){
  if(this.paused)throw new CloudControlError(503,'Workspace is preparing to sleep');
  const key=this.key(sourceSessionId,requestId),entry=await this.prepareRoute(sourceSessionId,requestId,route,references);
  let receipt=await this.native.referenceReceipt(entry.targetSessionId,requestId);
  if(!receipt){
   receipt=await this.native.admitReferencePrompt(entry.targetSessionId,requestId,content as Exclude<ReferencePromptPart,{type:'annotation-context'}>[],mode,undefined,receiptSessionId);
  }
  await this.accept(key,entry,content.filter(part=>part.type==='text').map(part=>(part as {text:string}).text).join(' '));
  return receipt;
 }
 private async observe(sessionId:string){
  for await(const row of this.core.scanRecords<Entry>('records',{prefix:PREFIX,filters:[{field:'targetSessionId',value:sessionId}]})){
   const entry=row.value;if(!entry.accepted||entry.outcome)continue;
   const result=await this.native.requestResult(sessionId,entry.requestId);
   if(!result.delivered||result.running||result.queued)continue;
   if(entry.route)for(const [index,route] of [entry.route,...entry.route.additional??[]].entries())await this.log.append({object:{noteId:route.record.noteId,...(route.record.recordId?{itemId:route.record.recordId}:{})},line:summary(`${entry.label}: ${result.error??result.text??'Finished'}`)||`${entry.label}: Finished`,at:Date.now()},row.key+':outcome'+(index?`:${index}`:''));
   await this.core.updateRecord<Entry>('records',row.key,current=>({...current!,outcome:true,...(result.text?{reply:result.text}:{})}));
  }
 }
 async listAnnotations(desktopId:string):Promise<AnnotationPin[]>{
  const pins:AnnotationPin[]=[];
  for await(const row of this.core.scanRecords<Entry>('records',{prefix:PREFIX})){
   const entry=row.value;if(!entry.accepted||entry.desktopId!==desktopId||!entry.annotations?.length)continue;
   for(const annotation of entry.annotations){
    const fixed=entry.fixed?.includes(annotation.referenceId);
    pins.push({id:annotation.referenceId,desktopId,sessionId:entry.targetSessionId,body:annotation.body,context:annotation.context,
     status:fixed?'fixed':entry.reply?'replied':'sent',...(entry.reply?{reply:entry.reply}:{}),sentAt:entry.sentAt??0});
   }
  }
  return pins;
 }
 /** Persist the existing record-change event so pin state outlives attention-log retention. */
 async recordChanged(event:AttentionEvent){
  const object=event.object;if(!('noteId' in object)||!('itemId' in object)||!object.itemId)return;
  for await(const row of this.core.scanRecords<Entry>('records',{prefix:PREFIX})){
   const entry=row.value;if(!entry.annotations?.length||event.at<=(entry.sentAt??Infinity))continue;
   const ids=entry.annotations.filter(annotation=>[annotation.context.record?.source,annotation.context.record?.owner].some(address=>address?.noteId===object.noteId&&address.recordId===object.itemId)).map(annotation=>annotation.referenceId);
   if(ids.some(id=>!entry.fixed?.includes(id)))await this.core.updateRecord<Entry>('records',row.key,current=>({...current!,fixed:[...new Set([...current?.fixed??[],...ids])]}));
  }
 }
 async recover(){this.start();const sessions=new Set<string>();for await(const row of this.core.scanRecords<Entry>('records',{prefix:PREFIX})){
  if(!row.value.accepted)await this.receipt(row.value.sourceSessionId,row.value.requestId);
  else if(!row.value.outcome)sessions.add(row.value.targetSessionId);
 }for(const id of sessions)await this.observe(id);}
 async close(){this.closed=true;this.deferredSessions.clear();this.dispose();await Promise.allSettled([...this.work]);}
}
