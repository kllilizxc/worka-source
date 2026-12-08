import {externalProposal, type ExternalActionProposal} from '../external-actions';
import { createHash } from 'node:crypto';
import type { NoteTriggerContract, NoteTriggerSource } from '../../sdk/runtime/src/triggers';
import type { RuntimeCaller } from '../../sdk/runtime/src/types';
import type { CoreStore } from '../core/store';
import type { JsonValue, RecordCommitWrite, RecordSnapshot } from '../core/types';
import type { RecordStorageCheck } from '../core/record-storage';
import { SerialLanes } from '../execution/serial-lanes';
import { isOperationRejectedError } from '../../sdk/runtime/src/operation-error';
import { actionLaneKey, actionLanes, automaticActionBlocked, claimAutomaticAction, finishAutomaticAction } from '../execution/automatic-action-fence';

const TASK = '__worka:invocation:';
const READY = '__worka:invocation-ready:';
const ACTIVE = '__worka:invocation-active:';
const OUTCOME_PENDING = '__worka:trigger-outcome-pending:';
const TRIGGER = '__worka:trigger:';
const WORK = '__worka:work-budget:';
const QUEUED = '__worka:invocation-capacity';
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const invocationId = (noteId: string, requestId: string) => digest([noteId, requestId]);
const taskKey = (id: string) => TASK + id;
const readyKey = (task: Pick<NoteInvocation, 'id' | 'readyAt'>) => READY + String(task.readyAt).padStart(16, '0') + ':' + task.id;
export const triggerKey = (noteId: string, id: string) => TRIGGER + digest([noteId, id]);
export const triggerOutcomeKey = (noteId: string, id: string) => '__worka:trigger-outcome:' + digest([noteId, id]);
export interface TriggerOutcomePointer { taskId: string; createdAt: number }
const check = (row: RecordSnapshot<unknown>): RecordStorageCheck => ({ table: 'records', key: row.key, expectedRevision: row.revision });
const write = (key: string, value: unknown, revision: string | null = null): RecordCommitWrite => ({ table: 'records', key, value, expectedRevision: revision });
const remove = (row: RecordSnapshot<unknown>): RecordCommitWrite => ({ ...check(row), delete: true });

export interface NoteTriggerBinding {
  noteId: string;
  codeVersion: string;
  /** Model migration generation, never a mutable row/collection revision. */
  dataVersion: string;
  triggers: readonly NoteTriggerContract[];
}
export interface InvocationCause { workId: string; parentId?: string; depth: number }
export interface NoteInvocationAuthority { sourceNoteId: string; sourceCodeVersion: string }
type InvocationOrigin = Pick<RuntimeCaller, 'workOrigin' | 'userRequestStartedAt' | 'sessionId' | 'originRequestId' | 'skillCause'>;
/** Preserve host-recorded provenance so effect operations can recheck current policy. */
export function invocationOrigin(caller: InvocationOrigin & Pick<RuntimeCaller, 'requestId'>): InvocationOrigin | undefined {
  if (!caller.workOrigin && !caller.sessionId && !caller.skillCause) return;
  const requestId = caller.originRequestId ?? caller.requestId;
  return {...(caller.workOrigin ? {workOrigin:caller.workOrigin} : {}), ...(caller.userRequestStartedAt === undefined ? {} : {userRequestStartedAt:caller.userRequestStartedAt}), ...(caller.sessionId ? {sessionId:caller.sessionId} : {}), ...(requestId ? {originRequestId:requestId} : {}), ...(caller.skillCause ? {skillCause:caller.skillCause} : {})};
}
export interface InvocationRequest {
  noteId: string;
  expectedCodeVersion?: string;
  authority?: NoteInvocationAuthority;
  origin?: InvocationOrigin;
  /** User-origin provenance captured by the host when this exact work was enqueued. */
  userOrigin?: true;
  sourceEvent?: {source: NoteTriggerSource; name: string};
  target: { kind: 'action' | 'mutation'; name: string };
  requestId: string;
  input: JsonValue;
  timing: { afterMs: number } | { at: number };
  cause?: InvocationCause;
}
export interface NoteInvocation {
  id: string;
  noteId: string;
  codeVersion: string;
  dataVersion: string;
  target: InvocationRequest['target'];
  authority?: NoteInvocationAuthority;
  origin?: InvocationOrigin;
  /** User-origin provenance captured by the host when this exact work was enqueued. */
  userOrigin?: true;
  sourceEvent?: {source: NoteTriggerSource; name: string};
  requestId: string;
  input: JsonValue;
  readyAt: number;
  createdAt: number;
  cause: InvocationCause;
  triggerId?: string;
  status: 'queued' | 'running' | 'waiting' | 'completed' | 'failed' | 'unknown' | 'blocked';
  ownedTasks?: string[];
  startedAt?: number;
  finishedAt?: number;
  result?: JsonValue;
  error?: string;
}
export type InvocationOutcome = { status: 'completed' | 'failed' | 'unknown'; ownedTasks?: string[]; result?: JsonValue; error?: string }
  | { status: 'waiting'; ownedTasks: string[]; result?: JsonValue; error?: string };
