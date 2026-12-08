import type {DispatchServices} from './dispatch/types';
import type {Caller} from './application/contracts';
import {focusedRecord,type RecordAddress,type RecordResolution} from './record-resolver';
import type {CoreStore} from './core/store';
import type {SessionRef} from './core/types';
import {readableExecutableContract} from './note-capabilities';
import {callerDesktop,requireSameDesktop} from './note-control';
import {isListedSession} from './session-list-visibility';
export interface FocusedRecordTarget {record:RecordAddress;label:string;pathname:string;sessions:import('./protocol').SessionSummary[]}
/** Keep agent lookup, turn context and annotation delivery on the same eligible owner set. */
export async function listedRecordOwners(core:CoreStore,result:RecordResolution,desktopId:string|undefined){
 const owners:Array<{session:SessionRef;owner:RecordResolution['owners'][number]}>=[];
 for(const owner of result.owners){
  const session=(await core.getSession(owner.sessionId))?.value;
  if(!session||!isListedSession(session))continue;
  if(await callerDesktop(core,{kind:'agent',sessionId:session.id})!==desktopId)continue;
  owners.push({session,owner});
 }
 return owners;
}
/** Record lookup is read-only and uses the same desktop boundary as session communication. */
export async function findRecordSessions(service:Pick<DispatchServices,'core'|'recordResolver'|'sessionView'>,record:RecordAddress,caller:Caller,limit?:number){
 const note=(await service.core.getNote(record.noteId))?.value;
 if(!note)throw Error('Record note not found');
 await requireSameDesktop(service.core,caller,note.desktopId);
 const result=await service.recordResolver.resolve(record),sessions=[];
 for(const {session,owner} of await listedRecordOwners(service.core,result,note.desktopId)){
  sessions.push({...service.sessionView(session),recordReference:{source:record,owner:owner.record,path:owner.path}});
 }
 return limit===undefined?sessions:sessions.slice(0,limit);
}
export async function resolveNoteRecordTarget(service:Pick<DispatchServices,'core'|'recordResolver'|'sessionView'>,noteId:string,pathname:string,caller:Caller={kind:'user'}):Promise<FocusedRecordTarget|null>{
 if(!noteId||!pathname)return null;
 const note=(await service.core.getNote(noteId))?.value;
 if(!note)return null;
 const record=focusedRecord(noteId,pathname,readableExecutableContract(note)?.records??[]);
 if(!record)return null;
 const resolution=await service.recordResolver.resolve(record);
 const sessions=await findRecordSessions(service,record,caller);
 const label=resolution.records.find(row=>row.noteId===noteId&&row.recordId===record.recordId)?.label??record.recordId;
 return {record,label,pathname,sessions};
}
