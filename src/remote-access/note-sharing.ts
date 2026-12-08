import {readSharedRecordState} from './shared-record-state';
import {relatedSharedPreviews} from './shared-preview-links';
import {projectSharedState} from './shared-state';
import {managedPreviewTarget,type ManagedPreviews} from '../preview/managed-target';
import { createHash } from 'node:crypto';
import { isVisitorContextRecipient, type VisitorContext } from './visitor-context';
import { SharedStateWrites } from './state-writes';
import type { CoreStore } from '../core/store';
import type { NoteRecord } from '../core/types';
import { readNotePublication, type NotePublication } from '../note-publication';
import { RemoteAccessError, permitsRemoteRequest, type RemoteJson, type RemoteOperation } from '../../sdk/remote-access/src';
import type { RemoteAccessAuthority } from './authority';
import type { RemoteOperationContext, RemoteOperations } from './api';

type SharingCore=Pick<CoreStore,'getNote'|'readRecord'|'getSession'|'updateRecord'|'listSessions'> & Partial<Pick<CoreStore,'queryRecords'>>;
type SharingAuthority=Pick<RemoteAccessAuthority,'createShare'|'updateShare'|'disableShare'|'rotateShare'|'status'>;
export interface ShareNoteInput {noteId:string;contextSessionId?:string;allowEdits?:boolean;allowPreviews?:boolean}

/** Resolves the live note from its real identity. Private record fields never
 * become a visitor response, and callers cannot supply a stateRef or version. */
export class NoteSharing implements RemoteOperations {
  private readonly writes:SharedStateWrites;
  constructor(private readonly core:SharingCore,private readonly authority:SharingAuthority,
    private readonly publication:(directory:string)=>Promise<NotePublication>=readNotePublication,private readonly visitorContext?:VisitorContext,private readonly previews?:()=>ManagedPreviews|undefined) {this.writes=new SharedStateWrites(core)}

  async inspect(noteId:string){
    const record=(await this.core.getNote(noteId))?.value;
    if(!record)throw new RemoteAccessError('not-found','找不到便笺');
    let eligible=false,writable=false,previews=false,reason='';
    try{const target=await this.target(noteId);eligible=true;writable=!!target.definition.sharing?.writable;previews=!!target.definition.sharing?.previews}
    catch(error){if(!(error instanceof RemoteAccessError))throw error;reason=error.message}
    const sessions=record.desktopId?(await this.core.listSessions()).map(item=>item.value)
      .filter(session=>isVisitorContextRecipient(session,record.desktopId))
      .sort((a,b)=>b.updatedAt-a.updatedAt).map(session=>({id:session.id,title:session.title})):[];
    const shares=(await this.authority.status()).shares.filter(share=>share.scope.noteId===noteId);
    return {noteId,name:record.name,icon:record.icon,desktopId:record.desktopId,eligible,writable,previews,reason,sessions,shares};
  }
  async create(input:ShareNoteInput) {
    return this.authority.createShare(await this.scope(input));
  }
  async update(shareId:string,input:ShareNoteInput) {
    return this.authority.updateShare(shareId,await this.scope(input));
  }
  disable(shareId:string) {return this.authority.disableShare(shareId)}
  async rotate(shareId: string, replacement?: ShareNoteInput & { expectedRevision: number }) {
    return this.authority.rotateShare(shareId, replacement && {
      scope: await this.scope(replacement), expectedRevision: replacement.expectedRevision,
    });
  }

  private async scope(input:ShareNoteInput) {
    const {note,version,definition}=await this.target(input.noteId);
    if(input.allowEdits&&!definition.sharing!.writable)throw new RemoteAccessError('forbidden','此便笺尚未声明可编辑共享状态');
    if(input.allowPreviews&&!definition.sharing!.previews)throw new RemoteAccessError('forbidden','此便笺尚未声明关联预览共享');
    if(input.contextSessionId) {
      const session=(await this.core.getSession(input.contextSessionId))?.value;
      if(!isVisitorContextRecipient(session,note.desktopId))
        throw new RemoteAccessError('forbidden','请从此便笺所在桌面选择可用的接收会话');
    }
    return {noteId:note.id,noteVersion:version,queries:[],actions:input.allowEdits?['state.patch']:[],previews:!!input.allowPreviews,
      ...(input.contextSessionId?{contextSessionId:input.contextSessionId}:{})};
  }

