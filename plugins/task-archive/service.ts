import {activeExecutableContract} from '../../src/note-capabilities';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import type { CoreStore } from '../../src/core/store';
import type { NoteRecord } from '../../src/core/types';
import type { RecordCollection } from '../../src/core/record-collection';

export interface ArchiveTarget { kind: 'todo' | 'desk' | 'preview' | 'feature'; noteId: string; id: string }
export interface ArchiveRequest { noteId: string; action: string; input: Record<string, any> }
export interface ArchivePlan { fingerprint: string; sources: Array<ArchiveTarget & { label: string }>; related: Array<ArchiveTarget & { label: string }>; warnings: string[] }
interface Entry extends ArchiveTarget { closed: boolean; label: string; todoStatus?: string; featureId?: string; featureScope?: string }
interface Pending { error?: string; targets: ArchiveTarget[]; sources: ArchiveTarget[]; retryAt?: number }
interface Host {
  core: Pick<CoreStore, 'getNote' | 'getNotification' | 'listNotes' | 'clearNotification' | 'subscribe'>;
  pendingRecords: RecordCollection;
  archiveDesk(noteId: string, id: string): Promise<unknown>;
  archivePreview(noteId: string, key: string): Promise<unknown>;
  readArchiveState(noteId: string): Promise<any>;
  completeTodo(noteId: string, id: string): Promise<unknown>;
  readFeatures(noteId: string): Promise<{
    scope: string;
    features: Array<{ id: string; title?: string; archived?: boolean }>;
    incomplete?: boolean;
  }>;
  archiveFeature(noteId: string, id: string): Promise<unknown>;
  resolveRecords(noteId:string, recordId:string): Promise<Array<{noteId:string;recordId:string}>>;
  onError(error: unknown): void;
}
const JOB = 'task-archive-pending:';
const targetKey = (item: ArchiveTarget) => JSON.stringify([item.kind, item.noteId, item.id]);
const archiveKey = (item: Entry) => item.kind === 'feature' ? JSON.stringify([item.kind, item.featureScope, item.id]) : targetKey(item);
const closedTodo = (item: any) => item.archived === true || item.status === 'done';
const ref = ({kind,noteId,id}: ArchiveTarget): ArchiveTarget => ({kind,noteId,id});
const safeWakeAt = (ts: number) => Math.max(0, Math.min(Math.trunc(ts), Number.MAX_SAFE_INTEGER - 1));
/** Archive intent is explicit. State changes alone never grant permission to close peers. */
export class TaskArchiveSync {
  private pendingKeys = new Set<string>();
  private applying = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();
  private activeSerial = 0;
  private unsubscribe?: () => void;
  private timer?: ReturnType<typeof setInterval>;
  private started = false;
  private stopped = false;
  private paused = false;
  private dirty = false;
  readonly quiescence: import('../../src/cloud-quiescence').CloudProducer = {
    pause: () => this.pause(),
    inspect: () => this.parkSnapshot(),
    resume: () => this.resume(),
  };
  constructor(private readonly host: Host) {}
  private serial(work: () => Promise<void>) {
    this.activeSerial++;
    const next = this.queue.then(work).finally(() => { this.activeSerial--; });
    this.queue = next.catch(error => this.host.onError(error));
    return next;
  }
  private armTimer() {
    if (!this.started || this.stopped || this.paused || this.timer) return;
    this.timer = setInterval(() => {
      if (!this.paused && !this.stopped) void this.serial(() => this.drain()).catch(() => undefined);
    }, 30_000);
    this.timer.unref?.();
  }
  pause(): void {
    this.paused = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
  async parkSnapshot(): Promise<{ idle: boolean; nextWakeAt: number | null }> {
    if (this.activeSerial > 0 || this.applying.size > 0) {
      return { idle: false, nextWakeAt: this.dirty ? safeWakeAt(Date.now()) : null };
    }
    if (this.pendingKeys.size === 0) {
      return { idle: true, nextWakeAt: null };
    }
    const now = Date.now();
    if (this.dirty) {
      return { idle: false, nextWakeAt: safeWakeAt(now) };
    }
    let nextWakeAt: number | null = null;
    for (const jobKey of [...this.pendingKeys]) {
      if (!jobKey.startsWith(JOB)) continue;
      const stored = await this.host.pendingRecords.read<Pending>(jobKey.slice(JOB.length));
      if (!stored) continue;
      let sourcesClosed = false;
      try {
        sourcesClosed = (await Promise.all(stored.value.sources.map(source => this.isClosed(source)))).every(Boolean);
      } catch {
        sourcesClosed = true;
      }
      if (!sourcesClosed) continue;
      const retryAt = stored.value.retryAt;
      if (retryAt !== undefined && retryAt > now && Number.isFinite(retryAt)) {
        const wake = safeWakeAt(retryAt);
        nextWakeAt = nextWakeAt === null ? wake : Math.min(nextWakeAt, wake);
        continue;
      }
      if (this.paused) this.dirty = true;
      return { idle: false, nextWakeAt: safeWakeAt(now) };
    }
    return { idle: true, nextWakeAt };
  }
  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    if (this.stopped) {
      this.dirty = false;
      return;
    }
    this.armTimer();
    if (this.dirty && this.pendingKeys.size > 0) {
      this.dirty = false;
      void this.serial(() => this.drain()).catch(() => undefined);
    } else {
      this.dirty = false;
    }
  }
  async start() {
    this.started = true;
    let cursor: string | undefined;
    do {
      const page = await this.host.pendingRecords.page({cursor});
      for (const row of page.rows) this.pendingKeys.add(JOB + row.key);
      cursor = page.nextCursor;
    } while (cursor);
    this.unsubscribe = this.host.core.subscribe(event => {
      if (this.pendingKeys.size && event.changes.some(c => c.table === 'notes' || c.table === 'note_db' || c.table === 'states')) {
        if (this.paused) { this.dirty = true; return; }
        void this.serial(() => this.drain()).catch(() => undefined);
      }
    });
    if (!this.paused) await this.serial(() => this.drain());
    else if (this.pendingKeys.size) this.dirty = true;
    this.armTimer();
  }
  async close() {
    this.stopped = true;
    this.dirty = false;
    this.unsubscribe?.();
    if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
    await this.queue;
  }