export interface StagedInvocations { ids: string[]; writes: RecordCommitWrite[]; checks: RecordStorageCheck[] }
export interface DurableTriggerEvent { id: string; source: NoteTriggerSource; name: string; payload: JsonValue; cause?: InvocationCause }
export interface TriggerRecord {
  binding: Omit<NoteTriggerBinding, 'triggers'>;
  declaration: NoteTriggerContract;
  enabled: boolean;
  nextAt?: number;
  installed?: boolean;
  activeTaskId?: string;
}
interface WorkBudget { admitted: number }
export interface NoteTriggerRuntimeOptions {
  core: CoreStore;
  /** Resolves current published metadata and verifies current note/desktop admission. */
  resolve(noteId: string): Promise<NoteTriggerBinding | undefined>;
  /** Rechecks pause/archive/permission policy immediately before claiming. */
  admitted?(task: Readonly<NoteInvocation>): Promise<boolean>;
  /** Return waiting after durable job admission; managed jobs must not hold an execution slot. */
  execute(task: Readonly<NoteInvocation>): Promise<InvocationOutcome>;
  /** Surface a refused action through an existing run/notification, never retry its effect. */
  onProposal?(task: Readonly<NoteInvocation>, proposal: ExternalActionProposal): Promise<void>;
  /** Read-only receipt lookup. Never starts or repeats work. */
  recover?(task: Readonly<NoteInvocation>): Promise<InvocationOutcome | undefined>;
  /** Whether an action target is declared idempotent and should release automatic repeats on interruption/failure. */
  isIdempotent?(task: Readonly<NoteInvocation>): Promise<boolean> | boolean;
  /** A durable source acknowledges delivery only after listener resolves. No resource watcher fallback. */
  retainEventSource?(source: NoteTriggerSource, listener: (event: DurableTriggerEvent) => Promise<void>, noteId: string): Promise<() => void | Promise<void>>;
  /** Authorize a source for this receiver. Checks join the event/task commit. */
  eventChecks?(source: NoteTriggerSource, name: string, receiver: string): Promise<readonly RecordStorageCheck[] | undefined>;
  now?: () => number;
  onError?: (error: unknown) => void;
  /** Internal platform policy, never author options. */
  limits?: { concurrency?: number; tasksPerWork?: number; depth?: number; pending?: number };
}

/** Durable invocation outbox shared by triggers and mutation scheduling. Owns no per-note timer. */
export class NoteTriggerRuntime {
  private readonly core: CoreStore;
  private readonly now: () => number;
  private readonly owners = new Map<string, NoteTriggerOwner>();
  private readonly running = new Map<string, { noteId: string; promise: Promise<void> }>();
  private readonly actionNotes = new Set<string>();
  private readonly lanes = new SerialLanes<string>();
  private closing = false;
  private paused = false;
  private tickWork?: Promise<void>;
  private readyCursor?: string;
  private recoveryCursor?: string;
  private outcomeCursor?: string;
  private readonly limits: Required<NonNullable<NoteTriggerRuntimeOptions['limits']>>;

  constructor(private readonly options: NoteTriggerRuntimeOptions) {
    this.core = options.core;
    this.now = options.now ?? Date.now;
    this.limits = { concurrency: 4, tasksPerWork: 256, depth: 64, pending: 4096, ...options.limits };
  }

  /** Preparation has no external effects. activate() is called only after publication commits. */
  async register(binding: NoteTriggerBinding): Promise<NoteTriggerOwner> {
    if (this.closing) throw new Error('Trigger admission is closed');
    return new NoteTriggerOwner(this, structuredClone(binding));
  }

