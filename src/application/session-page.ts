import type { CoreStore } from '../core/store';
import type { RecordSnapshot, SessionRef } from '../core/types';
import {isListedSession} from '../session-list-visibility';

export const SESSION_PAGE_SIZE = 100;
export const SESSION_CURSOR_EXCEPTIONS = 20_000;
export const SESSION_CURSOR_BYTES = 4 * 1024 * 1024;
type Position = {key:string;value:number};
type Stamp = {epoch:string;sequence:number};
type Cursor = {v:2;scope:string;position:Position;stamp:Stamp;skip?:string[]};

/** Remember first-page exceptions so subsequent ordinary pages do not repeat them. */
export function excludeSessionCursor(cursor:string|undefined,ids:Iterable<string>):string|undefined {
  if(!cursor)return undefined;
  const parsed=JSON.parse(Buffer.from(cursor,'base64url').toString('utf8')) as Cursor;
  const skip=new Set([...(parsed.skip??[]),...ids]);
  if(skip.size>SESSION_CURSOR_EXCEPTIONS)throw new TypeError('Too many session exceptions to page safely');
  return Buffer.from(JSON.stringify({...parsed,...(skip.size?{skip:[...skip]}:{})})).toString('base64url');
}

/** Merge one bounded activity page for the desktop and each of its notes. */
export async function sessionPage(core: Pick<CoreStore, 'queryRecords' | 'dependencies' | 'sessionChanges' | 'getSession'>,
  desktopId?: string, noteIds: readonly string[] = [], cursor?: string, noteOnly=false) {
  const notes = [...new Set(noteIds)].sort();
  const scope = JSON.stringify([desktopId ?? null, notes, noteOnly]);
  let position: Position | undefined;
  let since:Stamp|undefined;
  const skip=new Set<string>();
  if (cursor) {
    if(cursor.length>SESSION_CURSOR_BYTES)throw new TypeError('Invalid session cursor');
    let parsed: Cursor;
    try { parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')); }
    catch { throw new TypeError('Invalid session cursor'); }
    if (parsed.v !== 2 || parsed.scope !== scope || typeof parsed.position?.key !== 'string'
      || typeof parsed.position.value !== 'number' || !Number.isFinite(parsed.position.value)
      || typeof parsed.stamp?.epoch!=='string' || !Number.isSafeInteger(parsed.stamp.sequence)
      || parsed.skip!==undefined && (!Array.isArray(parsed.skip)||parsed.skip.length>SESSION_CURSOR_EXCEPTIONS||parsed.skip.some(id=>typeof id!=='string'))) throw new TypeError('Session cursor does not match desktop');
    position = parsed.position;
    since=parsed.stamp;
    for(const id of parsed.skip??[])skip.add(id);
  }
  const start=await core.sessionChanges();
  const selectors = noteOnly ? notes.map(value=>({field:'noteId',value})) : desktopId ? [{field:'desktopId',value:desktopId}, ...notes.map(value=>({field:'noteId',value}))] : [undefined];
  // The derived visibility flag is not itself a source-record field. Keep a
  // collection dependency for the unscoped stream; scoped selectors already
  // track both old and new desktop/note ownership.
  if (!desktopId && !noteOnly) core.dependencies.collection('sessions');
  const pages = await Promise.all(selectors.map(selector => core.queryRecords<SessionRef>('sessions', {
    indexedOnly:true, limit:SESSION_PAGE_SIZE + 1,
    filters:[...(selector ? [selector] : []), {field:'__sessionListed',value:true},...(noteOnly?[{field:'hasMessages',value:true}]:[]),
      {field:'updatedAt',op:'gte',value:-8640000000000000}],
    orderBy:{field:'updatedAt',direction:'desc'}, ...(position ? {orderAfter:position} : {}),
  })));
  const unique = new Map<string,RecordSnapshot<SessionRef>>();
  for (const page of pages) for (const row of page.rows) unique.set(row.key,row);
  const ordered = [...unique.values()].sort((a,b) => b.value.updatedAt-a.value.updatedAt || (a.key < b.key ? 1 : a.key > b.key ? -1 : 0));
  const ordinary = ordered.slice(0,SESSION_PAGE_SIZE);
  const last = ordinary.at(-1);
  const hasMore = ordered.length > ordinary.length || pages.some(page=>!!page.nextCursor);
  const rows=ordinary.filter(row=>!skip.has(row.key));
  const changes=await core.sessionChanges(since ?? start);
  const removed:string[]=[];
  const older=(at:number,id:string,boundary:Position)=>at<boundary.value || at===boundary.value && id<boundary.key;
  const end=last ? {key:last.key,value:last.value.updatedAt} : undefined;
  for(const change of changes.changes){
    const {id,before}=change,row=await core.getSession(id),index=rows.findIndex(item=>item.key===id);
    const beforeInScope=noteOnly ? !!before?.noteId && notes.includes(before.noteId) && before.hasMessages : !desktopId || before?.desktopId===desktopId || !!before?.noteId && notes.includes(before.noteId);
    const seen=!!position && !!before?.listed && beforeInScope && !older(before.at,id,position);
    const inScope=row && (noteOnly ? !!row.value.noteId && notes.includes(row.value.noteId) && row.value.hasMessages===true : !desktopId || row.value.desktopId===desktopId || !!row.value.noteId && notes.includes(row.value.noteId));
    if(!row || !isListedSession(row.value) || !inScope) {
      if(index>=0)rows.splice(index,1);
      if(seen)removed.push(id);
      continue;
    }
    if(seen && position && older(row.value.updatedAt,id,position)){
      skip.add(id);if(index>=0)rows.splice(index,1);continue;
    }
    if(skip.has(id)){if(index>=0)rows.splice(index,1);continue;}
    if(index>=0)rows[index]=row;
    else if(!seen && (!hasMore || !end || !older(row.value.updatedAt,id,end)))rows.push(row);
  }
  rows.sort((a,b) => b.value.updatedAt-a.value.updatedAt || (a.key < b.key ? 1 : a.key > b.key ? -1 : 0));
  if(skip.size>SESSION_CURSOR_EXCEPTIONS)throw new TypeError('Session cursor expired; restart history');
  const stamp={epoch:changes.epoch,sequence:changes.sequence};
  const nextCursor = hasMore && last ? Buffer.from(JSON.stringify({v:2,scope,position:{key:last.key,value:last.value.updatedAt},stamp,...(skip.size?{skip:[...skip]}:{})} satisfies Cursor)).toString('base64url') : undefined;
  return {rows, ...(removed.length?{removed}:{}), ...(nextCursor ? {nextCursor} : {})};
}
