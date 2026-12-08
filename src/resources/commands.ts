import { failureStamp } from '../core/run-event-rules';
import {isOperationRejectedError, runText} from '@dsh-workbench/runtime/internal';
import type { RuntimeCaller } from '@dsh-workbench/runtime/internal';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { CoreStore } from '../core/store';
import type { JsonValue, ExecutionRef, RecordWriteOptions } from '../core/types';
import type { ResourceValue } from './types';
import type { ReactiveChanges } from '../protocol';
import { COMMAND_REQUEST_ID_LIMIT, CommandValidationError } from './command-request';
import { ExecutionAdmission, SerialLanes } from '../execution/serial-lanes';
import { ExecutionCancellation } from '../execution/cancellation';
import { admitExecution, errorCode, recoverReceipt } from '../execution/receipts';
import { generationLocale } from '../generation-locale';
import { clean } from '../service-helpers';
import type { ExecutionIdentity } from '../core/execution-store';
export interface CommandRequest { requestId: string; name: string; input: ResourceValue; noteId?: string; componentId?: string; caller?: RuntimeCaller; locale?: string; retainReceipt?: boolean; identityExpectedCodeVersion?: string | null;
  /** The run's trigger sentence; defaults to a sentence derived from the command. */
  describe?: string;
  /** Trial run: recorded as a dry run and never counted as history. */
  dryRun?: boolean }