  private projected(note: {id:string}) { return this.host.readArchiveState(note.id); }

  private async entries(note: NoteRecord) {
    const entries: Entry[] = [];
    const actions = new Set(activeExecutableContract(note)?.actions.map(action => action.name) ?? []);
    const state = await this.projected(note);
    const add = (kind: Entry['kind'], id: string, label: string, closed: boolean, extra: Partial<Entry> = {}) => entries.push({kind, noteId: note.id, id, label: `${note.name} · ${label || id}`, closed, ...extra});
    if (actions.has('removeTodo') && actions.has('updateStatus')) for (const item of Array.isArray(state.items) ? state.items : []) {
      if (typeof item?.id !== 'string') continue;
      add('todo', item.id, item.title, closedTodo(item), {todoStatus: item.status, featureId: item.featureId});
    }
    if (actions.has('archiveTask')) for (const task of state.tasks ?? []) {
      add('desk',task.id,task.title,task.archived === true,{});
    }
    if (actions.has('archive') && actions.has('receive')) {
      for (const [items,closed] of [[state.candidates,false],[state.archivedCandidates,true]] as const) for (const item of Array.isArray(items) ? items : []) {
        if (typeof item?.key !== 'string') continue;
        add('preview',item.key,item.title,closed,{featureId:item.featureId});
      }
    }
    if (actions.has('setArchiveStatus')) {
      const snapshot = await this.host.readFeatures(note.id);
      for (const feature of snapshot.features) add('feature',feature.id,feature.title ?? feature.id,feature.archived === true,{featureId:feature.id,featureScope:snapshot.scope});
    }
    return entries;
  }

