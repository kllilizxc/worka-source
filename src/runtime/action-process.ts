import { normalizeNodeWorkerLaunch } from './sandbox';
import { NoteActionAdmission } from './invocation-admission';
import { createHash, randomUUID } from 'node:crypto';
import { RevisionConflictError } from '../core/store-errors';
import { capabilityValidator } from './capability-validation';
import { invocationId, invocationOrigin, type InvocationRequest, type DurableTriggerEvent } from './triggers';
import { IMPORT_HOOK_BUDGET, type NoteDocumentBudget, type NoteDocuments } from '../core/note-documents';
import { parseExecutableContract, sameExecutableContract } from '../note-capabilities';
import { dryRunDbPage, dryRunDbStats } from './db-page';
import type { NoteExecutableContract } from '@dsh-workbench/runtime/internal';
import { NOTE_ABI } from '@dsh-workbench/runtime/internal';
import { AsyncLocalStorage } from 'node:async_hooks';
import { DEFAULT_RPC_MAX_FRAME_BYTES, RpcPeer, RpcError, createLineRpcTransport, waitWithSignal } from "./rpc";
import { onReadableDisconnect } from "./stdio-worker-lifecycle";
import { HostStateMirror } from "./state-sync";
import { assertWritableState } from "./state-access";
import { applyOps, type JsonOp } from "../core/json-ops";
import { admitRecordValue } from '../core/record-budget';
import { ActionSteps, TrialSteps } from './action-steps';
import type {
  AccessContext,
  ActionWorkerLaunch,
  JsonValue,
  ManagedProcess,
  ManagedProcessSpec,
  NoteRuntimeIdentity,
  ProcessExit,
  ProcessReadable,
  RuntimeCaller,
  RuntimeHost,
  StoreSnapshot,
  StoreRef,
  SubprocessExecResult,
  SubprocessExecSpec,
  Unsubscribe,
} from "./types";

interface CapabilityRequest {
  capability: string;
  executionId: string;
  stateScope?: string;
  args?: Record<string, unknown>;
}

export interface ActionProcessOptions {
  host: RuntimeHost;
  note: NoteRuntimeIdentity & { version: string };
  actionsEntry: string;
  /** ABI from the validated publication, when this worker came from a prebuilt artifact. */
  capabilityAbi?: number;
  worker: ActionWorkerLaunch;
  caller?: RuntimeCaller;
  drainTimeoutMs?: number;
  /** Per-action invoke timeout; a timed-out worker is killed and rebuilt on the next call. */
  invokeTimeoutMs?: number;
  /**
   * Resource queries may await bounded external synchronization; independent of
   * command submission.  The engine restarts the fenced worker and replays a
   * timed-out query once before reporting a WorkerTimeoutError.
   */
  queryTimeoutMs?: number;
  /** Hard UTF-8 byte limit for one line-delimited worker RPC frame. */
  maxRpcFrameBytes?: number;
  onDiagnostic?: (error: Error) => void;
}

export type ActionProcessState = "starting" | "ready" | "draining" | "stopped" | "failed";

export interface ActionProcessInfo {
  contract: NoteExecutableContract;
  state: ActionProcessState;
  note: NoteRuntimeIdentity & { version: string };
}