  async execute(operation:RemoteOperation,context:RemoteOperationContext):Promise<RemoteJson> {
    context.signal.throwIfAborted();
    if(!permitsRemoteRequest(context.principal,operation))throw new RemoteAccessError('forbidden','操作超出共享范围');
    const {note,version,definition}=await this.target(operation.noteId);
    if(context.principal.kind==='share'&&context.principal.scope.noteVersion!==version)
      throw new RemoteAccessError('forbidden','便笺共享定义已变化，需要主人重新确认共享');
    if(operation.kind==='preview'){
      if(!definition.sharing!.previews)throw new RemoteAccessError('forbidden','此便笺未开放关联预览');
      const target=await this.resolvePreview(note.id,'key' in operation?{key:operation.key}:{url:operation.url});
      const current=await this.target(note.id);context.signal.throwIfAborted();
      if(current.version!==version)throw new RemoteAccessError('forbidden','便笺共享定义已变化');
      return {key:target.key};
    }
    if(operation.kind==='context') {
      if(!this.visitorContext)throw new RemoteAccessError('unavailable','批注上下文尚未接入');
      if(context.principal.kind!=='share'||!context.principal.scope.contextSessionId)throw new RemoteAccessError('forbidden','此共享未指定接收会话');
      return this.visitorContext.append({shareId:context.principal.shareId,sessionId:context.principal.scope.contextSessionId,
        requestId:operation.requestId,note,noteVersion:version,value:operation.input,validate:async()=>{
          context.signal.throwIfAborted();const latest=await this.target(note.id);
          if(latest.version!==version||latest.note.desktopId!==note.desktopId)throw new RemoteAccessError('forbidden','便笺归属或共享定义已变化');
          context.signal.throwIfAborted();
        }});
    }
    if(operation.kind==='action'&&operation.name==='state.patch') {
      if(!definition.sharing!.writable)throw new RemoteAccessError('forbidden','此便笺未开放状态编辑');
      const input=operation.input;
      if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(key=>!['baseRevision','patch'].includes(key))
        ||typeof input.baseRevision!=='string'||!input.baseRevision||!input.patch||typeof input.patch!=='object'||Array.isArray(input.patch))
        throw new RemoteAccessError('invalid-input','修改需要原版本和字段补丁');
      const fields=definition.sharing!.state;
      if(Object.keys(input.patch).some(key=>['__proto__','prototype','constructor'].includes(key)||fields!=='all'&&!fields.includes(key)))
        throw new RemoteAccessError('forbidden','修改超出共享字段范围');
      await this.writes.apply({noteId:note.id,stateRef:note.stateRef,
        actor:context.principal.kind==='share'?`share:${context.principal.shareId}`:`device:${context.principal.deviceId}`,
        requestId:operation.requestId,baseRevision:input.baseRevision,patch:input.patch,
        validate:async()=>{
          context.signal.throwIfAborted();
          const latest=await this.target(note.id);
          if(latest.version!==version||latest.note.stateRef!==note.stateRef)throw new RemoteAccessError('forbidden','便笺已变化，请重新读取');
          context.signal.throwIfAborted();
        }});
      return this.execute({kind:'note',noteId:note.id},context);
    }
    if(operation.kind!=='note')throw new RemoteAccessError('unavailable','此便笺尚未接入该共享操作');
    const state=await readSharedRecordState(this.core,note,definition);
    // Check again after the state read so an archive or active-code replacement
    // during I/O cannot publish a projection from a different authority version.
    const current=await this.target(note.id);
    if(current.version!==version||current.note.stateRef!==note.stateRef)
      throw new RemoteAccessError('forbidden','便笺已变化，请重新读取');
    context.signal.throwIfAborted();
    const value=state?.value??{};
    const projection=definition.sharing!.state;
    const data=projectSharedState(value as RemoteJson,projection,definition.sharing!.statePaths);
    // Activated publication icons are bounded data images, never host paths or
    // arbitrary external URLs. Preserve that same identity in the shared view.
    const icon:RemoteJson=note.icon?.type==='emoji'?{type:'emoji',value:note.icon.value}
      :note.icon?.type==='svg'&&note.icon.src.length<=90_000&&/^data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+$/.test(note.icon.src)
        ?{type:'svg',src:note.icon.src,monochrome:note.icon.monochrome??false}:null;
    const allowPreviews=!!definition.sharing!.previews&&(context.principal.kind==='owner-device'||context.principal.scope.previews);
    const previews=this.previews?.();
    const related:Array<{key:string;title:string;sourceEntry?:string;url?:string}>=allowPreviews&&previews?(await previews.list()).filter(row=>row.value.noteId===note.id&&previews.isLive(row.value.key,row.value.executionId)).slice(0,32).map((row,index)=>({key:row.value.key,title:`关联预览 ${index+1}`})):[];
    if(allowPreviews&&previews&&definition.sharing!.previewLinks?.length){
      const linked=await relatedSharedPreviews(this.core,previews,note,definition.sharing!.previewLinks,
        async target=>typeof target.activeDirectory==='string'&&!!(await this.publication(target.activeDirectory)).sharing?.previews,undefined, target=>this.sharedState(target));
      for(const item of linked)related.push({key:item.target.key,title:`关联预览 ${related.length+1}`,sourceEntry:item.sourceEntry,url:new URL(item.target.path,item.target.upstream).href});
    }
    const latest=await this.target(note.id);
    if(latest.version!==version||latest.note.stateRef!==note.stateRef)throw new RemoteAccessError('forbidden','便笺已变化，请重新读取');
    context.signal.throwIfAborted();
    return {stateResources:definition.sharing!.stateResources??[],previews:related,id:note.id,title:current.note.name,icon,purpose:current.note.purpose??'',
      codeVersion:note.codeVersion??null,stateRevision:state?.revision??null,state:data,
      view:{kind:note.viewEntry?'view':'content',noteVersion:version},
      permissions:{queries:[],actions:definition.sharing!.writable&&(context.principal.kind==='owner-device'||context.principal.scope.actions.includes('state.patch'))?['state.patch']:[],previews:allowPreviews,context:!!this.visitorContext&&context.principal.kind==='share'&&!!context.principal.scope.contextSessionId}};
  }

  /** Returns a pinned process; the caller still owns the original note's authorization lease. */
  async resolvePreview(noteId:string,selection:{key:string}|{url:string}) {
    const original=await this.target(noteId);
    if(!original.definition.sharing!.previews)throw new RemoteAccessError('forbidden','此便笺未开放关联预览');
    const previews=this.previews?.();if(!previews)throw new RemoteAccessError('unavailable','预览尚未就绪');
    let resolved:Awaited<ReturnType<typeof managedPreviewTarget>>|undefined;
    try{resolved=await managedPreviewTarget(previews,noteId,selection)}catch(error){
      const links=original.definition.sharing!.previewLinks;
      if(!links?.length)throw error;
      const related=await relatedSharedPreviews(this.core,previews,original.note,links,
        async target=>typeof target.activeDirectory==='string'&&!!(await this.publication(target.activeDirectory)).sharing?.previews,selection,target=>this.sharedState(target));
      const match=related.find(item=>'key' in selection?item.target.key===selection.key:
        new URL(selection.url).origin===item.target.upstream.origin);
      if(!match)throw new RemoteAccessError('forbidden','预览不属于此便笺当前关联任务');
      resolved=await managedPreviewTarget(previews,match.targetNoteId,selection);
      if(resolved.executionId!==match.target.executionId||resolved.key!==match.target.key)throw new RemoteAccessError('closed','关联预览已重新启动');
    }
    const latest=await this.target(noteId);
    if(latest.version!==original.version||latest.note.desktopId!==original.note.desktopId||latest.note.stateRef!==original.note.stateRef)
      throw new RemoteAccessError('forbidden','便笺归属或共享定义已变化');
    return resolved;
  }

  private async sharedState(note:NoteRecord) {
    if(typeof note.activeDirectory!=='string')return this.core.readRecord('states',note.stateRef);
    return readSharedRecordState(this.core,note,await this.publication(note.activeDirectory),false);
  }

  private async target(noteId:string) {
    const note=(await this.core.getNote(noteId))?.value;
    if(!note||note.archived||!note.codeVersion)throw new RemoteAccessError('not-found','找不到可共享的便笺');
    if(typeof note.activeDirectory!=='string'||!note.codeVersion)
      throw new RemoteAccessError('unavailable','便笺尚未激活共享视图');
    const definition=await this.publication(note.activeDirectory);
    if(!definition.sharing)throw new RemoteAccessError('forbidden','此便笺尚未声明访客数据范围');
    return {note:note as NoteRecord,definition,version:createHash('sha256')
      .update(JSON.stringify({code:note.codeVersion,sharing:definition.sharing})).digest('hex')};
  }
}