  async plan(request: ArchiveRequest): Promise<ArchivePlan | null> {
    const {noteId,action,input} = request;
    if (!['archiveTask','archive','forget','setArchiveStatus','removeTodo','clearCompleted','toggleTodo','updateStatus','moveTodo'].includes(action)) return null;
    // Status moves and restoration cannot close anything. Decide before any
    // note/state/task reads, including histories unrelated to this request.
    if ((action === 'updateStatus' || action === 'moveTodo') && input.status !== 'done'
      || action === 'setArchiveStatus' && input.archived !== true) return null;
    const notes = await this.host.core.listNotes({includeArchived: true});
    const sourceNote = notes.find(row => row.value.id === noteId);
    if (!sourceNote) return null;
    const local = await this.entries(sourceNote.value);
    const sources = local.filter(entry => {
      if (action === 'archiveTask') return entry.kind === 'desk' && entry.id === input.id;
      if (action === 'archive' || action === 'forget') return entry.kind === 'preview' && entry.id === input.key;
      if (action === 'setArchiveStatus') return input.archived === true && entry.kind === 'feature' && entry.id === input.id;
      if (entry.kind !== 'todo') return false;
      if (action === 'clearCompleted') return entry.todoStatus === 'done';
      if (action === 'removeTodo') return entry.id === input.id;
      if (action === 'toggleTodo') return !entry.closed && entry.id === input.id;
      return input.status === 'done' && entry.id === input.id;
    });
    if (!sources.length) return null;
    const resolved=(await Promise.all(sources.map(source=>this.host.resolveRecords(source.noteId,source.id)))).flat();
    const byNote = Map.groupBy(resolved, peer => peer.noteId);
    const linked = new Map<string, Entry>();
    // Keep catalog order for tracker mirrors. Only participants need an archive-state read.
    for (const {value: note} of notes) {
      const peers = byNote.get(note.id);
      if (!peers && note.id !== noteId) continue;
      const ids = new Set(peers?.map(peer => peer.recordId));
      for (const entry of note.id === noteId ? local : await this.entries(note)) {
        if (ids.has(entry.id) || sources.includes(entry)) linked.set(targetKey(entry), entry);
      }
    }
    // Different notes can display the same authoritative tracker record. Keep
    // every note's bindings above, but review/archive each provider record once.
    const archiveKeys = new Set(sources.map(archiveKey));
    const related: Entry[] = [];
    for (const entry of linked.values()) {
      const key = archiveKey(entry);
      if (entry.closed || archiveKeys.has(key)) continue;
      archiveKeys.add(key);
      related.push(entry);
    }
    const warnings = ![...linked.values()].some(entry=>entry.kind==='feature') && [...linked.values()].some(entry => entry.kind === 'preview' && !entry.featureId) ? ['部分预览尚未关联功能进展，无法同步归档对应功能。'] : [];
    const identity = (entry: Entry) => ({...ref(entry),featureScope:entry.featureScope});
    const fingerprint = createHash('sha256').update(JSON.stringify({request, sources:sources.map(entry=>({...identity(entry),closed:entry.closed})), related:related.map(identity).sort((a,b)=>targetKey(a).localeCompare(targetKey(b)))})).digest('hex');
    return {fingerprint,sources:sources.map(entry=>({...ref(entry),label:entry.label})),related:related.map(entry=>({...ref(entry),label:entry.label})),warnings};
  }

  /** Return true only when this confirmation creates the pending intent. */
  async confirm(request: ArchiveRequest, fingerprint: string, sync: boolean) {
    const plan = await this.plan(request);
    if (!plan || plan.fingerprint !== fingerprint) throw Error('归档关联已变化，请重新打开确认框');
    const jobKey = JOB + fingerprint;
    if (!sync || !plan.related.length || this.pendingKeys.has(jobKey)) return false;
    await this.host.pendingRecords.write<Pending>(fingerprint, {sources:plan.sources.map(ref),targets:plan.related.map(ref)});
    this.pendingKeys.add(jobKey);
    return true;
  }

  async execute(request: ArchiveRequest, fingerprint: string, sync: boolean, run: () => Promise<any>) {
    this.applying.add(JOB + fingerprint);
    let createdIntent = false;
    try {
      try { createdIntent = await this.confirm(request,fingerprint,sync); }
      catch (error) { try { this.host.onError(error); } catch {} }
      // The provider owns feature identity and side effects.
      const result = request.action === 'setArchiveStatus' && request.input.archived === true
        ? await this.host.archiveFeature(request.noteId,request.input.id)
        : await run();
      const declined = (request.action === 'archive' && result?.archived === false)
        || (request.action === 'forget' && result?.removed === false);
      if (createdIntent && declined) await this.cancel(fingerprint);
      return result;
    } catch (error) {
      if (createdIntent) {
        try { await this.cancel(fingerprint); } catch {}
      }
      throw error;
    } finally {
      this.applying.delete(JOB + fingerprint);
      if (this.paused) { if (this.pendingKeys.size) this.dirty = true; }
      else void this.serial(()=>this.drain()).catch(()=>undefined);
    }
  }