export interface CommandAdmissionReceipt { executionId: string; status: ExecutionRef['status'] }
export interface CommandContext { executionId: string; requestId?: string; noteId?: string; componentId?: string; caller?: RuntimeCaller; signal: AbortSignal; progress(value: ResourceValue): Promise<void> }
export type CommandReconciliation = {status:'completed'; result:JsonValue} | {status:'failed' | 'ambiguous'; error?:string};
export interface CommandDefinition {
  /** Inspect durable external evidence after an error or restart. Never execute the operation again. */
  reconcile?(input: ResourceValue, context: Omit<CommandContext,'progress'>): Promise<CommandReconciliation | undefined>;
  /** Safe to mark failed/retryable rather than ambiguous when interrupted or timed out. */
  idempotent?: boolean | ((input: ResourceValue, context: { noteId?: string; componentId?: string }) => Promise<boolean> | boolean);
  run(input: ResourceValue, context: CommandContext): Promise<JsonValue>;
  concurrency?: 'serial' | 'reject';
  /** Trusted declaration: serialize operations sharing one business object. */
  serialScope?(request: CommandRequest): string;
}
/** Durable admission and execution ownership live on the host, never in a view. */
export class CommandRegistry {
  private definitions = new Map<string, CommandDefinition>();
  private admissions = new Map<string, { fingerprint: string; listeners: Set<(error: unknown) => void>; promise: Promise<{ executionId: string; status: string }> }>();
  private readonly admitting = new ExecutionAdmission('Command admission is closed');
  private readonly lanes = new SerialLanes();
  private waits = new Map<string, Map<string, number>>();
  private context = new AsyncLocalStorage<string>();
  private active = new Map<string, { name: string; lane: string; fingerprint: string; listeners: Set<(error: unknown) => void>; cancellation: ExecutionCancellation; task: Promise<void> }>();
  private maintenance = new Set<string>();
  async withNoteMaintenance<T>(noteId: string, operation: () => Promise<T>): Promise<T> {
    if (this.maintenance.has(noteId)) throw new Error('便笺正在切换版本');
    this.maintenance.add(noteId);
    try {
      await this.admitting.drain(`note:${noteId}`);
      await this.lanes.drain(`note:${noteId}`);
      return await operation();
    } finally { this.maintenance.delete(noteId); }
  }
  private readonly stopRetention: () => void;
  constructor(private readonly core: CoreStore, private readonly synchronize?: (changes: ReactiveChanges) => Promise<ResourceValue>) {
    this.stopRetention = core.subscribe('executions', async event => {
      for (const change of event.changes) if (change.key.startsWith('command:') && (!change.current || (change.current.value as ExecutionRef).detailExpired)) {
        await core.deleteRecord('records', `command-progress:${change.key}`);
      }
    });
  }
  register(name: string, definition: CommandDefinition) {
    if (this.definitions.has(name)) throw new Error(`Command already registered: ${name}`);
    this.definitions.set(name, definition);
    return () => { if (this.definitions.get(name) === definition) this.definitions.delete(name); };
  }
  /** Recover admission using the original identity, even after payload retention
   * or provider removal. This read never creates, replays or cancels an effect. */
  async receipt(request: CommandRequest): Promise<CommandAdmissionReceipt | null> {
    validateCommandRequest(request);
    const identity = commandIdentity(request);
    const receipt = await this.core.getExecutionReceipt(identity.id);
    if (!receipt) return null;
    if (!receipt.requestHash || receipt.requestHash !== this.core.executionIdentityHash(identity))
      throw new Error('requestId already belongs to different or unverifiable command input');
    return { executionId: identity.id, status: receipt.status };
  }
  invoke(request: CommandRequest, onFailure?: (error: unknown) => void) {
    this.core.dependencies.assertWritable();
    try { this.admitting.assertOpen(); } catch (error) { return Promise.reject(error); }
    if (request.noteId && this.maintenance.has(request.noteId)) return Promise.reject(new Error('便笺正在切换版本，请稍后重试'));
    try { validateCommandRequest(request); } catch (error) { return Promise.reject(error); }
    const definition = this.definitions.get(request.name);
    if (!definition) return Promise.reject(new Error(`Unknown command: ${request.name}`));
    const lane = definition.serialScope?.(request) ?? (request.noteId ? `note:${request.noteId}` : `component:${request.componentId}`);
    if (!lane) return Promise.reject(new Error('Command serial scope cannot be empty'));
    const id = `command:${request.requestId}`;
    const fingerprint = this.core.executionIdentityHash(commandIdentity(request));
    const prior = this.admissions.get(id);
    if (prior) {
      if (prior.fingerprint !== fingerprint) return Promise.reject(new Error('requestId already belongs to different command input'));
      if (onFailure) prior.listeners.add(onFailure);
      return prior.promise;
    }
    const running = this.active.get(id);
    const listeners = running?.fingerprint === fingerprint ? running.listeners : new Set<(error: unknown) => void>();
    if (onFailure) listeners.add(onFailure);
    const promise = this.admitting.enqueue(lane, () => this.admit(id, request, definition, lane, fingerprint, listeners));
    this.admissions.set(id, { fingerprint, listeners, promise });
    void promise.finally(() => { this.admissions.delete(id); }).catch(() => {});
    return promise;
  }
  private async admit(id: string, request: CommandRequest, definition: CommandDefinition, lane: string, fingerprint: string, listeners: Set<(error: unknown) => void>) {
    this.admitting.assertOpen();
    if (this.definitions.get(request.name) !== definition) throw new Error('Command provider was removed before admission');
    // The record keeps where the caller's connection source is; the running command still has it whole.
    // Capture language independently of business identity, so changing UI language
    // during a retry consumes the original receipt without running the command again.
    const locale = generationLocale(request.locale ?? request.caller?.locale);
    const caller = locale ? {...(request.caller ?? {kind:'user' as const}),locale} : request.caller;
    try {
      const identity = commandIdentity(request);
      const admission = await admitExecution(this.core, { ...identity, ...(request.name === 'note.action' ? { ...(request.caller?.sessionId ? {sessionId:request.caller.sessionId} : {}), input:{name:request.name,input:request.input,...(request.caller ? {caller:recordedCaller(request.caller)} : {})} as unknown as JsonValue } : {}), ...(locale ? {locale} : {}), ...(request.dryRun ? { dryRun: true } : {}), ...(request.caller?.kind ? { callerKind: request.caller.kind } : {}), status: 'accepted', startedAt: Date.now() },
        { expectedRevision: null, ...(request.name === 'note.action' ? {executionIdentity:identity} : {}), narration: { trigger: { stage: 'trigger', actor: actorOf(request.caller), text: request.describe ?? `${callerLabel(request.caller)}调用了 ${commandLabel(request)}` } } }, () => {
          if (definition.concurrency === 'reject' && this.lanes.has(lane)) throw new Error('A command is already running in this serial scope');
        });
      if (!admission.admitted) return { executionId: id, status: admission.status };
    } catch (error) {
      if (errorCode(error) === 'execution-id-reuse') throw new Error('requestId already belongs to different command input');
      throw error;
    }
    const cancellation = new ExecutionCancellation();
    const run = { name: request.name, lane, fingerprint, listeners, cancellation, task: Promise.resolve() };
    const task = this.lanes.run(lane, async () => {
      if (cancellation.signal.aborted) { await cancellation.settle(); await this.core.updateExecution(id, { status: 'cancelled', finishedAt: Date.now() }); return; }
      await this.core.updateExecution(id, { status: 'running' });
      await this.core.appendRunEvents([{ runId: id, stage: 'act', actor: 'action', text: `开始执行 ${commandLabel(request)}` }]).catch(() => undefined);
      if (!cancellation.enter()) { await cancellation.settle(); await this.core.updateExecution(id, { status: 'cancelled', finishedAt: Date.now() }); return; }
      let businessSucceeded = false;
      try {
        let progress: ResourceValue = null;
        const captured = await this.context.run(id, () => this.core.dependencies.capture(false, () => definition.run(request.input, {
          executionId: id, requestId: request.requestId, noteId: request.noteId, componentId: request.componentId, caller, signal: cancellation.signal,
          progress: async value => {
            if (cancellation.settling) throw new Error('Command has completed');
            progress = value;
            await this.core.writeRecord('records', `command-progress:${id}`, { value });
          },
        })));
        businessSucceeded = true;
        await cancellation.settle();
        const committedVersions = await this.synchronize?.(captured.reactive);
        if (committedVersions) await this.core.writeRecord('records', `command-progress:${id}`, { value: progress, committedVersions });
        await this.recordOutcome(id, { status: 'completed', result: captured.data as JsonValue });
      } catch (error) {
        // An attached caller may inspect the transient failure; the durable receipt
        // still records only its message and never stores an effect proposal.
        for (const listener of listeners) { try { listener(error); } catch { /* feedback must not alter the receipt */ } }
        await cancellation.settle();
        // A provider's durable evidence is authoritative, including a confirmed failure.
        // Without evidence, transport/cancel remains uncertain unless the action is idempotent.
        // Receipt status never authorizes replay of the same request.
        const rejected = isOperationRejectedError(error);
        if (!businessSucceeded && !rejected && definition.reconcile) {
          const verified = await this.core.dependencies.readonlyQuery(() => definition.reconcile!(request.input, {
            executionId: id, requestId: request.requestId, noteId: request.noteId, componentId: request.componentId, caller, signal: new AbortController().signal,
          })).catch(() => undefined);
          if (verified) {
            await this.recordOutcome(id, verified);
            return;
          }
        }
        const idempotent = !businessSucceeded && !rejected && Boolean(
          await Promise.resolve(
            typeof definition.idempotent === 'function'
              ? definition.idempotent(request.input, { noteId: request.noteId, componentId: request.componentId })
              : definition.idempotent,
          ).catch(() => false),
        );
        const message = error instanceof Error ? error.message : String(error);
        const rejectedStamp = !businessSucceeded && rejected && message.trim()
          ? failureStamp({ ...commandIdentity(request), dryRun: request.dryRun, status:'failed', error:message, repairable:'manual' })
          : undefined;
        const status = businessSucceeded ? 'completed' : (rejected || idempotent) ? 'failed' : 'ambiguous';
        await this.core.updateExecution(id, { status, ...(businessSucceeded ? { payloadDropped: true, detailExpired: true } : {}), error: message, finishedAt: Date.now(), ...(!businessSucceeded && rejected ? {repairable:'manual' as const} : !businessSucceeded && idempotent ? {repairable:'retryable' as const} : {}) },
          !businessSucceeded && rejected ? { narration: { outcome: { stage:'outcome', actor:'action', text:runText(`失败：${message}`), evidence:{error:{name:'OperationRejectedError',message:runText(message),...(rejectedStamp ? {fingerprint:rejectedStamp.fingerprint} : {}),repairable:'manual'}} } } }
          : !businessSucceeded && idempotent ? { narration: { outcome: { stage:'outcome', actor:'action', text:runText(`失败：${message}`) } } } : undefined);
      }
    }).finally(() => {
      this.active.delete(id);
    });
    run.task = task;
    this.active.set(id, run);
    // Persisting admission succeeded; execution failures are represented by the receipt.
    void task.catch(() => {});
    return { executionId: id, status: 'accepted' };
  }
  /** One projection for live, restart and late-provider evidence. Admission owns replay policy. */
  private async recordOutcome(id: string, outcome: CommandReconciliation, options: RecordWriteOptions = {}) {
    const patch = {
      error: undefined, result: undefined, interruptedAtStage: undefined,
      ...(outcome.status === 'completed' ? { fingerprint: undefined, repairable: undefined } : {}),
      ...outcome, hostInterrupted: false, finishedAt: Date.now(),
    };
    try {
      await this.core.updateExecution(id, patch, outcome.status === 'completed'
        ? { ...options, narration: { outcome: { stage: 'outcome', actor: 'action', text: resultSentence(outcome.result) } } }
        : options);
    } catch (error) {
      if (outcome.status !== 'completed') throw error;
      // The effect is confirmed. Losing its result must never authorize replay.
      await this.core.updateExecution(id, { ...patch, result: undefined, payloadDropped: true, detailExpired: true }, options);
    }
  }
  /** A worker awaiting another note must announce its wait before any delivery queue. */
  async withNoteDependency<T>(parentId: string | undefined, noteId: string, operation: () => Promise<T>): Promise<T> {
    const id = parentId ?? this.context.getStore();
    const parent = id ? this.active.get(id) : undefined;
    if (!parent) return operation();
    const target = `note:${noteId}`, source = parent.lane;
    const reaches = (from: string, seen = new Set<string>()): boolean => {
      if (from === source) return true;
      if (seen.has(from)) return false;
      seen.add(from);
      return [...(this.waits.get(from)?.keys() ?? [])].some(next => reaches(next, seen));
    };
    if (reaches(target)) throw new Error('Command dependency cycle: a note cannot wait on its own serial lane');
    let edges = this.waits.get(source);
    if (!edges) this.waits.set(source, edges = new Map());
    edges.set(target, (edges.get(target) ?? 0) + 1);
    try { return await operation(); }
    finally {
      const remaining = edges.get(target)! - 1;
      if (remaining) edges.set(target, remaining); else edges.delete(target);
      if (!edges.size) this.waits.delete(source);
    }
  }
  /** Waiting joins the host-owned task; it never polls or cancels work when a caller leaves. */
  async wait(id: string) { await this.active.get(id)?.task; }
  /** Retiring a provider stops admission first, then lets accepted effects settle. */
  async drain(names?: ReadonlySet<string>) {
    await this.admitting.drain();
    while (true) {
      const tasks = [...this.active.values()].filter(run => !names || names.has(run.name)).map(run => run.task);
      if (!tasks.length) return;
      await Promise.allSettled(tasks);
    }
  }
  async cancel(id: string) {
    this.core.dependencies.assertWritable();
    const active = this.active.get(id);
    if (!active?.cancellation.cancel(new Error('Command cancellation requested'), () => this.core.updateExecution(id, { status: 'cancel-requested' }))) return { accepted: false };
    await active.cancellation.flushCancellation();
    return { accepted: true };
  }
  async recover(signal: AbortSignal = new AbortController().signal) {
    // A crash may interrupt metadata retention before its event removes progress.
    for await (const row of this.core.scanRecords('records', { prefix: 'command-progress:command:' })) {
      const execution = await this.core.getExecutionMeta(row.key.slice('command-progress:'.length));
      if (!execution || execution.value.detailExpired) await this.core.deleteRecord('records', row.key, {expectedRevision:row.revision});
    }
    let cursor: string | undefined;
    do {
      const page = await this.core.queryExecutionMeta({ activeOnly: true, limit: 100, cursor });
      for (const row of page.rows) if (row.key.startsWith('command:') && !this.active.has(row.key)) {
        signal.throwIfAborted();
        const record=await this.core.getExecution(row.key);
        const stored=record?.value.input as {name?:string;input?:ResourceValue;caller?:RuntimeCaller} | undefined;
        const definition=stored?.name ? this.definitions.get(stored.name) : undefined;
        let verified:CommandReconciliation | undefined;
        if(definition?.reconcile && (row.value.noteId || row.value.componentId)) {
          try { verified=await this.core.dependencies.readonlyQuery(()=>definition.reconcile!(stored?.input??null,{executionId:row.key,requestId:row.key.slice('command:'.length),noteId:row.value.noteId,componentId:row.value.componentId,caller:executionCaller(stored?.caller,record?.value.locale),signal})); }
          catch { signal.throwIfAborted(); }
        }
        signal.throwIfAborted();
        const recovery = recoverReceipt(row.value.status === 'accepted' ? 'not-started' : 'possibly-started', verified);
        if (recovery.kind === 'not-started') {
          // Admitted but never started: nothing ran, so this is a clean stop, not an unknown.
          await this.core.updateExecution(row.key, { status: 'cancelled', error: '宿主重启前这次调用还没开始执行，可以直接重试', hostInterrupted: true, finishedAt: Date.now() },
            { expectedRevision: record?.revision ?? row.revision, narration: { outcome: { stage: 'outcome', actor: 'host', text: '宿主重启前这次调用还没开始执行，可以直接重试' } } });
          continue;
        }
        if (recovery.kind === 'confirmed') {
          await this.recordOutcome(row.key, recovery.result, { expectedRevision: record?.revision ?? row.revision });
          continue;
        }
        const idempotent = Boolean(
          await Promise.resolve(
            typeof definition?.idempotent === 'function'
              ? definition.idempotent(stored?.input ?? null, { noteId: row.value.noteId, componentId: row.value.componentId })
              : definition?.idempotent,
          ).catch(() => false),
        );
        const events = idempotent ? [] : await this.core.listRunEvents(row.key).catch(() => []);
        const stage = events.filter(event => event.stage !== 'outcome').length;
        await this.core.updateExecution(row.key, {...(idempotent
          ? { status: 'failed' as const, error: '宿主重启中断了上次幂等动作，可安全重跑', repairable: 'retryable' as const }
          : { status: 'ambiguous' as const, error: 'Host restarted before command completion was confirmed; inspect before retrying', interruptedAtStage: 'act' as const, repairable: 'manual' as const }), hostInterrupted: true, finishedAt: Date.now()},
          {expectedRevision:record?.revision??row.revision, ...(idempotent
            ? { narration: { outcome: { stage: 'outcome', actor: 'host', text: '宿主重启中断了上次幂等动作，可安全重跑' } } }
            : { narration: { outcome: { stage: 'outcome', actor: 'host', text: `宿主中断于第 ${stage} 段：动作已经开始执行，需要核对它是否完成` } } })});
      }
      cursor = page.nextCursor;
    } while (cursor);
  }
  /** Plugins register after the host opens. Recheck fenced receipts once their evidence reader is available. */
  async reconcileRegistered(names: ReadonlySet<string>, signal: AbortSignal = new AbortController().signal) {
    if (![...names].some(name => this.definitions.get(name)?.reconcile)) return;
    let cursor: string | undefined;
    do {
      const page = await this.core.queryExecutionMeta({status:'ambiguous',kind:'action',limit:100,cursor});
      for (const row of page.rows) {
        if (!row.key.startsWith('command:') || !row.value.hostInterrupted || this.active.has(row.key)) continue;
        signal.throwIfAborted();
        const record = await this.core.getExecution(row.key);
        const stored = record?.value.input as {name?:string;input?:ResourceValue;caller?:RuntimeCaller} | undefined;
        const definition = stored?.name && names.has(stored.name) ? this.definitions.get(stored.name) : undefined;
        if (!record || !definition?.reconcile || (!row.value.noteId && !row.value.componentId)) continue;
        let verified: CommandReconciliation | undefined;
        try {
          verified = await this.core.dependencies.readonlyQuery(()=>definition.reconcile!(stored!.input??null,{executionId:row.key,requestId:row.key.slice('command:'.length),noteId:row.value.noteId,componentId:row.value.componentId,caller:executionCaller(stored!.caller,record.value.locale),signal}));
        } catch(error) {
          signal.throwIfAborted();
          await this.core.updateExecution(row.key,{error:error instanceof Error?error.message:String(error)}, {expectedRevision:record.revision});
          continue;
        }
        signal.throwIfAborted();
        if (verified) await this.recordOutcome(row.key, verified, { expectedRevision: record.revision });
      }
      cursor = page.nextCursor;
    } while(cursor);
  }
  beginClose() { this.admitting.close(); }
  async close() {
    this.beginClose();
    await this.admitting.drain();
    for (const run of this.active.values()) run.cancellation.cancel(new Error('Host closing'));
    await Promise.allSettled([...this.active.values()].map(run => run.task));
    this.stopRetention();
  }
}

