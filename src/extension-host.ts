import type { WorkaBackendApp, WorkaExtensionHost } from "./host";
import type { RuntimeHost } from "./runtime/types";
import { thawJson } from "./core/store";
import { recordCollection, type RecordCollectionScope } from './core/record-collection';
import type { CoreStore } from './core/store';
import type { SubscriptionCallback, SubscriptionEvent, SubscriptionOptions } from './core/types';
import { createWeChatRuntimeInstaller } from './runtime/wechat-runtime-installer';
import { createWeChatRuntimeBootstrapSpawner } from './runtime/wechat-runtime-bootstrap';
import { createWeChatProcessInspector } from './runtime/wechat-process-inspector';

/** Explicit factory inputs; no type dependency on the Workbench composition root. */
export interface ExtensionHostCapabilities extends Omit<WorkaBackendApp, 'records'> {
  readonly core: WorkaBackendApp['core'] & Pick<CoreStore, 'queryRecords' | 'statRecords'>;
  readonly notePorts: import('./note-ports').NotePortRegistrations;
  readonly skillRecipes: Pick<import('./skill-connection-recipe-registry').SkillConnectionRecipeRegistry, 'register'>;
  readonly native: Pick<import('./harness').HarnessAdapter, 'rename' | 'ensureContext'> & Partial<Pick<import('./harness').HarnessAdapter, 'spawn' | 'describeCredential' | 'resolveCredential'>>;
  readonly previews?: Pick<import('./preview').PreviewManager, 'list' | 'start' | 'stop' | 'remove' | 'watch' | 'runCommand'>;
  readonly actionReviews: Pick<import('./action-review').ActionReviewRegistry, 'register'>;
  readonly nativeMobile?: Pick<import('./mobile-access/registry').NativeMobileRegistry, 'register'>;
  readonly components: Pick<import('./components/registry').WorkbenchComponents, 'register' | 'memoryDocuments'>;
  readonly extensions: Pick<import('./extensions').Extensions, 'names' | 'register' | 'recover'> & Partial<Pick<import('./extensions').Extensions, 'registerPortableRecordScope'>>;
}

/** Hold provider-triggered note resumes until business startup has restored its baseline. */
export function createExtensionResumeGate(resume: (name: string) => Promise<void>) {
  let ready = false;
  const pending = new Set<string>();
  return {
    request(name: string): Promise<void> {
      if (!ready) { pending.add(name); return Promise.resolve(); }
      return resume(name);
    },
    async open(): Promise<void> {
      if (ready) return;
      ready = true;
      const names = [...pending];
      pending.clear();
      for (const name of names) await resume(name);
    },
  };
}

/** Public facade: no scheduler, native controller, storage unit or mutable work map. */
export function createExtensionHost(
  input: ExtensionHostCapabilities,
  runtime: RuntimeHost,
  resume: (name: string) => Promise<void>,
  media?: Pick<import('./media-capabilities').MediaCapabilities, 'register' | 'issue'>,
): WorkaExtensionHost {
  // Capture selected operations now. Lifecycle closures below retain this facade only.
  const app = extensionHostCapabilities(input);
  const describeCredential = input.native.describeCredential?.bind(input.native);
  const resolveCredential = input.native.resolveCredential?.bind(input.native);
  const wechatBootstrap = createWeChatRuntimeBootstrapSpawner(app.dataRoot, input.native.spawn?.bind(input.native));
  return Object.freeze({
    dataRoot: app.dataRoot,
    wechatRuntime: Object.freeze({
      install: createWeChatRuntimeInstaller(app.dataRoot, input.native.spawn?.bind(input.native)),
      inspectProcesses: createWeChatProcessInspector(),
      bootstrapHome: wechatBootstrap.bootstrapHome,
      bootstrap: wechatBootstrap.spawn,
    }),
    notePorts: app.notePorts,
    skillRecipes: app.skillRecipes,
    sessions: app.native,
    ...(describeCredential && resolveCredential ? {credentials: Object.freeze({
      describe: describeCredential,
      resolve: async (ref: string) => {
        const credential = await resolveCredential(ref);
        if (!credential) throw new Error(`Credential is not configured: ${ref}`);
        return credential.value;
      },
    })} : {}),
    ...(app.previews ? {previewProcesses: app.previews} : {}),
    registered: app.extensions.names,
    ...(media ? { media: bindOperations(media, ['register', 'issue']) } : {}),
    actionReviews: app.actionReviews,
    ...(app.nativeMobile ? {nativeMobile:app.nativeMobile} : {}),
    // Same ownership rule for the runtime a plugin receives; workers get serialized copies anyway.
    runtime: ownedRuntime(runtime),
    components: app.components,
    app: Object.freeze({
      dataRoot: app.dataRoot,
      workspaceRoot: app.workspaceRoot,
      dispatch: owned(app.dispatch),
      note: owned(app.note),
      send: owned(app.send),
      infer: owned(app.infer),
      stopRun: app.stopRun,
      synchronizers: app.synchronizers,
      core: app.core,
      records: app.records,
      skillConnections: app.skillConnections,
      skillBindings: app.skillBindings,
      recordResolver: app.recordResolver,
      publishNodeEvent: owned(app.publishNodeEvent),
      requireEngine: () => bindOperations(app.requireEngine(), ['invoke', 'query', 'save', 'activate', 'activateOfficial', 'stop']),
    }),
    register: async (name, provider) => {
      const dispose = app.extensions.register(name, provider);
      try {
        await app.extensions.recover(name);
        await resume(name);
      } catch (cause) {
        try {
          await dispose();
        } catch (cleanupError) {
          throw new AggregateError(
            [cause, cleanupError],
            "Extension activation failed",
          );
        }
        throw cause;
      }
      return dispose;
    },
  } satisfies WorkaExtensionHost);
}