  async activate(owner: NoteTriggerOwner): Promise<void> {
    await this.lanes.run(owner.binding.noteId, async () => {
      if (!owner.active || this.closing) return;
      if (this.owners.has(owner.binding.noteId)) throw new Error('A trigger owner is already active');
      const writes: RecordCommitWrite[] = [];
      for await (const row of this.core.scanRecords<TriggerRecord>('records', { prefix: TRIGGER })) {
        if (row.value.binding.noteId === owner.binding.noteId && !owner.binding.triggers.some(t => t.id === row.value.declaration.id))
          writes.push(write(row.key, { ...row.value, enabled: false }, row.revision));
      }
      for (const declaration of owner.binding.triggers) {
        const key = triggerKey(owner.binding.noteId, declaration.id);
        const previous = await this.core.readRecord<TriggerRecord>('records', key);
        // Stable install identity survives code upgrades. An unresolved occurrence survives too.
        const value: TriggerRecord = { ...previous?.value, binding: { noteId: owner.binding.noteId, codeVersion: owner.binding.codeVersion, dataVersion: owner.binding.dataVersion },
          declaration, enabled: true };
        if (declaration.on.type === 'interval' && value.nextAt === undefined) value.nextAt = this.now() + declaration.on.everyMs;
        writes.push(write(key, value, previous?.revision ?? null));
      }
      if (writes.length) await this.core.commitRecords(writes);
      this.owners.set(owner.binding.noteId, owner);
      try {
        // Event subscriptions own their provider lease. Merely declaring resources never holds one.
        const sources = new Map<string, NoteTriggerSource>();
        for (const trigger of owner.binding.triggers) if (trigger.on.type === 'event') sources.set(digest(trigger.on.source), trigger.on.source);
        for (const source of sources.values()) {
          if (!this.options.retainEventSource) {
            if ('resource' in source) throw new Error('Provider event ingress is unavailable');
            continue; // Note events are staged with their publishing mutation.
          }
          owner.retain(await this.options.retainEventSource(source, event => this.deliverEvent(event), owner.binding.noteId));
        }
      } catch (error) { this.owners.delete(owner.binding.noteId); throw error; }
    });
  }

  async deactivate(owner: NoteTriggerOwner): Promise<void> {
    await this.lanes.run(owner.binding.noteId, async () => {
      if (this.owners.get(owner.binding.noteId) !== owner) return;
      this.owners.delete(owner.binding.noteId);
      // Registration teardown is not deletion of a durable event subscription.
      // Pause/archive authorization is checked at execution; accepted events remain queued.
    });
  }

  async intervalDueWithin(owner: NoteTriggerOwner, delayMs: number): Promise<boolean> {
    for (const trigger of owner.binding.triggers) {
      if (trigger.on.type !== 'interval') continue;
      const row = await this.core.readRecord<TriggerRecord>('records', triggerKey(owner.binding.noteId, trigger.id));
      if (owner.active && this.owners.get(owner.binding.noteId) === owner && row?.value.enabled &&
          row.value.nextAt !== undefined && row.value.nextAt <= this.now() + delayMs) return true;
    }
    return false;
  }

  async getInvocation(id: string): Promise<NoteInvocation | undefined> {
    return (await this.core.readRecord<NoteInvocation>('records', taskKey(id)))?.value;
  }

  async stageInvocation(request: InvocationRequest): Promise<StagedInvocations & { id: string }> {
    const staged = await this.stageInvocations([request]);
    return { ...staged, id: staged.ids[0]! };
  }

