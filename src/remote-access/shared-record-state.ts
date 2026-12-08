import {NoteDocuments} from '../core/note-documents';
import {activeExecutableContract} from '../note-capabilities';
import { createHash } from 'node:crypto';
import type { CoreStore } from '../core/store';
import type { NoteRecord } from '../core/types';
import type { NotePublication } from '../note-publication';
import { projectSharedState } from './shared-state';
import { RemoteAccessError, type RemoteJson } from '../../sdk/remote-access/src';
import { encodeJsonWithin } from '../core/execution-budget';

/** Explicit read-only private-record projection, authorized by the published share definition. */
export interface SharedRecordProjection {
  prefix?: string;
  collection?: string;
  shape?: 'record'|'array';
  into: string;
  key: string;
  value: string;
  when?: {field:string;value:string|number|boolean|null};
}
type Core=Pick<CoreStore,'readRecord'> & Partial<Pick<CoreStore,'queryRecords'>>;
const object=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
const forbidden=new Set(['__proto__','constructor','prototype']);
const selector=(value:unknown):value is string=>typeof value==='string'&&value.length<=160&&value.split('.').every(part=>/^[A-Za-z0-9_-]+$/.test(part)&&!forbidden.has(part));
function at(value:unknown,path:string):unknown {for(const part of path.split('.')){if(!object(value)||!Object.hasOwn(value,part))return undefined;value=value[part];}return value;}
export function parseSharedRecordProjections(value:unknown):SharedRecordProjection[]|undefined {
  if(value===undefined)return undefined;
  if(!Array.isArray(value)||value.length>4)throw Error('共享记录投影需要最多 4 条声明');
  const targets=new Set<string>();
  return value.map(item=>{
    if(!object(item)||Object.keys(item).some(key=>!['prefix','collection','shape','into','key','value','when'].includes(key))
      ||!(typeof item.collection==='string'&&/^[A-Za-z][A-Za-z0-9_-]*$/.test(item.collection)&&item.prefix===undefined||typeof item.prefix==='string'&&item.prefix.length>0&&item.prefix.length<=512&&!item.prefix.includes('\0')&&!item.prefix.startsWith('__worka:')&&!'__worka:'.startsWith(item.prefix)&&item.collection===undefined)
      ||item.shape!==undefined&&!['record','array'].includes(String(item.shape))
      ||!selector(item.into)||item.into.includes('.')||targets.has(item.into)||!selector(item.key)||!selector(item.value)
      ||item.when!==undefined&&(!object(item.when)||Object.keys(item.when).some(key=>!['field','value'].includes(key))||!selector(item.when.field)
        ||!(item.when.value===null||(['string','boolean'].includes(typeof item.when.value)||typeof item.when.value==='number'&&Number.isFinite(item.when.value)))))throw Error('共享记录投影无效');
    targets.add(item.into);return structuredClone(item) as unknown as SharedRecordProjection;
  });
}
/** Builds only the requested share response; no authoritative state is copied or rewritten. */
export async function readSharedRecordState(core:Core,note:NoteRecord,definition:NotePublication,project=true) {
  if(definition.sharing?.document||definition.sharing?.records?.some(row=>row.collection))return readNativeSharedRecordState(core as CoreStore,note,definition,project);
  const state=await core.readRecord('states',note.stateRef);
  const sharing=definition.sharing;
  if(!sharing?.records?.length)return state;
  const root=object(state?.value)?state.value:{};
  const digest=createHash('sha256').update(state?.revision??'missing');
  const value:Record<string,unknown>=project?projectSharedState(root as any,sharing.state,sharing.statePaths) as Record<string,unknown>:{...root};
  let used=Buffer.byteLength(JSON.stringify(value),'utf8');
  for(const declaration of sharing.records) {
    if(declaration.when && at(root,declaration.when.field)!==declaration.when.value)continue;
    if(!core.queryRecords)throw new RemoteAccessError('unavailable','共享记录读取尚未接入');
    const entries:Record<string,unknown>=Object.create(null);value[declaration.into]=entries;
    let cursor:string|undefined;
    do {
      const page=await core.queryRecords<{owner:string;value:unknown}>('note_db',{prefix:`${note.id}/${declaration.prefix}`,filters:[{field:'owner',value:note.id}],indexedOnly:true,excludePrefixes:[`${note.id}/__worka:`],limit:100,maxBytes:1024*1024,cursor});
      for(const row of page.rows) {
        const key=at(row.value.value,declaration.key), item=at(row.value.value,declaration.value);
        if(typeof key!=='string'||!key||key.length>512||forbidden.has(key)||item===undefined||Object.hasOwn(entries,key))throw new RemoteAccessError('unavailable','共享记录身份无效');
        const projected=project?projectSharedState({[declaration.into]:{[key]:item}} as any,sharing.state,sharing.statePaths):{[declaration.into]:{[key]:item}};
        const target=object(projected)?projected[declaration.into]:undefined;
        const selected=object(target)?target[key]:undefined;
        if(selected!==undefined){used+=Buffer.byteLength(JSON.stringify({[key]:selected}),'utf8');if(used>4*1024*1024)throw new RemoteAccessError('unavailable','共享摘要超过 4 MiB，请缩小共享数据范围');entries[key]=selected;}
        digest.update(JSON.stringify([row.key,row.revision]));
      }
      if(page.nextCursor===cursor && cursor)throw new RemoteAccessError('unavailable','共享记录分页未前进');
      cursor=page.nextCursor;
    }while(cursor);
  }
  if(encodeJsonWithin(value,4*1024*1024,'shared-record-state').tooLarge)throw new RemoteAccessError('unavailable','共享摘要超过 4 MiB，请缩小共享数据范围');
  return {value,revision:digest.digest('hex')};
}

