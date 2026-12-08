import { notificationOwners } from './notification-owner';
import { readHomeSettings } from './home-settings';
import { HttpError } from './http/status-error';
import {createHash} from 'node:crypto';
import {hostname} from 'node:os';
import {AsyncResource} from 'node:async_hooks';
import type {Caller} from './application/contracts';
import type {CoreStore} from './core/store';
import type {PrerequisiteParent, SessionRef} from './core/types';
import type {ResourceDefinition} from './resources/types';
import {SerialLanes} from './execution/serial-lanes';
import {requireSameDesktop} from './note-control';

export interface SessionInputRequest {
  sessionId: string;
  requestId: string;
  kind: 'secret';
  title: string;
  description?: string;
  credentialRef?: string;
}
export interface SessionInputView {
  /** Host-selected Home destination for this exact input generation/source. */
  homeAttentionSessionId?: string;
  id: string;
  createdAt?: number;
  generation: number;
  sessionId: string;
  kind: 'secret';
  title: string;
  description?: string;
  status: 'pending' | 'completed' | 'cancelled';
  host: string;
  credentialRef?: string;
  /** The value was accepted; resending its non-secret receipt is still required. */
  continuationPending?: boolean;
}
interface InputRecord extends Omit<SessionInputView, 'sessionId' | 'continuationPending' | 'homeAttentionSessionId'> {
  sessionIds: string[];
  delivered: string[];
  /** Per generation/conversation source, captured from host execution metadata. */
  requestSources?: Record<string,PrerequisiteParent>;
}
export interface SessionInputCapabilities {
  /** The same ordered native lane used by inter-session prompt admission. */
  admit?<T>(sessionId: string, operation: () => Promise<T>): Promise<T>;
  core: Pick<CoreStore, 'getSession' | 'getNote' | 'getExecutionReceipt' | 'getExecutionMeta' | 'readRecord' | 'writeRecord' | 'updateRecord' | 'scanRecords'> & Partial<Pick<CoreStore, 'upsertNotification' | 'clearNotification'>>;
  credentials: {describe(ref: string): Promise<{configured: boolean}>; set(ref: string, value: string): Promise<void>};
  workspaceRoot: string;
  /** Continue the same ordinary conversation with a non-secret completion receipt. */
  resume(sessionId: string, content: string, requestId: string, parent?: PrerequisiteParent): Promise<unknown>;
}
const key = (id: string) => `session-input:${id}`;
const indexKey = (id: string) => `session-input-index:${id}`;
const openIndexKey = 'session-input-open-index';
type OpenIndex = {version: 2; ids: string[]};
const openIndexLoads = new WeakMap<object, Promise<void>>();
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const bounded = (value: string, label: string, max = 512) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /\0/.test(value)) throw new HttpError(400, `Invalid ${label}`);
  return value.trim();
};

/** Secure credential input anchored to existing sessions (keeps secrets out of LLM transcripts). */
export class SessionInputs {
  private readonly lanes = new SerialLanes();
  private readonly initialization = new AsyncResource('worka-input-index-initialization');
  constructor(private readonly host: SessionInputCapabilities) {
    // Bootstrap outside a resource's read-only dependency capture. Callers
    // still await the same promise and observe any failure.
    void this.ensureOpenIndex().catch(() => {});
  }

