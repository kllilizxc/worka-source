import { NoteTriggerOwner } from './triggers';
import { NoteActionAdmission } from './invocation-admission';
import { parseExecutableContract } from '../note-capabilities';
import { capabilityValidator } from './capability-validation';
import { noteConfigRef, OperationRejectedError, NOTE_ABI } from '@dsh-workbench/runtime/internal';
import type { NoteExecutableContract } from '@dsh-workbench/runtime/internal';
import { ActionProcess, WorkerTimeoutError, type ActionProcessInfo, type ActionProcessOptions } from "./action-process";
import { RpcError, waitWithSignal } from "./rpc";
import type {
  ActionWorkerLaunch,
  JsonValue,
  NoteCodeActivation,
  NoteId,
  RuntimeCaller,
  RuntimeHost,
  StoreRef,
} from "./types";
import type { NoteBuildRequest, NoteBuildResult } from "./build";

export interface NoteBuilder {
  build(request: NoteBuildRequest): Promise<NoteBuildResult>;
}

export interface NoteActivationRequest {
  signal?: AbortSignal;
  noteId: NoteId;
  version: string;
  directory: string;
  outputDirectory: string;
  /** Optional when the caller already built immutable entries. */
  viewEntry?: string;
  actionsEntry?: string;
  /** The ABI declared by a validated prebuilt publication. */
  capabilityAbi?: number;
  stateRef?: StoreRef;
  /** Update-only: adopt the already initialized, isolated and validated worker. */
  prepared?: { process: ActionProcess; prepareLive(): Promise<void>; promote(): void };
  authorDirectory?: string;
  installedSource?: NoteCodeActivation['installedSource'];
  officialProvenance?: NoteCodeActivation['officialProvenance'];
  beforePersist?: () => Promise<void>;
  dataCommit?: NoteCodeActivation['dataCommit'];
  /** A durable publication can succeed even when a later host reply fails. */
  isCommitted?: () => Promise<boolean>;
  /** Restoring an archived/following-paused note keeps the view without automatic triggers. */
  enableSetup?: boolean;
}

export interface NoteRestoreRequest extends NoteActivationRequest {
  /** The actual worker description committed with this immutable code version. */
  published?: NoteExecutableContract;
  /** Recheck the durable publication inside the runtime lock. */
  isCurrent?: () => Promise<boolean>;
}

export interface NoteViewHandle {
  noteId: NoteId;
  kind: "custom" | "default";
  version?: string;
  entryPath?: string;
  diagnostic?: string;
}

export interface ActivationSuccess {
  ok: true;
  noteId: NoteId;
  version: string;
  view: NoteViewHandle;
  actions: string[];
  queries: string[];
  setupEnabled: boolean;
  warnings: string[];
}

export interface ActivationFailure {
  ok: false;
  noteId: NoteId;
  attemptedVersion: string;
  activeVersion?: string;
  view: NoteViewHandle;
  error: string;
}

export type ActivationResult = ActivationSuccess | ActivationFailure;

export interface ActiveNoteRuntime {
  noteId: NoteId;
  version: string;
  directory: string;
  outputDirectory: string;
  viewEntry?: string;
  actionsEntry?: string;
  process?: ActionProcess;
  contract: NoteExecutableContract;
  setupEnabled: boolean;
  stateRef?: StoreRef;
  activatedAt: string;
}

export interface NoteRuntimeEngineOptions {
  host: RuntimeHost;
  builder?: NoteBuilder;
  worker: ActionWorkerLaunch;
  drainTimeoutMs?: number;
  /** Per-action invoke timeout forwarded to each worker process. */
  invokeTimeoutMs?: number;
  queryTimeoutMs?: number;
  /** Ordinary workers retire after this much managed inactivity. Internal/test option. */
  idleTimeoutMs?: number;
  now?: () => string;
  /** Persist a successful code activation through host.notes.activate when available. */
  persistActivation?: boolean;
  onDiagnostic?: (noteId: NoteId, error: Error) => void;
  /** Read current persisted note/desktop policy at setup admission. */
  canEnableSetup?: (noteId: NoteId, directory: string) => Promise<boolean>;
}

type ActivationInput = Omit<NoteActivationRequest, "noteId">;

/**
 * Coordinates immutable note builds, on-demand workers and host-owned triggers.
 * A candidate does not replace the active runtime until its build, worker
 * startup and validation have all completed.
 */