function validateCommandRequest(request: CommandRequest) {
  if (!request.requestId) throw new CommandValidationError('Command requires a non-empty requestId');
  if (request.requestId.length > COMMAND_REQUEST_ID_LIMIT) throw new CommandValidationError(`Command requestId exceeds ${COMMAND_REQUEST_ID_LIMIT} characters (${request.requestId.length})`);
  if (!request.noteId === !request.componentId) throw new CommandValidationError('Command requires exactly one owner: noteId or componentId');
}

function commandIdentity(request: CommandRequest): ExecutionIdentity {
  const noteAction = request.name === 'note.action';
  return { id: `command:${request.requestId}`, kind: 'action', ...(request.noteId ? { noteId: request.noteId } : { componentId: request.componentId }),
    ...(request.retainReceipt === false ? { retainReceipt: false } : {}), ...(!noteAction && request.caller?.sessionId ? { sessionId: request.caller.sessionId } : {}),
    input: { name: request.name, input: request.input, ...(noteAction && request.identityExpectedCodeVersion !== undefined ? {expectedCodeVersion:request.identityExpectedCodeVersion} : {}), ...(!noteAction && request.caller ? { caller: recordedCaller(request.caller) } : {}) } as unknown as JsonValue };
}

function callerLabel(caller?: RuntimeCaller): string {
  switch (caller?.kind) {
    case 'user': case 'iframe': return '你';
    case 'agent': return caller.skillCause ? 'Skill 连线' : 'Agent ';
    case 'schedule': return '计划';
    default: return '宿主';
  }
}
function actorOf(caller?: RuntimeCaller): 'user' | 'model' | 'scheduler' | 'action' | 'host' | 'engine' {
  switch (caller?.kind) {
    case 'user': case 'iframe': return 'user';
    case 'agent': return caller.skillCause ? 'engine' : 'model';
    case 'schedule': return 'scheduler';
    default: return 'host';
  }
}
function commandLabel(request: CommandRequest): string {
  const input = request.input as { name?: unknown } | null;
  return request.name === 'note.action' && typeof input?.name === 'string' ? `动作 ${input.name}` : request.name;
}
function resultSentence(data: unknown): string {
  const summary = data && typeof data === 'object' && !Array.isArray(data) ? (data as { summary?: unknown }).summary : undefined;
  return typeof summary === 'string' && summary.trim() ? summary : '完成';
}

function recordedCaller(caller?: RuntimeCaller): RuntimeCaller | undefined {
  if (!caller) return undefined;
  const {locale: _locale, ...identity} = caller;
  // Runtime authority may include host callbacks. Receipts retain only JSON identity.
  return clean(identity);
}
function executionCaller(caller: RuntimeCaller | undefined, locale: unknown): RuntimeCaller | undefined {
  return typeof locale === 'string' ? {...(caller ?? {kind:'user' as const}),locale} : caller;
}
