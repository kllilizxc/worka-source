import type { DbQueryOptions } from '../../sdk/runtime/src/types';
import { validateDbQuery, matchesDbFilter, dbField, compareDbValue } from './db-query';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { encodeJsonWithin } from '../core/execution-budget';
import { RecordBudgetError, recordPageBytes } from '../core/record-budget';
import type { JsonValue, RuntimeDbHost } from './types';

const secret = randomBytes(32);
const sign = (payload: string) => createHmac('sha256', secret).update(payload).digest();
type Position = { after?: string; sort?: unknown; base?: string; exhausted?: boolean };
function encode(owner: string, prefix: string, scope: string, position: Position): string {
  const payload = Buffer.from(JSON.stringify({ owner, prefix, scope, position })).toString('base64url');
  return `${payload}.${sign(payload).toString('base64url')}`;
}
function decode(cursor: string | undefined, owner: string, prefix: string, scope: string): Position {
  if (cursor === undefined) return {};
  if (typeof cursor !== 'string' || cursor.length > 65536) throw new Error('Invalid database cursor');
  const [payload, signature, extra] = cursor.split('.');
  if (!payload || !signature || extra) throw new Error('Invalid database cursor');
  const actual = Buffer.from(signature, 'base64url'), expected = sign(payload);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error('Invalid database cursor');
  const value = JSON.parse(Buffer.from(payload, 'base64url').toString());
  if (value.owner !== owner || value.prefix !== prefix || value.scope !== scope || !value.position
    || value.position.after !== undefined && typeof value.position.after !== 'string'
    || value.position.base !== undefined && typeof value.position.base !== 'string'
    || value.position.exhausted !== undefined && typeof value.position.exhausted !== 'boolean') throw new Error('Database cursor does not match query or owner');
  return value.position;
}
function limits(options: { limit?: number; maxBytes?: number }) {
  const limit = options.limit ?? 100;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error('Database page limit must be 1..1000');
  return { limit, maxBytes: recordPageBytes(options.maxBytes) };
}
type Page = { items: {key:string;value:JsonValue;revision?:string}[]; next?:string };
const compareKey=(a:string,b:string)=>a<b?-1:a>b?1:0;
const queryScope = (scope: string, options: DbQueryOptions) => createHash('sha256')
  .update(JSON.stringify([scope, options.filters ?? null, options.anyOf ?? null, options.orderBy ?? null])).digest('hex');
const matches = (value: unknown, options: DbQueryOptions) => (options.filters ?? []).every(filter => matchesDbFilter(value, filter)) && (options.anyOf === undefined || options.anyOf.some(group => group.every(filter => matchesDbFilter(value,filter))));
function compare(a: {key:string;value:unknown}, b: {key:string;value:unknown}, options: DbQueryOptions) {
  return (options.orderBy?.direction === 'desc' ? -1 : 1) * ((options.orderBy ? compareDbValue(dbField(a.value, options.orderBy.field), dbField(b.value, options.orderBy.field)) : 0) || compareKey(a.key, b.key));
}
function after(key: string, value: unknown, position: Position, options: DbQueryOptions) {
  return position.after === undefined || (options.orderBy?.direction === 'desc' ? -1 : 1) * ((options.orderBy ? compareDbValue(dbField(value, options.orderBy.field), position.sort) : 0) || compareKey(key, position.after)) > 0;
}

