import { refuseEffectInTrial } from './external-actions';
import type { Synchronizers, SynchronizerDefinition } from './resources/synchronizers';
import type { ResourceRegistry } from './resources/registry';
import { ResourceLifetime } from './resources/lifetime';
import type { ResourceDefinition } from './resources/types';
import type { CommandRegistry, CommandDefinition } from './resources/commands';
import { dispatchRoutes } from './dispatch';
import type { Caller } from './application/contracts';
import type { NoteRecord } from './core/types';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { commandRequestId } from './resources/command-request';
import type { ResourceValue } from './resources/types';

const registrationOwners = new AsyncLocalStorage<object>();
/** The native service adapter supplies the actual calling fiber, never provider input. */
export function withExtensionRegistrationOwner<T>(owner: object, operation: () => T): T {
  return registrationOwners.run(owner, operation);
}

/**
 * Make the calling note ready for one of the provider's status resources:
 * prepare what is missing, join the note with its own permissions, and verify
 * a real read. It must be safe to call again and from many notes at once; work
 * shared by every note on one connection goes through `SharedWork`. Worka hands
 * any error to the note's Agent, so the message should say what went wrong.
 */
export type ProviderInitializer = (input: Record<string, unknown>, caller: Caller, signal: AbortSignal) => Promise<unknown>;

/** Resolved session binding, including fields inherited from the native parent. */
export interface NoteContextBinding {
  readonly sessionId: string;
  readonly delegationId?: string;
  readonly delegationStateRef?: string;
}

export interface ExtensionContentExportInput {
  readonly desktopId: string;
  /** Exported desktop notes bound to this extension: template noteKey -> live noteId. */
  readonly notes: Readonly<Record<string, string>>;
  /** All exported notes on the desktop: live noteId -> template noteKey. */
  readonly desktopNotes?: Readonly<Record<string, string>>;
}

export interface ExtensionContentImportInput {
  readonly desktopId: string;
  /** Imported desktop notes bound to this extension: template noteKey -> new noteId. */
  readonly notes: Readonly<Record<string, string>>;
  /** All imported notes on the desktop: template noteKey -> new noteId. */
  readonly desktopNotes?: Readonly<Record<string, string>>;
  readonly content: import('./core/types').JsonValue;
}

export interface Extension {
  /** Stop producers/cancel blocking work; retain resources until the final close after drainage. */
  beginClose?(): void | Promise<void>;
  quiescence?: import('./cloud-quiescence').CloudProducer;
  /** Static guidance lines for sessions bound to notes that declare this provider; never executes code on the prompt hot path. */
  readonly contextLines?: readonly string[];
  resources?: Record<string, ResourceDefinition>;
  /** One-click initializers keyed by this provider's registered status-resource names. */
  initializers?: Record<string, ProviderInitializer>;
  /** Methods with outbound or irreversible effects, enforced by the host. */
  externalMethods?: readonly string[];
  commands?: Record<string, CommandDefinition>;
  synchronizers?: Record<string, SynchronizerDefinition>;
  /** Export portable authoritative content (excluding caches, runtime sockets and credentials) when desktop export includes data. */
  exportContent?(input: ExtensionContentExportInput, signal?: AbortSignal): Promise<import('./core/types').JsonValue | undefined>;
  /** Seed or merge portable authoritative content exported by `exportContent` onto an imported desktop. */
  importContent?(input: ExtensionContentImportInput, signal?: AbortSignal): Promise<void>;
  invoke(method: string, input: Record<string, unknown>, caller: import('./application/contracts').ProviderCaller, signal?: AbortSignal): Promise<unknown>;
  close(): Promise<void>;
  /** Absolute directory of a note template (with worka-note.json) shipped by the plugin; `skill.instantiate` copies it. */
  template?: string;
}
/**
 * Other DSH plugins register after this one starts, while an overdue schedule
 * tick fires at once; calls in this window wait for the provider instead of failing.
 */
