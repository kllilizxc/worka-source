import { randomUUID } from 'node:crypto';
import type { CoreStore } from './core/store';
import { RevisionConflictError } from './core/store-errors';
import { parseLocalDateTime } from './core/timezone';
import { HomeAttentionLog, validAttentionEvent, type AttentionPointer } from './home-attention-log';
import { SerialLanes } from './execution/serial-lanes';

export const HOME_TODO_PREFIX = 'home:todos:';
export const homeTodoKey = (desktopId: string) => `${HOME_TODO_PREFIX}${desktopId}`;
export const HOME_TODO_LIMIT = 64;
export type HomeTodoAbout = AttentionPointer | {sessionId:string};
export type HomeTodoItem = {id:string;text:string;status:'pending'|'in_progress'|'completed';at?:number;firedAt?:number;about?:HomeTodoAbout};
export type HomeTodoInput = Omit<HomeTodoItem,'id'|'firedAt'> & {id?:string};
export type HomeTodoSnapshot = {revision:string;items:HomeTodoItem[]};
type TodoStore = Pick<CoreStore,'readRecord'|'writeRecord'|'subscribe'|'scanRecords'>;
type TodoRecord = {items:HomeTodoItem[]};

export function parseHomeTodoTime(value: unknown, timeZone = 'UTC'): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : undefined;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  const localMatch = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2}))?$/.exec(trimmed);
  if (localMatch) {
    const seconds = localMatch[3] === undefined ? 0 : Number(localMatch[3]);
    if (seconds > 59) return undefined;
    const base = parseLocalDateTime(`${localMatch[1]}T${localMatch[2]}`, timeZone);
    return base === undefined ? undefined : base + seconds * 1_000;
  }
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) {
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

export function normalizeHomeTodoInputs(value: unknown, options: { timeZone?: string } = {}): HomeTodoInput[] | undefined {
  if (!Array.isArray(value) || value.length > HOME_TODO_LIMIT) return undefined;
  const ids = new Set<string>();
  const normalized: HomeTodoInput[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined;
    const row = item as Record<string, unknown>;
    if (row.id !== undefined && (typeof row.id !== 'string' || !row.id || row.id.length > 128)) return undefined;
    if (typeof row.id === 'string') { if (ids.has(row.id)) return undefined; ids.add(row.id); }
    if (typeof row.text !== 'string' || !row.text.trim()) return undefined;
    if (row.status !== 'pending' && row.status !== 'in_progress' && row.status !== 'completed') return undefined;
    if (row.about !== undefined && !validTodoAbout(row.about)) return undefined;
    let at: number | undefined;
    if (row.at !== undefined) {
      at = parseHomeTodoTime(row.at, options.timeZone);
      if (at === undefined) return undefined;
    }
    normalized.push({
      ...(typeof row.id === 'string' ? { id: row.id } : {}),
      text: row.text.replace(/\s+/gu, ' ').trim().slice(0, 240),
      status: row.status,
      ...(at !== undefined ? { at } : {}),
      ...(row.about ? { about: row.about as HomeTodoAbout } : {}),
    });
  }
  return normalized;
}

function validTodoAbout(value:unknown): value is HomeTodoAbout {
  if (validAttentionEvent({object:value,line:'reference',at:0})) return true;
  if (!value || typeof value!=='object' || Array.isArray(value)) return false;
  const keys=Object.keys(value), sessionId=(value as {sessionId?:unknown}).sessionId;
  return keys.length===1 && keys[0]==='sessionId' && typeof sessionId==='string' && !!sessionId;
}

export class HomeTodos {
  constructor(private readonly core: Pick<TodoStore,'readRecord'|'writeRecord'|'scanRecords'>) {}
  async list(desktopId: string): Promise<HomeTodoSnapshot> {
    const row=await this.core.readRecord<TodoRecord>('records',homeTodoKey(desktopId));
    return {revision:row?.revision ?? '',items:row?.value.items ?? []};
  }
  async all(): Promise<Array<{desktopId:string;revision:string;items:HomeTodoItem[]}>> {
    const rows:Array<{desktopId:string;revision:string;items:HomeTodoItem[]}>=[];
    for await(const row of this.core.scanRecords<TodoRecord>('records',{prefix:HOME_TODO_PREFIX}))
      rows.push({desktopId:row.key.slice(HOME_TODO_PREFIX.length),revision:row.revision,items:row.value.items ?? []});
    return rows;
  }
  async replace(baseRevision:string, input:readonly HomeTodoInput[], desktopId: string): Promise<HomeTodoSnapshot> {
    const normalized = normalizeHomeTodoInputs(input);
    if (!normalized) throw Error('Invalid Home todo list');
    const key = homeTodoKey(desktopId);
    const prior = baseRevision ? (await this.core.readRecord<TodoRecord>('records',key))?.value.items ?? [] : [];
    const byId = new Map(prior.map(item=>[item.id,item]));
    const items=normalized.map(item=>{
      const id=item.id ?? randomUUID();
      const prev=byId.get(id);
      const firedAt=item.at!==undefined && prev?.at===item.at ? prev.firedAt : undefined;
      return {id,text:item.text,status:item.status,...(item.at===undefined?{}:{at:item.at}),...(firedAt===undefined?{}:{firedAt}),...(item.about?{about:item.about}:{})};
    });
    const row=await this.core.writeRecord('records',key,{items},{expectedRevision:baseRevision || null});
    return {revision:row.revision,items:row.value.items};
  }
}

const safeWakeAt = (ts: number): number => Math.max(0, Math.min(Math.trunc(ts), Number.MAX_SAFE_INTEGER - 1));

/** Fires a single durable attention event when a todo's `at` arrives, without
 * starting an inference or creating a schedule row. */
export class HomeTodoTimers {
  private readonly todos: HomeTodos;
  private readonly log: HomeAttentionLog;
  private readonly lanes = new SerialLanes();
  private timer?: ReturnType<typeof setTimeout>;
  private scheduledAt?: number;
  private unsubscribe?:()=>void;
  private running=false;
  private paused=false;
  private closed=false;
  constructor(private readonly core: TodoStore & Pick<CoreStore,'updateRecord'|'deleteRecord'|'scanRecords'|'queryRecords'|'commitRecords'>,
    private readonly now:()=>number=Date.now,private readonly onError:(error:unknown)=>void=()=>{}) {
    this.todos=new HomeTodos(core);this.log=new HomeAttentionLog(core);
  }
  async start():Promise<void> {
    if(this.closed)throw Error('Home todo timer has closed');
    if(this.unsubscribe)return;
    this.running=!this.paused;
    this.unsubscribe=this.core.subscribe('records',event=>{
      if(event.changes.some(change=>change.key.startsWith(HOME_TODO_PREFIX)))void this.refresh();
    });
    if(!this.paused)await this.refresh();
  }
  pause():void {
    this.paused=true;
    this.running=false;
    if(this.timer)clearTimeout(this.timer);
    this.timer=undefined;
    this.scheduledAt=undefined;
  }
  async parkSnapshot():Promise<{idle:boolean;nextWakeAt:number|null}> {
    if(this.lanes.has('timers'))return {idle:false,nextWakeAt:null};
    const now=this.now();
    let minFutureAt:number|undefined;
    for(const desktop of await this.todos.all()) {
      for(const item of desktop.items) {
        if(item.status==='completed'||item.at===undefined||item.firedAt!==undefined)continue;
        if(item.at<=now)return {idle:false,nextWakeAt:safeWakeAt(now)};
        if(minFutureAt===undefined||item.at<minFutureAt)minFutureAt=item.at;
      }
    }
    if(this.lanes.has('timers'))return {idle:false,nextWakeAt:null};
    return {idle:true,nextWakeAt:minFutureAt!==undefined?safeWakeAt(minFutureAt):null};
  }
  resume():void {
    if(!this.paused)return;
    this.paused=false;
    if(this.closed)return;
    this.running=true;
    void this.refresh();
  }
  async close():Promise<void> {
    this.closed=true;
    this.running=false;this.unsubscribe?.();this.unsubscribe=undefined;
    if(this.timer)clearTimeout(this.timer);this.timer=undefined;this.scheduledAt=undefined;
    await this.lanes.drain();
  }
  /** Also used on startup, so overdue timers survive process restarts. */
  async tick():Promise<void> {
    if(this.closed||this.paused)return;
    await this.lanes.run('timers',()=>this.closed||this.paused ? Promise.resolve() : this.fireDue());
  }
  private async fireDue():Promise<void> {
    const desktops=new Set<string>();
    for await(const row of this.core.scanRecords<TodoRecord>('records',{prefix:HOME_TODO_PREFIX}))
      desktops.add(row.key.slice(HOME_TODO_PREFIX.length));
    for(const desktopId of desktops) {
      const initial=await this.todos.list(desktopId);
      for(const item of initial.items) {
        if(item.status==='completed'||item.at===undefined||item.firedAt!==undefined||item.at>this.now())continue;
        const current=await this.todos.list(desktopId);
        const row=current.items.find(r=>r.id===item.id);
        if(!row||row.status==='completed'||row.at!==item.at||row.firedAt!==undefined)continue;
        await this.log.append({object:{todoId:row.id,desktopId},line:row.text,at:row.at},`todo:${desktopId}:${row.id}:${row.at}`);
        try {
          await this.core.writeRecord('records',homeTodoKey(desktopId),{
            items:current.items.map(r=>r.id===row.id?{...r,firedAt:this.now()}:r),
          },{expectedRevision:current.revision});
        } catch (error) { if (!(error instanceof RevisionConflictError)) throw error; }
      }
    }
  }
  private async refresh():Promise<void> {
    if (!this.running) return;
    try {
      await this.lanes.run('timers',async()=>{
        if (!this.running) return;
        await this.fireDue();
        if(!this.running)return;
        const next=(await this.todos.all()).flatMap(d=>d.items)
          .filter(item=>item.status!=='completed'&&item.at!==undefined&&item.firedAt===undefined)
          .map(item=>item.at!)
          .sort((a,b)=>a-b)[0];
        if(next!==undefined && next===this.scheduledAt && this.timer) return;
        if(this.timer)clearTimeout(this.timer);this.timer=undefined;this.scheduledAt=next;
        if(next===undefined)return;
        const delay=Math.max(0,Math.min(next-this.now(),2_147_000_000));
        this.timer=setTimeout(()=>{this.timer=undefined;this.scheduledAt=undefined;void this.refresh();},delay);
        this.timer.unref?.();
      });
    } catch(error) {
      try { this.onError(error); } catch {}
      if(this.running&&!this.timer){this.timer=setTimeout(()=>{this.timer=undefined;this.scheduledAt=undefined;void this.refresh();},1000);this.timer.unref?.();}
    }
  }
}