export class NoteRuntimeEngine {
  private readonly host: RuntimeHost;
  private readonly builder?: NoteBuilder;
  private readonly worker: ActionWorkerLaunch;
  private readonly drainTimeoutMs?: number;
  private readonly invokeTimeoutMs?: number;
  private readonly queryTimeoutMs?: number;
  private readonly idleTimeoutMs: number;
  private readonly idleTimers = new Map<NoteId, ReturnType<typeof setTimeout>>();
  private readonly now: () => string;
  private readonly persistActivation: boolean;
  private readonly onDiagnostic?: (noteId: NoteId, error: Error) => void;
  private readonly canEnableSetup?: NoteRuntimeEngineOptions["canEnableSetup"];
  private readonly active = new Map<NoteId, ActiveNoteRuntime>();
  private readonly triggerOwners = new Map<NoteId, NoteTriggerOwner>();
  private readonly triggerWork = new Set<Promise<void>>();
  private readonly triggerDrains = new Map<NoteId, Promise<void>>();
  private readonly setupEpochs = new Map<NoteId, number>();
  private readonly diagnostics = new Map<NoteId, { message: string; publishedVersion?: string }>();
  private readonly triggerDiagnostics = new Map<NoteId, string>();
  private readonly actionAdmission = new NoteActionAdmission();
  private readonly dataAdmission = new NoteActionAdmission(8,32,128);
  private readonly locks = new Map<NoteId, Promise<void>>();
  private closing?: Promise<void>;

  constructor(options: NoteRuntimeEngineOptions) {
    this.host = options.host;
    this.builder = options.builder;
    this.worker = options.worker;
    this.drainTimeoutMs = options.drainTimeoutMs;
    this.invokeTimeoutMs = options.invokeTimeoutMs;
    this.queryTimeoutMs = options.queryTimeoutMs;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 30_000;
    this.now = options.now ?? (() => new Date().toISOString());
    this.persistActivation = options.persistActivation !== false;
    this.onDiagnostic = options.onDiagnostic;
    this.canEnableSetup = options.canEnableSetup;
  }

  getView(noteId: NoteId): NoteViewHandle {
    const runtime = this.active.get(noteId);
    if (runtime?.viewEntry) {
      return { noteId, kind: "custom", version: runtime.version, entryPath: runtime.viewEntry };
    }
    return { noteId, kind: "default", diagnostic: this.diagnostics.get(noteId)?.message };
  }

  getActive(noteId: NoteId): ActiveNoteRuntime | undefined {
    const runtime = this.active.get(noteId);
    return runtime ? { ...runtime, contract: structuredClone(runtime.contract) } : undefined;
  }

  getActions(noteId: NoteId): string[] {
    return this.active.get(noteId)?.contract.actions.map(action => action.name) ?? [];
  }

  getDiagnostic(noteId: NoteId): string | undefined {
    return this.triggerDiagnostics.get(noteId) ?? this.diagnostics.get(noteId)?.message;
  }

  /** Evidence belongs to the immutable publication that actually failed, not to a candidate or provider. */
  getPublishedFailure(noteId: NoteId, version: string): { version: string; message: string } | undefined {
    const diagnostic = this.diagnostics.get(noteId);
    return diagnostic?.publishedVersion === version ? { version, message: diagnostic.message } : undefined;
  }

  recordPublishedFailure(noteId: NoteId, version: string, error: unknown): void {
    this.diagnostics.set(noteId, { publishedVersion: version, message: error instanceof Error ? error.message : String(error) });
  }

  async activate(request: NoteActivationRequest): Promise<ActivationResult>;
  async activate(noteId: NoteId, request: ActivationInput): Promise<ActivationResult>;
  async activate(
    requestOrNoteId: NoteActivationRequest | NoteId,
    input?: ActivationInput,
  ): Promise<ActivationResult> {
    if (this.closing) throw new Error("Note runtime is closing");
    const request: NoteActivationRequest =
      typeof requestOrNoteId === "string" ? { noteId: requestOrNoteId, ...(input as ActivationInput) } : requestOrNoteId;
    if (!request.noteId || !request.version || !request.directory || !request.outputDirectory) {
      const attemptedVersion = request.version || "unknown";
      return {
        ok: false,
        noteId: request.noteId,
        attemptedVersion,
        activeVersion: this.active.get(request.noteId)?.version,
        view: this.getView(request.noteId),
        error: "note activation requires noteId, version, directory and outputDirectory",
      };
    }

    // Provider retirement may need an ordinary runtime call to finish. Never
    // hold admission while waiting, and do not replace its resources early.
    while (this.triggerDrains.has(request.noteId)) await this.triggerDrains.get(request.noteId);
    if (this.closing) throw new Error("Note runtime is closing");
    const epoch = this.advanceSetupEpoch(request.noteId);
    return this.withLock(request.noteId, () => this.activateLocked(request, epoch));
  }

