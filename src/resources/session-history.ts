import {HttpError} from '../http/status-error';
import {notificationOwners,notificationSessionFields} from '../notification-owner';
import type {ResourceCapabilities} from './builtins';
import type {SessionSummary} from '../protocol';
import type {SessionRef} from '../core/types';
import {dependencyKey} from '../core/query-dependencies';
import {SESSION_CURSOR_BYTES,SESSION_CURSOR_EXCEPTIONS} from '../application/session-page';

const SIZE=100;
type Position={key:string;value:number};
type Stamp={epoch:string;sequence:number};
function position(cursor:string|undefined,query:string):{position:Position;stamp:Stamp;skip:string[];notes?:string}|undefined {
  if(!cursor)return undefined;
  if(cursor.length>SESSION_CURSOR_BYTES)throw new TypeError('Invalid session history cursor');
  try {
    const data=JSON.parse(Buffer.from(cursor,'base64url').toString('utf8'));
    if(data.v!==2||data.query!==query||typeof data.key!=='string'||!Number.isFinite(data.value)||typeof data.stamp?.epoch!=='string'||!Number.isSafeInteger(data.stamp.sequence)
      || data.skip!==undefined && (!Array.isArray(data.skip)||data.skip.length>SESSION_CURSOR_EXCEPTIONS||data.skip.some((id:unknown)=>typeof id!=='string')))throw Error();
    return {position:{key:data.key,value:data.value},stamp:data.stamp,skip:data.skip??[],notes:data.notes};
  } catch {throw new TypeError('Invalid session history cursor');}
}
const compare=(a:SessionSummary,b:SessionSummary)=>(Date.parse(b.updatedAt??'')||0)-(Date.parse(a.updatedAt??'')||0) || (a.id<b.id?1:a.id>b.id?-1:0);