/**
 * Materialize a real selected-key object, rather than retaining a narrower type
 * over the composition root. Callback fields intentionally keep their original
 * receiver; requireEngine remains a late lookup and preview presence a snapshot.
 */
function extensionHostCapabilities(source: ExtensionHostCapabilities): Omit<ExtensionHostCapabilities, 'core'> & WorkaBackendApp {
  const previews = source.previews;
  const core = source.core;
  const namespaces = new Map<string, string>();
  const records = (scope: RecordCollectionScope) => {
    const collection = recordCollection(core, scope);
    const identity = JSON.stringify([collection.scope.owner, collection.scope.collection]);
    const prior = namespaces.get(identity);
    if (prior !== undefined && prior !== collection.scope.storagePrefix) throw new TypeError('A record owner/collection cannot be rebound to another storage prefix');
    namespaces.set(identity, collection.scope.storagePrefix);
    source.extensions.registerPortableRecordScope?.(collection.scope);
    return collection;
  };
  return Object.freeze({
    dataRoot: source.dataRoot,
    workspaceRoot: source.workspaceRoot,
    dispatch: source.dispatch.bind(source),
    note: source.note.bind(source),
    send: source.send.bind(source),
    infer: source.infer.bind(source),
    stopRun: source.stopRun.bind(source),
    publishNodeEvent: source.publishNodeEvent.bind(source),
    requireEngine: source.requireEngine.bind(source),
    notePorts: Object.freeze({
      tasks: bindOperations(source.notePorts.tasks, ['register']),
      discovery: bindOperations(source.notePorts.discovery, ['register']),
      sessionLifecycle: bindOperations(source.notePorts.sessionLifecycle, ['subscribe']),
      proposals: bindOperations(source.notePorts.proposals, ['registerReader', 'subscribeProjection']),
      preview: bindOperations(source.notePorts.preview, ['register']),
      memoryReader: bindOperations(source.notePorts.memoryReader, ['register']),
      initialState: bindOperations(source.notePorts.initialState, ['register']),
    }),
    skillRecipes: bindOperations(source.skillRecipes, ['register']),
    native: bindOperations(source.native, ['rename', 'ensureContext']),
    ...(previews ? {previews: bindOperations(previews, ['list', 'start', 'stop', 'remove', 'watch', 'runCommand'])} : {}),
    actionReviews: bindOperations(source.actionReviews, ['register']),
    ...(source.nativeMobile ? {nativeMobile:bindOperations(source.nativeMobile, ['register'])} : {}),
    components: bindOperations(source.components, ['register', 'memoryDocuments']),
    extensions: bindOperations(source.extensions, ['names', 'register', 'recover']),
    synchronizers: bindOperations(source.synchronizers, ['refresh']),
    records,
    core: Object.freeze({ ...bindOperations(core, [
      'archiveNote', 'getLayout', 'setLayout', 'notesForState', 'getSession', 'desktopRunnable',
      'getNote', 'listNotes', 'updateNote', 'updateNoteState', 'patchNoteState',
      'updateSession', 'getExecution', 'listSchedules', 'pauseSchedule',
      'listNotificationProjected', 'listNotifications', 'getNotification', 'resolveNotification', 'archiveNotification', 'clearNotification', 'upsertNotification',
    ]),
      readRecord: hotOperation(core, 'readRecord'),
      readProjected: hotOperation(core, 'readProjected'),
      writeRecord: hotOperation(core, 'writeRecord'),
      updateRecord: hotOperation(core, 'updateRecord'),
      deleteRecord: hotOperation(core, 'deleteRecord'),
      subscribe: hotSubscribe(core),
    }),
    skillConnections: bindOperations(source.skillConnections, ['get', 'list']),
    skillBindings: bindOperations(source.skillBindings, ['forNote']),
    recordResolver: bindOperations(source.recordResolver, ['resolve']),
  });
}