  /** Restore the publication without starting a worker; the host owns triggers. */
  async restore(request: NoteRestoreRequest): Promise<ActivationResult> {
    if (this.closing) throw new Error("Note runtime is closing");
    while (this.triggerDrains.has(request.noteId)) await this.triggerDrains.get(request.noteId);
    const observedEpoch = this.setupEpochs.get(request.noteId) ?? 0;
    return this.withLock(request.noteId, async () => {
      if (this.closing) throw new Error("Note runtime is closing");
      const previous = this.active.get(request.noteId);
      const current = !request.isCurrent || await request.isCurrent();
      if (!current || (this.setupEpochs.get(request.noteId) ?? 0) !== observedEpoch)
        return {ok:false,noteId:request.noteId,attemptedVersion:request.version,activeVersion:previous?.version,view:this.getView(request.noteId),error:'Published note changed before restore'};
      const epoch = this.advanceSetupEpoch(request.noteId);
      let contract: NoteExecutableContract;
      try {
        if (!request.published && request.actionsEntry) throw new Error('Published worker contract is missing; reactivate the note');
        contract = request.published ? parseExecutableContract(request.published) : { schemaVersion: NOTE_ABI, actions: [], queries: [], events: [], model: {} };
      } catch (error) {
        return this.activationFailure(request, previous, error, { resumeTriggers: false, publishedVersion: request.version });
      }
      try {
        const next: ActiveNoteRuntime = {
          noteId: request.noteId, version: request.version, directory: request.directory,
          outputDirectory: request.outputDirectory, viewEntry: request.viewEntry, actionsEntry: request.actionsEntry,
          stateRef: request.stateRef ?? (await this.host.notes.read(request.noteId)).stateRef,
          contract,
          setupEnabled: Boolean(contract.triggers?.length || contract.resources?.length) && request.enableSetup !== false,
          activatedAt: this.now(),
        };
        this.clearIdleTimer(request.noteId);
        await this.stopTriggers(request.noteId);
        if (previous?.process) {
          await previous.process.dispose({ drain: true, timeoutMs: this.drainTimeoutMs });
          previous.process = undefined;
        }
        let triggers: NoteTriggerOwner | undefined;
        try { triggers = await this.enableTriggers(next, epoch); }
        catch (error) { await next.process?.dispose({ drain: false }); throw error; }
        if (request.isCurrent && !await request.isCurrent()) { await triggers?.stop(); throw new Error('Published note changed during restore'); }
        this.active.set(request.noteId, next);
        this.installTriggers(next.noteId, triggers);
        this.observeActivity(next);
        this.diagnostics.delete(request.noteId);
        return { ok: true, noteId: next.noteId, version: next.version, view: this.getView(next.noteId),
          actions: contract.actions.map(item => item.name), queries: contract.queries.map(item => item.name), setupEnabled: next.setupEnabled, warnings: [] };
      } catch (error) {
        await this.restorePrevious(previous, epoch);
        return this.activationFailure(request, previous, error, { resumeTriggers: false });
      }
    });
  }

  async query<T = JsonValue>(noteId: NoteId, name: string, input: JsonValue, caller?: RuntimeCaller, expectedCodeVersion?: string | null, options?: { signal?: AbortSignal }): Promise<T> {
    options?.signal?.throwIfAborted();
    return waitWithSignal(this.dataAdmission.run(noteId, () => this.callWorker(noteId, "queries", name, process => process.query<T>(name, input, caller, options), expectedCodeVersion, false, options?.signal)), options?.signal);
  }

  async invokeAction<T = JsonValue>(
    noteId: NoteId,
    action: string,
    input?: JsonValue,
    caller?: RuntimeCaller,
    options?: { signal?: AbortSignal; progress?: (value: JsonValue) => Promise<void> },
  ): Promise<T> {
    options?.signal?.throwIfAborted();
    const runtime = this.active.get(noteId);
    const capability = runtime?.contract.actions.find(item => item.name === action);
    // A queued action retains its authorized publication, not whichever code is current later.
    const version = caller?.expectedCodeVersion ?? runtime?.version;
    const invoke = () => this.callWorker(noteId, "actions", action, process => process.invoke<T>(action, input, caller, options), version, false, options?.signal);
    // Nested runMutation must never wait for the action which is awaiting it.
    return capability?.executionKind === 'mutation' ? this.dataAdmission.run(noteId, invoke) : this.actionAdmission.run(noteId, invoke);
  }

  async afterImport(noteId: NoteId, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (!this.active.get(noteId)?.contract.update?.hasAfterImport) return;
    await waitWithSignal(this.dataAdmission.run(noteId, async () => {
      const call = await this.withLock(noteId, async () => {
        signal?.throwIfAborted();
        if (this.closing) throw new Error('Note runtime is closing');
        const runtime = this.active.get(noteId);
        if (!runtime?.actionsEntry || !runtime.contract.update?.hasAfterImport) return undefined;
        this.clearIdleTimer(noteId);
        if (runtime.process && runtime.process.info.state !== 'ready') {
          await runtime.process.dispose({ drain: false, timeoutMs: this.drainTimeoutMs });
          runtime.process = undefined;
        }
        if (!runtime.process) await this.startProcess(runtime);
        this.observeActivity(runtime);
        signal?.throwIfAborted();
        return { result: runtime.process!.afterImportModel(signal) };
      });
      if (call) await call.result;
    }), signal);
  }