  async stageInvocations(requests: readonly (InvocationRequest & { triggerId?: string })[]): Promise<StagedInvocations> {
    const staged: StagedInvocations = { ids: [], writes: [], checks: [] };
    const budgets = new Map<string, { row?: RecordSnapshot<WorkBudget>; value: WorkBudget }>();
    if (this.closing) throw new Error('Trigger admission is closed');
    const capacity = await this.core.readRecord<{ queued: number }>('records', QUEUED);
    let added = 0;
    const planned = new Map<string, InvocationRequest>();
    for (const request of requests) {
      const binding = await this.options.resolve(request.noteId);
      if (!binding) throw new Error('Invocation target is not admitted');
      if (request.expectedCodeVersion !== undefined && binding.codeVersion !== request.expectedCodeVersion) throw new Error('Invocation target version changed before enqueue');
      const id = invocationId(request.noteId, request.requestId);
      staged.ids.push(id);
      const existingPlan = planned.get(id);
      if (existingPlan) {
        if (digest([existingPlan.target, existingPlan.input, existingPlan.authority]) !== digest([request.target, request.input, request.authority])) throw new Error('Invocation identity was reused with different input');
        continue;
      }
      planned.set(id, request);
      const previous = await this.core.readRecord<NoteInvocation>('records', taskKey(id));
      if (previous) {
        if (digest([previous.value.target, previous.value.input, previous.value.authority]) !== digest([request.target, request.input, request.authority])) throw new Error('Invocation identity was reused with different input');
        staged.checks.push(check(previous));
        continue;
      }
      if (++added + (capacity?.value.queued ?? 0) > this.limits.pending) throw new Error('Pending invocation capacity exceeded');
      if (Buffer.byteLength(JSON.stringify(request.input)) > 128 * 1024) throw new Error('Invocation input exceeds platform budget');
      const readyAt = 'at' in request.timing ? request.timing.at : this.now() + request.timing.afterMs;
      if (!Number.isSafeInteger(readyAt) || readyAt < 0 || ('afterMs' in request.timing && request.timing.afterMs < 0)) throw new Error('Invalid invocation time');
      const cause = request.cause ?? { workId: id, depth: 0 };
      if (!Number.isInteger(cause.depth) || cause.depth < 0 || cause.depth > this.limits.depth) throw new Error('Invocation chain depth exceeded');
      let budget = budgets.get(cause.workId);
      if (!budget) {
        const row = await this.core.readRecord<WorkBudget>('records', WORK + digest(cause.workId));
        budget = { row, value: { admitted: row?.value.admitted ?? 0 } }; budgets.set(cause.workId, budget);
      }
      if (++budget.value.admitted > this.limits.tasksPerWork) throw new Error('Invocation work budget exceeded');
      const task: NoteInvocation = { id, noteId: request.noteId, codeVersion: binding.codeVersion, dataVersion: binding.dataVersion,
        target: request.target, ...(request.origin ? {origin:request.origin} : {}), ...(request.userOrigin ? {userOrigin:true} : {}), ...(request.sourceEvent ? {sourceEvent:request.sourceEvent} : {}), ...(request.authority ? { authority: request.authority } : {}), requestId: request.requestId, input: request.input, readyAt, createdAt: this.now(), cause,
        ...(request.triggerId ? { triggerId: request.triggerId } : {}), status: 'queued' };
      staged.writes.push(write(taskKey(id), task), write(readyKey(task), { taskId: id }));
    }
    if (added) staged.writes.push(write(QUEUED, { queued: (capacity?.value.queued ?? 0) + added }, capacity?.revision ?? null));
    for (const [id, budget] of budgets) staged.writes.push(write(WORK + digest(id), budget.value, budget.row?.revision ?? null));
    return staged;
  }

  /** One staging pass for all effects of one mutation, sharing quota and causal counters. */
  async stageEffects(effects: { invocations?: readonly InvocationRequest[]; events?: readonly DurableTriggerEvent[] }, provenance?: { userOrigin?: boolean; workOrigin?: RuntimeCaller['workOrigin']; origin?: InvocationOrigin }): Promise<StagedInvocations> {
    const requests: (InvocationRequest & { triggerId?: string })[] = [...effects.invocations ?? []];
    const checks = new Map<string, RecordStorageCheck>();
    if (effects.events?.length) for await (const row of this.core.scanRecords<TriggerRecord>('records', { prefix: TRIGGER })) {
      const { declaration, enabled, binding } = row.value;
      if (!enabled || declaration.on.type !== 'event') continue;
      for (const event of effects.events) {
        if (declaration.on.name !== event.name || digest(declaration.on.source) !== digest(event.source)) continue;
        const authorization = await this.eventChecks(event.source,event.name,binding.noteId);
        if (!authorization) continue;
        for (const item of authorization) checks.set(`${item.table}:${item.key}`,item);
        requests.push({ noteId: binding.noteId, expectedCodeVersion: binding.codeVersion, sourceEvent:{source:event.source,name:event.name},target: declaration.target, requestId: `event:${event.id}:${declaration.id}`,
          input: event.payload, timing: { afterMs: 0 }, triggerId: declaration.id, ...(provenance?.origin ? {origin:provenance.origin} : provenance?.workOrigin ? {origin:{workOrigin:provenance.workOrigin}} : {}), ...(provenance?.userOrigin ? {userOrigin:true as const} : {}),
          // Independent delivery, shared causal budget; never blocks the publishing interval.
          cause: event.cause ?? { workId: `event:${event.id}`, depth: 0 } });
        checks.set(row.key, check(row));
      }
    }
    const staged = await this.stageInvocations(requests);
    staged.checks.push(...checks.values());
    return staged;
  }