  /** Recover open secret inputs once and retire any legacy non-secret (`host-path`) records. */
  private ensureOpenIndex(): Promise<void> {
    let loading = openIndexLoads.get(this.host.core);
    if (loading) return loading;
    loading = this.initialization.runInAsyncScope(async () => {
      if ((await this.host.core.readRecord<{ version?: number }>('records', openIndexKey))?.value?.version === 2) return;
      const ids: string[] = [];
      for await (const row of this.host.core.scanRecords<InputRecord & { kind?: string }>('records', {prefix: 'session-input:'})) {
        if (row.value.kind !== 'secret') {
          if (row.value.status === 'pending') {
            await this.host.core.writeRecord('records', key(row.value.id), { ...row.value, status: 'cancelled', delivered: [...row.value.sessionIds] });
            await this.host.core.clearNotification?.(key(row.value.id), { occurrenceId: `${row.value.id}:${row.value.generation ?? 1}` }).catch(() => undefined);
          }
          continue;
        }
        if (row.value.status === 'pending' || row.value.sessionIds.some(id => !row.value.delivered.includes(id))) ids.push(row.value.id);
      }
      await this.host.core.updateRecord<OpenIndex>('records', openIndexKey, current => current?.version === 2
        ? {version: 2, ids: [...new Set([...current.ids, ...ids])]} : {version: 2, ids});
    });
    openIndexLoads.set(this.host.core, loading);
    void loading.catch(() => { if (openIndexLoads.get(this.host.core) === loading) openIndexLoads.delete(this.host.core); });
    return loading;
  }
  private async indexOpen(id: string, open: boolean): Promise<void> {
    await this.ensureOpenIndex();
    await this.host.core.updateRecord<OpenIndex>('records', openIndexKey, current => ({version:2,
      ids: open ? [...new Set([...(current?.ids ?? []), id])] : (current?.ids ?? []).filter(item => item !== id)}));
  }

  /** Candidate IDs come from open inputs, never from a scan of sessions. */
  async openSessionIds(): Promise<Set<string>> {
    return (await this.openCandidates()).candidates;
  }

  private async openCandidates(): Promise<{records: Map<string, InputRecord>; candidates: Set<string>}> {
    await this.ensureOpenIndex();
    const ids = (await this.host.core.readRecord<OpenIndex>('records', openIndexKey))?.value.ids ?? [];
    const rows = (await Promise.all(ids.map(id => this.host.core.readRecord<InputRecord>('records', key(id)))))
      .filter((row): row is NonNullable<typeof row> => Boolean(row && (row.value as { kind?: string }).kind === 'secret'));
    const records = new Map(rows.map(row => [row.value.id, row.value] as const));
    const candidates = new Set<string>();
    for (const row of rows) for (const id of row.value.sessionIds) {
      let current: string | undefined = id;
      const seen = new Set<string>();
      while (current && !seen.has(current) && seen.size < 128) {
        seen.add(current);
        candidates.add(current);
        current = (await this.host.core.getSession(current))?.value.continuedToSessionId;
      }
    }
    return {records, candidates};
  }

  /** Only open inputs select candidate sessions; ordinary list retains chain and ownership checks. */
  async homeAttention(sessionIds: ReadonlySet<string>): Promise<Map<string, SessionInputView[]>> {
    // Projection below performs reciprocal identity and pending-handoff validation.
    const {records, candidates: open} = await this.openCandidates();
    const candidates = [...open].filter(id => sessionIds.has(id));
    const result = new Map<string, SessionInputView[]>();
    const resolveOwner = notificationOwners(this.host.core, {settings: Promise.resolve({enabled: true, revision: ''})});
    for (let offset = 0; offset < candidates.length; offset += 8) {
      await Promise.all(candidates.slice(offset, offset + 8).map(async id => {
        const conversation = await this.session(id, {kind:'user'});
        const indexes = await Promise.all(conversation.ids.map(member => this.host.core.readRecord<string[]>('records', indexKey(member))));
        const ordered = [...new Set(indexes.flatMap(row => row?.value ?? []))].flatMap(item => records.has(item) ? [records.get(item)!] : []);
        result.set(id, await this.project(ordered, conversation, true, resolveOwner));
      }));
    }
    return result;
  }