const STARTUP_GRACE_MS = 30_000;
interface Registration {
  provider: Extension;
  contextLines: readonly string[];
  owner?: object;
  pending: Set<Promise<unknown>>;
  /** Aborted on unload; every initializer call observes it. */
  stopped: AbortController;
  dispose: () => Promise<void>;
}
/** Runtime providers are owned by their DSH plugin, never by copied note code. */
export class Extensions {
  private providers = new Map<string, Registration>();
  private readonly startedAt = Date.now();
  private waiters = new Map<string, Set<() => void>>();
  private registered = new Set<string>();
  private reloading = new Map<string, number>();
  private readonly lifetime = new ResourceLifetime('Extension', () => {});
  private readonly retiring = new Set<Promise<void>>();
  private parkPaused = false;
  readonly quiescence: import('./cloud-quiescence').CloudProducer = {
    pause: () => this.parkPause(),
    inspect: () => this.parkInspect(),
    resume: () => this.parkResume(),
  };
  parkPause(): Promise<void> {
    this.parkPaused = true;
    const tasks = [...this.providers.values()].map(reg => reg.provider.quiescence?.pause());
    return Promise.all(tasks).then(() => undefined);
  }
  async parkInspect(): Promise<{ idle: boolean; nextWakeAt: number | null }> {
    if (this.reloading.size > 0 || this.retiring.size > 0 || this.waiters.size > 0) {
      return { idle: false, nextWakeAt: null };
    }
    let idle = true;
    let nextWakeAt: number | null = null;
    for (const [, reg] of this.providers) {
      if (reg.pending.size > 0 || !reg.provider.quiescence) {
        return { idle: false, nextWakeAt: null };
      }
      const state = await reg.provider.quiescence.inspect();
      if (!state.idle) idle = false;
      if (state.nextWakeAt !== undefined && state.nextWakeAt !== null && Number.isFinite(state.nextWakeAt)) {
        const clamped = Math.max(0, Math.min(Math.trunc(state.nextWakeAt), Number.MAX_SAFE_INTEGER - 1));
        nextWakeAt = nextWakeAt === null ? clamped : Math.min(nextWakeAt, clamped);
      }
    }
    return { idle, nextWakeAt };
  }
  async parkResume(): Promise<void> {
    this.parkPaused = false;
    for (const reg of this.providers.values()) {
      await reg.provider.quiescence?.resume();
    }
  }
  onChange: () => void = () => {};
  private readonly catalogListeners = new Set<() => void>();
  subscribe(listener: () => void) { this.catalogListeners.add(listener); return () => { this.catalogListeners.delete(listener); }; }
  private changed(name: string) {
    const notify = (observer: () => void, source: string) => {
      const report = (error: unknown) => {
        try { console.error(`Extension catalog ${source} failed for ${name}`, error); }
        catch { /* Diagnostics cannot interrupt provider ownership or cleanup. */ }
      };
      // Observers cannot undo registration or interrupt drainage. Also handle
      // async callbacks, which TypeScript permits in a void-returning slot.
      try { void Promise.resolve(observer()).catch(report); } catch (error) { report(error); }
    };
    notify(() => this.onChange(), 'onChange');
    for (const listener of [...this.catalogListeners]) notify(listener, 'subscriber');
  }
  private resources?: ResourceRegistry;
  private externalAuthorizer?: (noteId: string | undefined, caller: Caller, name: string, method: string, input: Record<string, unknown>) => Promise<void>;
  bindExternalAuthorizer(authorize: (noteId: string | undefined, caller: Caller, name: string, method: string, input: Record<string, unknown>) => Promise<void>) { this.externalAuthorizer = authorize; }
  private commands?: CommandRegistry;
  bindCommands(commands: CommandRegistry) { this.commands = commands; }
  private synchronizers?: Synchronizers;
  bindSynchronizers(synchronizers: Synchronizers) { this.synchronizers=synchronizers; }
  bindResources(resources: ResourceRegistry) {
    this.resources = resources;
    resources.bindDefinitionWaiter(async (resourceName, signal) => {
      const provider = /^extension\.([^.]+)\./.exec(resourceName)?.[1];
      if (provider) await this.waitForProvider(provider, signal);
    });
  }
  private readonly portableRecordScopes = new Map<string, import('./core/record-collection').RecordCollectionScope>();
  registerPortableRecordScope(scope: import('./core/record-collection').RecordCollectionScope) {
    if (scope.portable === 'content') {
      this.portableRecordScopes.set(JSON.stringify([scope.owner, scope.collection]), scope);
    }
  }
  listPortableRecordScopes(): import('./core/record-collection').RecordCollectionScope[] {
    return [...this.portableRecordScopes.values()];
  }
  names() { return [...this.providers.keys()].sort(); }
  has(name: string) { return this.providers.has(name); }
  hasContentExport(name: string) {
    if (typeof this.providers.get(name)?.provider.exportContent === 'function') return true;
    return [...this.portableRecordScopes.values()].some(scope => scope.owner === name);
  }
  registrationOwner(name: string) { return this.providers.get(name)?.owner; }
  /** Registered surface only; never calls into the provider. */
  describe(name: string) {
    const provider = this.providers.get(name)?.provider;
    return provider && { name, commands: Object.keys(provider.commands ?? {}).sort(), resources: Object.keys(provider.resources ?? {}).sort(), initializers: Object.keys(provider.initializers ?? {}).sort(), ...(typeof provider.template === 'string' ? { template: provider.template } : {}) };
  }
  async recover(name: string) {
    const provider = this.providers.get(name)?.provider;
    if(provider?.commands)await this.commands?.reconcileRegistered(new Set(Object.keys(provider.commands).map(key=>`extension.${name}.${key}`)));
  }
  register(name: string, provider: Extension) {
    if (this.lifetime.revoked) throw new Error('Workbench is closing');
    if (!/^[a-z][a-z0-9-]*$/.test(name) || (name === 'extension' || Object.keys(dispatchRoutes).some(method => method.split('.')[0] === name)) || this.has(name)) throw new Error(`扩展名称无效或已注册：${name}`);
    for (const [resource, initializer] of Object.entries(provider.initializers ?? {})) {
      if (!Object.hasOwn(provider.resources ?? {}, resource) || typeof initializer !== 'function')
        throw new Error(`Provider initializer requires a registered status resource: ${name}.${resource}`);
    }
    const resourceReleases: (() => Promise<void>)[] = [];
    try { for (const [key, definition] of Object.entries(provider.resources ?? {})) {
      if (!this.resources) throw new Error('Resource registry is not attached');
      resourceReleases.push(this.resources.register(`extension.${name}.${key}`, definition));
    } } catch (error) { this.rollback(resourceReleases); throw error; }
    const sourceReleases: (()=>Promise<void>)[]=[];
    const commandNames = new Set<string>();
    const commandReleases: (()=>void)[] = [];
    try { for (const [key, definition] of Object.entries(provider.commands ?? {})) {
      if (!this.commands) throw new Error('Command registry is not attached');
      const fullName = `extension.${name}.${key}`;
      commandReleases.push(this.commands.register(fullName, definition)); commandNames.add(fullName);
    } } catch(error) { this.rollback([...commandReleases, ...resourceReleases]); throw error; }
    try { for(const [key,definition] of Object.entries(provider.synchronizers??{})) {
      if(!this.synchronizers)throw new Error('Synchronizer registry is not attached');
      sourceReleases.push(this.synchronizers.register(`${name}.${key}`,definition));
    }}catch(error){this.rollback([...sourceReleases, ...commandReleases, ...resourceReleases]);throw error;}
    const pending = new Set<Promise<unknown>>();
    const stopped = new AbortController();
    let disposed: Promise<void> | undefined;
    const dispose = () => {
      if (disposed) return disposed;
      const results: PromiseSettledResult<unknown>[] = [];
      let beginning: Promise<unknown>;
      // Publish ownership before any observer can reenter this disposer.
      disposed = Promise.resolve().then(async () => {
        results.push(...await Promise.allSettled([beginning]));
        results.push(...await this.settleReleases(sourceReleases));
        if(commandNames.size) results.push(...await this.settleReleases([()=>this.commands!.drain(commandNames)]));
        // Invocation and context/policy hooks accepted before revocation may
        // still read provider resources. Drain them before destroying either.
        await Promise.allSettled([...pending]);
        // Revoke every definition before awaiting any generation. The provider
        // owns their loads, refreshes and late asynchronous subscription stops.
        results.push(...await this.settleReleases(resourceReleases));
        results.push(...await Promise.allSettled([Promise.resolve().then(() => provider.close())]));
        const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
        if(failures.length)throw new AggregateError(failures.map(result=>result.reason),'Extension cleanup failed');
      });
      const retirement = disposed;
      this.retiring.add(retirement);
      this.lifetime.track(retirement);
      void retirement.then(() => this.retiring.delete(retirement), () => this.retiring.delete(retirement));
      this.providers.delete(name);
      // Revoke cross-registry ingress in this same turn, before catalog observers run.
      stopped.abort(new Error('Provider initialization was unloaded'));
      try { beginning = Promise.resolve(provider.beginClose?.()); }
      catch (error) { beginning = Promise.reject(error); }
      for (const release of commandReleases) {
        try { release(); } catch (reason) { results.push({status: 'rejected', reason}); }
      }
      this.changed(name);
      return disposed;
    };
    const contextLines = Object.freeze(
      Array.isArray(provider.contextLines)
        ? provider.contextLines.filter((line): line is string => typeof line === 'string' && line.length > 0)
        : [],
    );
    this.providers.set(name, { provider, contextLines, owner: registrationOwners.getStore(), pending, stopped, dispose });
    if (this.parkPaused && provider.quiescence) void Promise.resolve(provider.quiescence.pause()).catch(() => {});
    this.registered.add(name);
    for (const wake of this.waiters.get(name) ?? []) wake();
    this.waiters.delete(name);
    this.changed(name);
    return dispose;
  }
  async invoke(name: string, method: string, input: Record<string, unknown>, caller: import('./application/contracts').ProviderCaller, signal?: AbortSignal) {
    const entry = this.providers.get(name) ?? await this.registration(name, signal);
    if (!entry) throw new Error(`缺少 ${name} 插件后台，请安装或启用该插件`);
    const task = Promise.resolve().then(async () => {
      // Providers may accept suffix segments or aliases. Never let a longer
      // spelling evade a declared outbound method.
      if (entry.provider.externalMethods?.some(declared => method === declared || method.startsWith(`${declared}.`))) {
        refuseEffectInTrial(caller, `${name}.${method}`);
        if (!this.externalAuthorizer) throw new Error('这是对外操作，需要你确认');
        await this.externalAuthorizer(caller.noteId, caller, name, method, input);
      }
      if (this.providers.get(name) !== entry) throw new Error(`扩展已卸载：${name}`);
      if (Object.hasOwn(entry.provider.commands ?? {}, method)) {
        signal?.throwIfAborted();
        refuseEffectInTrial(caller, `${name}.${method}`);
        const noteId = typeof input.noteId === 'string' ? input.noteId : caller.noteId;
        if (!noteId) throw new Error('Provider commands require a noteId');
        const requestId = caller.toolCallId && caller.sessionId
          ? commandRequestId(JSON.stringify([caller.sessionId, caller.requestId, caller.toolCallId]))
          : randomUUID();
        return this.commands!.invoke({ name: `extension.${name}.${method}`, requestId, noteId,
          input: input as ResourceValue, caller: { ...caller, kind: caller.kind === 'action' ? 'agent' : caller.kind } });
      }
      return entry.provider.invoke(method, input, caller, signal);
    });
    entry.pending.add(task);
    try { return await task; } finally { entry.pending.delete(task); }
  }
  /** Run the provider's initializer for one note. The provider shares connection-wide work itself. */
  async initialize(name: string, resource: string, input: Record<string, unknown>, caller: Caller, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const entry = this.providers.get(name) ?? await this.registration(name, signal);
    signal?.throwIfAborted();
    if (!entry) throw new Error(`缺少 ${name} 插件后台，请安装或启用该插件`);
    const initializer = entry.provider.initializers?.[resource];
    if (!initializer) throw new Error(`Provider has no automatic initializer for ${name}.${resource}`);
    return this.callHook(name, entry, () => this.runInitializer(entry, initializer, input, caller, signal));
  }
  private async runInitializer(entry: Registration, initializer: ProviderInitializer, input: Record<string, unknown>, caller: Caller, signal?: AbortSignal) {
    const callSignal = signal ? AbortSignal.any([signal, entry.stopped.signal]) : entry.stopped.signal;
    callSignal.throwIfAborted();
    return initializer(input, caller, callSignal);
  }
  async exportContent(name: string, input: ExtensionContentExportInput, signal?: AbortSignal): Promise<import('./core/types').JsonValue | undefined> {
    signal?.throwIfAborted();
    const entry = this.providers.get(name) ?? await this.registration(name, signal);
    signal?.throwIfAborted();
    const exporter = entry?.provider.exportContent;
    if (!entry || typeof exporter !== 'function') return undefined;
    return this.callHook(name, entry, () => {
      const callSignal = signal ? AbortSignal.any([signal, entry.stopped.signal]) : entry.stopped.signal;
      callSignal.throwIfAborted();
      return exporter.call(entry.provider, input, callSignal);
    });
  }
  async importContent(name: string, input: ExtensionContentImportInput, signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    const entry = this.providers.get(name) ?? await this.registration(name, signal);
    signal?.throwIfAborted();
    const importer = entry?.provider.importContent;
    if (!entry || typeof importer !== 'function') return false;
    await this.callHook(name, entry, () => {
      const callSignal = signal ? AbortSignal.any([signal, entry.stopped.signal]) : entry.stopped.signal;
      callSignal.throwIfAborted();
      return importer.call(entry.provider, input, callSignal);
    });
    return true;
  }
  /** Hold incoming calls/reads across an in-flight plugin reload or version switch. */
  beginReload(names: readonly string[]): () => void {
    const targets = [...new Set(names.filter(Boolean))];
    for (const name of targets) this.reloading.set(name, (this.reloading.get(name) ?? 0) + 1);
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      for (const name of targets) {
        const next = (this.reloading.get(name) ?? 1) - 1;
        if (next > 0) this.reloading.set(name, next);
        else {
          this.reloading.delete(name);
          for (const wake of this.waiters.get(name) ?? []) wake();
          this.waiters.delete(name);
        }
      }
    };
  }
  /** Waits for a provider during startup grace or an active hot-reload; an explicitly unloaded one fails at once. */
  async waitForProvider(name: string, signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    if (this.providers.has(name)) return true;
    if (this.lifetime.revoked) return false;
    const activeReload = (this.reloading.get(name) ?? 0) > 0;
    const left = activeReload ? STARTUP_GRACE_MS : this.startedAt + STARTUP_GRACE_MS - Date.now();
    if (left <= 0 || (!activeReload && this.registered.has(name))) return false;
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        const set = this.waiters.get(name);
        set?.delete(wake);
        if (set && !set.size) this.waiters.delete(name);
      };
      const wake = () => { cleanup(); resolve(); };
      const onAbort = () => { cleanup(); reject(signal!.reason ?? new DOMException('Aborted', 'AbortError')); };
      const timer = setTimeout(wake, left);
      const waiting = this.waiters.get(name) ?? new Set();
      waiting.add(wake);
      this.waiters.set(name, waiting);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
    signal?.throwIfAborted();
    return this.providers.has(name);
  }
  private async registration(name: string, signal?: AbortSignal) {
    await this.waitForProvider(name, signal);
    return this.providers.get(name);
  }
  /** Pure synchronous lookup of static guidance for providers bound to a note; never invokes provider code. */
  contextLinesFor(names?: ReadonlySet<string>): readonly string[] {
    if (names && !names.size) return [];
    const lines: string[] = [];
    for (const [name, entry] of this.providers) {
      if (names && !names.has(name)) continue;
      if (entry.contextLines.length) lines.push(...entry.contextLines);
    }
    return lines;
  }
  private async callHook<T>(name: string, entry: { provider: Extension; pending: Set<Promise<unknown>> }, call: () => T | Promise<T>): Promise<T> {
    const task = Promise.resolve().then(() => {
      if (this.providers.get(name) !== entry) throw Error(`Extension was unloaded: ${name}`);
      return call();
    });
    entry.pending.add(task);
    try { return await task; } finally { entry.pending.delete(task); }
  }
  /** Retire only the named providers, preserving all unrelated calls and registrations. */
  async retire(names: readonly string[]) {
    const results = await Promise.allSettled(names.map(name => this.providers.get(name)?.dispose()));
    const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (errors.length) throw new AggregateError(errors.map(result => result.reason), 'Plugin backend cleanup failed');
  }
  /** Invoke all revocations now, even when one throws, then drain every result. */
  private settleReleases(releases: readonly (() => unknown)[]) {
    const pending: Promise<unknown>[] = [];
    for (const release of releases) {
      try { pending.push(Promise.resolve(release())); }
      catch (error) { pending.push(Promise.reject(error)); }
    }
    return Promise.allSettled(pending);
  }
  private rollback(releases: readonly (() => unknown)[]) {
    const rollback = new ResourceLifetime('Extension registration rollback', () => {});
    // register() is synchronous: retain async rollback under the host owner and
    // observe its rejection immediately while preserving the registration error.
    this.lifetime.cleanup(() => rollback.close(() => {
      for (const release of releases) rollback.cleanup(release);
    }));
  }
  close(): Promise<void> {
    return this.lifetime.close(() => {
      for (const entry of [...this.providers.values()]) entry.dispose();
      // Include prior unloads still in flight, without replaying an already
      // handled disposal failure when the host is closed later.
      for (const retirement of this.retiring) this.lifetime.cleanup(() => retirement);
    });
  }
}