/** Browser history only; agent session.list keeps its established scoped contract. */
export async function sessionHistory(app:ResourceCapabilities,input:Record<string,unknown>,access:string) {
  if(access!=='user')throw new HttpError(403,'Session history requires a user');
  const query=typeof input.query==='string'?input.query.trim().toLowerCase():'';
  if(query.length>512)throw new TypeError('Session search is too long');
  const cursor=typeof input.cursor==='string'?input.cursor:undefined, decoded=position(cursor,query), boundary=decoded?.position;
  const skip=new Set(decoded?.skip??[]);
  const start=await app.core.sessionChanges();
  const today=Number(input.today), yesterday=Number(input.yesterday), week=Number(input.week);
  if(![today,yesterday,week].every(Number.isFinite)||week>yesterday||yesterday>today)throw new TypeError('Invalid session count boundaries');
  const archived=app.native?.archivedSessionIds?.() ?? [];
  const waiting=[...new Set(app.native?.interactions?.().map(item=>item.sessionId) ?? [])];
  const running=app.native?.runningSessionIds?.() ?? [];
  app.core.dependencies.read(dependencyKey('source','native'));
  const noteIds=query?(await app.core.listNotes({includeArchived:true})).filter(row=>row.value.name.toLowerCase().includes(query)).map(row=>row.key).sort():[];
  const notes=JSON.stringify(noteIds);
  if(decoded && decoded.notes!==undefined && decoded.notes!==notes)throw new TypeError('Session cursor expired; restart history');
  const search=query?await app.core.searchSessionHistory(query,noteIds,archived,{today,yesterday,week},waiting,running,boundary,SIZE):undefined;
  const selection=search??await app.core.selectSessionHistory(archived,boundary,SIZE);
  const changes=await app.core.sessionChanges(decoded?.stamp??start);
  const keys=new Set(selection.ids.filter(id=>!skip.has(id)));
  const matches=(value:SessionRef)=>!query || !!value.noteId&&noteIds.includes(value.noteId)
    || [value.title,value.lastReplyPreview,...(value.previousTitles??[])].some(text=>typeof text==='string'&&text.toLowerCase().includes(query));
  const eligible=async(id:string)=>{
    if(!await app.core.sessionHistoryContains(id,archived))return false;
    if(!query)return true;
    const value=(await app.core.getSession(id))?.value;
    return !!value&&matches(value);
  };
  if(!boundary)for(const id of [...waiting,...running])if(!keys.has(id)&&await eligible(id)){keys.add(id);skip.add(id);}
  const removed:string[]=[];
  const older=(at:number,id:string,p:Position)=>at<p.value || at===p.value && id<p.key;
  for(const {id,before} of changes.changes){
    const beforeMatches=!query || !!before?.noteId&&noteIds.includes(before.noteId) || !!before?.searchText.some(text=>text.includes(query));
    const seen=!!boundary&&!!before?.recent&&beforeMatches&&!older(before.at,id,boundary);
    if(!await eligible(id)){keys.delete(id);if(seen)removed.push(id);continue;}
    const current=(await app.core.getSession(id))?.value;
    if(seen&&current&&boundary&&older(current.updatedAt,id,boundary)){skip.add(id);keys.delete(id);continue;}
    if(keys.has(id)||seen||skip.has(id))continue;
    if(current&&(!selection.hasMore||!selection.last||!older(current.updatedAt,id,selection.last)))keys.add(id);
  }
  const ids=[...keys],pages=[];
  for(let offset=0;offset<ids.length;offset+=1000)pages.push(await app.core.queryRecords<SessionRef>('sessions',{keys:ids.slice(offset,offset+1000),limit:1000,orderBy:{field:'updatedAt',direction:'desc'}}));
  const selected=pages.flatMap(page=>page.rows);
  await app.native?.ensureQuestionInteractions?.(selected.map(row=>row.key));
  const owner=notificationOwners(app.core,{sessions:new Map(selected.map(row=>[row.key,row]))});
  const rows=await Promise.all(selected.map(async row=>({...app.sessionView(row.value),...await notificationSessionFields(app.core,row.value,owner)})));
  rows.sort(compare);
  const total=search?.counts??await app.core.countSessionHistory({today,yesterday,week},archived,waiting,running);
  const stamp={epoch:changes.epoch,sequence:changes.sequence};
  if(skip.size>SESSION_CURSOR_EXCEPTIONS)throw new TypeError('Session cursor expired; restart history');
  const nextCursor=selection.hasMore&&selection.last?Buffer.from(JSON.stringify({v:2,query,...selection.last,stamp,notes,...(skip.size?{skip:[...skip]}:{})})).toString('base64url'):undefined;
  return {sessions:rows,counts:total,...(removed.length?{removed}:{}),...(nextCursor?{nextCursor}:{})};
}

/** Revalidate displaced first-page rows without reading the rest of history. */
export async function retainedSessionHistory(app:ResourceCapabilities,input:Record<string,unknown>,access:string) {
  if(access!=='user')throw new HttpError(403,'Session history requires a user');
  if(!Array.isArray(input.ids)||input.ids.length>1000||input.ids.some(id=>typeof id!=='string'))throw new TypeError('Invalid retained session IDs');
  const query=typeof input.query==='string'?input.query.trim().toLowerCase():'';
  if(query.length>512)throw new TypeError('Session search is too long');
  const notes=query?(await app.core.listNotes({includeArchived:true})).filter(row=>row.value.name.toLowerCase().includes(query)).map(row=>row.key):[];
  const archived=app.native?.archivedSessionIds?.()??[];
  app.core.dependencies.read(dependencyKey('source','native'));
  const rows=await Promise.all([...new Set(input.ids as string[])].map(async id=>{
    if(!await app.core.sessionHistoryContains(id,archived))return undefined;
    const row=await app.core.getSession(id);if(!row)return undefined;
    if(query && !(row.value.noteId&&notes.includes(row.value.noteId)) && ![row.value.title,row.value.lastReplyPreview,...(row.value.previousTitles??[])].some(text=>text?.toLowerCase().includes(query)))return undefined;
    return row;
  }));
  const selected=rows.filter((row):row is NonNullable<typeof row>=>!!row);
  await app.native?.ensureQuestionInteractions?.(selected.map(row=>row.key));
  const owner=notificationOwners(app.core,{sessions:new Map(selected.map(row=>[row.key,row]))});
  return {sessions:await Promise.all(selected.map(async row=>({...app.sessionView(row.value),...await notificationSessionFields(app.core,row.value,owner)})))};
}