  private eventChecks(source: NoteTriggerSource,name: string,receiver: string) {
    if (this.options.eventChecks) return this.options.eventChecks(source,name,receiver);
    return Promise.resolve('noteId' in source && source.noteId===receiver ? [] : undefined);
  }

  /** Caller commits these writes together with the event journal and publishing mutation. */
  stageEvent(event: DurableTriggerEvent): Promise<StagedInvocations> { return this.stageEffects({ events: [event] }); }

  private async deliverEvent(event: DurableTriggerEvent): Promise<void> {
    const staged = await this.stageEvent(event);
    if (staged.writes.length) await this.core.commitRecords(staged.writes, { checks: staged.checks });
  }

  /** Keep one pointer per declaration; pointer writes are separate from business commits. */
  private async stageOutcome(task: NoteInvocation): Promise<RecordCommitWrite[]> {
    if (!task.triggerId) return [];
    const key = triggerOutcomeKey(task.noteId, task.triggerId);
    const previous = await this.core.readRecord<TriggerOutcomePointer>('records', key);
    if (previous && (previous.value.createdAt > task.createdAt ||
      previous.value.createdAt === task.createdAt && previous.value.taskId >= task.id)) return [];
    return [write(key, { taskId: task.id, createdAt: task.createdAt }, previous?.revision ?? null)];
  }

  private async commitCompletion(task: NoteInvocation, outcome: InvocationOutcome): Promise<void> {
    const staged = await this.stageCompletion(task.id, outcome);
    if (staged.writes.length) await this.core.commitRecords(staged.writes, { checks: staged.checks });
    await this.advanceOutcomes();
  }

  /** Can be staged in a mutation's transaction alongside its own business writes and receipt. */
  async stageCompletion(id: string, outcome: InvocationOutcome): Promise<StagedInvocations> {
    const staged: StagedInvocations = { ids: [id], writes: [], checks: [] };
    const row = await this.core.readRecord<NoteInvocation>('records', taskKey(id));
    if (!row || !['running', 'waiting', 'unknown'].includes(row.value.status)) return staged;
    const task: NoteInvocation = { ...row.value, ...outcome, ...(['unknown', 'waiting'].includes(outcome.status) ? {} : { finishedAt: this.now() }) };
    staged.writes.push(write(row.key, task, row.revision));
    if (outcome.status !== 'waiting' && task.triggerId) staged.writes.push(write(OUTCOME_PENDING + digest([id, row.revision]), { taskId: id }));
    const active = await this.core.readRecord('records', ACTIVE + id);
    if (outcome.status !== 'unknown' && outcome.status !== 'waiting' && active) staged.writes.push(remove(active));
    if (row.value.triggerId && outcome.status !== 'unknown' && outcome.status !== 'waiting') {
      const trigger = await this.core.readRecord<TriggerRecord>('records', triggerKey(row.value.noteId, row.value.triggerId));
      if (trigger?.value.activeTaskId === id) {
        const { activeTaskId: _, ...rest } = trigger.value;
        staged.writes.push(write(trigger.key, rest, trigger.revision));
      }
    }
    return staged;
  }

  /** Reversible host pause; accepted handlers keep their durable outcome. */
  pause() { this.paused = true; }
  resume() { this.paused = false; }
  async parkSnapshot(): Promise<{idle:boolean;nextWakeAt:number|null}> {
    if (!this.paused) throw new Error('Pause trigger admission before inspecting idle state');
    await this.advanceOutcomes();
    const active = await this.core.queryRecords('records', {prefix:ACTIVE,limit:1});
    const ready = await this.core.queryRecords<{taskId:string}>('records', {prefix:READY,limit:1});
    const outcomes = await this.core.queryRecords('records', {prefix:OUTCOME_PENDING,limit:1});
    let nextWakeAt:number|null=null;
    if (outcomes.rows.length) nextWakeAt = this.now();
    if(ready.rows[0])nextWakeAt=Math.min(nextWakeAt ?? Infinity, (await this.getInvocation(ready.rows[0].value.taskId))?.readyAt??this.now());
    for await(const row of this.core.scanRecords<TriggerRecord>('records',{prefix:TRIGGER})) {
      if(!row.value.enabled||row.value.activeTaskId||!this.owners.get(row.value.binding.noteId)?.active)continue;
      const declaration=row.value.declaration;
      const next=declaration.on.type==='interval'?row.value.nextAt:declaration.on.type==='install'&&!row.value.installed?this.now():undefined;
      if(next!==undefined)nextWakeAt=Math.min(nextWakeAt??Infinity,next);
    }
    return {idle:!this.tickWork&&!this.running.size&&!active.rows.length&&!outcomes.rows.length,nextWakeAt};
  }