function fits(items: Page['items'], next: string | undefined, maxBytes: number): boolean {
  return !encodeJsonWithin({items,...(next ? {next} : {})},maxBytes,'record-page').tooLarge;
}
/** Merge a trial's overlay with bounded live pages without materializing the database. */
export async function dryRunDbPage(db: RuntimeDbHost, writes: ReadonlyMap<string,JsonValue|undefined>, prefix:string,
  options: Parameters<RuntimeDbHost['list']>[1], scope:string): Promise<Page> {
  validateDbQuery(prefix,options); scope=queryScope(scope,options);
  const owner=options.access.noteId,{limit,maxBytes}=limits(options);
  let position=decode(options.cursor,owner,prefix,scope);
  const overlay=[...writes].filter(([key,value])=>key.startsWith(prefix) && value!==undefined && matches(value,options))
    .sort(([a,av],[b,bv])=>compare({key:a,value:av},{key:b,value:bv},options));
  const items:Page['items']=[];
  let pending: Awaited<ReturnType<RuntimeDbHost['list']>>|undefined;
  // A page remains finite even when many base records have been deleted in the trial.
  let reads=0;
  while (items.length<limit) {
    if (!position.exhausted && !pending) {
      if (reads++>=1000) break;
      pending=await db.list(prefix,{...options,cursor:position.base,limit:1});
      if (!pending.items.length) {
        if (pending.next!==undefined && pending.next===position.base) throw new Error('Database cursor did not advance');
        position={...position,...(pending.next?{base:pending.next}:{exhausted:true})};pending=undefined;continue;
      }
    }
    const base=pending?.items[0];
    // Replacements are emitted only from the sorted overlay. The old matching
    // position is still consumed, including when its new value no longer matches.
    if (base && writes.has(base.key)) {
      position={...position,...(pending!.next?{base:pending!.next}:{exhausted:true})}; pending=undefined; continue;
    }
    const own=overlay.find(([key,value])=>after(key,value,position,options));
    if (!base && !own) return {items};
    const key=own && (!base || compare({key:own[0],value:own[1]},base,options)<0)?own[0]:base!.key;
    const consumesBase=base?.key===key;
    const value=writes.has(key)?writes.get(key):base?.value;
    const advanced:Position={...position,after:key,...(options.orderBy ? {sort:dbField(value,options.orderBy.field)} : {}),...(consumesBase?(pending!.next?{base:pending!.next}:{exhausted:true}):{})};
    const hasOwn=overlay.some(([candidate,value])=>after(candidate,value,advanced,options));
    const more=!advanced.exhausted || hasOwn;
    const cursor=more?encode(owner,prefix,scope,advanced):undefined;
    if (value!==undefined) {
      const item={key,value,...(options.includeRevision ? {revision:writes.has(key)?'dry':base?.revision} : {})};
      if (!fits([...items,item],cursor,maxBytes)) {
        if (!items.length) throw new RecordBudgetError('note_db',`${owner}/${key}`,maxBytes+1,maxBytes,true);
        break;
      }
      items.push(item);
    }
    position=advanced;if(consumesBase)pending=undefined;
    if (!more) return {items};
  }
  const next=encode(owner,prefix,scope,position);
  if (!fits(items,next,maxBytes)) throw new RecordBudgetError('note_db',owner,maxBytes+1,maxBytes,true);
  return {items,next};
}

/** Trial counts adjust metadata totals only for the overlay's changed keys. */
export async function dryRunDbStats(db: RuntimeDbHost, writes: ReadonlyMap<string,JsonValue|undefined>, prefix: string,
  options: DbQueryOptions & {access: Parameters<RuntimeDbHost['read']>[1]['access']}): Promise<{rows:number;bytes:number;distinct?:number}> {
  validateDbQuery(prefix,options);
  if (!db.stats) throw new Error('Database statistics are unavailable');
  const result={...await db.stats(prefix,options)};
  const changes = new Map<string, {value:unknown;before:number;after:number}>();
  const adjustDistinct = (value: JsonValue, delta: number) => {
    if (!options.distinct) return;
    const scalar=dbField(value,options.distinct); if(scalar==null) return;
    const key=JSON.stringify(scalar), entry=changes.get(key)??{value:scalar,before:0,after:0};
    if(delta<0) entry.before++; else entry.after++; changes.set(key,entry);
  };
  for (const [key,value] of writes) if (key.startsWith(prefix) && !key.startsWith('__worka:')) {
    const before=await db.read(key,{access:options.access});
    if (before && matches(before.value,options)) { result.rows--; result.bytes-=Buffer.byteLength(JSON.stringify(before.value),'utf8'); adjustDistinct(before.value,-1); }
    if (value!==undefined && matches(value,options)) { result.rows++; result.bytes+=Buffer.byteLength(JSON.stringify(value),'utf8'); adjustDistinct(value,1); }
  }
  if (options.distinct) for (const change of changes.values()) {
    const count=await db.stats(prefix,{...options,distinct:undefined,filters:[...(options.filters??[]),{field:options.distinct,value:change.value as string|number|boolean}]});
    result.distinct! += Number(count.rows-change.before+change.after>0)-Number(count.rows>0);
  }
  return result;
}
