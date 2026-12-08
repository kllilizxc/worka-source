import { dbAccess } from "./db-access";
import { AsyncLocalStorage } from "node:async_hooks";
import { basename, dirname } from "node:path";
import { loadSandboxedModule, type SandboxedNoteModule } from './sandbox';
import type { NoteExecutableContract } from '@dsh-workbench/runtime/internal';
import type { QueryContext, NativeExecutionContext, ExecutionKind } from '@dsh-workbench/runtime/internal';
import { mutateWithRetry, noteFilesClient } from '@dsh-workbench/runtime/internal';
import { RpcPeer, createLineRpcTransport, waitWithSignal } from "./rpc";
import { bindStdioWorkerProcess, onReadableDisconnect, terminateOwnProcessGroup } from "./stdio-worker-lifecycle";
import { StaleStateError, WorkerStateCache, type WireSnapshot } from "./state-sync";
import type {
  ActionContext,
  ActionNotes,
  ActionSubprocess,
  AccessContext,
  AgentHost,
  JsonValue,
  ManagedProcessSpec,
  NoteRuntimeIdentity,
  NotificationHost,
  ProcessExit,
  PreviewHost,
  QuipHost,
  RemoteSubprocess,
  RuntimeCaller,
  StoreRef,
  ScheduleHost,
  StoreHost,
  StoreSnapshot,
  SubprocessExecResult,
  SubprocessExecSpec,
  Unsubscribe,
} from "./types";

interface WorkerTransportOptions {
  stdin: Parameters<typeof createLineRpcTransport>[0];
  stdout: Parameters<typeof createLineRpcTransport>[1];
  stderr?: { write(chunk: string): void };
  /** The host's frame size; larger messages travel as fragments. */
  maxFrameBytes?: number;
}

interface WorkerOptions extends WorkerTransportOptions {
  modulePath: string;
  note: NoteRuntimeIdentity;
  caller?: RuntimeCaller;
}

interface CapabilityRequest {
  capability: string;
  /** Internal correlation id used to bind host permissions to one execution. */
  executionId: string;
  stateScope?: string;
  args?: Record<string, unknown>;
}

interface InvokeRequest {
  now?: number;
  name: string;
  input?: JsonValue;
  caller?: RuntimeCaller;
  /** Internal correlation id; never exposed through ActionContext. */
  executionId: string;
  stateScope: string;
}

interface SubscriptionEvent {
  stateScope: string;
  subscriptionId: string;
  snapshot: WireSnapshot;
}

type ReadScope = { id: string; states: WorkerStateCache; active: boolean };
type ReadScopes = AsyncLocalStorage<ReadScope>;

function capabilityCall(peer: RpcPeer, executionId: string, scopes: ReadScopes, signal?: AbortSignal): Call {
  return <T>(capability: string, args: Record<string, unknown> = {}): Promise<T> => {
    const scope = scopes.getStore();
    return peer.request<T>("capability", { capability, executionId, args, ...(scope?.active ? { stateScope: scope.id } : {}) } satisfies CapabilityRequest, { signal });
  };
}

type Call = <T>(capability: string, args?: Record<string, unknown>) => Promise<T>;

/** One channel per stored state this worker reads; matches the host's naming. */
function readChannel(ref: unknown): string {
  return `read:${typeof ref === "string" ? ref : JSON.stringify(ref)}`;
}

/**
 * Store reads and updates that exchange only what changed with the host. The
 * active managed call holds its own baseline; callers always get their own copy.
 */