function requireHotTable(table: unknown) {
  if (table === 'records' || table === 'note_db') throw new TypeError('Cold records require a bound collection; note databases require host-bound ctx.db');
}
function hotOperation<K extends 'readRecord' | 'readProjected' | 'writeRecord' | 'updateRecord' | 'deleteRecord'>(core: Pick<CoreStore, K>, key: K): CoreStore[K] {
  const operation = (core[key] as Function).bind(core);
  return owned(async (table: unknown, ...args: unknown[]) => { requireHotTable(table); return operation(table, ...args); }) as CoreStore[K];
}
/** Existing framework subscriptions never publish unrelated cold record values. */
function hotSubscribe(core: Pick<CoreStore, 'subscribe'>): CoreStore['subscribe'] {
  const subscribe = core.subscribe.bind(core);
  return ((first: SubscriptionOptions | string | SubscriptionCallback, second?: string | SubscriptionCallback, third?: SubscriptionCallback) => {
    const target: SubscriptionOptions = typeof first === 'function' ? {} : typeof first === 'string' ? {table:first, ...(typeof second === 'string' ? {key:second} : {})} : first;
    requireHotTable(target.table);
    const callback = typeof first === 'function' ? first : typeof second === 'function' ? second : third;
    if (!callback) throw new TypeError('A subscription callback is required');
    return subscribe(target, (event: SubscriptionEvent) => {
      const changes = event.changes.filter(change => change.table !== 'records' && change.table !== 'note_db');
      if (changes.length) return callback(thawJson({...event, changes}));
    });
  }) as CoreStore['subscribe'];
}

/** Explicit allowlists keep prototype state and lifecycle controls private. */
function bindOperations<T, K extends keyof T>(target: T, keys: readonly K[]): Readonly<Pick<T, K>> {
  return Object.freeze(Object.fromEntries(keys.map(key => [key, owned((target[key] as Function).bind(target))]))) as Readonly<Pick<T, K>>;
}

/**
 * A store as plugins see it: every method result is theirs to edit. Plugin
 * tests that open a `CoreStore` directly use this to run against the same
 * boundary as in production.
 */
export function ownedCore<T extends object>(core: T): T {
  const bound = new WeakMap<Function, Function>();
  return new Proxy(core, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      if (!bound.has(value)) bound.set(value, owned(value.bind(target)));
      return bound.get(value);
    },
  });
}

/** The plugin's runtime keeps every host capability; only store results are thawed. */
function ownedRuntime(runtime: RuntimeHost): RuntimeHost {
  const store = runtime?.store;
  if (!store) return runtime;
  const methods = (['read', 'readMany', 'update', 'mutate'] as const).filter(name => typeof store[name] === 'function');
  const ownedStore = Object.assign(Object.create(store), Object.fromEntries(methods.map(name => [name, owned((store[name] as Function).bind(store))])));
  return Object.freeze(Object.assign(Object.create(runtime), { store: Object.freeze(ownedStore) }));
}

/**
 * Plugins own what they read, as before the store shared frozen values:
 * results are thawed at this boundary so a plugin that edits a read in place
 * keeps working. Cold values are admitted before this ownership copy.
 */
function owned<F extends Function>(operation: F): F {
  return ((...args: unknown[]) => {
    const result = operation(...args);
    return result instanceof Promise ? result.then(value => thawJson(value)) : thawJson(result);
  }) as unknown as F;
}