  /** One shared host clock drives this; no timer or worker belongs to an idle note. */
  tick(): Promise<void> {
    if (this.closing || this.paused) return Promise.resolve();
    if (this.tickWork) return this.tickWork;
    const pending = this.tickOnce(); this.tickWork = pending;
    void pending.then(() => { if (this.tickWork === pending) this.tickWork = undefined; }, () => { if (this.tickWork === pending) this.tickWork = undefined; });
    return pending;
  }

  private async tickOnce(): Promise<void> {
    await this.recover();
    await this.advanceOutcomes();
    for (const owner of this.owners.values()) {
      if (!owner.active || this.paused) continue;
      for (const declaration of owner.binding.triggers) {
        if (declaration.on.type === 'event') continue;
        let row = await this.core.readRecord<TriggerRecord>('records', triggerKey(owner.binding.noteId, declaration.id));
        if (!row?.value.enabled) continue;
        if (row.value.activeTaskId && declaration.on.type === 'interval' && declaration.target.kind === 'action') {
          const previous = await this.getInvocation(row.value.activeTaskId);
          if (previous?.status === 'unknown' && !await automaticActionBlocked(this.core, owner.binding.noteId, declaration.target.name)) {
            const {activeTaskId: _, ...rest} = row.value;
            row = await this.core.writeRecord('records', row.key, rest, {expectedRevision:row.revision});
          }
        }
        if (row.value.activeTaskId || (declaration.on.type === 'install' ? row.value.installed : (row.value.nextAt ?? Infinity) > this.now())) continue;
        if (declaration.target.kind === 'action' && await automaticActionBlocked(this.core, owner.binding.noteId, declaration.target.name)) continue;
        const occurrence = declaration.on.type === 'install' ? 'install' : String(row.value.nextAt);
        try {
        const staged = await this.stageInvocations([{ noteId: owner.binding.noteId, expectedCodeVersion: row.value.binding.codeVersion, target: declaration.target,
          requestId: `trigger:${declaration.id}:${occurrence}`, input: declaration.input ?? {}, timing: { afterMs: 0 }, triggerId: declaration.id }]);
        const state: TriggerRecord = { ...row.value, activeTaskId: staged.ids[0], ...(declaration.on.type === 'install' ? { installed: true } : { nextAt: this.now() + declaration.on.everyMs }) };
        staged.writes.push(write(row.key, state, row.revision));
        await this.core.commitRecords(staged.writes, { checks: staged.checks });
        } catch (error) { this.options.onError?.(error); }
      }
    }
    const ready = await this.core.queryRecords<{ taskId: string }>('records', { prefix: READY, limit: 64, cursor: this.readyCursor });
    this.readyCursor = ready.nextCursor;
    for (const pointer of ready.rows) {
      if (this.closing || this.paused || this.running.size >= this.limits.concurrency) { this.readyCursor = undefined; break; }
      const row = await this.core.readRecord<NoteInvocation>('records', taskKey(pointer.value.taskId));
      if (!row || row.value.status !== 'queued' || row.value.readyAt > this.now()) continue;
      const task = row.value;
      if (task.target.kind === 'action' && this.actionNotes.has(task.noteId)) continue;
      const binding = await this.options.resolve(task.noteId);
      if (!binding || this.options.admitted && !await this.options.admitted(task)) continue;
      if (task.triggerId && !this.owners.get(task.noteId)?.active) continue;
      const eventChecks = task.sourceEvent ? await this.eventChecks(task.sourceEvent.source,task.sourceEvent.name,task.noteId) : [];
      if (!eventChecks) continue;
      let releaseAction: (() => void) | undefined;
      if (task.target.kind === 'action') {
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        if (!actionLanes(this.core).tryRun(actionLaneKey(task.noteId, task.target.name), () => held)) continue;
        releaseAction = release;
      }
      let launched = false;
      try {
      const capacity = await this.core.readRecord<{ queued: number }>('records', QUEUED);
      const capacityWrite = write(QUEUED, { queued: Math.max(0, (capacity?.value.queued ?? 0) - 1) }, capacity?.revision ?? null);
      if (binding.dataVersion !== task.dataVersion) {
        const pending = task.triggerId ? [write(OUTCOME_PENDING + digest([task.id, row.revision]), { taskId: task.id })] : [];
        await this.core.commitRecords([write(row.key, { ...task, status: 'blocked', error: 'Model migration generation changed' }, row.revision), remove(pointer), capacityWrite, ...pending]);
        await this.advanceOutcomes();
        continue;
      }
      if (task.target.kind === 'action' && !await claimAutomaticAction(this.core, task.noteId, task.target.name, {kind:'trigger',id:task.id})) {
        const writes: RecordCommitWrite[] = [write(row.key, { ...task, status: 'blocked', finishedAt: this.now(), error: 'Automatic action awaits repair' }, row.revision), remove(pointer), capacityWrite];
        if (task.triggerId) {
          const trigger = await this.core.readRecord<TriggerRecord>('records', triggerKey(task.noteId, task.triggerId));
          if (trigger?.value.activeTaskId === task.id) {
            const {activeTaskId: _, ...rest} = trigger.value;
            writes.push(write(trigger.key, trigger.value.declaration.on.type === 'install' ? { ...rest, installed: false } : rest, trigger.revision));
          }
        }
        await this.core.commitRecords(writes, {checks:eventChecks});
        continue;
      }
      const claimed = { ...task, status: 'running' as const, startedAt: this.now() };
      try { await this.core.commitRecords([write(row.key, claimed, row.revision), remove(pointer), write(ACTIVE + task.id, { taskId: task.id }), capacityWrite],{checks:eventChecks}); }
      catch (error) { this.options.onError?.(error); continue; }
      if (task.target.kind === 'action') this.actionNotes.add(task.noteId);
      const work = this.execute(claimed).finally(() => releaseAction?.()); launched = true; this.running.set(task.id, { noteId: task.noteId, promise: work });
      void work.then(() => this.release(task), error => { this.release(task); this.options.onError?.(error); });
      } finally { if (!launched) releaseAction?.(); }
    }
  }

