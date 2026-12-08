import {createHash} from 'node:crypto';
import type {CoreStore} from '../core/store';
import type {NoteRecord, SessionRef} from '../core/types';
import {isListedSession} from '../session-list-visibility';
import type {ConversationReferences} from '../application/conversation-references';
import type {ConversationReferenceInput,ConversationReferenceOwner} from '../conversation-reference-contract';
import {canonicalJson} from '../canonical-json';
import {SerialLanes} from '../execution/serial-lanes';
import {RemoteAccessError,type RemoteJson} from '../../sdk/remote-access/src';

type Intent={fingerprint:string;owner:ConversationReferenceOwner;reference:ConversationReferenceInput};
const hash=(value:unknown)=>createHash('sha256').update(canonicalJson(value)).digest('hex');
const object=(value:unknown):value is Record<string,RemoteJson>=>!!value&&typeof value==='object'&&!Array.isArray(value);
const only=(value:Record<string,RemoteJson>,keys:string[])=>Object.keys(value).every(key=>keys.includes(key));

export function isVisitorContextRecipient(session: SessionRef | undefined, desktopId: string | undefined): boolean {
  return !!desktopId && !!session && session.desktopId === desktopId && session.scope !== 'workspace' && isListedSession(session);
}

/** Visitor evidence is appended to a fixed draft inbox. No send capability exists here. */
export class VisitorContext {
  private readonly lanes=new SerialLanes<string>();
  constructor(private readonly core:Pick<CoreStore,'getSession'|'readRecord'|'updateRecord'>,
    private readonly references:Pick<ConversationReferences,'add'>){}
  async append(input:{shareId:string;sessionId:string;requestId:string;note:NoteRecord;noteVersion:string;value:RemoteJson;validate():Promise<void>}) {
    const value=structuredClone(input.value);
    if(!object(value)||!only(value,['body','capturedAt','quote','quoteMethod','quoteTruncated','stateRevision','viewport','rect'])
      ||typeof value.body!=='string'||!value.body.trim()||Buffer.byteLength(value.body)>32768
      ||typeof value.capturedAt!=='number'||!Number.isFinite(value.capturedAt)||value.capturedAt<0
      ||value.quote!==undefined&&(typeof value.quote!=='string'||Buffer.byteLength(value.quote)>16384)
      ||value.quoteMethod!==undefined&&!['selection','region-intersection'].includes(String(value.quoteMethod))
      ||value.quoteTruncated!==undefined&&typeof value.quoteTruncated!=='boolean'
      ||value.stateRevision!==undefined&&(typeof value.stateRevision!=='string'||value.stateRevision.length>200))
      throw new RemoteAccessError('invalid-input','批注正文或选区无效');
    const viewport=value.viewport,rect=value.rect;
    if((viewport===undefined)!==(rect===undefined))throw new RemoteAccessError('invalid-input','选区缺少视口或坐标');
    if(viewport!==undefined&&(!object(viewport)||!only(viewport,['width','height'])||![viewport.width,viewport.height].every(n=>typeof n==='number'&&Number.isFinite(n)&&n>0&&n<=20000)
      ||!object(rect)||!only(rect,['x','y','width','height'])||![rect.x,rect.y,rect.width,rect.height].every(n=>typeof n==='number'&&Number.isFinite(n)&&n>=0)
      ||Number(rect.x)+Number(rect.width)>Number(viewport.width)||Number(rect.y)+Number(rect.height)>Number(viewport.height)))
      throw new RemoteAccessError('invalid-input','选区超出共享视口');
    const owner={desktopId:input.note.desktopId!,sessionId:input.sessionId};
    const referenceId=`remote:${hash([input.shareId,input.requestId])}`;
    const key=`remote-context:${hash(input.shareId)}`;
    const fingerprint=hash({value,owner,noteId:input.note.id,noteVersion:input.noteVersion});
    const validate=async()=>{
      await input.validate();
      const session=(await this.core.getSession(owner.sessionId))?.value;
      if(!isVisitorContextRecipient(session,owner.desktopId))
        throw new RemoteAccessError('forbidden','主人指定的接收会话已不可用');
      await input.validate();
    };
    return this.lanes.run(key,async()=>{
      await validate();
      const existing=(await this.core.readRecord<Record<string,Intent>>('remote_access',key))?.value[referenceId];
      if(existing&&existing.fingerprint!==fingerprint)throw new RemoteAccessError('conflict','此批注请求已绑定其他内容或接收会话');
      const selectedRect=rect as {x:number;y:number;width:number;height:number}|undefined;
      const reference:ConversationReferenceInput=existing?.reference??{
        referenceId,body:value.body as string,source:{id:`remote-share:${input.shareId}`,label:'共享访客批注'},
        context:{schemaVersion:1,capturedAt:value.capturedAt as number,desktopId:owner.desktopId,
          selection:{kind:selectedRect?'rect':'point',screenRect:selectedRect??{x:0,y:0,width:0,height:0}},
          surfaces:[{surfaceId:`shared-note:${input.note.id}`,kind:'note',noteId:input.note.id,mode:'expanded',
            viewVersion:input.noteVersion,...(typeof value.stateRevision==='string'?{stateRevision:value.stateRevision}:{}),
            viewport:viewport as {width:number;height:number}??{width:0,height:0},
            ...(selectedRect?{localRect:selectedRect}:{}),
            ...(typeof value.quote==='string'?{text:{exact:value.quote,method:value.quoteMethod==='region-intersection'?'region-intersection' as const:'selection' as const,truncated:value.quoteTruncated===true}}:{}),
            capture:'partial',missing:['访客提供的选区证据，未由主人端验证','未附截图']}],
          relatedSessionIds:[],relatedRunIds:[],capture:'partial',missing:['未附截图']}};
      if(!existing)await this.core.updateRecord<Record<string,Intent>>('remote_access',key,ledger=>{
        if(Object.keys(ledger??{}).length>=4096)throw new RemoteAccessError('capacity','此共享批注记录已达上限，请主人创建新的共享');
        return {...ledger,[referenceId]:{fingerprint,owner,reference}};
      });
      await input.validate();
      const result=await this.references.add(owner,reference,validate);
      // Never return the owner's session, inbox contents or other reference details.
      return {accepted:true,status:result.status} as const;
    });
  }
}