  async cancel(fingerprint: string) { await this.host.pendingRecords.delete(fingerprint); this.pendingKeys.delete(JOB + fingerprint); }

  private async isClosed(target: ArchiveTarget): Promise<boolean> {
    const note = await this.host.core.getNote(target.noteId);
    if (!note) return true;
    const actions = new Set(activeExecutableContract(note.value)?.actions.map(action => action.name) ?? []);
    const required = target.kind === 'desk' ? ['archiveTask'] : target.kind === 'preview' ? ['archive','receive']
      : target.kind === 'feature' ? ['setArchiveStatus'] : ['removeTodo','updateStatus'];
    if (required.some(name => !actions.has(name))) throw new Error(`Task archive publication is unavailable: ${target.noteId}`);
    if (target.kind === 'feature') {
      const snapshot = await this.host.readFeatures(target.noteId);
      const feature = snapshot.features.find(item => item.id === target.id);
      if (!feature && snapshot.incomplete) throw new Error(`Feature Tracker 台账读取不完整，无法确认归档状态：${target.noteId}/${target.id}`);
      return !feature || feature.archived === true;
    }
    const state = await this.projected(note.value);
    const collection = target.kind === 'desk' ? 'tasks' : target.kind === 'preview' ? 'candidates' : 'items';
    if (!Array.isArray(state?.[collection])) throw new Error(`Task archive collection ${collection} is unavailable: ${target.noteId}`);
    if (target.kind === 'desk') return !state.tasks.some((task:any)=>task.id===target.id && !task.archived);
    if (target.kind === 'preview') return !(state.candidates ?? []).some((item:any)=>item.key===target.id);
    const item = state.items?.find((item:any)=>item.id===target.id);
    return !item || closedTodo(item);
  }

  private async drain() {
    if (this.stopped) return;
    for (const jobKey of [...this.pendingKeys]) {
      const stored = await this.host.pendingRecords.read<Pending>(jobKey.slice(JOB.length));
      if (!stored) { this.pendingKeys.delete(jobKey); continue; }
      const job = {...stored, key:jobKey};
      if (!job.key.startsWith(JOB) || this.applying.has(job.key)) continue;
      const pending: ArchiveTarget[] = [];
      const failures: string[] = [];
      try {
        if (!(await Promise.all(job.value.sources.map(source=>this.isClosed(source)))).every(Boolean)) continue;
        for (const target of job.value.targets) {
          if (this.stopped) return;
          try { if (!await this.archive(target,Date.now()>=(job.value.retryAt??0))) pending.push(target); }
          catch (error) { pending.push(target); failures.push(String(error)); }
        }
      } catch (error) { failures.push(String(error)); pending.push(...job.value.targets); }
      if (pending.length) {
        const next = {...job.value,targets:pending,...(failures.length?{error:failures.join('\n')}:{}),retryAt:Date.now()>=(job.value.retryAt??0)?Date.now()+30_000:job.value.retryAt};
        if (!isDeepStrictEqual(next,job.value)) await this.host.pendingRecords.write(job.key.slice(JOB.length),next);
      } else { await this.host.pendingRecords.delete(job.key.slice(JOB.length)); this.pendingKeys.delete(job.key); }
      // Retry state stays in the durable job. Only an explicit user blocker belongs in notifications.
      if (!pending.length && await this.host.core.getNotification(job.key)) await this.host.core.clearNotification(job.key);
    }
  }
  private async archive(target: ArchiveTarget, canStart: boolean): Promise<boolean> {
    const core = this.host.core;
    if (await this.isClosed(target)) return true;
    if (target.kind === 'feature') {
      if (!canStart) return false;
      await this.host.archiveFeature(target.noteId,target.id);
      return this.isClosed(target);
    }
    const note = await core.getNote(target.noteId);
    if (!note) return true;
    if (!canStart) return false;
    if (target.kind === 'todo') {
      await this.host.completeTodo(target.noteId,target.id);
      return this.isClosed(target);
    }
    if (target.kind === 'desk') {
      const result = await this.host.archiveDesk(target.noteId, target.id) as { error?: string } | undefined;
      const closed = await this.isClosed(target);
      if (!closed) throw Error(result?.error ?? '执行台尚未确认归档');
      return true;
    }
    // A preview command is asynchronous. Keep the intent until cleanup actually succeeds.
    await this.host.archivePreview(target.noteId, target.id);
    return false;
  }
}