export interface SharedDocumentProjection {collection:string;id:string}
export function parseSharedDocumentProjection(value:unknown):SharedDocumentProjection|undefined {
  if(value===undefined)return undefined;
  if(!object(value)||Object.keys(value).some(key=>!['collection','id'].includes(key))||typeof value.collection!=='string'||!/^[A-Za-z][A-Za-z0-9_-]*$/.test(value.collection)||typeof value.id!=='string'||!value.id||value.id.length>512||value.id.includes('\0'))throw Error('共享文档声明无效');
  return {collection:value.collection,id:value.id};
}

/** Share responses use bounded selected rows from one validated native read session. */
async function readNativeSharedRecordState(core:CoreStore,note:NoteRecord,definition:NotePublication,project:boolean) {
  const contract=activeExecutableContract(note),sharing=definition.sharing!;
  if(!contract||!note.codeVersion)throw new RemoteAccessError('unavailable','共享集合尚未发布');
  if(sharing.state==='all'||sharing.records?.some(row=>!row.collection||row.when||sharing.state.includes(row.into)||!sharing.statePaths?.some(path=>path.startsWith(row.into+'.'))))throw new RemoteAccessError('unavailable','共享集合需要原有的明确字段白名单');
  const session=await new NoteDocuments(core).begin({noteId:note.id,codeVersion:note.codeVersion,dataVersion:contract.update!.dataVersion,mode:'query',collections:contract.model?.collections??{}});
  try {
    const owner=await session.readRecord<NoteRecord>('notes',note.id);
    if(!owner||owner.value.codeVersion!==note.codeVersion||owner.value.activeDirectory!==note.activeDirectory||owner.value.archived||!owner.value.codeVersion)throw new RemoteAccessError('unavailable','共享发布已变化');
    const value:Record<string,unknown>={},digest=createHash('sha256');
    if(sharing.document){
      const properties=contract.model?.collections?.[sharing.document.collection]?.schema.properties;
      const select=[...new Set([...sharing.state,...(sharing.statePaths??[]).map(path=>path.split('.')[0]!)])].filter(field=>object(properties)&&Object.hasOwn(properties,field));
      const page=await session.page(sharing.document.collection,{where:{id:sharing.document.id},select});
      Object.assign(value,projectSharedState((page.items[0]??{}) as RemoteJson,sharing.state,sharing.statePaths));
      digest.update(JSON.stringify([sharing.document,page.revision]));
    }
    let used=Buffer.byteLength(JSON.stringify(value));
    for(const declaration of sharing.records??[]) {
      const entries:Record<string,unknown>=Object.create(null),array:unknown[]=[];
      value[declaration.into]=declaration.shape==='array'?array:entries;
      const select=[...new Set([declaration.key,declaration.value].map(path=>path.split('.')[0]!).filter(field=>field!=='id'))];
      let cursor:string|undefined;
      do {
        const page=await session.page(declaration.collection!,{select,...(cursor?{cursor}:{})});digest.update(JSON.stringify([declaration.collection,page.revision]));
        for(const row of page.items) {
          const key=at(row,declaration.key),item=at(row,declaration.value);
          if(typeof key!=='string'||!key||key.length>512||forbidden.has(key)||item===undefined||Object.hasOwn(entries,key))throw new RemoteAccessError('unavailable','共享记录身份无效');
          // project=false is only the existing trusted reciprocal-preview check.
          // Visitor responses always pass the same published whitelist below.
          const projected=project?projectSharedState({[declaration.into]:{[key]:item}} as any,sharing.state,sharing.statePaths):{[declaration.into]:{[key]:item}};
          const target=object(projected)?projected[declaration.into]:undefined,selected=object(target)?target[key]:undefined;
          if(selected!==undefined){used+=Buffer.byteLength(JSON.stringify({[key]:selected}));if(used>4*1024*1024)throw new RemoteAccessError('unavailable','共享摘要超过 4 MiB，请缩小共享数据范围');entries[key]=selected;if(declaration.shape==='array')array.push(selected);}
        }
        cursor=page.next;
      }while(cursor);
    }
    if(encodeJsonWithin(value,4*1024*1024,'shared-record-state').tooLarge)throw new RemoteAccessError('unavailable','共享摘要超过 4 MiB，请缩小共享数据范围');
    await session.finishRead();
    // Visitors observe only the authorized projection. Collection generations
    // also change for private fields and must not expose their activity timing.
    // Internal reciprocal-preview checks still need the original source
    // revisions so an intervening private change invalidates their read.
    const revision=project
      ? createHash('sha256').update(JSON.stringify(projectSharedState(value as RemoteJson,sharing.state,sharing.statePaths))).digest('hex')
      : digest.update(JSON.stringify(value)).digest('hex');
    return {value,revision};
  }finally{session.discard();}
}