  private release(task: NoteInvocation): void { this.running.delete(task.id); if (task.target.kind === 'action') this.actionNotes.delete(task.noteId); }

  /** Durable outbox: retry pointer conflicts on a later tick, never in the caller's transaction. */
  private async advanceOutcomes(): Promise<void> {
    await this.lanes.run('outcome-outbox', async () => {
      const page = await this.core.queryRecords<{ taskId: string }>('records', { prefix: OUTCOME_PENDING, limit: 64, cursor: this.outcomeCursor });
      this.outcomeCursor = page.nextCursor;
      for (const pending of page.rows) {
        const task = await this.getInvocation(pending.value.taskId);
        try {
          await this.lanes.run(`outcome:${task?.noteId ?? pending.value.taskId}`, async () => {
            const writes = task ? await this.stageOutcome(task) : [];
            await this.core.commitRecords([...writes, remove(pending)]);
            if (task?.target.kind === 'action' && ['completed', 'failed', 'unknown'].includes(task.status)) {
              const idempotent = task.status !== 'completed' && Boolean(await Promise.resolve(this.options.isIdempotent?.(task)).catch(() => false));
              await finishAutomaticAction(this.core, task.noteId, task.target.name, {kind:'trigger',id:task.id}, task.status !== 'completed' && !idempotent);
            }
          });
        } catch (error) { this.options.onError?.(error); }
      }
    });
  }
  private async execute(task: NoteInvocation): Promise<void> {
    let outcome: InvocationOutcome;
    let needsPermissionReview = false;
    try {
      outcome = await this.options.execute(task);
    }
    // Once admitted, a thrown transport/process error cannot prove an effect did not occur unless declared idempotent.
    catch (error) {
      const proposal = externalProposal(error);
      if (proposal) {
        needsPermissionReview = true;
        try { await this.options.onProposal?.(task, proposal); } catch (failure) { this.options.onError?.(failure); }
      }
      outcome = { status: proposal || isOperationRejectedError(error) ? 'failed' : 'unknown', error: error instanceof Error ? error.message : String(error) };
    }
    const idempotent = task.target.kind === 'action' && outcome.status !== 'completed' && outcome.status !== 'waiting'
      && Boolean(await Promise.resolve(this.options.isIdempotent?.(task)).catch(() => false));
    if (idempotent && outcome.status === 'unknown') outcome = { ...outcome, status: 'failed' };
    await this.commitCompletion(task, outcome);
    if (task.target.kind === 'action' && outcome.status !== 'waiting') await finishAutomaticAction(this.core, task.noteId, task.target.name,
      {kind:'trigger',id:task.id}, outcome.status !== 'completed' && (!idempotent || needsPermissionReview));
  }