  private async callWorker<T>(noteId: NoteId, kind: "actions" | "queries", name: string, invoke: (process: ActionProcess) => Promise<T>, expectedCodeVersion?: string | null, replayed = false, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (this.closing) throw new Error("Note runtime is closing");
    const call = await this.withLock(noteId, async () => {
      signal?.throwIfAborted();
      if (this.closing) throw new Error("Note runtime is closing");
      const runtime = this.active.get(noteId);
      if (!runtime?.actionsEntry) throw new Error(`Note ${noteId} has no active ${kind}`);
      if (expectedCodeVersion !== undefined && runtime.version !== expectedCodeVersion) throw new OperationRejectedError('The target note version changed; re-authorize its current contract before invoking');
      if (!runtime.contract[kind].some(item => item.name === name)) throw new Error(`Unknown ${kind === "actions" ? "action" : "query"}: ${name}`);
      this.clearIdleTimer(noteId);
      if (runtime.process && runtime.process.info.state !== "ready") {
        await runtime.process.dispose({ drain: false, timeoutMs: this.drainTimeoutMs });
        runtime.process = undefined;
      }
      if (!runtime.process) await this.startProcess(runtime);
      this.observeActivity(runtime);
      signal?.throwIfAborted();
      // Enter ActionProcess synchronously while still holding the lifecycle
      // lock. Its existing invocation counter protects accepted work; the lock
      // is released immediately, so calls can execute concurrently.
      return { result: invoke(runtime.process!) };
    });
    try {
      return await call.result;
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof RpcError) || error.code !== "request-timeout") throw error;
      // ActionProcess has already fenced and killed the hung worker. Actions
      // can have side effects, so they are never replayed automatically.
      if (kind === "actions") throw new WorkerTimeoutError("action", name, { retried: false, cause: error });
      if (replayed || this.closing) throw new WorkerTimeoutError("query", name, { retried: true, cause: error });
      // Queries are read-only: replay once through the ordinary lazy worker
      // lifecycle. Host-owned background bindings survive worker replacement.
      return this.callWorker(noteId, kind, name, invoke, expectedCodeVersion, true, signal);
    }
  }

  async pauseSetup(noteId: NoteId, pauseProducers?: () => Promise<void>): Promise<void> {
    this.advanceSetupEpoch(noteId);
    const background = this.triggerDrains.get(noteId);
    // Providers may await admitted runtime calls. Drain outside the admission
    // lock, but make a later resume await their retirement before rebinding.
    const producers = pauseProducers && Promise.resolve().then(pauseProducers);
    if (producers) this.trackTriggerDrain(noteId, producers);
    let triggerDone: Promise<void> | undefined;
    try {
      await this.withLock(noteId, async () => {
        const runtime = this.active.get(noteId);
        if (!runtime) return;
        const owner = this.triggerOwners.get(noteId);
        try { await this.stopTriggers(noteId); }
        finally {
          triggerDone = owner?.settled;
          runtime.setupEnabled = false; this.observeActivity(runtime);
        }
      });
    } finally {
      // Queued reconciliation must leave the admission lock before draining.
      // Update validation can copy a quiescent database after pause returns.
      await Promise.all([triggerDone, producers, background]);
    }
  }

  async resumeSetup(noteId: NoteId, eligible?: (version: string) => Promise<boolean>,
    resumeProducers?: (runtime: ActiveNoteRuntime) => Promise<void>, pauseProducers?: () => Promise<void>): Promise<void> {
    if (this.closing) throw new Error("Note runtime is closing");
    const epoch = this.advanceSetupEpoch(noteId);
    const pending = await this.withLock(noteId, async () => {
      if (this.closing) throw new Error("Note runtime is closing");
      const runtime = this.active.get(noteId);
      if (!runtime || !(runtime.contract.triggers?.length || runtime.contract.resources?.length) || !this.setupCurrent(noteId, epoch)) return;
      const ready = runtime.setupEnabled && (!runtime.contract.triggers?.length || this.triggerOwners.has(noteId)) && !this.getDiagnostic(noteId);
      if (!ready) {
        await this.stopTriggers(noteId);
        runtime.setupEnabled = false;
      }
      return { runtime, epoch, ready, settled: this.triggerDrains.get(noteId) };
    });
    if (!pending) return;
    // Drain without holding the admission lock: provider cleanup may itself
    // need a runtime read. Epoch checks let pause/archive revoke this resume.
    await pending.settled;
    const admitted = await this.withLock(noteId, async () => {
      const { runtime, epoch } = pending;
      if (this.closing || this.active.get(noteId) !== runtime || !this.setupCurrent(noteId, epoch)) return;
      if (eligible && !await eligible(runtime.version)) return;
      const hasEventTriggers = Boolean(runtime.contract.triggers?.some(trigger => trigger.on.type === 'event'));
      if (!pending.ready) {
        this.clearIdleTimer(noteId);
        if (runtime.process && runtime.process.info.state !== "ready") {
          await runtime.process.dispose({ drain: false, timeoutMs: this.drainTimeoutMs });
          runtime.process = undefined;
        }
        runtime.setupEnabled = true;
        try {
          const nextOwner = await this.enableTriggers(runtime, epoch);
          if (resumeProducers && !hasEventTriggers) {
            await resumeProducers(runtime);
            if (!this.setupCurrent(noteId, epoch)) {
              await pauseProducers?.();
              await nextOwner?.stop();
              runtime.setupEnabled = false;
              return;
            }
          }
          this.installTriggers(noteId, nextOwner);
          this.triggerDiagnostics.delete(noteId);
        } catch (error) {
          this.triggerDiagnostics.set(noteId, error instanceof Error ? error.message : String(error));
          throw error;
        } finally { this.observeActivity(runtime); }
      } else if (resumeProducers && !hasEventTriggers) {
        const work = Promise.resolve().then(async () => {
          if (!this.setupCurrent(noteId, epoch) || !runtime.setupEnabled) return;
          await resumeProducers(runtime);
          if (!this.setupCurrent(noteId, epoch) || this.active.get(noteId) !== runtime) await pauseProducers?.();
        });
        this.trackTriggerDrain(noteId, work);
        return { work };
      }
      const owner = this.triggerOwners.get(noteId);
      if (!resumeProducers || !hasEventTriggers || !owner?.active || !runtime.setupEnabled) return;
      const work = Promise.resolve().then(async () => {
        await owner.ready;
        if (!this.setupCurrent(noteId, epoch) || !owner.active) return;
        await resumeProducers(runtime);
        if (!this.setupCurrent(noteId, epoch) || this.active.get(noteId) !== runtime) await pauseProducers?.();
      });
      this.trackTriggerDrain(noteId, work);
      return { work };
    });
    await admitted?.work;
  }

  async disposeNote(noteId: NoteId, options: { drain?: boolean; timeoutMs?: number; flushDeferred?: boolean } = {}): Promise<void> {
    this.advanceSetupEpoch(noteId);
    const background = this.triggerDrains.get(noteId);
    let triggerDone: Promise<void> | undefined;
    try {
      await this.withLock(noteId, async () => {
        const runtime = this.active.get(noteId);
        const owner = this.triggerOwners.get(noteId);
        this.clearIdleTimer(noteId);
        this.active.delete(noteId);
        this.triggerDiagnostics.delete(noteId);
        runtime?.process?.setActivityListener(undefined);
        try { await this.stopTriggers(noteId); }
        finally { triggerDone = owner?.settled; await runtime?.process?.dispose(options); }
      });
    } finally { await Promise.all([triggerDone, background]); }
  }

  async close(options: { drain?: boolean; timeoutMs?: number } = {}): Promise<void> {
    if (this.closing) return this.closing;
    this.actionAdmission.close();
    this.dataAdmission.close();
    for (const noteId of this.idleTimers.keys()) this.clearIdleTimer(noteId);
    this.closing = (async () => {
      // Builds register their lock before yielding, but enter active only after
      // startup. Drain those locks before taking the disposal snapshot.
      await Promise.all([...this.locks.values()]);
      const results = await Promise.allSettled([...this.active.keys()].map((noteId) => this.disposeNote(noteId, { ...options, flushDeferred: true })));
      await Promise.all([...this.triggerWork]);
      await this.actionAdmission.drain();
      await this.dataAdmission.drain();
      const errors = results.filter(result => result.status === "rejected").map(result => result.reason);
      if (errors.length) throw new AggregateError(errors, "Failed to close note runtimes");
    })();
    return this.closing;
  }

  private async activateLocked(request: NoteActivationRequest, epoch: number): Promise<ActivationResult> {
    request.signal?.throwIfAborted();
    const previous = this.active.get(request.noteId);
    this.clearIdleTimer(request.noteId);
    let stateRef = request.stateRef;
    if (stateRef === undefined) {
      try {
        stateRef = (await this.host.notes.read(request.noteId)).stateRef;
      } catch (error) {
        return this.activationFailure(request, previous, error, { resumeTriggers: false });
      }
    }
    try {
      await this.host.lifecycle?.pauseNoteTriggers?.(request.noteId);
    } catch (error) {
      return this.activationFailure(request, previous, error);
    }

    try { await this.stopTriggers(request.noteId); }
    catch (error) {
      await this.restorePrevious(previous, epoch);
      return this.activationFailure(request, previous, error);
    }

    // Tear down the old setup before installing a new one. This prevents two
    // versions from observing the same store while a build is in progress.
    // Accepted actions are drained independently; if the candidate fails we
    // rehydrate the previous worker from its immutable build entry.
    if (previous?.process) {
      await previous.process.dispose({ drain: true, timeoutMs: this.drainTimeoutMs });
      previous.process = undefined;
    }

    let built: NoteBuildResult;
    try {
      built = this.builder
        ? await this.builder.build(request)
        : {
            noteId: request.noteId,
            version: request.version,
            directory: request.directory,
            outputDirectory: request.outputDirectory,
            viewEntry: request.viewEntry,
            actionsEntry: request.actionsEntry,
            installedDependencies: false,
            commands: [],
          };
    } catch (error) {
      await this.restorePrevious(previous, epoch);
      return this.activationFailure(request, previous, error);
    }

    let nextProcess: ActionProcess | undefined;
    let nextTriggers: NoteTriggerOwner | undefined;
    let processInfo: ActionProcessInfo | undefined;
    const warnings: string[] = [];
    try {
      if (request.prepared) {
        nextProcess = request.prepared.process;
        processInfo = nextProcess.info;
        if (processInfo.state !== 'ready' || processInfo.note.id !== request.noteId || processInfo.note.version !== request.version)
          throw new Error('候选后台凭证不匹配');
        await request.prepared.prepareLive();
      } else if (built.actionsEntry) {
        nextProcess = new ActionProcess({
          host: this.host,
          note: { id: request.noteId, version: request.version, stateRef },
          actionsEntry: built.actionsEntry,
          capabilityAbi: request.capabilityAbi,
          worker: this.worker,
          drainTimeoutMs: this.drainTimeoutMs,
          invokeTimeoutMs: this.invokeTimeoutMs,
          queryTimeoutMs: this.queryTimeoutMs,
          onDiagnostic: (error) => this.report(request.noteId, error, nextProcess),
        } satisfies ActionProcessOptions);
        processInfo = await nextProcess.start({ signal: request.signal });
      }

      nextTriggers = await this.prepareTriggers({ noteId: request.noteId, version: request.version,
        contract: processInfo?.contract ?? { schemaVersion: NOTE_ABI, actions: [], queries: [], events: [], model: {} },
        setupEnabled: request.enableSetup !== false && this.setupCurrent(request.noteId, epoch)
          && (!this.canEnableSetup || await this.canEnableSetup(request.noteId, request.directory)) });
      request.signal?.throwIfAborted();
      await request.beforePersist?.();
      request.signal?.throwIfAborted();
      if (this.persistActivation && this.host.notes.activate) {
        const code: NoteCodeActivation = {
          version: request.version,
          directory: request.directory,
          ...(request.authorDirectory ? { authorDirectory: request.authorDirectory } : {}),
          ...(request.installedSource ? { installedSource: request.installedSource } : {}),
          ...(request.officialProvenance ? { officialProvenance: request.officialProvenance } : {}),
          viewEntry: built.viewEntry,
          actionsEntry: built.actionsEntry,
          contract: processInfo?.contract ?? { schemaVersion: NOTE_ABI, actions: [], queries: [], events: [], model: {} },
          ...(request.dataCommit ? {dataCommit:request.dataCommit} : {}),
        };
        await this.host.notes.activate(request.noteId, code, {
          access: { noteId: request.noteId, version: request.version, caller: { kind: "system", id: "activation" } },
        });
      }
    } catch (error) {
      if (await request.isCommitted?.().catch(() => false)) {
        warnings.push(String(error));
        this.report(request.noteId,error instanceof Error ? error : new Error(String(error)));
      } else {
        const cleanup = await Promise.allSettled([
          nextTriggers?.stop(), nextProcess?.dispose({ drain: false, timeoutMs: this.drainTimeoutMs }),
        ]);
        await this.restorePrevious(previous, epoch);
        const failures = cleanup.filter(result => result.status === 'rejected').map(result => result.reason);
        return this.activationFailure(request, previous, failures.length ? new AggregateError([error, ...failures], String(error)) : error);
      }
    }

    const next: ActiveNoteRuntime = {
      noteId: request.noteId,
      version: request.version,
      directory: request.directory,
      outputDirectory: request.outputDirectory,
      viewEntry: built.viewEntry,
      actionsEntry: built.actionsEntry,
      process: nextProcess,
      contract: processInfo?.contract ?? { schemaVersion: NOTE_ABI, actions: [], queries: [], events: [], model: {} },
      setupEnabled: Boolean(processInfo?.contract.triggers?.length || processInfo?.contract.resources?.length) && request.enableSetup !== false,
      stateRef,
      activatedAt: this.now(),
    };
    this.active.set(request.noteId, next);
    request.prepared?.promote();
    this.diagnostics.delete(request.noteId);
    this.triggerDiagnostics.delete(request.noteId);
    try {
      nextTriggers = await this.enableTriggers(next, epoch, nextTriggers);
      this.installTriggers(next.noteId, nextTriggers);
    } catch (error) {
      next.setupEnabled = false;
      await nextTriggers?.stop().catch(cause => warnings.push(String(cause)));
      warnings.push(String(error)); this.triggerDiagnostics.set(request.noteId, error instanceof Error ? error.message : String(error)); this.report(request.noteId, error instanceof Error ? error : new Error(String(error)), next.process);
    }
    this.observeActivity(next);

    try { await this.host.lifecycle?.resumeNoteTriggers?.(request.noteId); }
    catch (error) { warnings.push(String(error)); this.report(request.noteId,error instanceof Error ? error : new Error(String(error))); }
    return { ok: true, noteId: request.noteId, version: request.version, view: this.getView(request.noteId), actions: next.contract.actions.map(item => item.name), queries: next.contract.queries.map(item => item.name), setupEnabled: next.setupEnabled, warnings };
  }

  private async activationFailure(
    request: NoteActivationRequest,
    previous: ActiveNoteRuntime | undefined,
    error: unknown,
    options: { resumeTriggers?: boolean; publishedVersion?: string } = {},
  ): Promise<ActivationFailure> {
    const cause = error instanceof Error ? error : new Error(String(error));
    if (previous) this.observeActivity(previous);
    if (options.publishedVersion) this.recordPublishedFailure(request.noteId, options.publishedVersion, cause);
    else if (!this.diagnostics.get(request.noteId)?.publishedVersion) this.diagnostics.set(request.noteId, { message: cause.message });
    this.report(request.noteId, cause);
    if (options.resumeTriggers !== false) {
      try {
        await this.host.lifecycle?.resumeNoteTriggers?.(request.noteId);
      } catch (resumeError) {
        const cause = resumeError instanceof Error ? resumeError : new Error(String(resumeError));
        this.report(request.noteId, cause);
      }
    }
    return {
      ok: false,
      noteId: request.noteId,
      attemptedVersion: request.version,
      activeVersion: previous?.version,
      view: previous?.viewEntry
        ? { noteId: request.noteId, kind: "custom", version: previous.version, entryPath: previous.viewEntry, diagnostic: cause.message }
        : { noteId: request.noteId, kind: "default", diagnostic: cause.message },
      error: cause.message,
    };
  }

  private async modelConfigured(runtime: Pick<ActiveNoteRuntime, 'noteId' | 'contract'>): Promise<boolean> {
    const config = runtime.contract.model?.config;
    if (!config) return true;
    const snapshot = await this.host.store.read(noteConfigRef(runtime.noteId));
    return capabilityValidator(config.schema)(snapshot.value);
  }

  private async startProcess(runtime: ActiveNoteRuntime): Promise<void> {
    if (!runtime.actionsEntry) throw new Error(`Note ${runtime.noteId} has no worker entry`);
    const process = new ActionProcess({
      host: this.host, note: { id: runtime.noteId, version: runtime.version, stateRef: runtime.stateRef },
      actionsEntry: runtime.actionsEntry, worker: this.worker, drainTimeoutMs: this.drainTimeoutMs,
      invokeTimeoutMs: this.invokeTimeoutMs, queryTimeoutMs: this.queryTimeoutMs,
      onDiagnostic: error => this.report(runtime.noteId, error, process),
    });
    try {
      // Stored metadata restores routing eagerly; validate the real module before execution.
      await process.start({ published: runtime.contract });
      runtime.process = process;
      if (this.active.get(runtime.noteId) === runtime) this.diagnostics.delete(runtime.noteId);
    } catch (error) {
      if (this.active.get(runtime.noteId) === runtime) {
        if (error instanceof RpcError && error.code === 'invalid-note-module') this.recordPublishedFailure(runtime.noteId, runtime.version, error);
        else this.diagnostics.set(runtime.noteId, { message: error instanceof Error ? error.message : String(error) });
      }
      await process.dispose({ drain: false, timeoutMs: this.drainTimeoutMs });
      throw error;
    }
  }

  private async restorePrevious(previous: ActiveNoteRuntime | undefined, epoch: number): Promise<void> {
    if (!previous?.actionsEntry || this.closing || !previous.setupEnabled) return;
    try {
      // A failure before revocation leaves the original owner intact. A failed
      // release, conversely, must not install a second handler alongside the
      // old worker's already accepted work.
      if (this.triggerOwners.has(previous.noteId)) {
        this.observeActivity(previous);
        return;
      }
      if (previous.process) {
        await previous.process.dispose({ drain: true, timeoutMs: this.drainTimeoutMs });
        previous.process = undefined;
      }
      this.installTriggers(previous.noteId, await this.enableTriggers(previous, epoch));
      this.observeActivity(previous);
    } catch (restoreError) {
      this.report(previous.noteId, restoreError instanceof Error ? restoreError : new Error(String(restoreError)));
    }
  }

  private async prepareTriggers(runtime: Pick<ActiveNoteRuntime, 'noteId' | 'version' | 'contract' | 'setupEnabled'>): Promise<NoteTriggerOwner | undefined> {
    if (!runtime.contract.triggers?.length || !runtime.setupEnabled) return;
    if (!this.host.triggers) throw new Error('Durable trigger host is unavailable');
    return this.host.triggers.register({ noteId: runtime.noteId, codeVersion: runtime.version,
      dataVersion: runtime.contract.update?.dataVersion ?? '1', triggers: runtime.contract.triggers });
  }

  private installTriggers(noteId: NoteId, owner?: NoteTriggerOwner): void {
    this.triggerDiagnostics.delete(noteId);
    if (!owner) return;
    this.triggerOwners.set(noteId, owner);
    void owner.activate().catch(error => {
      if (this.triggerOwners.get(noteId) !== owner) return;
      this.triggerDiagnostics.set(noteId, String(error));
      this.report(noteId, error instanceof Error ? error : new Error(String(error)));
    });
  }

  private async stopTriggers(noteId: NoteId, flushDeferred = false): Promise<void> {
    const owner = this.triggerOwners.get(noteId);
    this.triggerOwners.delete(noteId);
    if (!owner) return;
    try { await owner.stop({ flushDeferred }); }
    finally {
      this.trackTriggerDrain(noteId, owner.settled);
    }
  }

  private trackTriggerDrain(noteId: NoteId, work: Promise<void>): void {
    const previous = this.triggerDrains.get(noteId);
    const settled = previous ? Promise.allSettled([previous, work]).then(results => {
      const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
      if (errors.length) throw new AggregateError(errors, 'Failed to drain note background');
    }) : work;
    this.triggerWork.add(settled);
    this.triggerDrains.set(noteId, settled);
    const release = () => {
      this.triggerWork.delete(settled);
      if (this.triggerDrains.get(noteId) === settled) this.triggerDrains.delete(noteId);
    };
    void settled.then(release, release);
  }

  private advanceSetupEpoch(noteId: NoteId): number {
    const epoch = (this.setupEpochs.get(noteId) ?? 0) + 1;
    this.setupEpochs.set(noteId, epoch);
    return epoch;
  }

  private setupCurrent(noteId: NoteId, epoch: number): boolean {
    return !this.closing && this.setupEpochs.get(noteId) === epoch;
  }

  /** All setup paths share current policy and the same revocable admission. */
  private async enableTriggers(runtime: ActiveNoteRuntime, epoch: number, owner?: NoteTriggerOwner): Promise<NoteTriggerOwner | undefined> {
    const eligible = async () => this.setupCurrent(runtime.noteId, epoch)
      && await this.modelConfigured(runtime)
      && (!this.canEnableSetup || await this.canEnableSetup(runtime.noteId, runtime.directory))
      && this.setupCurrent(runtime.noteId, epoch);
    const stop = async () => {
      runtime.setupEnabled = false;
      await owner?.stop();
      return undefined;
    };
    try {
      if (!runtime.setupEnabled || !await eligible()) return stop();
      owner ??= await this.prepareTriggers(runtime);
      if (!await eligible()) return stop();
      return owner;
    } catch (error) { await stop(); throw error; }
  }

  private clearIdleTimer(noteId: NoteId): void {
    const timer = this.idleTimers.get(noteId);
    if (timer !== undefined) clearTimeout(timer);
    this.idleTimers.delete(noteId);
  }

  private observeActivity(runtime: ActiveNoteRuntime): void {
    const process = runtime.process;
    if (!process) return;
    process.setActivityListener(() => this.scheduleIdle(runtime, process));
    this.scheduleIdle(runtime, process);
  }

  private scheduleIdle(runtime: ActiveNoteRuntime, process: ActionProcess): void {
    if (this.active.get(runtime.noteId) !== runtime || runtime.process !== process) return;
    this.clearIdleTimer(runtime.noteId);
    if (this.closing || !process.idle) return;
    const timer = setTimeout(() => {
      // A queued activation/call may replace this generation before our lock.
      if (this.idleTimers.get(runtime.noteId) !== timer) return;
      void this.withLock(runtime.noteId, async () => {
        if (this.idleTimers.get(runtime.noteId) !== timer) return;
        this.idleTimers.delete(runtime.noteId);
        if (this.closing || this.active.get(runtime.noteId) !== runtime || runtime.process !== process || !process.idle) return;
        const owner = this.triggerOwners.get(runtime.noteId);
        const intervalSoon = await owner?.intervalDueWithin(this.idleTimeoutMs);
        if (this.closing || this.active.get(runtime.noteId) !== runtime || runtime.process !== process || !process.idle || this.idleTimers.has(runtime.noteId)) return;
        if (intervalSoon && this.triggerOwners.get(runtime.noteId) === owner) {
          this.scheduleIdle(runtime, process);
          return;
        }
        process.setActivityListener(undefined);
        // dispose synchronously fences new calls. The same lock makes a call
        // arriving during shutdown wait and then boot one fresh worker.
        await process.dispose({ drain: true, timeoutMs: this.drainTimeoutMs });
        if (runtime.process === process) runtime.process = undefined;
      }).catch(error => {
        this.report(runtime.noteId, error instanceof Error ? error : new Error(String(error)));
        // A transient trigger-store failure must not leave an idle process
        // permanently without a retirement timer.
        this.scheduleIdle(runtime, process);
      });
    }, this.idleTimeoutMs);
    timer.unref?.();
    this.idleTimers.set(runtime.noteId, timer);
  }

  private report(noteId: NoteId, error: Error, process?: ActionProcess): void {
    if (process?.info.state === "failed" && this.active.get(noteId)?.process === process)
      this.diagnostics.set(noteId, { message: error.message });
    this.onDiagnostic?.(noteId, error);
  }

  private async withLock<T>(noteId: NoteId, operation: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(noteId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.locks.set(noteId, current);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.locks.get(noteId) === current) this.locks.delete(noteId);
    }
  }
}