export function stateAccess(call: Call, scopes: ReadScopes) {
  // Captured action contexts may also be used by detached timers. Those calls
  // remain correct without giving the long-lived context any state ownership.
  const uncached = new WorkerStateCache();
  uncached.close();
  const read = async (ref: StoreRef, options?: unknown): Promise<StoreSnapshot<any>> => {
    const states = scopes.getStore()?.states ?? uncached;
    const channel = readChannel(ref);
    const receiver = states.receiver(channel);
    const known = receiver.known;
    try {
      return receiver.accept(await call<WireSnapshot>("store.read", { ref, options, ...(known ? { known } : {}) })) as StoreSnapshot<any>;
    } catch (error) {
      if (!(error instanceof StaleStateError)) throw error;
      return states.accept(channel, await call<WireSnapshot>("store.read", { ref, options })) as StoreSnapshot<any>;
    }
  };
  const readMany = async (refs: StoreRef[], options?: unknown): Promise<any[]> => {
    const states = scopes.getStore()?.states ?? uncached;
    const receivers = refs.map(ref => states.receiver(readChannel(ref)));
    const entries = await call<Array<{ ref: string; snapshot?: WireSnapshot; error?: string }>>("store.readMany", { refs, options, known: receivers.map(receiver => receiver.known ?? null) });
    return Promise.all(entries.map(async (entry, index) => {
      if (!entry.snapshot) return entry;
      try { return { ...entry, snapshot: receivers[index]!.accept(entry.snapshot) }; }
      catch (error) {
        if (!(error instanceof StaleStateError)) throw error;
        return { ...entry, snapshot: await read(refs[index]!, options) };
      }
    }));
  };
  const update = async (ref: StoreRef, request: { baseRevision: string; patch: Record<string, unknown>; ops?: Array<{path: unknown[]; value?: unknown}> }, options?: unknown): Promise<StoreSnapshot<any>> => {
    const states = scopes.getStore()?.states ?? uncached;
    const channel = readChannel(ref);
    if (request.ops) {
      if (request.ops.length !== 1 || request.ops[0]?.path.length !== 0) throw new Error('Bound state update requires one complete root replacement');
      const prepared = states.prepareReplacement(channel, request.baseRevision, request.ops[0].value);
      const wire = await call<WireSnapshot>('store.update', { ref, request: { baseRevision: request.baseRevision, ops: prepared.ops }, options });
      return states.commit(channel, wire, prepared.value) as StoreSnapshot<any>;
    }
    const prepared = states.prepare(channel, request.baseRevision, request.patch as never);
    if (!prepared) return states.accept(channel, await call<WireSnapshot>("store.update", { ref, request, options })) as StoreSnapshot<any>;
    const wire = await call<WireSnapshot>("store.update", { ref, request: { baseRevision: request.baseRevision, ops: prepared.ops }, options });
    return states.commit(channel, wire, prepared.value) as StoreSnapshot<any>;
  };
  return { read, readMany, update };
}


type WorkerSubscription = {
  listener: (snapshot: StoreSnapshot) => void | Promise<void>;
  queue: Promise<void>;
};

