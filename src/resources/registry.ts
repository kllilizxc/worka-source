import { HttpError } from '../http/status-error';
import { DisplayAdmission } from './display-admission';
import { displaySnapshotBytes } from '../../sdk/runtime/src/display-budget';
import { DISPLAY_RESOURCE_LIMITS, displayErrorCode, isDisplayResource, isTransientDisplayCapacity, resourceNoteId, type DisplayResourceLimits } from './display-limits';
import { boundedJsonStringify } from './bounded-json';
import { ResourceLifetime } from './lifetime';
import {pollingDelay} from './polling';
import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { QueryDependencies, dependencyKey } from '../core/query-dependencies';
import type { QueryStamp } from '../protocol';
import type { ReactiveChanges } from '../protocol';
import { canonical, type ResourceDefinition, type ResourceNote, type ResourceDisposer, type ResourceRequest, type ResourceScope, type ResourceSnapshot, type ResourceSnapshotStore, type ResourceValue } from './types';

type Registration = { definition: ResourceDefinition; lifetime: ResourceLifetime; dispose: () => Promise<void> };
type Entry = {
  key: string; request: ResourceRequest; scope: ResourceScope; definition: ResourceDefinition; registration: Registration; local: boolean;
  snapshot: ResourceSnapshot; stamp?: QueryStamp; releaseStamp?: () => void; dirty: boolean; loadAllowed: boolean; failures: number; failure?: unknown;
  listeners: Set<(value: ResourceSnapshot) => void>; readers: number; holds: number;
  children: Set<Entry>; parents: Set<Entry>;
  active?: { controller: AbortController; promise: Promise<ResourceSnapshot>; yieldAdmission(): void };
  upstream?: { controller: AbortController; stop?: ResourceDisposer; ready?: Promise<void>; refresh?: Promise<void>; failed?: boolean; timer?: ReturnType<typeof setTimeout> };
  used: number; bytes: number; resultBytes: number; removed?: boolean;
  revalidation?: Set<string>;
  upstreamDependent?: boolean;
  displayOwners: Map<string, Map<string, number>>;
  displayReleases: Set<() => void>;
  childDisplayReleases: Map<Entry, () => void>;
};
const freeze = <T>(value: T): T => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) { for (const item of Object.values(value)) freeze(item); Object.freeze(value); }
  return value;
};
/** Only authorization principals participate in caller-scoped cache keys; request/command provenance never splits a reader's snapshot. */
const callerIdentity = (caller: NonNullable<ResourceScope['caller']>) => {
  const identity: Record<string, unknown> = {
    kind: caller.kind === 'iframe' ? 'user' : caller.kind,
  };
  if (caller.id !== undefined) identity.id = caller.id;
  if (caller.sessionId !== undefined) identity.sessionId = caller.sessionId;
  const controlNoteId = (caller as { controlNoteId?: string }).controlNoteId;
  if (controlNoteId !== undefined) identity.controlNoteId = controlNoteId;
  if (caller.workOrigin !== undefined) identity.workOrigin = caller.workOrigin;
  if (caller.skillCause?.chain !== undefined) identity.skillCause = { chain: caller.skillCause.chain };
  if (caller.providerConnection !== undefined) identity.providerConnection = caller.providerConnection;
  if (caller.dryRun) identity.dryRun = true;
  if (caller.replay) identity.replay = true;
  return identity;
};
/** Simulation modes never share or persist live snapshots even under shared cache scopes. */
const callerIsolation = (caller: ResourceScope['caller']) => {
  if (!caller?.dryRun && !caller?.replay) return undefined;
  return { ...(caller.dryRun ? { dryRun: true } : {}), ...(caller.replay ? { replay: true } : {}) };
};
/** A single host owns computations; consumers only own subscriptions. */
export class ResourceRegistry {
  private definitions = new Map<string, Registration>();
  private readonly registrations = new Set<Registration>();
  private readonly lifetime = new ResourceLifetime('Resource registry', () => { this.metrics.errors++; });
  private consumers = new Map<string, Set<() => void>>();
  private entries = new Map<string, Entry>();
  private context = new AsyncLocalStorage<Entry[]>();
  private stopChanges: () => void;
  private closed = false;
  private readonly ingestion = new AsyncResource('worka-resource-ingestion');
  private clock = 0;
  private version = 0;
  private scheduled = new Set<Entry>();
  private dependents = new Map<string, Set<Entry>>();
  private pages = new Map<string, DisplayAdmission>();
  readonly metrics = { loads: 0, cacheHits: 0, publishes: 0, errors: 0 };
  constructor(readonly dependencies: QueryDependencies, private readonly limits = { entries: 256, bytes: 32 * 1024 * 1024 }, private readonly displayLimits: DisplayResourceLimits = DISPLAY_RESOURCE_LIMITS, private readonly durableSnapshots?: ResourceSnapshotStore) {
    this.stopChanges = dependencies.subscribe(changes => {
      for (const [key, version] of Object.entries(changes.changes))
        for (const entry of this.dependents.get(key) ?? [])
          if (version > (entry.stamp?.dependencies[key] ?? -1)) this.invalidateEntry(entry);
    });
  }
  private noteResolver?: (noteId: string) => Promise<ResourceNote | undefined>;
  private definitionWaiter?: (name: string, signal?: AbortSignal) => Promise<void>;
  /** The host's view of a note for `context.note()`; set once by the application. */
  resolveNotes(resolver: (noteId: string) => Promise<ResourceNote | undefined>) { this.noteResolver = resolver; }
  bindDefinitionWaiter(waiter: (name: string, signal?: AbortSignal) => Promise<void>) { this.definitionWaiter = waiter; }
  private async ensureDefinition(name: string, signal?: AbortSignal) {
    const existing = this.definitions.get(name);
    if ((existing && !existing.lifetime.revoked) || !this.definitionWaiter || this.closed) return;
    await this.definitionWaiter(name, signal);
  }
  private async noteFor(entry: Entry) { return entry.definition.cacheScope !== 'workspace' && entry.scope.noteId && this.noteResolver ? this.noteResolver(entry.scope.noteId) : undefined; }
  register<I extends ResourceValue, O extends ResourceValue>(name: string, definition: ResourceDefinition<I, O>) {
    if (this.closed || this.definitions.has(name)) throw new Error(`Resource already registered or registry closed: ${name}`);
    if (!definition.version || definition.query && typeof definition.query.load !== 'function' || (definition.cacheScope !== undefined && !['caller', 'note', 'workspace'].includes(definition.cacheScope)) || (definition.cacheScope === 'workspace' && definition.access === 'owner') || (definition.poll && typeof definition.poll.intervalMs !== 'function' && (!Number.isFinite(definition.poll.intervalMs) || definition.poll.intervalMs < 100))) throw new Error('Invalid resource definition');
    const lifetime = new ResourceLifetime(`Resource ${name}`, () => { this.metrics.errors++; });
    const registration: Registration = {
      definition: definition as unknown as ResourceDefinition, lifetime,
      dispose: () => {
        const draining = lifetime.close(() => {
          // Remove only this generation; a callback may install its replacement.
          if (this.definitions.get(name) === registration) this.definitions.delete(name);
          lifetime.cleanup(() => this.dependencies.invalidate(dependencyKey('resource-definition', name)));
          for (const entry of [...this.entries.values()]) if (entry.registration === registration) {
            lifetime.cleanup(() => this.publish(entry, { stale: true, error: `Resource removed: ${name}` }));
            lifetime.cleanup(() => this.remove(entry));
          }
        });
        void draining.then(() => this.registrations.delete(registration), () => this.registrations.delete(registration));
        return draining;
      },
    };
    this.registrations.add(registration);
    this.definitions.set(name, registration);
    try {
      for (const bind of [...(this.consumers.get(name) ?? [])]) bind();
      this.dependencies.invalidate(dependencyKey('resource-definition', name));
    } catch (error) { void registration.dispose(); throw error; }
    return registration.dispose;
  }
  private entry(request: ResourceRequest, scope: ResourceScope, local = false) {
    if (this.closed) throw new Error('Resource registry closed');
    this.dependencies.read(dependencyKey("resource-definition", request.name));
    const registration = this.definitions.get(request.name);
    if (!registration || registration.lifetime.revoked) throw new HttpError(404, `Unknown resource: ${request.name}`, 'not-found');
    const source = registration.definition;
    if (local && !source.query) throw new Error(`Resource has no local query projection: ${request.name}`);
    const definition: ResourceDefinition = local ? { version: source.version, access: source.access, load: source.query!.load, subscribe: source.query!.subscribe } : source;
    if (definition.access === 'owner' && !scope.noteId) throw new HttpError(403, `Resource ${request.name} can only be read by a note`);
    const cacheScope = local ? 'caller' : (definition.cacheScope ?? 'caller');
    if (cacheScope === 'note' && !scope.noteId) throw new HttpError(403, `Resource ${request.name} requires a note scope`);
    if (cacheScope === 'workspace' && scope.providerConnection) throw new Error(`Workspace-scoped resource ${request.name} cannot bind a provider connection`);
    const displayTag = scope.displayContract === 1 && isDisplayResource(request.name) ? ['display-v1'] : [];
    const isolation = callerIsolation(scope.caller);
    const key = cacheScope === 'workspace'
      ? canonical([scope.workspace, 'workspace', request.name, definition.version, request.input, ...(isolation ? [isolation] : []), ...displayTag])
      : cacheScope === 'note'
      ? canonical([scope.workspace, `note:${scope.noteId}`, request.name, definition.version, request.input, scope.noteId!, ...(isolation ? [isolation] : []), ...(scope.providerConnection ? [['provider-connection', { ...scope.providerConnection }]] : []), ...displayTag])
      : canonical([scope.workspace, scope.access, request.name, definition.version, request.input, scope.noteId ?? null, ...(scope.caller ? [JSON.parse(JSON.stringify(callerIdentity(scope.caller)))] : []), ...(scope.providerConnection ? [['provider-connection', { ...scope.providerConnection }]] : []), ...(local ? ['local-query'] : []), ...displayTag]);
    let entry = this.entries.get(key);
    if (entry && entry.registration !== registration) { this.remove(entry); entry = undefined; }
    if (!entry) {
      const canPersist = Boolean(definition.durable && !local && !scope.caller?.dryRun && !scope.caller?.replay);
      const restored = canPersist ? this.durableSnapshots?.read(key) : undefined;
      const snapshot: ResourceSnapshot = restored !== undefined
        ? freeze({ key, epoch: this.dependencies.epoch, version: ++this.version, data: structuredClone(restored), stale: true })
        : { key, epoch: this.dependencies.epoch, version: 0, stale: true };
      const resultBytes = restored !== undefined
        ? Buffer.byteLength(scope.displayContract === 1 && isDisplayResource(request.name) ? boundedJsonStringify(restored, this.displayLimits.jsonBytes) : JSON.stringify(restored))
        : 0;
      const bytes = restored !== undefined ? Buffer.byteLength(JSON.stringify(snapshot)) : 0;
      const storedScope = cacheScope === 'workspace' ? { workspace: scope.workspace, access: 'workspace', ...(scope.caller ? { caller: scope.caller } : {}) } : scope;
      entry = { key, request: freeze(structuredClone(request)), scope: freeze(structuredClone(storedScope)), definition, registration, local, snapshot, dirty: true, loadAllowed: false, failures: 0, listeners: new Set(), readers: 0, holds: 0, children: new Set(), parents: new Set(), used: ++this.clock, bytes, resultBytes, displayOwners: new Map(), displayReleases: new Set(), childDisplayReleases: new Map() };
      this.entries.set(key, entry);
    }
    entry.used = ++this.clock;
    return entry;
  }
  /** Retain the existing dependency without starting its provider. */
  private depend(entry: Entry, scope: ResourceScope) {
    const stack = this.context.getStore() ?? [];
    if (stack.includes(entry)) throw new Error(`Cyclic resource dependency: ${entry.request.name}`);
    const parent = stack.at(-1);
    if (!parent) return;
    if (!this.current(parent)) throw new Error(`Resource removed: ${parent.request.name}`);
    if (this.reaches(entry, parent)) throw new Error(`Cyclic resource dependency: ${entry.request.name}`);
    // Worker replies restore the parent query context; nested reads must release
    // its admission slot before waiting for a child.
    parent.active?.yieldAdmission();
    if (!parent.childDisplayReleases.has(entry)) {
      const releases: Array<() => void> = [];
      try {
        for (const [page, owners] of parent.displayOwners) for (const note of owners.keys())
          releases.push(this.displayRetain(entry, { ...scope, displayPage: page, displayNoteId: note || undefined }, true));
      } catch (error) { releases.forEach(release => release()); throw error; }
      parent.childDisplayReleases.set(entry, () => releases.forEach(release => release()));
    }
    parent.children.add(entry); entry.parents.add(parent);
    this.dependencies.read(dependencyKey('resource', entry.key));
    return parent;
  }
  /** A worker has its own bounded queue. Do not occupy a display slot while
   * waiting for that queue; the completed resource reacquires one to publish. */
  yieldAdmission() { this.context.getStore()?.at(-1)?.active?.yieldAdmission(); }
  private displayRetain(entry: Entry, scope: ResourceScope, derived = false): () => void {
    if (!scope.displayPage || !isDisplayResource(entry.request.name)) return () => {};
    const pageId = scope.displayPage, note = scope.displayNoteId ?? scope.noteId ?? resourceNoteId(entry.request.input) ?? '';
    let page = this.pages.get(pageId);
    if (!page) this.pages.set(pageId, page = new DisplayAdmission(this.displayLimits));
    let release: () => void;
    try { release = page.retain(entry, note, entry.resultBytes, scope.displayContract === 1, 'query', derived); }
    catch (error) { this.prunePage(pageId, page); this.evict(); throw error; }
    let owners = entry.displayOwners.get(pageId);
    if (!owners) entry.displayOwners.set(pageId, owners = new Map());
    owners.set(note, (owners.get(note) ?? 0) + 1);
    let released = false;
    const dispose = () => {
      if (released) return; released = true;
      entry.displayReleases.delete(dispose);
      const count = owners!.get(note)! - 1;
      if (count) owners!.set(note, count); else owners!.delete(note);
      if (!owners!.size) entry.displayOwners.delete(pageId);
      release(); this.prunePage(pageId, page!);
    };
    entry.displayReleases.add(dispose);
    return dispose;
  }
  private prunePage(id: string, page: DisplayAdmission) {
    const counts = page.inspect();
    if (!counts.keys && !counts.reads && !counts.queued && this.pages.get(id) === page) this.pages.delete(id);
  }
  private async admit(entry: Entry, signal: AbortSignal) {
    const releases: Array<() => void> = [];
    try {
      for (const id of [...entry.displayOwners.keys()].sort()) {
        const page = this.pages.get(id)!;
        const release = await page.acquire(entry, signal);
        releases.push(() => { release(); this.prunePage(id, page); });
      }
      signal.throwIfAborted();
      return () => { for (const release of releases.splice(0)) release(); };
    } catch (error) { for (const release of releases) release(); throw error; }
  }
  private held(entry: Entry) { return !!(entry.listeners.size || entry.readers || entry.holds || entry.parents.size); }
  private stamp(entry: Entry, stamp?: QueryStamp) {
    const release = stamp ? this.dependencies.retain(stamp) : undefined;
    entry.releaseStamp?.(); entry.releaseStamp = release;
    for (const key of Object.keys(entry.stamp?.dependencies ?? {})) {
      const entries = this.dependents.get(key);
      entries?.delete(entry);
      if (!entries?.size) this.dependents.delete(key);
    }
    entry.stamp = stamp;
    for (const key of Object.keys(stamp?.dependencies ?? {})) {
      let entries = this.dependents.get(key);
      if (!entries) this.dependents.set(key, entries = new Set());
      entries.add(entry);
    }
  }
  /** A note query observes the published snapshot without running its provider. */
  readPublished(request: ResourceRequest, scope: ResourceScope): ResourceSnapshot {
    const entry = this.entry(request, scope);
    this.depend(entry, scope);
    this.dependencies.read(dependencyKey('resource', entry.key));
    this.dependencies.read(dependencyKey('resource-definition', request.name));
    // Ingestion belongs to an action or an independently retained connector.
    // A cache miss must not initiate I/O, including detached microtasks.
    this.evict();
    return entry.snapshot;
  }
  /** A query may compute only an explicitly declared local projection. */
  async readQuery(request: ResourceRequest, scope: ResourceScope, signal?: AbortSignal): Promise<ResourceSnapshot> {
    signal?.throwIfAborted();
    await this.ensureDefinition(request.name, signal);
    signal?.throwIfAborted();
    this.dependencies.read(dependencyKey('resource-definition', request.name));
    if (!this.definitions.get(request.name)?.definition.query) {
      // Local projection composition cannot escape through an ordinary resource.
      if (this.context.getStore()?.at(-1)?.local) throw new Error(`Resource has no local query projection: ${request.name}`);
      return this.readPublished(request, scope);
    }
    return this.readEntry(request, scope, signal, false, true);
  }
  async read(request: ResourceRequest, scope: ResourceScope, signal?: AbortSignal, revalidate = false) {
    return this.readEntry(request, scope, signal, revalidate, false);
  }
  private async readEntry(request: ResourceRequest, scope: ResourceScope, signal: AbortSignal | undefined, revalidate: boolean, local: boolean) {
    signal?.throwIfAborted();
    await this.ensureDefinition(request.name, signal);
    // A cancelled nested read must not retain capacity on a reopened parent.
    signal?.throwIfAborted();
    const entry = this.entry(request, scope, local);
    if (!local && !entry.active && !entry.upstream && (entry.definition.cacheScope ?? 'caller') !== 'caller') {
      const nextScope = entry.definition.cacheScope === 'workspace'
        ? { workspace: scope.workspace, access: 'workspace', ...(scope.caller ? { caller: scope.caller } : {}) }
        : scope;
      entry.scope = freeze(structuredClone(nextScope));
    }
    entry.loadAllowed = true;
    const parent = this.depend(entry, scope);
    const releaseDisplay = this.displayRetain(entry, scope, Boolean(parent));
    entry.readers++;
    const revalidation = revalidate ? new Set<string>() : parent?.revalidation;
    const refreshRequired = revalidation && !revalidation.has(entry.key);
    if (refreshRequired) {
      revalidation.add(entry.key); entry.revalidation = revalidation; this.invalidateEntry(entry);
    }
    try {
      this.start(entry);
      const wait = async () => {
        if (refreshRequired && entry.definition.refresh) await this.refresh(entry);
        // Consumer cancellation never admits a new load after its refresh wait.
        signal?.throwIfAborted();
        return this.load(entry);
      };
      const result = await this.waitFor(wait(), signal);
      if (parent && entry.stamp) this.dependencies.inherit(entry.stamp);
      if (parent && (entry.definition.subscribe || entry.definition.poll || entry.upstreamDependent)) parent.upstreamDependent = true;
      return result;
    } finally { entry.readers--; releaseDisplay(); this.release(entry); }
  }
  private waitFor<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const finish = (operation: () => void) => {
        if (settled) return;
        settled = true; signal.removeEventListener('abort', abort); operation();
      };
      const abort = () => finish(() => reject(signal.reason ?? new DOMException('Aborted', 'AbortError')));
      signal.addEventListener('abort', abort, { once: true });
      void promise.then(value => finish(() => resolve(value)), error => finish(() => reject(error)));
      if (signal.aborted) abort();
    });
  }
  subscribe(request: ResourceRequest, scope: ResourceScope, listener: (snapshot: ResourceSnapshot) => void) {
    return this.consume(request, scope, listener);
  }
  /** Host-owned lifetime for monitoring that must survive all browser views closing. */
  hold(request: ResourceRequest, scope: ResourceScope) {
    return this.consume(request, scope);
  }
  private consume(request: ResourceRequest, scope: ResourceScope, listener?: (snapshot: ResourceSnapshot) => void) {
    let entry: Entry | undefined;
    let releaseDisplay: (() => void) | undefined;
    const unbind = () => {
      if (!entry) return;
      const previous = entry; entry = undefined;
      releaseDisplay?.(); releaseDisplay = undefined;
      if (listener) previous.listeners.delete(listener); else previous.holds--;
      this.release(previous);
    };
    const bind = () => {
      unbind();
      const next = this.entry(request, scope);
      next.loadAllowed = true;
      releaseDisplay = this.displayRetain(next, scope); entry = next;
      if (listener) entry.listeners.add(listener); else entry.holds++;
      try {
        this.start(entry);
        if (listener && (entry.snapshot.version || entry.snapshot.error)) listener(entry.snapshot);
        void this.load(entry).catch(() => {});
      } catch (error) { unbind(); throw error; }
    };
    bind();
    let consumers = this.consumers.get(request.name);
    if (!consumers) this.consumers.set(request.name, consumers = new Set());
    consumers.add(bind);
    return () => {
      if (!consumers.delete(bind)) return;
      if (!consumers.size) this.consumers.delete(request.name);
      unbind();
    };
  }
  invalidate(request: ResourceRequest, scope: ResourceScope) { this.invalidateEntry(this.entry(request, scope)); }
  /** Fence only resources affected by this commit, including their derived parents. */
  async synchronize(changes: ReactiveChanges) {
    const affected = new Set<Entry>();
    const include = (entry: Entry) => {
      if (affected.has(entry)) return;
      affected.add(entry);
      for (const parent of entry.parents) include(parent);
    };
    for (const key of Object.keys(changes.changes)) for (const entry of this.dependents.get(key) ?? []) if (this.held(entry)) include(entry);
    const pending = new Map<Entry, Promise<unknown>>();
    const settle = (entry: Entry): Promise<unknown> => {
      const existing = pending.get(entry);
      if (existing) return existing;
      const promise = Promise.allSettled([...entry.children].filter(child => affected.has(child)).map(settle)).then(() => {
        if (entry.stamp && !this.dependencies.current(entry.stamp)) this.invalidateEntry(entry);
        return this.load(entry);
      });
      pending.set(entry, promise);
      return promise;
    };
    await Promise.allSettled([...affected].map(settle));
    return Object.fromEntries([...affected].map(entry => [entry.key, { epoch: entry.snapshot.epoch, version: entry.snapshot.version }]));
  }
  private reaches(from: Entry, target: Entry, seen = new Set<Entry>()): boolean {
    if (from === target) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    return [...from.children].some(child => this.reaches(child, target, seen));
  }
  private current(entry: Entry) { return !this.closed && !entry.registration.lifetime.revoked && this.entries.get(entry.key) === entry; }
  private invalidateEntry(entry: Entry) {
    if (!this.current(entry)) return;
    entry.dirty = true;
    if (!this.held(entry) || entry.active || this.scheduled.has(entry)) return;
    this.scheduled.add(entry);
    queueMicrotask(() => {
      this.scheduled.delete(entry);
      // A child publish can schedule its parent from inside the child's ALS
      // stack. Recalculation is a new root, not a recursive query from that child.
      if (this.held(entry) && this.entries.get(entry.key) === entry) void this.context.run([], () => this.load(entry)).catch(() => {});
    });
  }
  private start(entry: Entry) {
    if (!this.current(entry)) throw new Error(`Resource removed: ${entry.request.name}`);
    if(entry.upstream?.failed){
      const failed=entry.upstream;entry.upstream=undefined;
      this.stopUpstream(entry, failed);
    }
    if (entry.upstream || !this.held(entry)) return;
    const upstream = entry.upstream = { controller: new AbortController() } as NonNullable<Entry['upstream']>;
    try {
      const attach = () => entry.definition.subscribe?.(entry.request.input, (error) => {
        if (entry.upstream !== upstream || upstream.controller.signal.aborted) return;
        if (error !== undefined) {
          upstream.failed = true; entry.dirty = true; entry.failures++; entry.failure = error;
          clearTimeout(upstream.timer); upstream.timer = undefined;
          this.poll(entry);
        } else this.invalidateEntry(entry);
      }, { signal: upstream.controller.signal, scope: entry.scope, note: () => this.noteFor(entry) });
      const subscription = entry.local ? this.dependencies.readonlyQuery(attach) : attach();
      if (typeof subscription === 'function') {
        if (upstream.controller.signal.aborted) entry.registration.lifetime.cleanup(subscription);
        else upstream.stop = subscription;
      } else if (subscription) upstream.ready = entry.registration.lifetime.track(Promise.resolve(subscription).then(stop => {
        if (upstream.controller.signal.aborted) entry.registration.lifetime.cleanup(stop); else upstream.stop = stop;
      }, error => { upstream.failed = true; throw error; }));
      // A released adapter may have missed external changes, even if storage versions match.
      if (entry.definition.subscribe || entry.definition.poll) entry.dirty = true;
      if (entry.definition.refresh) void this.refresh(entry).catch(() => {});
    } catch (error) { if (entry.upstream === upstream) entry.upstream = undefined; this.stopUpstream(entry, upstream); throw error; }
  }
  private refresh(entry: Entry): Promise<void> {
    const upstream = entry.upstream;
    if (!upstream || !entry.definition.refresh) return Promise.resolve();
    if (upstream.refresh) return upstream.refresh;
    const current = () => entry.upstream === upstream && !upstream.controller.signal.aborted;
    const task = this.ingestion.runInAsyncScope(() => Promise.resolve().then(async () => {
      await upstream.ready;
      upstream.controller.signal.throwIfAborted();
      const release = await this.admit(entry, upstream.controller.signal);
      try {
        upstream.controller.signal.throwIfAborted();
        await entry.definition.refresh!(entry.request.input, {signal: upstream.controller.signal, scope: entry.scope, note: () => this.noteFor(entry)});
      } finally { release(); }
      if (!current()) return;
      entry.failures = 0; entry.failure = undefined;
      this.invalidateEntry(entry);
    })).catch(async error => {
      if (current()) {
        // Preserve the local projection when its external source is unavailable.
        await entry.active?.promise.catch(() => {});
        if (current()) {
          entry.failures++; entry.failure = error; this.metrics.errors++;
          if (!isTransientDisplayCapacity(error))
            this.publish(entry, {...('data' in entry.snapshot ? {data: entry.snapshot.data} : {}), stale: true,
              error: error instanceof Error ? error.message : String(error)});
        }
      }
      throw error;
    }).finally(() => {
      if (upstream.refresh === task) upstream.refresh = undefined;
      if (current()) this.poll(entry);
    });
    upstream.refresh = entry.registration.lifetime.track(task);
    return task;
  }
  /** Queue-full backpressure is not a failure: keep the last good data visible and retry as soon as a slot frees. */
  private retrySoon(entry: Entry) {
    const upstream = entry.upstream;
    if (!this.current(entry) || !upstream || upstream.controller.signal.aborted || upstream.timer || upstream.refresh || !this.held(entry)) return;
    upstream.timer = setTimeout(() => {
      upstream.timer = undefined;
      if (this.current(entry) && entry.upstream === upstream && !upstream.controller.signal.aborted) this.invalidateEntry(entry);
    }, 120 + Math.floor(Math.random() * 180));
    upstream.timer.unref?.();
  }
  private poll(entry: Entry) {
    const upstream = entry.upstream;
    // Event-only resources retry failed attachment, but never poll healthy data.
    const policy = entry.definition.poll ?? (upstream?.failed ? { intervalMs: 1000, maxBackoffMs: 30000 } : undefined);
    if (!this.current(entry) || !upstream || upstream.controller.signal.aborted || !policy || upstream.timer || upstream.refresh || !this.held(entry)) return;
    let delay: number;
    try {
      const interval = typeof policy.intervalMs === 'function' ? policy.intervalMs(entry.request.input, entry.snapshot.data) : policy.intervalMs;
      delay = pollingDelay(interval,entry.failures,entry.failure,policy);
    } catch (error) {
      // Invalid adapter policy stops polling, but must not mask a load failure or skip disposal.
      this.metrics.errors++;
      this.publish(entry, { ...('data' in entry.snapshot ? { data: entry.snapshot.data } : {}), stale: true,
        error: entry.snapshot.error ?? (error instanceof Error ? error.message : String(error)) });
      return;
    }
    upstream.timer = setTimeout(() => { upstream.timer = undefined; if (!this.current(entry) || entry.upstream !== upstream || upstream.controller.signal.aborted) return; if (entry.definition.refresh && !upstream.failed) void this.refresh(entry).catch(() => {}); else this.invalidateEntry(entry); }, delay);
    upstream.timer.unref?.();
  }
  private load(entry: Entry): Promise<ResourceSnapshot> {
    if (!this.current(entry)) return Promise.reject(new Error(`Resource removed: ${entry.request.name}`));
    // A retained published-only miss is a dependency, not permission to ingest.
    if (!entry.loadAllowed) return Promise.resolve(entry.snapshot);
    if (entry.active) return entry.active.promise;
    // Synchronization/reconnect work may have been queued before its last view left.
    if (!this.held(entry)) return Promise.resolve(entry.snapshot);
    if(entry.upstream?.failed){try{this.start(entry);}catch(error){return Promise.reject(error);}}
    if (!entry.dirty && entry.stamp && this.dependencies.current(entry.stamp)) { this.metrics.cacheHits++; this.poll(entry); return Promise.resolve(entry.snapshot); }
    if (entry.upstream?.timer) { clearTimeout(entry.upstream.timer); entry.upstream.timer = undefined; }
    let releaseAdmission: (() => void) | undefined;
    const active = { controller: new AbortController(), promise: undefined as unknown as Promise<ResourceSnapshot>,
      yieldAdmission() { releaseAdmission?.(); releaseAdmission = undefined; },
    };
    entry.active = active;
    const inherited = this.context.getStore() ?? [];
    active.promise = Promise.resolve().then(() => this.context.run([...inherited, entry], async () => {
      try {
        // Event delivery must be attached before reading the initial value.
        await entry.upstream?.ready;
        do {
          active.controller.signal.throwIfAborted();
          entry.dirty = false;
          entry.upstreamDependent = false;
          let result;
          releaseAdmission = await this.admit(entry, active.controller.signal);
          const oldChildren = entry.children; entry.children = new Set();
          try {
            active.controller.signal.throwIfAborted();
            this.metrics.loads++;
            result = await this.dependencies.readonlyQuery(() => this.dependencies.capture(true, async () => {
              try { return { ok: true as const, value: await entry.definition.load(entry.request.input, {
              signal: active.controller.signal, scope: entry.scope,
              note: () => this.noteFor(entry),
              read: async <T extends ResourceValue>(request: ResourceRequest) => {
                if (request.connection !== undefined) throw new Error('Nested resources inherit their connection; select a connection through the note runtime');
                let scope = entry.scope;
                const connection = scope.providerConnection ?? scope.caller?.providerConnection;
                if (connection && !request.name.startsWith(`extension.${connection.provider}.`)) {
                  const {providerConnection: _connection, ...unbound} = scope;
                  const {providerConnection: _callerConnection, ...caller} = scope.caller ?? {};
                  scope = {...unbound, ...(scope.caller ? {caller: caller as NonNullable<ResourceScope['caller']>} : {})};
                }
                const result = await (entry.local ? this.readQuery(request, scope, active.controller.signal) : this.read(request, scope, active.controller.signal));
                if (result.error) throw Object.assign(new Error(result.error), result.errorCode ? { code: result.errorCode } : {});
                return result.data as T;
              },
              }) }; } catch (error) { return { ok: false as const, error }; }
            }, true));
          } finally {
            for (const child of oldChildren) {
              if (entry.active !== active) break;
              if (entry.children.has(child)) continue;
              const release = entry.childDisplayReleases.get(child);
              entry.childDisplayReleases.delete(child);
              child.parents.delete(entry);
              release?.();
              this.release(child);
            }
          }
          active.controller.signal.throwIfAborted();
          const stamp = { epoch: result.reactive.epoch, dependencies: result.reactive.dependencies! };
          if (!this.dependencies.current(stamp) || entry.dirty) { entry.dirty = true; releaseAdmission?.(); releaseAdmission = undefined; continue; }
          this.stamp(entry, stamp);
          if (!result.data.ok) throw result.data.error;
          releaseAdmission ??= await this.admit(entry, active.controller.signal);
          active.controller.signal.throwIfAborted();
          if (!this.dependencies.current(stamp) || entry.dirty) { entry.dirty = true; releaseAdmission(); releaseAdmission = undefined; continue; }
          entry.failures = 0; entry.failure = undefined;
          if (entry.scope.displayContract === 1 && isDisplayResource(entry.request.name)) boundedJsonStringify(result.data.value, this.displayLimits.jsonBytes);
          this.publish(entry, { data: freeze(structuredClone(result.data.value)), stale: false });
          releaseAdmission?.(); releaseAdmission = undefined;
        } while (entry.dirty);
        this.poll(entry);
        return entry.snapshot;
      } catch (error) {
        if (!active.controller.signal.aborted) {
          entry.dirty = true; entry.failures++; entry.failure = error; this.metrics.errors++;
          if (isTransientDisplayCapacity(error)) this.retrySoon(entry);
          else {
            const errorCode = displayErrorCode(error);
            this.publish(entry, { ...('data' in entry.snapshot ? { data: entry.snapshot.data } : {}), stale: true, error: error instanceof Error ? error.message : String(error), ...(errorCode ? { errorCode } : {}) }, errorCode !== undefined);
            this.poll(entry);
          }
        }
        throw error;
      } finally { releaseAdmission?.(); if (entry.active === active) { entry.active = undefined; entry.revalidation = undefined; } this.release(entry); }
    }));
    return entry.registration.lifetime.track(active.promise);
  }
  private publish(entry: Entry, next: Pick<ResourceSnapshot, 'data' | 'stale' | 'error' | 'errorCode'>, refused = false) {
    const previous = entry.snapshot;
    if ((previous.version || previous.error) && previous.stale === next.stale && previous.error === next.error && previous.errorCode === next.errorCode && isDeepStrictEqual(previous.data, next.data)) return;
    const snapshot = { key: entry.key, epoch: this.dependencies.epoch, version: refused ? previous.version : this.version + 1, ...next, ...(next.error ? { error: next.error.slice(0, 1024) } : {}) };
    const bytes = entry.scope.displayContract === 1 && isDisplayResource(entry.request.name) ? Buffer.byteLength(boundedJsonStringify(snapshot, next.error ? this.displayLimits.jsonBytes : displaySnapshotBytes(this.displayLimits.jsonBytes))) : Buffer.byteLength(JSON.stringify(snapshot));
    // A bounded error descriptor does not duplicate the previous JSON value.
    // Charge retained result data once; wire metadata has the separate frame cap.
    const resultBytes = previous.data === next.data ? entry.resultBytes : next.data === undefined ? 0
      : Buffer.byteLength(entry.scope.displayContract === 1 && isDisplayResource(entry.request.name) ? boundedJsonStringify(next.data, this.displayLimits.jsonBytes) : JSON.stringify(next.data));
    for (const pageId of entry.displayOwners.keys()) this.pages.get(pageId)!.replace(entry, resultBytes, true);
    for (const pageId of entry.displayOwners.keys()) this.pages.get(pageId)!.replace(entry, resultBytes);
    entry.snapshot = freeze(snapshot); if (!refused) this.version++;
    entry.bytes = bytes; entry.resultBytes = resultBytes;
    if (!refused && !next.stale && !next.error && next.data !== undefined && entry.definition.durable && !entry.local && !entry.scope.caller?.dryRun && !entry.scope.caller?.replay) {
      this.durableSnapshots?.write(entry.key, next.data);
    }
    this.dependencies.invalidate(dependencyKey('resource', entry.key));
    this.metrics.publishes++;
    for (const listener of [...entry.listeners]) {
      if (!entry.listeners.has(listener)) continue;
      try { void Promise.resolve(listener(entry.snapshot)).catch(() => {}); }
      catch { /* A disconnected consumer cannot poison a shared computation. */ }
    }
  }
  private stopUpstream(entry: Entry, upstream: NonNullable<Entry['upstream']>) {
    // Detach the callback before calling user code so reentry cannot stop twice.
    const stop = upstream.stop; upstream.stop = undefined;
    clearTimeout(upstream.timer); upstream.timer = undefined;
    entry.registration.lifetime.cleanup(() => upstream.controller.abort());
    if (stop) entry.registration.lifetime.cleanup(stop);
  }
  private cancel(entry: Entry) {
    const active = entry.active; entry.active = undefined;
    const upstream = entry.upstream; entry.upstream = undefined;
    if (active) entry.registration.lifetime.cleanup(() => active.controller.abort());
    if (upstream) this.stopUpstream(entry, upstream);
  }
  private releaseChildren(entry: Entry) {
    // During a reload the lease map also owns children from the previous pass.
    const children = entry.childDisplayReleases;
    entry.children = new Set();
    entry.childDisplayReleases = new Map();
    for (const [child, release] of children) {
      child.parents.delete(entry);
      release();
    }
    for (const child of children.keys()) {
      entry.registration.lifetime.cleanup(() => this.release(child));
    }
  }
  private release(entry: Entry) {
    if (this.held(entry)) return;
    // A cancelled reload can leave its previous stamp valid, even though it
    // lost the upstream connections needed to keep that snapshot current.
    if (entry.active || entry.upstreamDependent) entry.dirty = true;
    this.cancel(entry);
    this.releaseChildren(entry);
    this.evict();
  }
  private remove(entry: Entry) {
    if (entry.removed) return;
    entry.removed = true;
    for (const release of [...entry.displayReleases]) release();
    const ownsKey = this.entries.get(entry.key) === entry;
    if (ownsKey) this.entries.delete(entry.key);
    this.scheduled.delete(entry);
    const lifetime = entry.registration.lifetime;
    if (ownsKey) lifetime.cleanup(() => this.dependencies.forgetResource(entry.key));
    lifetime.cleanup(() => this.stamp(entry));
    this.cancel(entry);
    this.releaseChildren(entry);
    const parents = entry.parents; entry.parents = new Set();
    for (const parent of parents) {
      parent.children.delete(entry);
      parent.childDisplayReleases.delete(entry);
      lifetime.cleanup(() => this.invalidateEntry(parent));
    }
  }
  private evict() {
    const idle = [...this.entries.values()].filter(entry => !this.held(entry)).sort((a, b) => a.used - b.used);
    let bytes = idle.reduce((sum, entry) => sum + entry.bytes, 0), count = idle.length;
    for (const entry of idle) {
      if (count <= this.limits.entries && bytes <= this.limits.bytes) break;
      count--; bytes -= entry.bytes; this.remove(entry);
    }
  }
  inspect() { return { ...this.metrics, displayPages: [...this.pages.values()].map(page => page.inspect()), entries: this.entries.size, backgroundHolds: [...this.entries.values()].reduce((sum, entry) => sum + entry.holds, 0), subscriptions: [...this.entries.values()].reduce((sum, entry) => sum + entry.listeners.size, 0), upstreams: [...this.entries.values()].filter(entry => entry.upstream).length }; }
  close(): Promise<void> {
    return this.lifetime.close(() => {
      this.closed = true;
      this.lifetime.cleanup(this.stopChanges);
      for (const registration of [...this.registrations]) this.lifetime.cleanup(registration.dispose);
      this.definitions.clear(); this.consumers.clear();
    }, async () => { this.registrations.clear(); this.ingestion.emitDestroy(); await this.durableSnapshots?.close?.(); });
  }
}