interface ChildProcessHandle {
  process: ManagedProcess;
  result: Promise<ProcessExit>;
  settled: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/**
 * A hung action call is fenced and its worker killed after this long; the
 * next call rebuilds the worker. Finite actions may wait for user authorization
 * or installation to finish. Startup has its own 30s deadline.
 */
const DEFAULT_INVOKE_TIMEOUT_MS = 300_000;

/** Startup evidence is untrusted output: retain the cause, not local paths or credentials. */
function startupMessage(value: string): string {
  return value.slice(0, 8192)
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/(?:https?|wss?):\/\/[^\s<>"']+/gi, '[address]')
    .replace(/\b(?:bearer\s+\S+|(?:token|password|secret|authorization|api[-_]?key)\s*[:=]\s*[^\s,;]+)/gi, '[redacted]')
    .replace(/(["'])(?:file:\/\/)?(?:[A-Za-z]:[\\/]|\/)[^"'\r\n]*\1/g, "'[path]'")
    .replace(/(^|[\s(=])(?:file:\/\/)?(?:[A-Za-z]:[\\/]|\/)[^\s<>"')]+/g, '$1[path]')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, 2048);
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${label} must be an object`);
  return value;
}

function asString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${label} must be a non-empty string`);
  return value;
}

function withAccess(value: unknown, access: AccessContext): Record<string, unknown> & { access: AccessContext } {
  // The generated process is untrusted code.  It may send an options object,
  // but it cannot widen note identity or caller scope by writing its own one.
  return { ...(isRecord(value) ? value : {}), access };
}

function timeoutPromise<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) return promise;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(message));
    }, timeoutMs);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * One isolated worker owns one activated actions module.  The privileged
 * process only sees the public action name and JSON input; all host capability
 * calls travel back over stdio RPC.
 */
export class ActionProcess {
  private readonly host: RuntimeHost;
  private readonly note: NoteRuntimeIdentity & { version: string };
  private readonly actionsEntry: string;
  private readonly capabilityAbi?: number;
  private readonly worker: ActionWorkerLaunch;
  private readonly defaultCaller: RuntimeCaller;
  private readonly drainTimeoutMs: number;
  private readonly invokeTimeoutMs: number;
  private readonly queryTimeoutMs: number;
  private readonly maxRpcFrameBytes: number;
  private readonly onDiagnostic?: (error: Error) => void;
  private onActivityChange?: () => void;
  private activeCapabilities = 0;
  private process?: ManagedProcess;
  private peer?: RpcPeer;
  private detachWorkerStdout?: Unsubscribe;
  private state: ActionProcessState = "starting";
  private contract: NoteExecutableContract = { schemaVersion: NOTE_ABI, actions: [], queries: [], events: [], model: {} };
  private activeInvocations = 0;
  private drainWaiters: Array<() => void> = [];
  private readonly subscriptions = new Map<string, { unsubscribe: Unsubscribe; executionId: string }>();
  /** Long-lived state belongs only to subscriptions; reads belong to managed calls. */
  private readonly states = new HostStateMirror();
  private readonly readScopes = new Map<string, { executionId: string; states: HostStateMirror }>();
  private stateScopeCounter = 0;
  private spawningChildren = 0;
  private readonly childProcesses = new Map<string, ChildProcessHandle>();
  /**
   * Capability requests can arrive concurrently. Keep the caller by execution id instead
   * of using mutable process-wide state, so one action cannot inherit the
   * permissions of another action.
   */
  private readonly executionCallers = new Map<string, RuntimeCaller>();
  /** What a trial invocation would have written or delivered, by execution id. */
  private readonly dryRunLogs = new Map<string, DryRunLog>();
  /** A trial's own unwritten state: later reads in the same trial see its earlier writes. */
  private readonly dryRunState = new Map<string, Map<string, StoreSnapshot & { value?: unknown }>>();
  /** A trial run's database writes (`undefined` = deleted), visible to its own later reads. */
  private readonly dryRunDb = new Map<string, Map<string, JsonValue | undefined>>();
  private readonly steps = new ActionSteps(() => this.requireDb());
  private readonly trialSteps = new Map<string, TrialSteps>();
  private executionCounter = 0;
  private readonly childAdmission = new NoteActionAdmission(1, 32, 32);
  private readonly executionTimes = new Map<string, number>();
  private nativeExecutions = new Map<string, {
    kind: 'query' | 'mutation' | 'action';
    name?: string;
    session?: Awaited<ReturnType<NoteDocuments['begin']>>;
    scheduled: InvocationRequest[];
    events: DurableTriggerEvent[];
    ordinal: number;
  }>();
  private progressCallbacks = new Map<string, (value: JsonValue) => Promise<void>>();
  private queryContexts = new Map<string, { run(operation: () => Promise<unknown>): Promise<unknown>; signal?: AbortSignal }>();
  private commandContexts = new Map<string, { run(operation: () => Promise<unknown>): Promise<unknown>; controller: AbortController }>();
  private immediateStopPromise?: Promise<void>;
  private workerKillPromise?: Promise<void>;
  private stopPromise?: Promise<void>;
  private shutdownRequested = false;

  constructor(options: ActionProcessOptions) {
    this.host = options.host;
    this.note = options.note;
    this.actionsEntry = options.actionsEntry;
    this.capabilityAbi = options.capabilityAbi;
    this.worker = options.worker;
    this.defaultCaller = options.caller ?? { kind: "system", id: options.note.id };
    this.drainTimeoutMs = options.drainTimeoutMs ?? 30_000;
    this.invokeTimeoutMs = options.invokeTimeoutMs ?? DEFAULT_INVOKE_TIMEOUT_MS;
    this.queryTimeoutMs = options.queryTimeoutMs ?? 180_000;
    this.maxRpcFrameBytes = options.maxRpcFrameBytes ?? DEFAULT_RPC_MAX_FRAME_BYTES;
    this.onDiagnostic = options.onDiagnostic;
  }

  get info(): ActionProcessInfo {
    return {
      state: this.state,
      contract: structuredClone(this.contract),
      note: { ...this.note },
    };
  }

  setActivityListener(listener: (() => void) | undefined): void {
    this.onActivityChange = listener;
  }

  /** Only host-managed activity pins a worker; detached module timers are not a background contract. */
  get idle(): boolean {
    return this.state === "ready" && this.activeInvocations === 0
      && this.activeCapabilities === 0 && this.subscriptions.size === 0
      && ![...this.childProcesses.values()].some(child => !child.settled);
  }

  async start(options: { signal?: AbortSignal; timeoutMs?: number; published?: NoteExecutableContract } = {}): Promise<ActionProcessInfo> {
    if (this.state !== "starting") throw new Error(`Cannot start action process in state ${this.state}`);
    const spec = this.createLaunchSpec();
    const deadline = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal;
    const timer = setTimeout(() => deadline.abort(new Error('后台启动超时')), options.timeoutMs ?? 30_000);
    let stderr = '';
    let detachStderr: Unsubscribe | undefined;
    const captureStderr = (chunk: string | Uint8Array) => {
      stderr = (stderr + (typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk))).slice(-8192);
    };
    const abort = () => { void this.peer?.close(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
    try {
      signal.throwIfAborted();
      this.states.clear();
      this.process = await this.host.subprocess.spawn(spec, { access: this.access(this.defaultCaller) });
      signal.throwIfAborted();
      const readable = this.process.stderr;
      if (readable?.onData) detachStderr = readable.onData(captureStderr);
      else if (readable?.on) {
        readable.on('data', captureStderr);
        detachStderr = () => { if (readable.off) readable.off('data', captureStderr); else readable.removeListener?.('data', captureStderr); };
      }
      const transport = createLineRpcTransport(this.process.stdout, this.process.stdin, (error) => {
        if (error instanceof RpcError && error.code === "frame-too-large") this.failWorker(error);
        else this.report(error);
      }, { maxFrameBytes: this.maxRpcFrameBytes });
      this.peer = new RpcPeer(transport);
      this.peer.setRequestHandler((method, params) => this.handleWorkerMessage(method, params));
      const observedProcess = this.process;
      this.detachWorkerStdout = onReadableDisconnect(observedProcess.stdout, () => {
        this.failWorker(new RpcError("Note action worker transport disconnected", "transport-closed"));
      });
      void observedProcess.wait().then((exit) => {
        if (this.shutdownRequested) return;
        const message = exit.code === 0 ? "Note action worker exited unexpectedly" : `Note action worker exited with code ${String(exit.code)}`;
        this.failWorker(new RpcError(message, "transport-closed"));
      }).catch((error) => {
        if (!this.shutdownRequested) this.failWorker(new RpcError("Could not observe note action worker exit", "transport-closed"), error);
      });
      const description = await this.peer.request<NoteExecutableContract>("describe");
      try {
        if (this.capabilityAbi !== undefined && (this.capabilityAbi !== NOTE_ABI || description?.schemaVersion !== this.capabilityAbi))
          throw new Error('Published worker ABI does not match its verified artifact manifest');
        this.contract = parseExecutableContract(description);
        if (options.published && !sameExecutableContract(this.contract, options.published))
          throw new Error("Restored worker does not match its published capability contract; reactivate the note");
      } catch (error) { throw new RpcError(error instanceof Error ? error.message : String(error), 'invalid-note-module'); }
      signal.throwIfAborted();
      // The reply can arrive in the same turn as the transport disconnect.
      if (this.state !== "starting") throw new RpcError("Note action worker stopped during startup", "transport-closed");
      this.state = "ready";
      return this.info;
    } catch (error) {
      this.state = "failed";
      await this.stopImmediately();
      if (signal.aborted) throw signal.reason;
      const cause = error instanceof Error ? error.message : String(error);
      const detail = startupMessage(stderr.slice(-2048));
      const message = startupMessage(cause);
      const failure = detail && error instanceof RpcError && ['peer-closed', 'transport-closed'].includes(error.code ?? '')
        ? `便笺后台加载失败：${detail}` : message;
      if (error instanceof RpcError) throw new RpcError(failure, error.code, error.data);
      // Native spawn/permission errors keep their host-owned class and code.
      throw error instanceof Error ? error : new Error(failure);
    } finally {
      clearTimeout(timer); signal.removeEventListener('abort', abort);
      try { await detachStderr?.(); } catch (error) {
        try { this.report(new Error(startupMessage(String(error)))); } catch { /* Cleanup diagnostics cannot replace the startup result. */ }
      }
    }
  }

  private captureCommandContext(id: string) {
    const restoreContext = AsyncLocalStorage.snapshot();
    const controller = this.commandContexts.get(id)?.controller ?? new AbortController();
    this.commandContexts.set(id, { run: operation => restoreContext(operation), controller });
    return controller;
  }

  private releaseCommandContext(id: string) {
    this.commandContexts.get(id)?.controller.abort(new Error('Note execution finished'));
    this.commandContexts.delete(id);
  }

  async query<T = JsonValue>(name: string, input: JsonValue, caller?: RuntimeCaller, options?: { signal?: AbortSignal }): Promise<T> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    if (this.state !== 'ready' || !this.peer) throw new Error('Query worker is not ready');
    const id = `query-${++this.executionCounter}`;
    const restoreContext = AsyncLocalStorage.snapshot();
    this.queryContexts.set(id, { run: operation => restoreContext(operation), signal });
    this.executionCallers.set(id, caller ?? this.defaultCaller);
    this.activeInvocations++;
    this.onActivityChange?.();
    const peer = this.peer;
    const abort = () => peer.notify('query.cancel', { executionId: id });
    try {
      return await this.withNativeExecution(id, 'query', undefined, () => this.withReadScope(id, stateScope => {
        const result = peer.request<T>('query', { name, input, executionId: id, stateScope, caller: caller ?? this.defaultCaller }, { timeoutMs: this.queryTimeoutMs, signal });
        // Send the query first. The worker installs its controller before yielding.
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
        return result;
      }));
    }
    catch (error) {
      if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      if (error instanceof RpcError && error.code === "request-timeout") {
        this.state = "failed";
        this.report(error);
        await this.stopImmediately();
      }
      throw error;
    }
    finally { signal?.removeEventListener('abort', abort); this.queryContexts.delete(id); this.executionCallers.delete(id); this.activeInvocations--; this.resolveDrainWaiters(); }
  }

  /** Isolated publication operations; they never dispatch ordinary business actions. */
  async validateModel(): Promise<void> { await this.modelOperation('model.validate'); }
  async checkModel(name: string): Promise<boolean> { return this.modelOperation<boolean>('model.check', name); }
  async afterImportModel(signal?: AbortSignal): Promise<void> {
    if (!this.contract.update?.hasAfterImport) return;
    signal?.throwIfAborted();
    if (this.state !== 'ready' || !this.peer) throw new Error('Model worker is not ready');
    const id = `model.afterImport-${++this.executionCounter}`;
    const restoreContext = AsyncLocalStorage.snapshot();
    this.queryContexts.set(id, { run: operation => restoreContext(operation), signal });
    this.executionCallers.set(id, { kind: 'system', id: 'model-after-import' });
    this.activeInvocations++; this.onActivityChange?.();
    try {
      await this.withNativeExecution(
        id,
        'mutation',
        `after-import:${randomUUID()}`,
        () => this.withReadScope(id, stateScope => this.peer!.request<null>('model.afterImport', { executionId: id, stateScope, now: this.executionTimes.get(id) }, { timeoutMs: this.invokeTimeoutMs })),
        false,
        { name: 'model.afterImport', input: null },
        IMPORT_HOOK_BUDGET,
      );
    } catch (error) {
      if (error instanceof RpcError && error.code === 'request-timeout') { this.state = 'failed'; this.report(error); await this.stopImmediately(); }
      throw error;
    } finally { this.queryContexts.delete(id); this.executionCallers.delete(id); this.activeInvocations--; this.resolveDrainWaiters(); }
  }
  private async modelOperation<T = null>(method: 'model.validate' | 'model.check', name?: string): Promise<T> {
    if (this.state !== 'ready' || !this.peer) throw new Error('Model worker is not ready');
    const id = `${method}-${++this.executionCounter}`;
    const restoreContext = AsyncLocalStorage.snapshot();
    this.queryContexts.set(id, { run: operation => restoreContext(operation) });
    this.executionCallers.set(id, { kind: 'system', id: 'model-validation' });
    this.activeInvocations++; this.onActivityChange?.();
    try { return await this.withNativeExecution(id, 'query', undefined, () => this.withReadScope(id, stateScope => this.peer!.request<T>(method, { ...(name ? {name} : {}), executionId: id, stateScope, now:this.executionTimes.get(id) }, { timeoutMs: this.queryTimeoutMs })), false, {name:method,input:{name:name ?? null}}); }
    catch (error) {
      if (error instanceof RpcError && error.code === 'request-timeout') { this.state = 'failed'; this.report(error); await this.stopImmediately(); }
      throw error;
    } finally { this.queryContexts.delete(id); this.executionCallers.delete(id); this.activeInvocations--; this.resolveDrainWaiters(); }
  }

  async invoke<T = JsonValue>(name: string, input?: JsonValue, caller?: RuntimeCaller, options: { signal?: AbortSignal; progress?: (value: JsonValue) => Promise<void> } = {}): Promise<T> {
    options.signal?.throwIfAborted();
    if (this.state !== "ready") throw new Error(`Cannot invoke action while process is ${this.state}`);
    if (!this.contract.actions.some(action => action.name === name)) throw new Error(`Unknown public action: ${name}`);
    const peer = this.peer;
    if (!peer) throw new Error("Action process is not connected");
    const executionId = `action-${++this.executionCounter}`;
    const controller = this.captureCommandContext(executionId);
    const executionCaller = { ...(caller ?? this.defaultCaller), requestId: caller?.requestId ?? this.defaultCaller.requestId ?? randomUUID() };
    this.executionCallers.set(executionId, executionCaller);
    const dryRun = (executionCaller as RuntimeCaller & { dryRun?: boolean }).dryRun === true;
    if (dryRun) this.dryRunLogs.set(executionId, { wouldWrite: [], wouldDeliver: [] });
    this.activeInvocations += 1;
    this.onActivityChange?.();
    if (options.progress) this.progressCallbacks.set(executionId, options.progress);
    const cancel = () => {
      controller.abort(options.signal?.reason ?? new Error('Command cancellation requested'));
      void peer.request('cancel', { executionId }).catch(() => {});
    };
    options.signal?.addEventListener('abort', cancel, { once: true });
    if (options.signal?.aborted) cancel();
    try {
      const kind = this.contract.actions.find(item => item.name === name)!.executionKind!;
      const result = await this.withNativeExecution(executionId, kind as 'action' | 'mutation', executionCaller.requestId,
        () => this.withReadScope(executionId, stateScope => {
          // A cancel sent during document admission has no worker invocation to interrupt yet.
          options.signal?.throwIfAborted();
          return peer.request<T>("invoke", { name, input, caller: executionCaller, executionId, stateScope, now:this.executionTimes.get(executionId) }, { timeoutMs: this.invokeTimeoutMs });
        }), dryRun, {name, input: input ?? {}});
      // A trial returns what it would have done next to the action's own result.
      return (dryRun ? { result, dryRunLog: this.dryRunLogs.get(executionId) } : result) as T;
    } catch (error) {
      if (dryRun && error && typeof error === 'object') (error as { dryRunLog?: DryRunLog }).dryRunLog = this.dryRunLogs.get(executionId);
      if (error instanceof RpcError && error.code === "request-timeout") {
        controller.abort(error);
        // The worker may be deadlocked. Fence it so the engine rebuilds a
        // fresh worker on the next call instead of failing forever.
        this.state = "failed";
        this.report(error);
        await this.stopImmediately();
      }
      throw error;
    } finally {
      options.signal?.removeEventListener('abort', cancel);
      this.releaseCommandContext(executionId);
      this.progressCallbacks.delete(executionId);
      this.executionCallers.delete(executionId);
      this.dryRunLogs.delete(executionId);
      this.dryRunState.delete(executionId);
      this.dryRunDb.delete(executionId);
      this.trialSteps.delete(executionId);
      this.steps.release(executionId);
      this.activeInvocations -= 1;
      this.resolveDrainWaiters();
    }
  }

  /** Each retry gets a fresh bounded overlay; actions with external effects never retry here. */
  private async withNativeExecution<T>(executionId: string, kind: 'query' | 'mutation' | 'action', requestId: string | undefined, operation: () => Promise<T>, trial = false, identity?: {name: string; input: JsonValue}, budgetOverride?: Readonly<NoteDocumentBudget>): Promise<T> {
    const now = Date.now();
    for (let attempt = 0; ; attempt++) {
      const documents = this.host.documents;
      const checks = kind !== 'action' ? await this.host.admitNative?.(this.access(this.executionCallers.get(executionId)!),kind) : undefined;
      if (kind !== 'action' && !documents) throw new Error('Native note document storage is unavailable');
      const session = kind === 'action' ? undefined : await documents!.begin({noteId: this.note.id, codeVersion: this.note.version,
        dataVersion: this.contract.update!.dataVersion, mode: kind, invocationId: requestId, operation: identity, checks, collections: this.contract.model?.collections ?? {},
        ...(['user','iframe'].includes(this.executionCallers.get(executionId)!.kind) ? {caller:'user' as const} : {})}, budgetOverride);
      if (session?.replayed) { const output = session.replayOutput; session.discard(); return output as T; }
      this.executionTimes.set(executionId, now);
      const state = {kind, name:identity?.name, session, scheduled: [] as InvocationRequest[], events: [] as DurableTriggerEvent[], ordinal: 0};
      this.nativeExecutions.set(executionId, state);
      try {
        const result = await operation();
        if (kind === 'mutation' && !trial) {
          const runtime = this.host.invocations;
          if (state.scheduled.length || state.events.length) {
            if (!runtime) throw new Error('Durable invocation scheduler is unavailable');
            const origin = state.events.length && !trial && await this.host.isUserOrigin?.(this.access(this.executionCallers.get(executionId)!));
            const staged = await runtime.stageEffects({invocations: state.scheduled, events: state.events}, {userOrigin:!!origin, workOrigin:this.executionCallers.get(executionId)?.workOrigin, origin:invocationOrigin(this.executionCallers.get(executionId)!)});
            session!.stageRecords(staged.writes, staged.checks);
          }
          return await session!.commit((result ?? null) as JsonValue) as T;
        }
        if (kind === 'query') await session!.finishRead();
        return result;
      } catch (error) {
        if (kind === 'action' || trial || attempt >= 3 || !(error instanceof RevisionConflictError)) throw error;
      } finally {
        this.nativeExecutions.delete(executionId);
        this.executionTimes.delete(executionId);
        session?.discard();
      }
    }
  }

  private async handleNativeCapability(capability: string, args: Record<string, unknown>, executionId: string): Promise<unknown> {
    const state = this.nativeExecutions.get(executionId);
    const caller = this.executionCallers.get(executionId);
    if (!state || !caller) throw new RpcError('Operation has completed', 'execution-not-found');
    const session = state.session;
    const collection = () => asString(args.collection, 'collection');
    const id = () => asString(args.id, 'document id');
    // Record only the collection/config target, never document IDs or values.
    const recordTrialWrite = (stateRef: string) => {
      const log = this.dryRunLogs.get(executionId);
      if (log && !log.wouldWrite.some(item => item.stateRef === stateRef && !item.path)) log.wouldWrite.push({ stateRef });
    };
    switch (capability) {
      case 'resources.snapshot': {
        if (!this.host.resources?.readPublished) throw new Error('Published resource snapshots are unavailable');
        return this.host.resources.readPublished(args.request as never, {access:this.access(caller), signal:this.queryContexts.get(executionId)?.signal});
      }
      case 'jobs.result':
      case 'jobs.cancel': {
        if(state.kind!=='action' || !this.host.jobs) throw new Error('Managed jobs are unavailable');
        if(capability==='jobs.cancel' && (caller.dryRun || caller.replay)) throw new DryRunBlockedError(capability);
        const id=asString(args.id,'managed task id');
        return capability==='jobs.result' ? this.host.jobs.result(id,{access:this.access(caller)}) : this.host.jobs.cancel(id,{access:this.access(caller)});
      }
      case 'decisions.evaluate': {
        if (state.kind !== 'action') throw new Error('Decisions are only available inside note actions');
        const req = args.request as { items?: Array<{ id: string; choices: Array<string | { value: string }>; fallback?: string }> } | undefined;
        if (caller.dryRun || caller.replay || !this.host.decide) {
          const answers = Object.fromEntries((req?.items ?? []).map(item => {
            const first = typeof item.choices?.[0] === 'string' ? item.choices[0] : item.choices?.[0]?.value ?? '';
            return [item.id, { choice: item.fallback ?? first, confidence: 0 }];
          }));
          return { answers, backend: 'degraded', degraded: true };
        }
        return this.host.decide(args.request, {
          access: this.access(caller),
          requestId: `${caller.requestId}:decide:${++state.ordinal}`,
        });
      }
      case 'jobs.infer':
      case 'jobs.runAgent': {
        if (caller.dryRun || caller.replay) throw new DryRunBlockedError(capability);
        if (state.kind !== 'action' || !this.host.jobs) throw new Error('Managed jobs are unavailable');
        if (!isRecord(args.request) || !isRecord(args.request.onComplete)) throw new Error('Invalid managed completion');
        const completion = args.request.onComplete;
        if (!this.contract.actions.some(item => item.name === completion.name && item.executionKind === completion.kind)) throw new Error('Completion is not in this publication');
        return this.host.jobs.runAgent({...args.request, ...(capability === 'jobs.infer' ? {mode:'infer'} : {})} as never, {access:this.access(caller),requestId:`${caller.requestId}:job:${++state.ordinal}`,...(state.name ? {sourceAction:state.name} : {})});
      }
      case 'data.get': return session!.get(collection(), id());
      case 'data.page': return session!.page(collection(), args.options as never);
      case 'data.count': return session!.count(collection(), args.options as never);
      case 'data.insert': { const name = collection(); const result = await session!.insert(name, args.value as never); recordTrialWrite(`db:${name}`); return result; }
      case 'data.put': { const name = collection(); await session!.put(name, id(), args.value as never); recordTrialWrite(`db:${name}`); return null; }
      case 'data.patch': { const name = collection(); await session!.patch(name, id(), args.value as never); recordTrialWrite(`db:${name}`); return null; }
      case 'data.delete': { const name = collection(); await session!.delete(name, id()); recordTrialWrite(`db:${name}`); return null; }
      case 'data.getConfig': return session ? (await session.readRecord<Record<string, JsonValue>>('states', `${this.note.id}:config`))?.value ?? this.contract.model?.config?.defaults ?? {} : (await this.host.store.read(`${this.note.id}:config`, {access:this.access(caller)})).value;
      case 'data.patchConfig': {
        const model = this.contract.model?.config;
        if (!model || !isRecord(args.value)) throw new Error('Configuration requires a declared object schema');
        const key = `${this.note.id}:config`;
        const row = await session!.readRecord<Record<string, JsonValue>>('states', key);
        const value = {...(row?.value ?? model.defaults), ...args.value};
        if (!capabilityValidator({...model.schema, required: []})(value)) throw new Error('Configuration does not match its schema');
        session!.stageRecords([{table: 'states', key, expectedRevision: row?.revision ?? null, value}]);
        recordTrialWrite(key);
        return null;
      }
      case 'operation.invoke': {
        if (state.kind !== 'action' || !isRecord(args.request)) throw new Error('Only actions can invoke local operations');
        const request = args.request;
        const name = asString(request.name, 'operation name');
        const target = request.kind === 'query' ? this.contract.queries.find(item => item.name === name) : this.contract.actions.find(item => item.name === name && item.executionKind === 'mutation');
        if (!target || request.kind !== 'query' && request.kind !== 'mutation') throw new Error('Only local queries and mutations may be invoked');
        const child = {...caller, requestId: `${caller.requestId}:child:${++state.ordinal}:${name}`};
        const options = { signal: this.commandContexts.get(executionId)!.controller.signal };
        const mergeTrial = (log: DryRunLog | undefined) => {
          const parent = this.dryRunLogs.get(executionId);
          if (!parent || !log) return;
          for (const write of log.wouldWrite) if (!parent.wouldWrite.some(item => item.stateRef === write.stateRef && item.path === write.path)) parent.wouldWrite.push(write);
          parent.wouldDeliver.push(...log.wouldDeliver);
        };
        if (request.kind === 'query') return this.childAdmission.run(this.note.id, () => this.query(name, request.input as JsonValue, child, options));
        if (!caller.dryRun) return this.childAdmission.run(this.note.id, () => this.invoke(name, request.input as JsonValue, child, options));
        try {
          const trial = await this.childAdmission.run(this.note.id, () => this.invoke<{result: JsonValue; dryRunLog: DryRunLog}>(name, request.input as JsonValue, child, options));
          mergeTrial(trial.dryRunLog);
          return trial.result;
        } catch (error) {
          if (error && typeof error === 'object') mergeTrial((error as {dryRunLog?: DryRunLog}).dryRunLog);
          throw error;
        }
      }
      case 'operation.schedule': {
        if (!isRecord(args.request)) throw new Error('Invalid scheduled invocation');
        const request = args.request;
        if (!isRecord(request.target) || !['mutation', 'action'].includes(String(request.target.kind))) throw new Error('Invalid scheduled operation');
        const reference = request.target;
        const target = this.contract.actions.find(item => item.name === reference.name && item.executionKind === reference.kind);
        if (!target) throw new Error('Scheduled target is not in this publication');
        const requestId = `${caller.requestId}:schedule:${++state.ordinal}`;
        const origin = !caller.dryRun && !caller.replay && await this.host.isUserOrigin?.(this.access(caller));
        const scheduled = {noteId: this.note.id, expectedCodeVersion: this.note.version, origin:invocationOrigin(caller), ...(origin ? {userOrigin:true} : {}), target: request.target, input: request.input, timing: request.timing, requestId, cause: caller.invocationCause ? {...caller.invocationCause, parentId:caller.invocationId, depth:caller.invocationCause.depth+1} : {workId:caller.requestId!,depth:1}} as InvocationRequest;
        state.scheduled.push(scheduled);
        return invocationId(this.note.id, requestId);
      }
      case 'events.publish': {
        const name = asString(args.name, 'event name');
        const declaration = this.contract.events.find(event => event.name === name);
        if (!declaration || !capabilityValidator(declaration.outputSchema!)(args.payload)) throw new Error('Undeclared or invalid event');
        const key = isRecord(args.options) && typeof args.options.key === 'string' ? args.options.key : `${caller.requestId}:event:${++state.ordinal}`;
        const id = createHash('sha256').update(JSON.stringify([this.note.id, name, key])).digest('hex');
        let duplicate = false;
        {
          if (!this.host.stageEvent) throw new Error('Durable business event publication is unavailable');
          const staged = await this.host.stageEvent({noteId: this.note.id, codeVersion: this.note.version, name, payload: args.payload as JsonValue, key, cause: caller.skillCause, workOrigin:caller.workOrigin, ...(['user','iframe'].includes(caller.kind) ? {caller:'user' as const} : {}), ...(caller.kind === 'user' || caller.kind === 'agent' ? {allowArchived:true as const} : {})});
          session!.stageRecords(staged.writes, staged.checks); duplicate = staged.duplicate;
        }
        state.events.push({id, source:{noteId:this.note.id}, name, payload: args.payload as JsonValue, cause: caller.invocationCause ? {...caller.invocationCause, parentId:caller.invocationId, depth:caller.invocationCause.depth+1} : {workId:caller.requestId!,depth:1}});
        return {id, duplicate};
      }
      default: throw new Error(`Unsupported native operation capability: ${capability}`);
    }
  }

  /**
   * Stop accepting new actions, let accepted work finish, and then ask the
   * worker to drain its owned subscriptions.  The timeout is a real boundary:
   * a stuck action is killed so activation/unload cannot hold the host open
   * forever.
   */
  async dispose(options: { drain?: boolean; timeoutMs?: number } = {}): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = this.disposeInternal(options);
    return this.stopPromise;
  }

  private async disposeInternal(options: { drain?: boolean; timeoutMs?: number }): Promise<void> {
    if (this.state === "stopped") return;
    this.state = "draining";
    const timeoutMs = options.timeoutMs ?? this.drainTimeoutMs;
    try {
      if (options.drain !== false) {
        await timeoutPromise(this.waitForInvocations(), timeoutMs, "Timed out draining note actions");
      }
      if (this.peer) {
        this.shutdownRequested = true;
        await timeoutPromise(this.peer.request("shutdown"), timeoutMs, "Timed out shutting down note actions");
      }
    } catch (error) {
      this.report(error instanceof Error ? error : new Error(String(error)));
    } finally {
      await this.stopImmediately();
      this.state = "stopped";
    }
  }

  private stopImmediately(): Promise<void> {
    if (this.immediateStopPromise) return this.immediateStopPromise;
    this.immediateStopPromise = this.stopImmediatelyInternal();
    return this.immediateStopPromise;
  }

  private failWorker(error: Error, diagnostic: unknown = error): void {
    if (this.state === "stopped") return;
    const unexpected = this.state !== "failed" && !this.shutdownRequested && !this.immediateStopPromise;
    if (unexpected) this.state = "failed";
    const report = (cause: unknown) => this.report(cause instanceof Error ? cause : new Error(String(cause)));
    // Reject pending calls and start termination before awaiting cleanup callbacks.
    void this.peer?.close(error).catch(report);
    if (!unexpected) return;
    void this.killWorker().catch(report);
    void this.stopImmediately().catch(report);
    report(diagnostic);
  }

  private killWorker(): Promise<void> {
    if (this.workerKillPromise) return this.workerKillPromise;
    const process = this.process;
    if (!process) return Promise.resolve();
    this.workerKillPromise = (async () => {
      try {
        await process.kill("SIGTERM");
      } catch (error) {
        this.report(error instanceof Error ? error : new Error(String(error)));
      }
      try {
        await timeoutPromise(process.wait(), 1000, 'Note worker did not exit after SIGTERM');
      } catch {
        // A JavaScript loop can prevent a cooperative signal handler from
        // running. The parent must enforce termination outside that loop.
        await Promise.resolve(process.kill("SIGKILL")).catch(error => this.report(error instanceof Error ? error : new Error(String(error))));
        await timeoutPromise(process.wait(), 2000, 'Note worker did not exit after SIGKILL').catch(error => this.report(error));
      }
      if (this.process === process) this.process = undefined;
    })();
    return this.workerKillPromise;
  }

  private async stopImmediatelyInternal(): Promise<void> {
    // Calls belong to this worker's executions, not to the shared provider.
    // Providers retain responsibility for other consumers of shared work.
    for (const { controller } of this.commandContexts.values()) controller.abort(new Error('Note action process has stopped'));
    this.states.close();
    for (const scope of this.readScopes.values()) scope.states.close();
    this.readScopes.clear();
    for (const { unsubscribe } of this.subscriptions.values()) {
      try {
        await unsubscribe();
      } catch (error) {
        this.report(error instanceof Error ? error : new Error(String(error)));
      }
    }
    this.subscriptions.clear();

    for (const child of this.childProcesses.values()) {
      try {
        await this.terminateChild(child);
      } catch (error) {
        this.report(error instanceof Error ? error : new Error(String(error)));
      }
    }
    this.childProcesses.clear();
    this.childAdmission.close();
    this.executionCallers.clear();
    this.commandContexts.clear();
    this.queryContexts.clear();

    try {
      await this.peer?.close();
    } catch (error) {
      this.report(error instanceof Error ? error : new Error(String(error)));
    }
    this.peer = undefined;
    try {
      await this.killWorker();
    } finally {
      this.detachWorkerStdout?.();
      this.detachWorkerStdout = undefined;
    }
  }

  private createLaunchSpec(): ManagedProcessSpec {
    const managed = normalizeNodeWorkerLaunch(this.worker.command,this.worker.args);
    const args = [
      ...managed.args,
      this.worker.workerEntry,
      "--module",
      this.actionsEntry,
      "--note-id",
      this.note.id,
      "--version",
      this.note.version,
      ...(this.note.stateRef === undefined ? [] : ["--state-ref", JSON.stringify(this.note.stateRef)]),
      // Both ends split and accept messages at the same frame size.
      "--max-frame-bytes",
      String(this.maxRpcFrameBytes),
    ];
    return { command: managed.command, args, cwd: this.worker.cwd, env: {...this.worker.env,...managed.env} };
  }

  private requireDb(): NonNullable<RuntimeHost["db"]> {
    if (!this.host.db) throw new Error("便笺数据库在此宿主中不可用");
    return this.host.db;
  }

  private access(caller: RuntimeCaller): AccessContext {
    return { noteId: this.note.id, version: this.note.version, caller };
  }

  private async terminateChild(child:ChildProcessHandle) {
    await Promise.resolve(child.process.kill('SIGTERM')).catch(()=>{});
    try {await timeoutPromise(child.result,1000,'Subprocess termination timed out');}
    catch {await Promise.resolve(child.process.kill('SIGKILL')).catch(()=>{});await timeoutPromise(child.result,2000,'Subprocess exit timed out').catch(error=>this.report(error));}
  }
  private async spawnChild(id: string, spec: ManagedProcessSpec, access: AccessContext): Promise<ChildProcessHandle> {
    if(this.spawningChildren+[...this.childProcesses.values()].filter(child=>!child.settled).length>=4)throw new Error('Subprocess concurrency budget exceeded');
    this.spawningChildren++;
    let process:ManagedProcess;
    try{process=await this.host.subprocess.spawn(spec,{access});}finally{this.spawningChildren--;}

    // The host spawn may finish after this worker's teardown already ran.
    if (this.immediateStopPromise || this.state === "failed" || this.state === "stopped") {
      await this.terminateChild({process,result:process.wait(),settled:false});
      throw new Error("Note action process has stopped");
    }
    const child: ChildProcessHandle = { process, result: process.wait(), settled: false };
    this.childProcesses.set(id, child);
    void child.result.then(() => { child.settled = true; this.onActivityChange?.(); },
      () => { child.settled = true; this.onActivityChange?.(); });
    return child;
  }

  private report(error: Error): void {
    this.onDiagnostic?.(error);
  }

  private async handleWorkerMessage(method: string, rawParams: unknown): Promise<unknown> {
    if (method !== "capability") throw new RpcError(`Unexpected worker request: ${method}`, "method-not-found");
    const params = asRecord(rawParams, "capability params") as unknown as CapabilityRequest;
    const capability = asString(params.capability, "capability");
    const executionId = asString(params.executionId, "executionId");
    const args = isRecord(params.args) ? params.args : {};
    // Host checkpoints authorize recovery. No author operation, query or trial
    // may inspect or mutate their reserved namespace.
    if (['db.read', 'db.write', 'db.delete'].includes(capability) && asString(args.key, 'key').startsWith('__worka:')
      || ['db.list', 'db.stats'].includes(capability) && typeof args.prefix === 'string' && args.prefix.startsWith('__worka:'))
      throw new RpcError('Reserved __worka: database key', 'reserved-database-key');
    const publicResult = (value: unknown): unknown => {
      if (capability !== 'db.list' || !isRecord(value) || !Array.isArray(value.items)) return value;
      // Keep opaque continuation even when a page contains only host rows.
      return { ...value, items: value.items.filter(item => !isRecord(item) || typeof item.key !== 'string' || !item.key.startsWith('__worka:')) };
    };
    const scope = typeof params.stateScope === "string" ? this.readScopes.get(params.stateScope) : undefined;
    const states = scope?.executionId === executionId ? scope.states : undefined;
    this.activeCapabilities++;
    this.onActivityChange?.();
    try {
      const native = this.nativeExecutions.get(executionId);
      if (native) {
        const reads = ['data.get', 'data.page', 'data.count', 'data.getConfig', ...(native.kind === 'query' ? ['resources.snapshot','notes.lookup'] : [])];
        const writes = ['data.insert', 'data.put', 'data.patch', 'data.delete', 'data.patchConfig', 'operation.schedule', 'events.publish'];
        const allowed = native.kind === 'query' ? reads : native.kind === 'mutation' ? [...reads, ...writes] : undefined;
        if (allowed && !allowed.includes(capability)) throw new RpcError(`${native.kind} cannot use ${capability}`, 'operation-capability-denied');
        if (native.kind === 'action' && (['agent.run','agent.infer','agent.followup','events.publish','subprocess.spawn','subprocess.wait','subprocess.stop'].includes(capability) || capability.startsWith('schedules.') || capability.startsWith('steps.') || capability.startsWith('data.') && capability !== 'data.getConfig' || capability.startsWith('db.') || capability.startsWith('store.') || capability === 'operation.schedule'))
          throw new RpcError('Actions access local data through runQuery/runMutation', 'operation-capability-denied');
        if (native.kind === 'query' && capability === 'notes.lookup') {
          const locator=args.query as {id?:unknown};
          if(!locator || typeof locator.id!=='string' || !locator.id || Object.keys(locator).some(key=>key!=='id'))
            throw new RpcError('Query note lookup requires one exact id', 'operation-capability-denied');
          const query=this.queryContexts.get(executionId)!;
          return query.run(async()=>{
            const options={access:this.access(this.executionCallers.get(executionId)!)};
            const own=await this.host.notes.read(this.note.id,options);
            const rows=await this.host.notes.lookup({id:locator.id as string},options);
            return rows.filter(row=>row.id===own.id || !!own.desktopId && row.desktopId===own.desktopId)
              .map(({id,name,icon,desktopId})=>({id,name,...(icon?{icon}:{}),...(desktopId?{desktopId}:{})}));
          });
        }
        if (capability.startsWith('data.') || capability.startsWith('operation.') || capability.startsWith('jobs.') || capability === 'resources.snapshot' || capability === 'events.publish' && native.kind === 'mutation') {
          const execute = () => this.handleNativeCapability(capability, args, executionId);
          const query = this.queryContexts.get(executionId);
          query?.signal?.throwIfAborted();
          const command = this.commandContexts.get(executionId);
          command?.controller.signal.throwIfAborted();
          return query ? query.run(execute) : command ? command.run(execute) : execute();
        }
      }

      if (executionId.startsWith('model.')) {
        const reads = ['store.read', 'store.readMany', 'db.read', 'db.list', 'db.stats'];
        if (!reads.includes(capability)) throw new RpcError('Model checks cannot use external capabilities', 'model-capability-denied');
      }
      const query = this.queryContexts.get(executionId);
      if (query) {
        if (!['store.read', 'store.readMany', 'db.read', 'db.list', 'db.stats', 'notes.lookup', 'notes.read', 'notes.query', 'files.info', 'files.read', 'previews.get', 'previews.list', 'resources.read'].includes(capability)) throw new RpcError('Queries cannot invoke mutation capabilities', 'query-write-denied');
        query.signal?.throwIfAborted();
        return publicResult(await waitWithSignal(query.run(() => this.handleCapability(capability, args, executionId, states, query.signal)), query.signal));
      }
      // The stdio reader can have been created by the first readonly query.
      // Each managed command owns the context of its actual caller instead.
      const command = this.commandContexts.get(executionId);
      command?.controller.signal.throwIfAborted();
      return publicResult(await (command
        ? command.run(() => this.handleCapability(capability, args, executionId, states, command.controller.signal))
        : this.handleCapability(capability, args, executionId, states)));
    } finally {
      this.activeCapabilities--;
      this.onActivityChange?.();
    }
  }

  /**
   * A trial run: writes and deliveries are recorded and answered as if they
   * succeeded; side effects that cannot be simulated stop the trial.
   */
  private async simulate(capability: string, args: Record<string, unknown>, access: AccessContext, log: DryRunLog, executionId: string): Promise<unknown> {
    const written = this.dryRunState.get(executionId) ?? new Map<string, StoreSnapshot & { value?: unknown }>();
    this.dryRunState.set(executionId, written);
    const keyOf = (ref: unknown) => typeof ref === 'string' ? ref : JSON.stringify(ref);
    if (capability === 'store.read' && written.has(keyOf(args.ref))) return written.get(keyOf(args.ref));
    if (capability === 'store.readMany' && Array.isArray(args.refs) && (args.refs as unknown[]).some(ref => written.has(keyOf(ref)))) {
      const read = await this.host.store.readMany(args.refs as StoreRef[], withAccess(args.options, access)) as unknown[];
      return read.map((entry, index) => written.get(keyOf((args.refs as unknown[])[index])) ?? entry);
    }
    if (capability === 'store.update') {
      const ref = args.ref as StoreRef;
      const request = (isRecord(args.request) ? args.request : {}) as { patch?: Record<string, unknown>; ops?: JsonOp[] };
      const patchKeys = isRecord(request.patch) ? Object.keys(request.patch) : [];
      log.wouldWrite.push({ stateRef: String(ref), ...(patchKeys.length ? { path: patchKeys.map(key => `/${key}`).join(',') } : {}) });
      const current = written.get(keyOf(ref)) ?? await this.host.store.read(ref, withAccess(args.options, access)) as StoreSnapshot & { value?: unknown };
      const value = request.ops ? applyOps(current.value, request.ops) : isRecord(current.value) && isRecord(request.patch) ? { ...current.value, ...request.patch } : current.value;
      const next = { ...current, value, revision: `${current.revision ?? 'dry'}+dry${written.size + log.wouldWrite.length}`, dryRun: true };
      written.set(keyOf(ref), next as StoreSnapshot & { value?: unknown });
      return next;
    }
    if (capability.startsWith('steps.')) {
      let steps = this.trialSteps.get(executionId);
      if (!steps) this.trialSteps.set(executionId, steps = new TrialSteps());
      return steps.handle(capability, args);
    }
    if (capability.startsWith('db.')) {
      const db = this.requireDb();
      const writes = this.dryRunDb.get(executionId) ?? new Map<string, JsonValue | undefined>();
      this.dryRunDb.set(executionId, writes);
      const key = String(args.key ?? '');
      if (capability === 'db.write' || capability === 'db.delete') {
        if (capability === 'db.write') admitRecordValue('note_db', `${access.noteId}/${key}`, { owner: access.noteId, value: args.value });
        log.wouldWrite.push({ stateRef: `db:${key}` });
        writes.set(key, capability === 'db.write' ? args.value as JsonValue : undefined);
        return capability === 'db.write' ? { revision: `dry${log.wouldWrite.length}` } : true;
      }
      if (capability === 'db.read') {
        if (writes.has(key)) { const value = writes.get(key); return value === undefined ? undefined : { value, revision: 'dry' }; }
        return db.read(key, { access });
      }
      if (capability === 'db.stats') return dryRunDbStats(db,writes,String(args.prefix ?? ''),dbListOptions(args.options,access));
      if (capability === 'db.list') {
        const options = dbListOptions(args.options, access);
        return dryRunDbPage(db, writes, String(args.prefix ?? ''), options, executionId);
      }
    }
    if (capability === 'events.publish') {
      log.wouldWrite.push({ stateRef: `skill-event:${String(args.name ?? '')}` });
      return { id: 'dry-run', duplicate: false };
    }
    if (DRY_RUN_BLOCKED.test(capability)) throw new DryRunBlockedError(capability);
    if (capability === 'slack.request' && SIDE_EFFECT_METHOD.test(String(args.method ?? ''))) throw new DryRunBlockedError(`slack ${String(args.method)}`);
    if (capability === 'extensions.request' && !READ_METHOD.test(String(args.method ?? ''))) throw new DryRunBlockedError(`${String(args.extension)}.${String(args.method)}`);
    return NOT_SIMULATED;
  }

  private async handleCapability(capability: string, args: Record<string, unknown>, executionId: string, states?: HostStateMirror, signal?: AbortSignal): Promise<unknown> {
    const caller = this.executionCallers.get(executionId);
    // A completed action can still release the resource it acquired. This
    // grants cleanup only, never renewed authority for other capabilities.
    if (capability === "store.unsubscribe") {
      const subscriptionId = asString(args.subscriptionId, "subscriptionId");
      const subscription = this.subscriptions.get(subscriptionId);
      if (!caller && subscription?.executionId !== executionId) throw new RpcError(`Unknown action execution: ${executionId}`, "execution-not-found");
      this.states.forget(`subscription:${subscriptionId}`);
      if (subscription) {
        this.subscriptions.delete(subscriptionId);
        await subscription.unsubscribe();
      }
      return { unsubscribed: true };
    }
    if (!caller) throw new RpcError(`Unknown action execution: ${executionId}`, "execution-not-found");
    const access = this.access(caller);
    if ((caller as RuntimeCaller & { replay?: boolean }).replay) refuseOutsideReplay(capability, args);
    // Trial file operations are fenced before external approval is considered.
    if ((caller.dryRun || caller.replay) && ['files.put', 'files.copySessionAttachment', 'files.remove', 'notes.call'].includes(capability)) throw new DryRunBlockedError(capability);
    // Optional legacy hosts can expose these direct adapters independently of
    // extension methods. They share the same outbound decision as note actions.
    if (capability === 'files.remove' || /^quip\.(createDocument|addToDocument|replaceInDocument|addComment|addPeople|addToFolder)$/.test(capability)
      || capability === 'slack.request' && SIDE_EFFECT_METHOD.test(String(args.method ?? ''))) {
      if (!this.host.authorizeEffect) throw new Error('这是对外操作，需要你确认');
      await this.host.authorizeEffect(access, capability === 'files.remove' ? {method:'note.files.remove',input:{noteId:this.note.id,ref:args.ref},label:'删除附件'} : undefined);
    }
    // Checked before trial runs, so a trial fails exactly where the real run would.
    if (capability === 'store.update') assertWritableState(this.note, args.ref as StoreRef);
    if (capability === 'notes.create' && isRecord(args.input) && args.input.stateRef !== undefined) assertWritableState(this.note, args.input.stateRef as StoreRef);
    const trial = this.dryRunLogs.get(executionId);
    if (trial) {
      const simulated = await this.simulate(capability, args, access, trial, executionId);
      if (simulated !== NOT_SIMULATED) return simulated;
    }
    if (capability === 'resources.read' || capability === 'resources.revalidate') { if (!this.host.resources) throw new Error('Resource host unavailable'); return this.host.resources.read(args.request as never, { access, revalidate:capability === 'resources.revalidate', ...(signal ? { signal } : {}) }); }
    if (capability === 'resources.hold') {
      if(!this.host.resources?.hold)throw new Error('Background resources unavailable');
      const id=asString(args.subscriptionId,'subscriptionId');
      if(this.subscriptions.has(id))throw new Error('Resource hold already exists');
      const release=await this.host.resources.hold(args.request as never,{access});
      this.subscriptions.set(id,{unsubscribe:release,executionId});return {held:true};
    }
    if (capability.startsWith('steps.')) return this.steps.handle(capability, args, executionId, access);
    if (capability === 'command.progress') { const report = this.progressCallbacks.get(executionId); if (!report) throw new Error('Progress is only available inside a command'); return report(args.value as JsonValue); }
    if (capability === 'events.publish') {
      if (!this.host.events) throw new Error('Node event host unavailable');
      const options = isRecord(args.options) ? args.options : {};
      const cause = isRecord(options.cause) && Array.isArray(options.cause.chain) && options.cause.chain.every(value => typeof value === 'string')
        ? { chain: options.cause.chain as string[], ...(typeof options.cause.eventId === 'string' ? { eventId: options.cause.eventId } : {}) } : undefined;
      return this.host.events.publish(asString(args.name, 'name'), args.payload as JsonValue, { access,
        ...(typeof options.key === 'string' ? { key: options.key } : {}), ...(cause ? { cause } : {}),
        ...(options.exclusive === true ? { exclusive: true } : {}) });
    }

    if (capability === 'slack.request') {
      if (!this.host.slack) throw new Error('Slack capability is unavailable');
      return this.host.slack.request(asString(args.method, 'method') as never, args.input as never, { access });
    }
    switch (capability) {
      case 'agent.prepare':
        if (!this.host.agent.prepare) throw new Error('Agent prepare capability is unavailable');
        return this.host.agent.prepare(args.request as never, withAccess(args.options, access));
      case "store.read": {
        const known = typeof args.known === "string" ? args.known : undefined;
        const baseline = states?.baseline(readChannel(args.ref), known);
        const conditional = baseline && this.host.store.readIfRevision
          ? await this.host.store.readIfRevision(args.ref as StoreRef, known!, withAccess(args.options, access)) : undefined;
        const snapshot = conditional ? ('unchanged' in conditional ? baseline! : conditional.snapshot)
          : await this.host.store.read(args.ref as StoreRef, withAccess(args.options, access));
        return states?.encode(readChannel(args.ref), snapshot as StoreSnapshot<unknown>, known) ?? snapshot;
      }
      case "store.readMany": {
        const known = Array.isArray(args.known) ? args.known : [];
        const refs = args.refs as StoreRef[];
        const baselines = refs.map((ref, index) => states?.baseline(readChannel(ref), typeof known[index] === 'string' ? known[index] : undefined));
        const conditionalRead = this.host.store.readIfRevision?.bind(this.host.store);
        const entries = conditionalRead && baselines.some(Boolean) ? await Promise.all(refs.map(async (ref, index) => {
          const baseline = baselines[index];
          if (!baseline) return (await this.host.store.readMany([ref], withAccess(args.options, access)))[0]!;
          const key = typeof ref === 'string' ? ref : ref.id;
          try {
            const result = await conditionalRead(ref, baseline.revision, withAccess(args.options, access));
            return { ref: key, snapshot: 'unchanged' in result ? baseline : result.snapshot };
          } catch (error) { return { ref: key, error: error instanceof Error ? error.message : String(error) }; }
        })) : await this.host.store.readMany(refs, withAccess(args.options, access));
        return entries.map((entry, index) => "snapshot" in entry && entry.snapshot
          ? { ...entry, snapshot: states?.encode(readChannel((args.refs as unknown[])[index]), entry.snapshot as StoreSnapshot<unknown>, typeof known[index] === "string" ? known[index] : undefined) ?? entry.snapshot }
          : entry);
      }
      case "store.update": {
        // The request was just parsed from the worker, so the store may adopt it without copying.
        const request = args.request as { ops?: unknown };
        const snapshot = await (this.host.store.update as (ref: StoreRef, request: unknown, options: unknown) => Promise<StoreSnapshot<unknown>>)(args.ref as StoreRef, args.request, { ...withAccess(args.options, access), owned: true });
        return states ? (Array.isArray(request?.ops) ? states.committed(readChannel(args.ref), snapshot) : states.encode(readChannel(args.ref), snapshot)) : snapshot;
      }
      case "db.read":
        return this.requireDb().read(asString(args.key, "key"), { access });
      case "db.write":
        return this.requireDb().write(asString(args.key, "key"), args.value as JsonValue, { access, ...(args.baseRevision === null || typeof args.baseRevision === "string" ? { baseRevision: args.baseRevision } : {}) });
      case "db.delete":
        return this.requireDb().delete(asString(args.key, "key"), { access });
      case "db.list":
        return this.requireDb().list(typeof args.prefix === "string" ? args.prefix : "", dbListOptions(args.options, access));
      case "db.stats": {
        const db = this.requireDb();
        if (!db.stats) throw new Error('Database statistics are unavailable');
        return db.stats(typeof args.prefix === "string" ? args.prefix : "", dbListOptions(args.options, access));
      }
      case "store.subscribe": {
        const subscriptionId = asString(args.subscriptionId, "subscriptionId");
        const ref = args.ref as StoreRef;
        const channel = `subscription:${subscriptionId}`;
        let active = true;
        let unsubscribe: Unsubscribe;
        try {
          unsubscribe = await this.host.store.subscribe(
            ref,
            (snapshot: StoreSnapshot) => {
              if (!active) return;
              const peer = this.peer;
              if (!peer) throw new Error("Action worker is disconnected");
              // Events of one subscription are sent in order, so each carries only what changed since the last.
              const wire = this.states.encode(channel, snapshot as StoreSnapshot<unknown>, this.states.revision(channel));
              this.activeInvocations++;
              this.onActivityChange?.();
              return this.withReadScope(executionId, stateScope => peer.request<void>("subscription.event", { subscriptionId, snapshot: wire, stateScope }))
                .catch((error: unknown) => { this.states.forget(channel); throw error; })
                .finally(() => { this.activeInvocations--; this.resolveDrainWaiters(); });
            },
            withAccess(args.options, access),
          );
        } catch (error) {
          active = false;
          this.states.forget(channel);
          throw error;
        }
        this.subscriptions.set(subscriptionId, { executionId, unsubscribe: async () => {
          active = false;
          this.states.forget(channel);
          await unsubscribe();
        } });
        return { subscribed: true };
      }
      case "agent.guidance":
        if (!this.host.agent.guidance) return undefined;
        return this.host.agent.guidance(args.request as never, withAccess(args.options, access));
      case "agent.infer":
        if(!this.host.agent.infer)throw Error("宿主尚不支持一次性推理，请更新宿主");
        return this.host.agent.infer(args.request as never, withAccess(args.options, access));
      case "agent.run":
        return this.host.agent.run(args.request as never, withAccess(args.options, access));
      case "agent.followup":
        return this.host.agent.followup(asString(args.runId, "runId"), args.input as JsonValue, withAccess(args.options, access));
      case "agent.result":
        return this.host.agent.result(asString(args.runId, "runId"), withAccess(args.options, access));
      case "agent.stop":
        if (!this.host.agent.stop) throw new Error("Agent stop capability is unavailable");
        return this.host.agent.stop(asString(args.runId, "runId"), withAccess(args.options, access));
      case 'files.copySessionAttachment':
        if (!this.host.files?.copySessionAttachment) throw new Error('Managed note files are unavailable in this environment');
        return this.host.files.copySessionAttachment(args.input as never, {access});
      case 'files.put':
        if (!this.host.files) throw new Error('Managed note files are unavailable in this environment');
        return this.host.files.put(args.input as never, {access});
      case 'files.info': case 'files.read': case 'files.remove':
        if (!this.host.files) throw new Error('Managed note files are unavailable in this environment');
        return this.host.files[capability.slice(6) as 'info'|'read'|'remove'](args.ref as never, {access});
      case 'notes.query':
        if (!this.host.notes.query) throw new Error('Authorized note queries are unavailable in this environment');
        return this.host.notes.query(args.request as never, { access, ...(signal ? { signal } : {}) });
      case 'notes.call':
        if (!this.host.notes.call) throw new Error('Authorized note actions are unavailable in this environment');
        return this.host.notes.call(args.request as never, {access});
      case "notes.lookup":
        return this.host.notes.lookup(args.query as never, withAccess(args.options, access));
      case "notes.read":
        return this.host.notes.read(asString(args.noteId, "noteId"), withAccess(args.options, access));
      case "notes.create":
        return this.host.notes.create(args.input as never, withAccess(args.options, access));
      case "notes.archive":
        if (!this.host.notes.archive) throw new Error("Notes archive capability is unavailable");
        return this.host.notes.archive(asString(args.noteId, "noteId"), withAccess(args.options, access));
      case "notes.restore":
        if (!this.host.notes.restore) throw new Error("Notes restore capability is unavailable");
        return this.host.notes.restore(asString(args.noteId, "noteId"), withAccess(args.options, access));
      case "schedules.upsert":
        return this.host.schedules.upsert(asString(args.key, "schedule key"), args.spec as never, withAccess(args.options, access));
      case "schedules.get":
        return this.host.schedules.get(asString(args.key, "schedule key"), withAccess(args.options, access));
      case "schedules.list":
        return this.host.schedules.list(withAccess(args.options, access));
      case "schedules.pause":
        return this.host.schedules.pause(asString(args.key, "schedule key"), withAccess(args.options, access));
      case "schedules.resume":
        return this.host.schedules.resume(asString(args.key, "schedule key"), withAccess(args.options, access));
      case "schedules.retry":
        if (!this.host.schedules.retry) throw new Error("Schedule retry capability is unavailable");
        return this.host.schedules.retry(asString(args.key, "schedule key"), withAccess(args.options, access));
      case "schedules.remove":
        return this.host.schedules.remove(asString(args.key, "schedule key"), withAccess(args.options, access));
      case 'notifications.send':
        if (!this.host.notifications.send) throw new Error('Notification sending is unavailable');
        return this.host.notifications.send(args.input as never, withAccess(args.options, access));
      case "notifications.archive":
        if (!this.host.notifications.archive) throw new Error("归档能力不可用");
        return this.host.notifications.archive(asString(args.key, "notification key"), withAccess(args.options, access));
      case "notifications.clear":
        if (!this.host.notifications.clear) throw new Error("恢复能力不可用");
        return this.host.notifications.clear(asString(args.key, "notification key"), withAccess(args.options, access));
      case "notifications.upsert":
        return this.host.notifications.upsert(args.spec as never, withAccess(args.options, access));
      case "notifications.markRead":
        return this.host.notifications.markRead(asString(args.key, "notification key"), withAccess(args.options, access));
      case "notifications.resolve":
        return this.host.notifications.resolve(asString(args.key, "notification key"), withAccess(args.options, access));
      case "notifications.list":
        return this.host.notifications.list(withAccess(args.options, access));
      case "previews.command":
        if(!this.host.previews?.command)throw new Error("Preview workflow capability is unavailable");
        return this.host.previews.command(asString(args.name,"preview command"),args.input as never,withAccess(args.options,access));
      case "previews.start":
        if (!this.host.previews) throw new Error("Preview capability is unavailable");
        return this.host.previews.start(args.request as never, withAccess(args.options, access));
      case "previews.get":
        if (!this.host.previews) throw new Error("Preview capability is unavailable");
        return this.host.previews.get(asString(args.key, "preview key"), withAccess(args.options, access));
      case "previews.list":
        if (!this.host.previews) throw new Error("Preview capability is unavailable");
        return this.host.previews.list(withAccess(args.options, access));
      case "previews.stop":
        if (!this.host.previews) throw new Error("Preview capability is unavailable");
        return this.host.previews.stop(asString(args.key, "preview key"), withAccess(args.options, access));
      case "previews.remove":
        if (!this.host.previews) throw new Error("Preview capability is unavailable");
        return this.host.previews.remove(asString(args.key, "preview key"), withAccess(args.options, access));
      case "extensions.request":
        if (!this.host.extensions) throw new Error("Extension capability is unavailable");
        return this.host.extensions.request(asString(args.extension, "extension"), asString(args.method, "method"), (args.input ?? {}) as Record<string, unknown>, { access, ...(args.connection === undefined ? {} : {connection: asString(args.connection, 'connection')}), ...(signal ? { signal } : {}) });
      case "quip.getDocument":
        if (!this.host.quip) throw new Error("Quip capability is unavailable");
        return this.host.quip.getDocument(args.input as never, withAccess(args.options, access));
      case "quip.createDocument":
        if (!this.host.quip) throw new Error("Quip capability is unavailable");
        return this.host.quip.createDocument(args.input as never, withAccess(args.options, access));
      case "quip.addToDocument":
        if (!this.host.quip) throw new Error("Quip capability is unavailable");
        return this.host.quip.addToDocument(args.input as never, withAccess(args.options, access));
      case "quip.replaceInDocument":
        if (!this.host.quip) throw new Error("Quip capability is unavailable");
        return this.host.quip.replaceInDocument(args.input as never, withAccess(args.options, access));
      case "quip.addComment":
        if (!this.host.quip) throw new Error("Quip capability is unavailable");
        return this.host.quip.addComment(args.input as never, withAccess(args.options, access));
      case "quip.search":
        if (!this.host.quip) throw new Error("Quip capability is unavailable");
        return this.host.quip.search(args.input as never, withAccess(args.options, access));
      case "quip.findInDocument":
        if (!this.host.quip) throw new Error("Quip capability is unavailable");
        return this.host.quip.findInDocument(args.input as never, withAccess(args.options, access));
      case "quip.listDocuments":
        if (!this.host.quip) throw new Error("Quip capability is unavailable");
        return this.host.quip.listDocuments(args.input as never, withAccess(args.options, access));
      case "quip.getDocumentsInFolder":
        if (!this.host.quip) throw new Error("Quip capability is unavailable");
        return this.host.quip.getDocumentsInFolder(args.input as never, withAccess(args.options, access));
      case "quip.addPeople":
        if (!this.host.quip) throw new Error("Quip capability is unavailable");
        return this.host.quip.addPeople(args.input as never, withAccess(args.options, access));
      case "quip.addToFolder":
        if (!this.host.quip) throw new Error("Quip capability is unavailable");
        return this.host.quip.addToFolder(args.input as never, withAccess(args.options, access));
      case "subprocess.exec": {
        // One-shot variant of spawn: run to completion and collect output.
        // Composed from the same host spawn so cwd resolution and confinement
        // stay identical. A non-zero exit is returned, never thrown, so the
        // caller can distinguish "ran, found nothing" from "could not run".
        const spec = args.spec as SubprocessExecSpec;
        const timeoutMs = typeof spec.timeoutMs === "number" && Number.isFinite(spec.timeoutMs) && spec.timeoutMs > 0 ? Math.min(spec.timeoutMs,30_000) : 30_000;
        const maxBytes = typeof spec.maxBytes === "number" && Number.isFinite(spec.maxBytes) && spec.maxBytes > 0 ? Math.min(spec.maxBytes,64*1024) : 64*1024;
        if(typeof spec.stdin==='string' && Buffer.byteLength(spec.stdin)>64*1024)throw new Error('Subprocess stdin exceeds platform budget');
        const id = crypto.randomUUID();
        const child = await this.spawnChild(id, spec, access);
        const process = child.process;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let force: ReturnType<typeof setTimeout> | undefined;
        let timedOut=false;
        timer=setTimeout(()=>{timedOut=true;void Promise.resolve(process.kill("SIGTERM")).catch(()=>{});force=setTimeout(()=>{void Promise.resolve(process.kill("SIGKILL")).catch(()=>{});},1000);},timeoutMs);
        try {
          const output = { out: Buffer.alloc(0), err: Buffer.alloc(0) };
          let truncated = false;
          const append = (stream: "out" | "err") => (chunk: string | Uint8Array) => {
            const bytes = Buffer.from(chunk);
            const remaining = maxBytes - output[stream].byteLength;
            if (bytes.byteLength > remaining) truncated = true;
            if (remaining > 0) output[stream] = Buffer.concat([output[stream], bytes.subarray(0, remaining)]);
          };
          const text = (stream: "out" | "err") => {
            // Decode after joining chunks so split UTF-8 characters stay intact.
            // Replacement characters for invalid bytes must also fit the budget.
            const encoded = Buffer.from(output[stream].toString('utf8'));
            if (encoded.byteLength > maxBytes) truncated = true;
            return new TextDecoder().decode(encoded.subarray(0, maxBytes), { stream: true });
          };
          const watch = (target: ProcessReadable | undefined, stream: "out" | "err") => {
            if (!target) return;
            const listener = append(stream);
            if (typeof target.onData === "function") target.onData(listener);
            else target.on?.("data", listener);
          };
          watch(process.stdout, "out");
          watch(process.stderr, "err");
          if (typeof spec.stdin === "string") {
            try {
              await process.stdin.write(spec.stdin);
            } catch {
              // A closed stdin surfaces through the exit code / stderr instead.
            }
          }
          // Always close stdin: a command that reads it would otherwise hang.
          await process.stdin.end?.();
          const exit = await child.result;
          return {
            exitCode: exit.code,
            ...(exit.signal === undefined ? {} : { signal: exit.signal }),
            stdout: text("out"),
            stderr: text("err"),
            timedOut,
            truncated,
          } satisfies SubprocessExecResult;
        } catch (error) {
          try { await process.kill("SIGTERM"); }
          catch (cause) { this.report(cause instanceof Error ? cause : new Error(String(cause))); }
          throw error;
        } finally {
          clearTimeout(timer);clearTimeout(force);
          if(!child.settled)await this.terminateChild(child);
          this.childProcesses.delete(id);
        }
      }
      case "subprocess.spawn": {
        const id = asString(args.id, "subprocess id");
        const spec = args.spec as ManagedProcessSpec;
        await this.spawnChild(id, spec, access);
        return { id, started: true };
      }
      case "subprocess.wait": {
        const id = asString(args.id, "subprocess id");
        const child = this.childProcesses.get(id);
        if (!child) throw new Error(`Unknown subprocess: ${id}`);
        return child.result;
      }
      case "subprocess.stop": {
        const id = asString(args.id, "subprocess id");
        const child = this.childProcesses.get(id);
        if (!child) return { accepted: false };
        await child.process.kill(typeof args.signal === "string" ? args.signal : "SIGTERM");
        return { accepted: true };
      }
      default:
        throw new RpcError(`Unknown capability: ${capability}`, "capability-not-found");
    }
  }

  /** The existing request/reply is the ownership boundary; no release RPC or expiry timer. */
  private async withReadScope<T>(executionId: string, operation: (id: string) => Promise<T>): Promise<T> {
    const id = `state-${++this.stateScopeCounter}`;
    const states = new HostStateMirror();
    this.readScopes.set(id, { executionId, states });
    try { return await operation(id); }
    finally { this.readScopes.delete(id); states.close(); }
  }

  private waitForInvocations(): Promise<void> {
    if (this.activeInvocations === 0) return Promise.resolve();
    return new Promise<void>((resolve) => this.drainWaiters.push(resolve));
  }

  private resolveDrainWaiters(): void {
    this.onActivityChange?.();
    if (this.activeInvocations !== 0) return;
    const waiters = this.drainWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }
}

/**
 * A managed worker call exceeded its deadline and the worker was terminated.
 * Read-only queries get exactly one automatic replay on a restarted worker
 * (`retried` marks that the replay itself timed out); actions are never
 * replayed because they may have side effects.  The structured `code` lets
 * callers tell the two apart without parsing the message.
 */
export class WorkerTimeoutError extends Error {
  readonly code: "query-timeout" | "action-timeout";
  readonly retried: boolean;
  readonly cause: Error;
  constructor(kind: "query" | "action", name: string, options: { retried: boolean; cause: Error; recovery?: Error }) {
    super(
      kind === "action"
        ? `Action "${name}" timed out; its worker was terminated and the call was not retried automatically because actions can have side effects. Retry it manually if it is safe to run again.`
        : options.recovery
          ? `Query "${name}" timed out and the automatic worker restart failed: ${options.recovery.message}`
          : `Query "${name}" timed out; the worker was restarted and the read replayed once, but the replay timed out too. Retry the read or reload the note.`,
    );
    this.name = "WorkerTimeoutError";
    this.code = kind === "action" ? "action-timeout" : "query-timeout";
    this.retried = options.retried;
    this.cause = options.cause;
  }
}

/** Structural because callers may hold a separate copy of this module. */
export function isWorkerTimeoutError(error: unknown): error is Error & { code: "query-timeout" | "action-timeout"; retried: boolean } {
  return error instanceof Error
    && ((error as { code?: unknown }).code === "query-timeout" || (error as { code?: unknown }).code === "action-timeout");
}

/** What a trial run would have done; returned next to the action result. */
export interface DryRunLog { wouldWrite: Array<{ stateRef: string; path?: string }>; wouldDeliver: Array<{ connectionId: string; action: string }> }

/** Thrown into a trial run at a side effect that cannot be simulated; the engine records "试跑到此为止", not a failure. */
export class DryRunBlockedError extends Error {
  readonly code = 'dry-run-blocked';
  constructor(capability: string) { super(`试跑不会执行：${capability}`); this.name = 'DryRunBlockedError'; }
}

const NOT_SIMULATED = Symbol('not-simulated');
/** Capabilities with effects outside the note's own state. */
const DRY_RUN_BLOCKED = /^(notifications\.(send|upsert|markRead|resolve|archive|clear)|schedules\.(upsert|pause|resume|retry|remove)|agent\.(run|followup|stop|prepare)|notes\.(create|archive|restore)|subprocess\.|previews\.(start|stop|remove|command)|quip\.(create|add|replace))/;
/** What a replay copy may not do: everything here reaches outside the copy's own data. */
const REPLAY_BLOCKED = /^(subprocess\.|previews\.(start|stop|remove|command)|agent\.(run|followup|prepare)|quip\.(create|add|replace))/;
function refuseOutsideReplay(capability: string, args: Record<string, unknown>): void {
  if (REPLAY_BLOCKED.test(capability)) throw new DryRunBlockedError(capability);
  if (capability === 'slack.request' && SIDE_EFFECT_METHOD.test(String(args.method ?? ''))) throw new DryRunBlockedError(`slack ${String(args.method)}`);
  if (capability === 'extensions.request' && !READ_METHOD.test(String(args.method ?? ''))) throw new DryRunBlockedError(`${String(args.extension)}.${String(args.method)}`);
}
const SIDE_EFFECT_METHOD = /post|update|delete|add|remove|set|create|invite|kick|archive|join|leave|send|upload|pin|react/i;
export const READ_METHOD = /^(get|list|read|search|find|query|fetch|describe|lookup|status)/i;

/** One channel per stored state a worker reads; object refs keep their JSON spelling. */
function readChannel(ref: unknown): string {
  return `read:${typeof ref === "string" ? ref : JSON.stringify(ref)}`;
}

/** Worker input never supplies host identity or storage implementation options. */
function dbListOptions(raw: unknown, access: AccessContext) {
  const value = isRecord(raw) ? raw : {};
  return { access,
    ...(typeof value.cursor === 'string' ? { cursor: value.cursor } : {}),
    ...(typeof value.limit === 'number' ? { limit: value.limit } : {}),
    ...(typeof value.maxBytes === 'number' ? { maxBytes: value.maxBytes } : {}),
    ...(value.anyOf !== undefined ? { anyOf: value.anyOf as import('../../sdk/runtime/src/types').DbQueryOptions['anyOf'] } : {}),
    ...(typeof value.distinct === 'string' ? { distinct: value.distinct } : {}),
    ...(value.filters !== undefined ? { filters: value.filters as import('../../sdk/runtime/src/types').DbFilter[] } : {}),
    ...(value.orderBy !== undefined ? { orderBy: value.orderBy as import('../../sdk/runtime/src/types').DbQueryOptions['orderBy'] } : {}),
    ...(value.includeRevision === true ? { includeRevision: true } : {}),
  };
}
