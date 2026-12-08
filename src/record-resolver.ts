import {NoteDocuments} from './core/note-documents';
import type {CoreStore} from './core/store';
import type {NoteLinks} from './note-links';
import {activeExecutableContract} from './note-capabilities';
import type {RecordRoutingDeclaration} from '../sdk/runtime/src/record-routing';
import type {NoteRecord, JsonValue} from './core/types';
import {currentNotificationSession} from './notification-owner';

export interface RecordAddress {noteId:string;recordId:string}
export interface RecordPathStep {from:RecordAddress;to:RecordAddress;via:string}
export interface ResolvedRecord extends RecordAddress {label:string;path:RecordPathStep[]}
export interface RecordResolution {records:ResolvedRecord[];owners:Array<{sessionId:string;record:RecordAddress;path:RecordPathStep[]}>}
export interface RecordFollowUp extends RecordAddress {
  desktopId: string;
  label: string;
  sessionId?: string;
  ownerConnectionId: string;
  version: number;
  paused: boolean;
  next: {kind: 'ready' | 'waiting' | 'review' | 'decision' | 'done'; description: string; at?: number; decisionId?: string};
  deliverable?: string;
}
const key=(record:RecordAddress)=>JSON.stringify([record.noteId,record.recordId]);
export function recordPointer(value:unknown,path:string):unknown {
  return path.slice(1).split('/').reduce((current:any,part)=>current && typeof current==='object' ? current[part.replaceAll('~1','/').replaceAll('~0','~')] : undefined,value);
}
/** Shared cycle-safe traversal; discovery order also supplies the shortest evidence path. */
export async function walkRecordGraph<T>(sources:readonly T[],identity:(value:T)=>string,neighbors:(value:T)=>Promise<readonly T[]>):Promise<T[]> {
  const found=new Map(sources.map(value=>[identity(value),value]));
  for(const value of found.values())for(const peer of await neighbors(value))if(!found.has(identity(peer)))found.set(identity(peer),peer);
  return [...found.values()];
}
interface Node extends RecordAddress {label:string;sessions:Set<string>;links:Map<string,{target:RecordAddress;via:string}>;identities:Set<string>;aliases:Set<string>}
export class RecordResolver {
  private documents:NoteDocuments;
  constructor(private core:CoreStore,private noteLinks:Pick<NoteLinks,'list'>,
    private query:(noteId:string,name:string,input:JsonValue,version?:string|null)=>Promise<JsonValue>) {this.documents=new NoteDocuments(core);}
  private async rows(note:NoteRecord,source:RecordRoutingDeclaration,revision:string):Promise<unknown[]> {
    if(source.collection){
      const contract=activeExecutableContract(note)!;
      const session=await this.documents.begin({noteId:note.id,codeVersion:note.codeVersion!,dataVersion:contract.update!.dataVersion,
        mode:'query',invocationId:'record-resolver',collections:contract.model?.collections??{},checks:[{table:'notes',key:note.id,expectedRevision:revision}]});
      const pointers=[source.id,source.label,source.session,source.followUp,...(source.aliases??[]).map(alias=>typeof alias==='string'?alias:alias.items),...(source.links??[]).flatMap(link=>[link.noteId,link.recordId]),...(source.identities??[]).map(identity=>identity.value)].filter((value):value is string=>!!value&&value!=='$self');
      const properties=contract.model!.collections![source.collection]!.schema.properties as Record<string,unknown>;
      const select=[...new Set(pointers.map(pointer=>pointer.slice(1).split('/')[0]!.replaceAll('~1','/').replaceAll('~0','~')))].filter(field=>field!=='id'&&Object.hasOwn(properties,field));
      try {const rows:unknown[]=[];let cursor:string|undefined;do{const page=await session.page(source.collection,{cursor,select});rows.push(...page.items);cursor=page.next;}while(cursor);await session.finishRead();return rows;}
      finally{session.discard();}
    }
    const rows:unknown[]=[],seen=new Set<string>();let cursor:string|undefined;
    do {
      const page=await this.query(note.id,source.query!,{...source.input,...(cursor?{cursor}:{})},note.codeVersion);
      const items=recordPointer(page,source.items!);if(!Array.isArray(items))throw Error('Record routing query must return an array');rows.push(...items);
      const next=source.next?recordPointer(page,source.next):undefined;
      if(next!==undefined && (typeof next!=='string'||!next||seen.has(next)))throw Error('Invalid record routing cursor');
      cursor=next as string|undefined;if(cursor)seen.add(cursor);
    }while(cursor);
    return rows;
  }
  /** Read the owning note's declared facts; the host never stores a second task ledger. */
  async followUps(noteId: string): Promise<RecordFollowUp[]> {
    const saved = await this.core.getNote(noteId);
    if (!saved || saved.value.archived || !saved.value.desktopId) return [];
    const note = saved.value;
    const declarations = activeExecutableContract(note)?.records?.filter(source => source.followUp) ?? [];
    const result: RecordFollowUp[] = [];
    for (const source of declarations) for (const row of await this.rows(note, source, saved.revision)) {
      const recordId = recordPointer(row, source.id);
      const value = recordPointer(row, source.followUp!) as Record<string, unknown> | undefined;
      if (!value || typeof value !== 'object') continue;
      const next = value.next as Record<string, unknown> | undefined;
      if (typeof recordId !== 'string' || !recordId || typeof value.ownerConnectionId !== 'string' || !value.ownerConnectionId
        || !Number.isSafeInteger(value.version) || Number(value.version) < 1 || typeof value.paused !== 'boolean'
        || !next || typeof next.kind !== 'string' || !['ready','waiting','review','decision','done'].includes(next.kind)
        || typeof next.description !== 'string') throw new Error('Invalid declared record follow-up facts');
      const label = source.label ? recordPointer(row, source.label) : recordId;
      const declaredSessionId = source.session ? recordPointer(row, source.session) : undefined;
      const sessionId = typeof declaredSessionId === 'string' && declaredSessionId
        ? (await currentNotificationSession(this.core,declaredSessionId))?.id : undefined;
      result.push({noteId, recordId, desktopId: note.desktopId!, label: typeof label === 'string' ? label : recordId,
        ...(typeof sessionId === 'string' && sessionId ? {sessionId} : {}),
        ownerConnectionId: value.ownerConnectionId, version: Number(value.version), paused: value.paused || note.followingPaused === true,
        next: {kind: next.kind as RecordFollowUp['next']['kind'], description: next.description,
          ...(typeof next.at === 'number' && Number.isFinite(next.at) ? {at:next.at} : {}),
          ...(typeof next.decisionId === 'string' ? {decisionId:next.decisionId} : {})},
        ...(typeof value.deliverable === 'string' ? {deliverable:value.deliverable} : {}),
      });
    }
    return result;
  }
  async followUp(record: RecordAddress): Promise<RecordFollowUp | undefined> {
    return (await this.followUps(record.noteId)).find(item => item.recordId === record.recordId);
  }
  /** Read current sender/receiver work together, without a second ownership index. */
  async sessionFollowUps(sessionIds: string | readonly string[]): Promise<RecordFollowUp[]> {
    const ids = new Set(typeof sessionIds === 'string' ? [sessionIds] : sessionIds), desktops = new Set<string>();
    for (const id of ids) {
      const session = (await this.core.getSession(id))?.value;
      const desktopId = session?.desktopId ?? (session?.noteId ? (await this.core.getNote(session.noteId))?.value.desktopId : undefined);
      if (desktopId) desktops.add(desktopId);
    }
    if (!desktops.size) return [];
    const result: RecordFollowUp[] = [];
    for (const {value:note} of await this.core.listNotes()) {
      if (!note.desktopId || !desktops.has(note.desktopId) || !note.codeVersion) continue;
      for (const item of await this.followUps(note.id)) if (item.sessionId && ids.has(item.sessionId)) result.push(item);
    }
    return result;
  }
  async resolve(record:RecordAddress):Promise<RecordResolution> {
    const sourceNote=await this.core.getNote(record.noteId);if(!sourceNote)throw Error('Record note not found');
    const nodes=new Map<string,Node>(), identities=new Map<string,Node[]>();
    const unavailable=new Map<string,unknown>();
    for(const {value:note,revision} of await this.core.listNotes({includeArchived:true})) {
      if(note.desktopId!==sourceNote.value.desktopId)continue;
      let contract;
      try {contract=activeExecutableContract(note);}
      catch(error){if(note.id===record.noteId)throw error;unavailable.set(note.id,error);continue;}
      if(!contract?.records?.length)continue;
      let rowsByDeclaration: Array<{ declaration: RecordRoutingDeclaration; rows: unknown[] }> = [];
      try {
        for(const declaration of contract.records) rowsByDeclaration.push({ declaration, rows: await this.rows(note,declaration,revision) });
      } catch(error) {
        if(note.id===record.noteId)throw error;
        unavailable.set(note.id,error);
        continue;
      }
      for(const { declaration, rows } of rowsByDeclaration)for(const row of rows) {
        const id=recordPointer(row,declaration.id);if(typeof id!=='string'||!id)continue;
        const address={noteId:note.id,recordId:id},idKey=key(address);
        const node=nodes.get(idKey)??{...address,label:id,sessions:new Set<string>(),links:new Map(),identities:new Set<string>(),aliases:new Set<string>()};nodes.set(idKey,node);
        const label=declaration.label?recordPointer(row,declaration.label):undefined;if(typeof label==='string'&&label)node.label=label;
        const session=declaration.session?recordPointer(row,declaration.session):undefined;if(typeof session==='string'&&session)node.sessions.add(session);
        for(const declarationAlias of declaration.aliases??[]){
          const items=typeof declarationAlias==='string'?[recordPointer(row,declarationAlias)]:recordPointer(row,declarationAlias.items);
          if(Array.isArray(items))for(const item of items){const alias=typeof declarationAlias==='string'?item:recordPointer(item,declarationAlias.id);if(typeof alias==='string'&&alias&&alias!==id)node.aliases.add(alias);}
        }
        for(const link of declaration.links??[]) {
          const noteId=link.noteId==='$self'?note.id:recordPointer(row,link.noteId), recordId=recordPointer(row,link.recordId);
          if(typeof noteId==='string'&&noteId&&typeof recordId==='string'&&recordId){const target={noteId,recordId};node.links.set(key(target),{target,via:`${link.noteId}:${link.recordId}`});}
        }
        for(const identity of declaration.identities??[]){const value=recordPointer(row,identity.value);if(typeof value==='string'&&value)node.identities.add(JSON.stringify([identity.namespace,value]));}
      }
    }
    const aliases=new Map<string,Node[]>();
    for(const node of nodes.values())for(const recordId of node.aliases){const id=key({noteId:node.noteId,recordId}),group=aliases.get(id)??[];group.push(node);aliases.set(id,group);}
    const lookup=(address:RecordAddress)=>{const direct=nodes.get(key(address));return direct?[direct]:aliases.get(key(address))??[];};
    // Both canonical addresses and declared aliases can carry live connection bindings.
    for(const node of nodes.values()) {
      for(const recordId of [node.recordId,...node.aliases])for(const link of await this.noteLinks.list(node.noteId,recordId))node.links.set(key(link.target),{target:link.target,via:'connection'});
      for(const identity of node.identities){const group=identities.get(identity)??[];group.push(node);identities.set(identity,group);}
      const links=[...node.links.values()];node.links.clear();
      for(const {target,via} of links){
        // Keep an unreadable explicit endpoint until traversal establishes
        // whether it participates in the requested graph.
        if(unavailable.has(target.noteId)){node.links.set(key(target),{target,via});continue;}
        for(const peer of lookup(target))node.links.set(key(peer),{target:peer,via:via+(peer.recordId!==target.recordId?`;alias:${target.recordId}`:'')});
      }
    }
    // Declarations are reciprocal relationships, just like connection bindings.
    for(const node of nodes.values())for(const {target,via} of node.links.values())nodes.get(key(target))?.links.set(key(node),{target:node,via});
    for(const [identity,group] of identities)for(const node of group)for(const peer of group)if(peer!==node)node.links.set(key(peer),{target:peer,via:`identity:${identity}`});
    const starts=lookup(record);if(!starts.length)return {records:[],owners:[]};
    const paths=new Map<string,RecordPathStep[]>(starts.map(node=>[key(node),key(node)===key(record)?[]:[{from:record,to:{noteId:node.noteId,recordId:node.recordId},via:'alias'}]]));
    const related=await walkRecordGraph(starts,key,async node=>{
      const peers:Node[]=[];
      for(const {target,via} of node.links.values()){
        if(unavailable.has(target.noteId))throw unavailable.get(target.noteId);
        const peer=nodes.get(key(target));if(!peer)continue;peers.push(peer);if(!paths.has(key(peer)))paths.set(key(peer),[...paths.get(key(node))!,{from:{noteId:node.noteId,recordId:node.recordId},to:{noteId:peer.noteId,recordId:peer.recordId},via}]);
      }
      return peers;
    });
    const owners=new Map<string,RecordResolution['owners'][number]>();
    for(const node of related)for(const sessionId of node.sessions)if(!owners.has(sessionId))owners.set(sessionId,{sessionId,record:{noteId:node.noteId,recordId:node.recordId},path:paths.get(key(node))!});
    return {records:related.map(node=>({noteId:node.noteId,recordId:node.recordId,label:node.label,path:paths.get(key(node))!})),owners:[...owners.values()]};
  }
}

/** Match only routes explicitly declared by a note; no template paths live in the host. */
export function focusedRecord(noteId:string,pathname:string,declarations:readonly RecordRoutingDeclaration[]):RecordAddress|undefined {
 const prefix='/notes/'+encodeURIComponent(noteId).replaceAll('~','%7E');
 const relative=pathname.startsWith(prefix+'/')?pathname.slice(prefix.length):pathname;
 for(const declaration of declarations){
  if(!declaration.route)continue;
  const parts=declaration.route.path.split('/'),actual=relative.split('/');
  if(parts.length!==actual.length||parts.some((part,index)=>!part.startsWith(':')&&part!==actual[index]))continue;
  const index=parts.indexOf(':'+declaration.route.param);
  try {const recordId=decodeURIComponent(actual[index]!);if(recordId)return {noteId,recordId};}catch{}
 }
 return undefined;
}