  private async recover(): Promise<void> {
    const page = await this.core.queryRecords<{ taskId: string }>('records', { prefix: ACTIVE, limit: 64, cursor: this.recoveryCursor });
    this.recoveryCursor = page.nextCursor;
    for (const pointer of page.rows) {
      if (this.running.has(pointer.value.taskId)) continue;
      const row = await this.core.readRecord<NoteInvocation>('records', taskKey(pointer.value.taskId));
      if (!row || !['running', 'waiting', 'unknown'].includes(row.value.status)) continue;
      let recovered: InvocationOutcome | undefined;
      try { recovered = await this.options.recover?.(row.value); }
      catch (error) { this.options.onError?.(error); continue; }
      if (!recovered && row.value.status === 'waiting') continue;
      const outcome = recovered ?? { status: 'unknown' as const, error: row.value.error ?? 'Execution interrupted; verify the existing receipt' };
      if (outcome.status === 'unknown' && row.value.status === 'unknown') continue;
      if (outcome.status === 'waiting' && row.value.status === 'waiting' && digest(outcome.ownedTasks) === digest(row.value.ownedTasks)) continue;
      await this.commitCompletion(row.value, outcome);
    }
  }

  async drain(noteId?: string): Promise<void> {
    await this.tickWork;
    while ([...this.running.values()].some(work => !noteId || work.noteId === noteId))
      await Promise.allSettled([...this.running.values()].filter(work => !noteId || work.noteId === noteId).map(work => work.promise));
  }
  async close(): Promise<void> {
    this.closing = true;
    await Promise.all([...this.owners.values()].map(owner => owner.stop()));
    await this.drain();
  }
}

/** Revocable host registration. Closing releases ingress; it never deletes durable tasks. */
export class NoteTriggerOwner {
  private enabled = false;
  private stopped = false;
  private work: Promise<void> = Promise.resolve();
  private readonly releases: (() => void | Promise<void>)[] = [];
  constructor(private readonly runtime: NoteTriggerRuntime, readonly binding: NoteTriggerBinding) {}
  get active(): boolean { return this.enabled && !this.stopped; }
  /** Check the durable next occurrence rather than estimating it from the interval. */
  async intervalDueWithin(delayMs: number): Promise<boolean> {
    if (!this.active) return false;
    return this.runtime.intervalDueWithin(this, delayMs);
  }
  get ready(): Promise<void> { return this.work; }
  get settled(): Promise<void> { return this.work.then(() => this.runtime.drain(this.binding.noteId)); }
  retain(release: () => void | Promise<void>): void { this.releases.push(release); }
  async start(_options?: { deferred?: boolean }): Promise<void> {}
  activate(): Promise<void> {
    if (this.stopped || this.enabled) return this.work;
    this.enabled = true;
    this.work = this.runtime.activate(this).catch(async error => {
      this.enabled = false;
      await Promise.allSettled(this.releases.splice(0).map(release => Promise.resolve().then(release)));
      throw error;
    });
    // Caller observes errors through settled/stop; avoid an unhandled rejection during publication.
    void this.work.catch(() => {});
    return this.work;
  }
  async stop(_options?: { flushDeferred?: boolean }): Promise<void> {
    this.stopped = true;
    try { await this.work; }
    finally {
      await this.runtime.deactivate(this);
      const results = await Promise.allSettled(this.releases.splice(0).map(release => Promise.resolve().then(release)));
      const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
      if (errors.length) throw new AggregateError(errors, 'Event source release failed');
    }
  }
}