  private async ordinarySession(id: string) {
    const row = await this.host.core.getSession(id);
    if (!row) throw new Error('找不到输入所属会话');
    if (row.value.continuationPending) throw new Error('会话正在接续，请等待交接完成后重试输入');
    return row.value;
  }
  /** Only reciprocal host-owned continuation links join identities; note IDs in tool input grant nothing. */
  private async conversation(id: string) {
    const initial = await this.ordinarySession(id);
    const rows = [initial], seen = new Set([id]);
    const linked = async (from: SessionRef, target: string, direction: 'before' | 'after') => {
      if (seen.has(target)) throw new Error('输入所属会话的接续关系异常');
      const next = await this.ordinarySession(target);
      if ((direction === 'before' ? next.continuedToSessionId : next.continuedFromSessionId) !== from.id
        || next.desktopId !== initial.desktopId || next.scope !== initial.scope)
        throw new Error('输入所属会话的接续身份不一致');
      seen.add(target); return next;
    };
    let first = initial;
    while (first.continuedFromSessionId) { first = await linked(first, first.continuedFromSessionId, 'before'); rows.unshift(first); }
    let current = initial;
    while (current.continuedToSessionId) { current = await linked(current, current.continuedToSessionId, 'after'); rows.push(current); }
    return {anchor: first.id, current, ids: rows.map(row => row.id)};
  }
  private async session(id: string, caller: Caller) {
    const conversation = await this.conversation(id);
    await requireSameDesktop(this.host.core, caller, conversation.current.desktopId);
    return conversation;
  }
  private async record(id: string, generation: number) {
    const value = (await this.host.core.readRecord<InputRecord>('records', key(id)))?.value;
    if (!value || (value as { kind?: string }).kind !== 'secret') throw new HttpError(404, '找不到输入请求');
    if ((value.generation ?? 1) !== generation) throw new HttpError(409, '输入请求已更新，请使用当前显示的输入');
    return value;
  }
  private view(record: InputRecord, sessionId: string, members: readonly string[] = [sessionId]): SessionInputView {
    const {sessionIds: _sessions, delivered: _delivered, requestSources: _sources, ...value} = record;
    return {...value, generation: record.generation ?? 1, sessionId, ...(record.status !== 'pending' && !members.some(id => record.delivered.includes(id)) ? {continuationPending: true} : {})};
  }
  async request(input: SessionInputRequest, caller: Caller): Promise<SessionInputView> {
    if (caller.dryRun || caller.replay) throw new HttpError(403, '当前调用不能创建用户输入请求');
    if (caller.kind === 'agent' && caller.sessionId !== input.sessionId) throw new HttpError(403, '只能为当前会话请求输入');
    const conversation = await this.session(input.sessionId, caller);
    const sourceId = caller.originRequestId ?? caller.requestId ?? conversation.current.lastRequestId;
    const source = sourceId ? (await this.host.core.getExecutionMeta(sourceId))?.value : undefined;
    if (sourceId && (!source?.sessionId || !conversation.ids.includes(source.sessionId))) throw new HttpError(403, '输入来源请求不属于当前普通会话');
    const parent = source?.sessionId ? {sessionId:source.sessionId,requestId:source.id} : undefined;
    bounded(input.requestId, 'request ID');
    const title = bounded(input.title, 'input title', 160);
    if (input.description && input.description.length > 2000) throw new HttpError(400, 'Input description is too long');
    if (input.kind !== 'secret') throw new HttpError(400, '仅凭据密钥使用 session.input.request；文件路径请先自行探测再用文字问答确认');
    const ref = bounded(input.credentialRef!, 'credential reference', 256);
    // A credential reference already names an actual account/service prerequisite. Never group by provider alone.
    const id = digest(['credential', ref]);
    const write = async () => {
      // Publish the candidate first: an interrupted write can leave a harmless
      // stale id, but can never hide a committed input.
      await this.indexOpen(id, true);
      let record = (await this.host.core.readRecord<InputRecord>('records', key(id)))?.value;
      if (!record || record.status === 'cancelled' || record.status !== 'pending' && !(await this.host.credentials.describe(ref)).configured) {
        const configured = (await this.host.credentials.describe(ref)).configured;
        record = {id, createdAt: Date.now(), kind: 'secret', title, ...(input.description ? {description: input.description} : {}),
          credentialRef: ref,
          status: configured ? 'completed' : 'pending', host: hostname(), sessionIds: [], delivered: [], generation: (record?.generation ?? 0) + 1};
      }
      if (!record.sessionIds.includes(conversation.anchor)) record = {...record, sessionIds: [...record.sessionIds, conversation.anchor],
        // This caller receives an already completed prerequisite directly in the tool result.
        ...(record.status !== 'pending' ? {delivered: [...record.delivered, conversation.anchor]} : {})};
      // Repeated requests for one pending generation retain its original task.
      if (parent && !Object.hasOwn(record.requestSources ?? {},conversation.anchor)) record = {...record,requestSources:{...record.requestSources,[conversation.anchor]:parent}};
      if (record.sessionIds.length > 128) throw new HttpError(429, 'Too many conversations waiting for this input');
      await this.host.core.writeRecord('records', key(id), record);
      await this.host.core.updateRecord<string[]>('records', indexKey(conversation.anchor), current => [...new Set([...(current ?? []), id])].slice(-128));
      if (record.status === 'pending') {
        await this.host.core.upsertNotification?.({
          key: key(id),
          occurrenceId: `${id}:${record.generation ?? 1}`,
          kind: 'action',
          title: record.title,
          summary: record.description ?? record.title,
          body: record.description ?? record.title,
          sourceSessionId: conversation.current.id,
          ...(parent ? { sourceExecutionId: parent.requestId } : {}),
          target: { type: 'conversation', id: conversation.current.id },
        });
      } else if (record.sessionIds.every(member => record!.delivered.includes(member))) {
        await this.indexOpen(id, false);
      }
      return this.view(record, conversation.current.id, conversation.ids);
    };
    // submit/cancel hold this input lane while their non-secret continuation
    // enters native admission. Use that same order here to avoid inversion.
    return this.lanes.run(id, () => this.host.admit ? this.host.admit(conversation.current.id, write) : write());
  }
  async list(sessionId: string, caller: Caller = {kind: 'user'}, homeEnabled?: boolean): Promise<SessionInputView[]> {
    await this.ensureOpenIndex();
    const conversation = await this.session(sessionId, caller);
    const indexes = await Promise.all(conversation.ids.map(id => this.host.core.readRecord<string[]>('records', indexKey(id))));
    const ids = [...new Set(indexes.flatMap(row => row?.value ?? []))];
    const rows = await Promise.all(ids.map(id => this.host.core.readRecord<InputRecord>('records', key(id))));
    const enabled=homeEnabled ?? (await readHomeSettings(this.host.core)).enabled;
    return this.project(rows.flatMap(row => row && (row.value as { kind?: string }).kind === 'secret' ? [row.value] : []), conversation, enabled);
  }
  private async project(records: readonly InputRecord[], conversation: Awaited<ReturnType<SessionInputs['conversation']>>, enabled: boolean, sharedOwner?: ReturnType<typeof notificationOwners>): Promise<SessionInputView[]> {
    const resolveOwner = enabled ? (sharedOwner ?? notificationOwners(this.host.core, {settings: Promise.resolve({enabled, revision: ''})})) : undefined;
    return Promise.all(records.filter(record => (record as { kind?: string }).kind === 'secret'
      && record.sessionIds.some(id => conversation.ids.includes(id))
      && (record.status === 'pending' || !conversation.ids.some(id => record.delivered.includes(id)))).map(async record=>{
        const view=this.view(record,conversation.current.id,conversation.ids);
        if(!enabled)return view;
        const parent=record.requestSources?.[conversation.anchor];
        const execution=parent ? (await this.host.core.getExecutionMeta(parent.requestId))?.value : undefined;
        if(!parent||!conversation.ids.includes(parent.sessionId)||!execution?.sessionId||!conversation.ids.includes(execution.sessionId))return view;
        const owner=await resolveOwner!(conversation.current,{needsAttention:true,execution});
        return owner.owner==='home'&&owner.sessionId ? {...view,homeAttentionSessionId:owner.sessionId} : view;
      }));
  }
  private requireUser(caller: Caller) {
    if (caller.kind !== 'user') throw new HttpError(403, '此输入必须由用户在原会话中完成');
    if (caller.dryRun || caller.replay) throw new HttpError(403, '当前调用不能提交用户输入');
  }
  async submit(id: string, value: string, caller: Caller, generation = 1): Promise<{accepted: true; continuationErrors?: string[]}> {
    this.requireUser(caller);
    await this.ensureOpenIndex();
    return this.lanes.run(id, async () => {
      let record = await this.record(id, generation);
      if (record.status === 'cancelled') throw new HttpError(409, '输入已取消，请在会话中重新请求');
      if (record.status === 'pending') {
        if (typeof value !== 'string' || !value || value.length > 65536 || value.includes('\0')) throw new HttpError(400, '请输入有效凭据');
        // Secret bytes go straight to the existing native store. Never include them in records or continuation messages.
        await this.host.credentials.set(record.credentialRef!, value);
        record = {...record, status: 'completed'};
        await this.host.core.writeRecord('records', key(id), record);
        await this.host.core.clearNotification?.(key(id), { occurrenceId: `${id}:${record.generation ?? 1}` }).catch(() => undefined);
      }
      return this.continue(record);
    });
  }
  async cancel(id: string, caller: Caller, generation = 1): Promise<{accepted: true; continuationErrors?: string[]}> {
    this.requireUser(caller);
    await this.ensureOpenIndex();
    return this.lanes.run(id, async () => {
      const record = await this.record(id, generation);
      if (record.status !== 'pending') return record.status === 'cancelled' ? this.continue(record) : {accepted: true};
      const cancelled = {...record, status: 'cancelled' as const};
      await this.host.core.writeRecord('records', key(id), cancelled);
      await this.host.core.clearNotification?.(key(id), { occurrenceId: `${id}:${record.generation ?? 1}` }).catch(() => undefined);
      return this.continue(cancelled);
    });
  }
  private async continue(record: InputRecord): Promise<{accepted: true; continuationErrors?: string[]}> {
    const errors: string[] = [];
    const handled = new Set<string>();
    for (const sessionId of record.sessionIds.filter(id => !record.delivered.includes(id))) {
      const content = record.status === 'cancelled'
        ? `用户暂缓了输入：${record.title}。保留现有配置，等待用户继续。`
        : `用户已通过安全输入保存凭据 ${record.credentialRef}。继续原任务；凭据保存不代表连接或真实读取已经通过。`;
      try {
        const conversation = await this.conversation(sessionId);
        if (handled.has(conversation.anchor)) continue;
        handled.add(conversation.anchor);
        const members = record.sessionIds.filter(id => conversation.ids.includes(id));
        if (!members.some(id => record.delivered.includes(id))) {
          const requestId = `session-input:${record.id}:${record.generation ?? 1}:${record.status}:${conversation.anchor}`;
          // A lost completion write must retry the receipt's original real destination, even after another model switch.
          const receipt = await this.host.core.getExecutionReceipt(requestId);
          const target = receipt?.sessionId ?? conversation.current.id;
          if (!conversation.ids.includes(target)) throw new Error('输入恢复回执不属于当前普通会话');
          await this.host.resume(target, content, requestId, record.requestSources?.[conversation.anchor]);
        }
        record = {...record, delivered: [...new Set([...record.delivered, ...members])]};
        await this.host.core.writeRecord('records', key(record.id), record);
      } catch (error) { errors.push(error instanceof Error ? error.message : String(error)); }
    }
    if (record.status !== 'pending' && record.sessionIds.every(id => record.delivered.includes(id))) await this.indexOpen(record.id, false);
    return {accepted: true, ...(errors.length ? {continuationErrors: errors} : {})};
  }
  resource(): ResourceDefinition {
    return {version: '1', load: async (input, context) => {
      if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.sessionId !== 'string') throw new Error('需要 sessionId');
      const session = await this.host.core.getSession(input.sessionId);
      if (context.scope.noteId && session?.value.noteId !== context.scope.noteId) throw new Error('输入请求不属于当前便笺');
      return await this.list(input.sessionId) as unknown as import('./resources/types').ResourceValue;
    }};
  }
}