const defaultCaller: RuntimeCaller = { kind: "system" };

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function asString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${label} must be a non-empty string`);
  return value;
}

function asCaller(value: unknown, fallback: RuntimeCaller): RuntimeCaller {
  if (value === undefined) return fallback;
  const record = asRecord(value, "caller");
  const kind = record.kind;
  if (
    kind !== "user" &&
    kind !== "agent" &&
    kind !== "schedule" &&
    kind !== "iframe" &&
    kind !== "system"
  ) {
    throw new Error("caller.kind is invalid");
  }
  return {
    kind,
    ...(typeof record.requestId === 'string' ? { requestId: record.requestId } : {}),
    ...(record.skillCause && typeof record.skillCause === 'object' && !Array.isArray(record.skillCause)
      && Array.isArray((record.skillCause as { chain?: unknown }).chain)
      && (record.skillCause as { chain: unknown[] }).chain.every(value => typeof value === 'string')
      ? { skillCause: { chain: [...(record.skillCause as { chain: string[] }).chain],
          ...(typeof (record.skillCause as { eventId?: unknown }).eventId === 'string'
            ? { eventId: (record.skillCause as { eventId: string }).eventId } : {}) } } : {}),
    ...(record.scheduleModel ? { scheduleModel: record.scheduleModel as RuntimeCaller["scheduleModel"] } : {}),
    ...(typeof record.scheduleId === "string" ? { scheduleId: record.scheduleId } : {}),
    ...(typeof record.id === "string" ? { id: record.id } : {}),
    ...(typeof record.sessionId === "string" ? { sessionId: record.sessionId } : {}),
    ...(typeof record.locale === "string" ? { locale: record.locale } : {}),
    ...(record.dryRun === true ? { dryRun: true } : {}),
    ...(record.replay === true ? { replay: true } : {}),
  };
}

function capabilityError(name: string): Error {
  return new Error(`Unknown action capability: ${name}`);
}

/**
 * Builds the small capability object exposed to generated actions.  Every
 * method remains an RPC request; the generated module never gets a reference
 * to the host object or to a native process handle.
 */
function createActionContext(
  peer: RpcPeer,
  note: NoteRuntimeIdentity,
  caller: RuntimeCaller,
  executionId: string,
  subscriptions: Map<string, WorkerSubscription>,
  counters: { subscription: number; subprocess: number },
  states: WorkerStateCache,
  readScopes: ReadScopes,
  validateEvent: (name: string, payload: JsonValue) => Promise<JsonValue>,
): ActionContext {
  let notificationSequence = 0;
  const call = capabilityCall(peer, executionId, readScopes);
  const synced = stateAccess(call, readScopes);
  const db = dbAccess(call);

  const access = (): AccessContext => ({
    noteId: note.id,
    version: note.version ?? "unknown",
    caller,
  });

  const store: StoreHost = {
    read: (ref, options) =>
      synced.read(ref, { ...options, access: options?.access ?? access() }),
    readMany: (refs, options) =>
      synced.readMany(refs, { ...options, access: options?.access ?? access() }),
    update: (ref, request, options) =>
      synced.update(ref, request as never, { ...options, access: options?.access ?? access() }),
    mutate: (ref, fn, options) =>
      mutateWithRetry(store, ref, fn, { ...options, access: options?.access ?? access() }),
    subscribe: async (ref, listener, options): Promise<Unsubscribe> => {
      const subscriptionId = `subscription-${++counters.subscription}`;
      subscriptions.set(subscriptionId, { listener: listener as WorkerSubscription["listener"], queue: Promise.resolve() });
      try {
        await call("store.subscribe", {
          subscriptionId,
          ref,
          options: { ...options, access: options?.access ?? access() },
        });
      } catch (error) {
        subscriptions.delete(subscriptionId);
        states.forget(`subscription:${subscriptionId}`);
        throw error;
      }
      return async () => {
        const subscription = subscriptions.get(subscriptionId);
        if (!subscription) return;
        subscriptions.delete(subscriptionId);
        states.forget(`subscription:${subscriptionId}`);
        try { await call("store.unsubscribe", { subscriptionId }); }
        finally { await subscription.queue; }
      };
    },
  };

  const agent: AgentHost = {
    guidance: (request, options) => call("agent.guidance", { request, options: { ...options, access: access() } }),
    infer: (request, options) => call("agent.infer", {request,options:{...options,access:access()}}),
    prepare: (request, options) => call('agent.prepare', { request, options: { ...options, access: access() } }),
    run: (request, options) =>
      call("agent.run", { request, options: { ...options, access: options?.access ?? access() } }),
    followup: (runId, input, options) =>
      call("agent.followup", { runId, input, options: { ...options, access: options?.access ?? access() } }),
    result: (runId, options) =>
      call("agent.result", { runId, options: { ...options, access: options?.access ?? access() } }),
    stop: (runId, options) =>
      call("agent.stop", { runId, options: { ...options, access: options?.access ?? access() } }),
  };

  const notes: ActionNotes = {
    query: request => call('notes.query', {request}),
    call: request => call('notes.call', {request}),
    lookup: (query, options) =>
      call("notes.lookup", { query, options: { ...options, access: options?.access ?? access() } }),
    read: (noteId, options) =>
      call("notes.read", { noteId, options: { ...options, access: options?.access ?? access() } }),
    create: (input, options) =>
      call("notes.create", { input, options: { ...options, access: options?.access ?? access() } }),
    archive: (noteId, options) =>
      call("notes.archive", { noteId, options: { ...options, access: options?.access ?? access() } }),
    restore: (noteId, options) =>
      call("notes.restore", { noteId, options: { ...options, access: options?.access ?? access() } }),
  };

  const schedules: ScheduleHost = {
    upsert: (key, spec, options) =>
      call("schedules.upsert", { key, spec, options: { ...options, access: options?.access ?? access() } }),
    get: (key, options) =>
      call("schedules.get", { key, options: { ...options, access: options?.access ?? access() } }),
    list: (options) => call("schedules.list", { options: { ...options, access: options?.access ?? access() } }),
    pause: (key, options) =>
      call("schedules.pause", { key, options: { ...options, access: options?.access ?? access() } }),
    resume: (key, options) =>
      call("schedules.resume", { key, options: { ...options, access: options?.access ?? access() } }),
    retry: (key, options) =>
      call("schedules.retry", { key, options: { ...options, access: options?.access ?? access() } }),
    remove: (key, options) =>
      call("schedules.remove", { key, options: { ...options, access: options?.access ?? access() } }),
  };

  const notifications: NotificationHost = {
    send: (input, options) => call('notifications.send', { input, options: { ...options, access: options?.access ?? access() } }),
    archive: (key, options) => call("notifications.archive", { key, options: { ...options, access: options?.access ?? access() } }),
    clear: (key, options) => call("notifications.clear", { key, options: { ...options, access: options?.access ?? access() } }),
    upsert: (spec, options) =>
      call("notifications.upsert", { spec, options: { ...options, access: options?.access ?? access() } }),
    markRead: (key, options) =>
      call("notifications.markRead", { key, options: { ...options, access: options?.access ?? access() } }),
    resolve: (key, options) =>
      call("notifications.resolve", { key, options: { ...options, access: options?.access ?? access() } }),
    list: (options) =>
      call("notifications.list", { options: { ...options, access: options?.access ?? access() } }),
  };

  const previews: PreviewHost = {
    command:(name,input,options)=>call("previews.command",{name,input,options:{...options,access:options?.access??access()}}),
    start: (request, options) =>
      call("previews.start", { request, options: { ...options, access: options?.access ?? access() } }),
    get: (key, options) =>
      call("previews.get", { key, options: { ...options, access: options?.access ?? access() } }),
    list: (options) => call("previews.list", { options: { ...options, access: options?.access ?? access() } }),
    stop: (key, options) =>
      call("previews.stop", { key, options: { ...options, access: options?.access ?? access() } }),
    remove: (key, options) =>
      call("previews.remove", { key, options: { ...options, access: options?.access ?? access() } }),
  };

  const extensions = { request: (extension: string, method: string, input?: Record<string, unknown>, options?: {connection?: string}) => call('extensions.request', { extension, method, input, ...(options?.connection === undefined ? {} : {connection: options.connection}) }) };
  const slack = { request: (method: string, input?: Record<string, any>) => call('slack.request', { method, input }) };
  const quip: QuipHost = {
    getDocument: (input, options) =>
      call("quip.getDocument", { input, options: { ...options, access: options?.access ?? access() } }),
    createDocument: (input, options) =>
      call("quip.createDocument", { input, options: { ...options, access: options?.access ?? access() } }),
    addToDocument: (input, options) =>
      call("quip.addToDocument", { input, options: { ...options, access: options?.access ?? access() } }),
    replaceInDocument: (input, options) =>
      call("quip.replaceInDocument", { input, options: { ...options, access: options?.access ?? access() } }),
    addComment: (input, options) =>
      call("quip.addComment", { input, options: { ...options, access: options?.access ?? access() } }),
    search: (input, options) =>
      call("quip.search", { input, options: { ...options, access: options?.access ?? access() } }),
    findInDocument: (input, options) =>
      call("quip.findInDocument", { input, options: { ...options, access: options?.access ?? access() } }),
    listDocuments: (input, options) =>
      call("quip.listDocuments", { input, options: { ...options, access: options?.access ?? access() } }),
    getDocumentsInFolder: (input, options) =>
      call("quip.getDocumentsInFolder", { input, options: { ...options, access: options?.access ?? access() } }),
    addPeople: (input, options) =>
      call("quip.addPeople", { input, options: { ...options, access: options?.access ?? access() } }),
    addToFolder: (input, options) =>
      call("quip.addToFolder", { input, options: { ...options, access: options?.access ?? access() } }),
  };

  const subprocess: ActionSubprocess = {
    spawn: async (spec: ManagedProcessSpec): Promise<RemoteSubprocess> => {
      const id = `subprocess-${++counters.subprocess}`;
      await call("subprocess.spawn", { id, spec, access: access() });
      return {
        id,
        wait: () => call<ProcessExit>("subprocess.wait", { id, access: access() }),
        stop: (signal) => call("subprocess.stop", { id, signal, access: access() }),
      };
    },
    exec: (spec: SubprocessExecSpec) =>
      call<SubprocessExecResult>("subprocess.exec", { spec, access: access() }),
  };

  const context: ActionContext = { files: noteFilesClient(call), resources:{read:request=>call('resources.read',{request}),revalidate:request=>call('resources.revalidate',{request}),hold:async request=>{const subscriptionId=`resource-hold-${++counters.subscription}`;subscriptions.set(subscriptionId,{listener:()=>{},queue:Promise.resolve()});try{await call('resources.hold',{subscriptionId,request});}catch(error){subscriptions.delete(subscriptionId);throw error;}return async()=>{if(!subscriptions.delete(subscriptionId))return;await call('store.unsubscribe',{subscriptionId});};}}, note: { id: note.id, version: note.version ?? "unknown", stateRef: note.stateRef }, caller, ...(caller.dryRun || caller.replay ? { replay: true as const } : {}), events: { publish: async (name, payload, options) => {
      context.signal?.throwIfAborted();
      const value = await validateEvent(name, payload);
      // Cancellation during asynchronous validation cannot begin a new delivery.
      context.signal?.throwIfAborted();
      return call('events.publish', { name, payload: value, options });
    } }, store, db, steps: {
      claim: scope => call('steps.claim', { scope }),
      read: (scope, name, options) => call('steps.read', { scope, name, supportsStarted: options?.supportsStarted }),
      write: async (scope, name, record) => { await call('steps.write', { scope, name, record }); },
      clear: async scope => { await call('steps.clear', { scope }); },
    }, notify: input => call('notifications.send', { input, options: { requestId: `${caller.requestId ?? executionId}:notify:${++notificationSequence}` } }), agent, notes, schedules, notifications, previews, extensions, quip, slack, subprocess };
  return context;
}

/** Queries construct only read capabilities; no action context is allocated. */
function createNativeContext(peer: RpcPeer, note: NoteRuntimeIdentity, executionId: string, readScopes: ReadScopes, executionKind: ExecutionKind, signal?: AbortSignal): NativeExecutionContext & {note: NoteRuntimeIdentity; signal?: AbortSignal} {
  const call = capabilityCall(peer, executionId, readScopes, signal);
  const data = Object.freeze({
    get: (collection: string, id: string) => call<any>('data.get', {collection, id}),
    page: (collection: string, options?: unknown) => call<any>('data.page', {collection, options}),
    count: (collection: string, options?: unknown) => call<number>('data.count', {collection, options}),
    getConfig: () => call<any>('data.getConfig'),
    ...(executionKind === 'mutation' ? {
      insert: (collection: string, value: unknown) => call<string>('data.insert', {collection, value}),
      put: (collection: string, id: string, value: unknown) => call<void>('data.put', {collection, id, value}),
      patch: (collection: string, id: string, value: unknown) => call<void>('data.patch', {collection, id, value}),
      delete: (collection: string, id: string) => call<void>('data.delete', {collection, id}),
      patchConfig: (value: unknown) => call<void>('data.patchConfig', {value}),
    } : {}),
  });
  return { note: Object.freeze({...note}), signal, executionKind,
    data: executionKind === 'action' ? {getConfig: data.getConfig} as NativeExecutionContext['data'] : data,
    ...(executionKind === 'action' ? {invoke: request => call<any>('operation.invoke', {request}), decide: (request: unknown) => call<any>('decisions.evaluate', {request}), jobs: {infer: (request: unknown) => call<any>('jobs.infer', {request}),runAgent: (request: unknown) => call<any>('jobs.runAgent', {request}),result:(id:string)=>call<any>('jobs.result',{id}),cancel:(id:string)=>call<any>('jobs.cancel',{id})}} : {}),
    ...(executionKind === 'mutation' ? {schedule: request => call<string>('operation.schedule', {request})} : {}),
  };
}
function createQueryContext(peer: RpcPeer, note: NoteRuntimeIdentity, executionId: string, readScopes: ReadScopes, signal?: AbortSignal): QueryContext {
  const call = capabilityCall(peer, executionId, readScopes, signal);
  return {...createNativeContext(peer, note, executionId, readScopes, 'query', signal), notes:{lookup:(query:unknown)=>call('notes.lookup',{query})}, resources: {read: (request: unknown) => call('resources.snapshot', {request})}} as unknown as QueryContext;
}

/**
 * Start the worker side of the action protocol.  This function is used by the
 * built worker entry and is also exported for embedders that provide their own
 * standard-stdio process wrapper.
 */
function notePackageDirectory(modulePath: string): string {
  const dir = dirname(modulePath);
  const tail = basename(dir);
  const root = tail === '.build' || tail === 'worka-prebuilt' ? dirname(dir) : dir;
  return root.replaceAll('\\', '/');
}

export async function startActionWorker(options: WorkerOptions): Promise<void> {
  const workerNote = Object.freeze({ ...options.note, directory: notePackageDirectory(options.modulePath) }) as NoteRuntimeIdentity & { directory: string };
  const transport = createLineRpcTransport(options.stdin, options.stdout, (error, line) => {
    try {
      options.stderr?.write(`dsh action worker protocol error: ${error.message}${line ? ` (${line})` : ""}\n`);
    } catch {
      // Diagnostics must not break the worker protocol.
    }
  }, { maxFrameBytes: options.maxFrameBytes });
  const peer = new RpcPeer(transport);
  const subscriptions = new Map<string, WorkerSubscription>();
  const states = new WorkerStateCache();
  const readScopes = new AsyncLocalStorage<ReadScope>();
  const withReadScope = async <T>(id: unknown, operation: () => T | Promise<T>, signal?: AbortSignal): Promise<T> => {
    const scope: ReadScope = { id: asString(id, "stateScope"), states: new WorkerStateCache(), active: true };
    try { return await waitWithSignal(Promise.resolve(readScopes.run(scope, operation)), signal); }
    finally { scope.active = false; scope.states.close(); }
  };
  const activeActions = new Set<Promise<unknown>>();
  const commandControllers = new Map<string, AbortController>();
  const queryControllers = new Map<string, AbortController>();
  let loading: Promise<SandboxedNoteModule> | undefined;
  let closed = false;
  const counters = { subscription: 0, subprocess: 0 };

  const loadModule = async (): Promise<SandboxedNoteModule> => {
    loading ??= loadSandboxedModule(options.modulePath);
    return loading;
  };

  let contract: NoteExecutableContract | undefined;
  const describe = async (): Promise<NoteExecutableContract> => {
    if (!contract) contract = await (await loadModule()).describe();
    return contract;
  };
  const validateEvent = async (name: string, payload: JsonValue): Promise<JsonValue> => (await loadModule()).validateEvent(name,payload);
  const closeWorker = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await Promise.all([...subscriptions.values()].map((subscription) => subscription.queue));
    subscriptions.clear();
    states.close();
    await Promise.allSettled([...activeActions]);
    await peer.close();
  };

  const requestHandler = async (method: string, rawParams: unknown): Promise<unknown> => {
    if (method === "subscription.event") {
      const params = asRecord(rawParams, "subscription event") as unknown as SubscriptionEvent;
      const subscriptionId = asString(params.subscriptionId, "subscriptionId");
      const subscription = subscriptions.get(subscriptionId);
      if (!subscription) return undefined;
      // Applied on arrival: events of one subscription reach the worker in the order the host sent them.
      const snapshot = states.accept(`subscription:${subscriptionId}`, params.snapshot);
      const event = subscription.queue.then(() => withReadScope(params.stateScope, () => subscription.listener(snapshot as StoreSnapshot)));
      // Keep later notifications independent after a listener failure, while
      // returning the original promise so the host can observe the failure.
      subscription.queue = event.catch((error) => {
        try {
          options.stderr?.write(`dsh action subscription error: ${error instanceof Error ? error.message : String(error)}\n`);
        } catch {
          // Ignore diagnostics failure.
        }
      });
      return event;
    }

    if (method === "describe") return describe();

    if (method === 'model.validate' || method === 'model.check' || method === 'model.afterImport') {
      const loaded = await loadModule();
      const params = asRecord(rawParams, 'model operation');
      const executionId = asString(params.executionId, 'executionId');
      const run = async () => {
        if (method === 'model.afterImport') {
          const context = {
            ...createNativeContext(peer, workerNote, executionId, readScopes, 'mutation', undefined),
            caller: { kind: 'system' as const, id: 'model-after-import' },
            events: { publish: async () => undefined },
          };
          return loaded.model('afterImport', context, undefined, { now: typeof params.now === 'number' ? params.now : undefined });
        }
        const context = createQueryContext(peer, workerNote, executionId, readScopes);
        if (method === 'model.check') return loaded.model('check',context,asString(params.name, 'check name'));
        return loaded.model('validate',context);
      };
      const operation = withReadScope(params.stateScope, run);
      activeActions.add(operation);
      try { return await operation; } finally { activeActions.delete(operation); }
    }

    if (method === 'query') {
      const params = asRecord(rawParams, 'query params') as unknown as InvokeRequest;
      const executionId = asString(params.executionId, 'executionId');
      const controller = new AbortController();
      queryControllers.set(executionId, controller);
      const operation = waitWithSignal((async () => {
        const loaded = await loadModule();
        controller.signal.throwIfAborted();
        await describe();
        const name = asString(params.name, 'query name');
        if (!contract!.queries.some(query => query.name === name)) throw new Error(`Unknown query: ${name}`);
        controller.signal.throwIfAborted();
        const context = createQueryContext(peer, workerNote, executionId, readScopes, controller.signal);
        return withReadScope(params.stateScope, () => loaded.execute(name, params.input, context), controller.signal);
      })(), controller.signal);
      activeActions.add(operation);
      try { return await operation; } finally { activeActions.delete(operation); queryControllers.delete(executionId); }
    }

    if (method === 'query.cancel') {
      const params = asRecord(rawParams, 'query cancel params');
      queryControllers.get(asString(params.executionId, 'executionId'))?.abort();
      return { accepted: true };
    }

    if (method === 'cancel') {
      const params = asRecord(rawParams, 'cancel params');
      commandControllers.get(asString(params.executionId, 'executionId'))?.abort(new Error('Command cancellation requested'));
      return { accepted: true };
    }
    if (method === "invoke") {
      const params = asRecord(rawParams, "invoke params") as unknown as InvokeRequest;
      const name = asString(params.name, "action name");
      const executionId = asString(params.executionId, "executionId");
      const commandController = new AbortController();
      // Even an already-loaded module yields: register before that boundary so
      // a cancel arriving in the same transport chunk cannot be lost.
      commandControllers.set(executionId, commandController);
      const actionPromise = (async () => {
        const loaded = await loadModule();
        commandController.signal.throwIfAborted();
        await describe();
        const kind = contract!.actions.find(action => action.name === name)?.executionKind;
        if (kind !== "action" && kind !== "mutation") {
          throw new Error(`Unknown public action: ${name}`);
        }
        commandController.signal.throwIfAborted();
        const caller = asCaller(params.caller, options.caller ?? defaultCaller);
        const context = kind === 'action'
          ? Object.assign(createActionContext(peer, workerNote, caller, executionId, subscriptions, counters, states, readScopes, validateEvent), createNativeContext(peer, workerNote, executionId, readScopes, kind, commandController.signal))
          : { ...createNativeContext(peer, workerNote, executionId, readScopes, kind, commandController.signal), caller,
              events: {publish: async (name: string, payload: JsonValue, options?: {key?: string}) => capabilityCall(peer, executionId, readScopes, commandController.signal)('events.publish', {name, payload: await validateEvent(name, payload), options})} };
        Object.assign(context, { signal: commandController.signal, progress: (value: JsonValue) => peer.request('capability', { capability: 'command.progress', executionId, args: { value } }) });
        return withReadScope(params.stateScope, () => loaded.execute(name, params.input, context,{now:params.now}));
      })();
      activeActions.add(actionPromise);
      try {
        return await actionPromise;
      } finally {
        activeActions.delete(actionPromise);
        commandControllers.delete(executionId);
      }
    }

    if (method === "shutdown") {
      // Let RpcPeer write the response before closing the transport.
      setTimeout(() => void closeWorker(), 0);
      return { stopped: true };
    }

    throw capabilityError(method);
  };

  peer.setRequestHandler(requestHandler);
  // The describe request owns module loading and its error response. An eager
  // unobserved import here could exit before that response reaches the host.

  // Keep the worker alive until its stdio closes.  The peer receives shutdown
  // as an RPC request and closes the transport then; this wait only matters
  // for the standalone launcher.
  await waitForReadableClose(options.stdin);
  await closeWorker();
}

async function waitForReadableClose(readable: WorkerTransportOptions["stdin"]): Promise<void> {
  if (readable.on) {
    await new Promise<void>((resolve) => {
      onReadableDisconnect(readable, resolve);
    });
  }
}

function parseArgv(argv: string[]): { modulePath: string; note: NoteRuntimeIdentity; maxFrameBytes?: number } {
  const moduleIndex = argv.indexOf("--module");
  const modulePath = moduleIndex >= 0 ? argv[moduleIndex + 1] : undefined;
  if (!modulePath) throw new Error("action worker requires --module <path>");
  const noteIdIndex = argv.indexOf("--note-id");
  const versionIndex = argv.indexOf("--version");
  const noteId = noteIdIndex >= 0 ? argv[noteIdIndex + 1] : "unknown-note";
  const version = versionIndex >= 0 ? argv[versionIndex + 1] : "unknown-version";
  if (!noteId || !version) throw new Error("action worker requires note identity");
  const stateRefIndex = argv.indexOf("--state-ref");
  let stateRef: NoteRuntimeIdentity["stateRef"];
  if (stateRefIndex >= 0) {
    const encoded = argv[stateRefIndex + 1];
    if (!encoded) throw new Error("action worker requires a value after --state-ref");
    try {
      const parsed: unknown = JSON.parse(encoded);
      if (typeof parsed === "string" || (typeof parsed === "object" && parsed !== null && typeof (parsed as { id?: unknown }).id === "string")) {
        stateRef = parsed as NoteRuntimeIdentity["stateRef"];
      } else {
        throw new Error("state reference must be a string or object with id");
      }
    } catch (error) {
      throw new Error(`invalid action worker state reference: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const frameIndex = argv.indexOf("--max-frame-bytes");
  const maxFrameBytes = frameIndex >= 0 ? Number(argv[frameIndex + 1]) : undefined;
  if (maxFrameBytes !== undefined && (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes <= 0)) throw new Error("action worker requires a positive --max-frame-bytes");
  return { modulePath, note: { id: noteId, version, ...(stateRef === undefined ? {} : { stateRef }) }, ...(maxFrameBytes === undefined ? {} : { maxFrameBytes }) };
}

/** Standard Node ESM/Bun launcher entrypoint. */
export async function runActionWorkerFromArgv(): Promise<void> {
  const processValue = (globalThis as { process?: NodeJS.Process }).process;
  if (!processValue) throw new Error("action worker requires a process host");
  const { modulePath, note, maxFrameBytes } = parseArgv(processValue.argv);
  const stdin = processValue.stdin as unknown as WorkerTransportOptions["stdin"];
  bindStdioWorkerProcess(stdin, () => {});
  await startActionWorker({
    modulePath,
    note,
    maxFrameBytes,
    stdin,
    stdout: processValue.stdout as unknown as WorkerTransportOptions["stdout"],
    stderr: processValue.stderr,
  });
  terminateOwnProcessGroup();
  processValue.exit(0);
}
