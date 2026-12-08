import { WorkbenchApiError } from './api-error';
import { notifyListeners } from '@dsh-workbench/runtime/internal';
import { DisplayAdmission } from '../resources/display-admission';
import { DisplayCapacityError, displayErrorCode, isDisplayResource, isTransientDisplayCapacity, isTransientDisplayCapacityMessage, resourceNoteId } from '../resources/display-limits';
import { boundedJsonStringify, utf8Bytes } from '../resources/bounded-json';

/** Across every desktop and backend mounted in this browser page. */
export const pageDisplayAdmission = new DisplayAdmission();

function isTransientFetchFailure(error: unknown): boolean {
  return isTransientDisplayCapacity(error) || (error instanceof Error && isTransientDisplayCapacityMessage(error.message));
}
function capacityBackoff(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal.reason ?? new DOMException('Aborted', 'AbortError')); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, 120 + Math.floor(Math.random() * 180));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
}
import { StagedResource } from './staged-resource';
import { createSharedRead } from './shared-read';
import { ResourceCache } from './resource-cache';
import { applyDifference, type ResourcePatch } from '../resources/delta';
import { canonical, RESOURCE_CHANNEL_EXPIRED, type ResourceRequest, type ResourceSnapshot, type ResourceValue } from '../resources/types';
import { defaultWorkbenchClient, type WorkbenchClient } from './api';
export interface ResourceState<T> { value?: T; error?: unknown; /** Stable cause when `error` is a display-budget refusal; localize from this. */ errorCode?: string; loading: boolean; stale: boolean }
export interface ResourceClientOptions {
  /** Called only after an authoritative payload was applied. Persistence is
   * independent of stream cursors and must never block displaying that payload. */
  onSnapshot?: (request: ResourceRequest, snapshot: ResourceSnapshot) => void;
  /** Optional cold-start lookup. resolve into resource.restore(value); never
   * feed saved server cursors to accept(). This callback must not block get(). */
  onCreate?: (request: ResourceRequest, resource: RemoteResource<unknown>) => void;
}
export class RemoteResource<T> {
  id: string = crypto.randomUUID();
  private listeners = new Set<() => void>();
  private snapshot?: ResourceSnapshot;
  private restoredSnapshot?: ResourceSnapshot;
  private snapshotBytes = 0;
  private snapshotGeneration = 0;
  private observedEpoch?: string;
  private observedVersion = -1;
  private retiredEpochs = new Set<string>();
  private needsSnapshot = false;
  private state: ResourceState<T> = { loading: false, stale: true };
  private registration?: AbortController;
  private registrationFailed = false;
  private registrationGeneration = 0;
  private replayRegistration?: AbortController;
  private leases = new Map<() => void, () => void>();
  private lifetime = new AbortController();
  private pending = 0;
  private readValue = createSharedRead<T>(signal => this.fetch(false, signal));
  private revalidateValue = createSharedRead<T>(signal => this.fetch(true, signal));
  private advanceRegistration() {
    this.registrationGeneration++;
    // Existing callers retain their cancellation scopes; new callers must not
    // join a physical read already sent for the retired registration.
    this.readValue = createSharedRead<T>(signal => this.fetch(false, signal));
    this.revalidateValue = createSharedRead<T>(signal => this.fetch(true, signal));
  }
  constructor(readonly request: ResourceRequest, private readonly owner: ResourceClient) {}
  get = () => this.state;
  acceptedSnapshot = () => this.snapshot;
  currentEpoch = () => this.observedEpoch;
  currentSnapshot = (): ResourceSnapshot | undefined => {
    const display = this.snapshot ?? this.restoredSnapshot;
    const { error: _error, errorCode: _errorCode, ...content } = display ?? { key: this.id, epoch: 'pending', version: 0 };
    return this.state.error
      ? { ...content, stale: true, error: this.state.error instanceof Error ? this.state.error.message : String(this.state.error), ...(this.state.errorCode ? { errorCode: this.state.errorCode } : {}) }
      : display ? { ...content, stale: this.state.stale } : undefined;
  };
  /** Cold-start content is display-only. In particular it is neither a delta
   * base nor proof that this new page observed a server version. A late disk
   * read cannot overwrite any content already accepted from the server. */
  restore(value: T): boolean {
    if (this.lifetime.signal.aborted || this.snapshot || this.restoredSnapshot || value === undefined) return false;
    const display: ResourceSnapshot = { key: `local:${canonical([this.request.name, this.request.input])}`, epoch: 'local-cache', version: 0, data: value as ResourceValue, stale: true };
    let bytes = -1;
    if (this.request.displayContract === 1) {
      try {
        bytes = utf8Bytes(boundedJsonStringify(display, this.owner.admission.limits.jsonBytes));
        this.owner.admission.replace(this, bytes);
      } catch { return false; }
    }
    this.restoredSnapshot = display; this.snapshotBytes = bytes; this.owner.touch(this);
    this.publish({ ...this.state, value, loading: false, stale: true });
    return true;
  }
  observed() { return this.listeners.size > 0; }
  retained() { return this.observed() || !!this.pending; }
  bytes() {
    if (this.snapshotBytes < 0) {
      const display = this.snapshot ?? this.restoredSnapshot;
      this.snapshotBytes = display ? utf8Bytes(JSON.stringify(display)) : 0;
    }
    return this.snapshotBytes;
  }
  discard() { if (!this.retained()) { this.snapshot = undefined; this.restoredSnapshot = undefined; this.snapshotBytes = 0; this.state = { loading: false, stale: true }; } }

  subscribe = (listener: () => void, noteId?: string) => {
    const notify = () => listener();
    let release: () => void;
    try { release = this.owner.retain(this, noteId); }
    catch (error) { throw error; }
    this.leases.set(notify, release);
    this.listeners.add(notify); this.owner.touch(this); notifyListeners([listener]);
    if (this.listeners.size === 1) this.connect();
    return () => { if (!this.listeners.delete(notify)) return; this.leases.delete(notify); release(); if (!this.listeners.size) { this.disconnect(); this.owner.prune(); } };
  };
  private publish(state: ResourceState<T>) { this.state = state; notifyListeners(this.listeners); }
  fail(error: unknown) { this.publish({ ...this.state, loading: false, stale: true, error, errorCode: displayErrorCode(error) }); }
  retire() { this.lifetime.abort(); this.disconnect(); for (const release of this.leases.values()) release(); this.leases.clear(); this.listeners.clear(); this.discard(); }
  accept(snapshot: ResourceSnapshot, baseVersion?: number, patch?: ResourcePatch | null) {
    if (this.lifetime.signal.aborted) return false;
    if (typeof snapshot.key !== 'string' || !snapshot.key || typeof snapshot.epoch !== 'string' || !snapshot.epoch
      || !Number.isSafeInteger(snapshot.version) || snapshot.version < 0 || typeof snapshot.stale !== 'boolean'
      || snapshot.error !== undefined && typeof snapshot.error !== 'string'
      || snapshot.errorCode !== undefined && typeof snapshot.errorCode !== 'string') {
      this.fail(new Error('Invalid resource snapshot')); return false;
    }
    if (this.retiredEpochs.has(snapshot.epoch)) return false;
    if (this.observedEpoch === snapshot.epoch && this.observedVersion > snapshot.version) return true;
    // Host identity is valid even when the display budget refuses its data.
    // Keep that evidence separate from the last value/version actually accepted.
    if (this.observedEpoch !== snapshot.epoch) {
      if (this.observedEpoch) this.retiredEpochs.add(this.observedEpoch);
      this.observedEpoch = snapshot.epoch; this.replayRegistration = undefined;
    }
    this.observedVersion = snapshot.version;
    if (baseVersion !== undefined) {
      if (this.needsSnapshot || this.snapshot?.epoch !== snapshot.epoch || this.snapshot.version !== baseVersion || this.snapshot.data === undefined) {
        // A cancelled subscription or replay gap may no longer have the patch base.
        this.reconnect(false); return false;
      }
      try { snapshot = { ...snapshot, data: patch ? applyDifference(this.snapshot.data, patch) : this.snapshot.data }; }
      catch (error) { this.fail(error); return false; }
    }
    if (snapshot.data === undefined) {
      // A loading/error frame has no authority to erase content or advance the
      // accepted delta base. A real empty result is JSON null/[]/{}, never an
      // omitted payload. Also keep restored content visible while warming up.
      const error = snapshot.error ? WorkbenchApiError.fromServer(snapshot.error, { code: snapshot.errorCode }) : !snapshot.stale ? new Error('Resource snapshot returned no data') : undefined;
      this.replayRegistration = undefined;
      this.publish({ ...this.state, loading: this.state.value === undefined && !error, stale: true,
        error, errorCode: snapshot.errorCode });
      return true;
    }
    if (!this.needsSnapshot && this.snapshot?.epoch === snapshot.epoch && (this.snapshot.version > snapshot.version || (this.snapshot.version === snapshot.version && !this.state.stale && snapshot.stale === this.snapshot.stale && snapshot.error === this.snapshot.error && snapshot.errorCode === this.snapshot.errorCode))) return true;
    let bytes = -1;
    if (this.request.displayContract === 1) {
      try {
        bytes = utf8Bytes(boundedJsonStringify(snapshot, this.owner.admission.limits.jsonBytes));
        this.owner.admission.replace(this, bytes);
      } catch (error) { this.fail(error); return false; }
    }
    this.snapshot = snapshot;
    this.snapshotGeneration++;
    this.restoredSnapshot = undefined;
    this.needsSnapshot = false;
    this.snapshotBytes = bytes;
    this.owner.touch(this);
    this.publish({ value: snapshot.data as T | undefined, loading: false, stale: snapshot.stale, ...(snapshot.error ? { error: WorkbenchApiError.fromServer(snapshot.error, { code: snapshot.errorCode }) } : {}), ...(snapshot.errorCode ? { errorCode: snapshot.errorCode } : {}) });
    this.owner.applied(this.request, snapshot);
    return true;
  }
  receive(snapshot: ResourceSnapshot, baseVersion?: number, patch?: ResourcePatch | null) {
    const registration = this.registration;
    if (!registration) return false;
    const accepted = this.accept(snapshot, baseVersion, patch);
    // Only a result delivered to this subscription proves that replay covers
    // it. Cached values, HTTP reads and control acknowledgments do not.
    if (accepted && (snapshot.data !== undefined || baseVersion !== undefined) && this.registration === registration && this.snapshot?.epoch === snapshot.epoch && this.snapshot.version === snapshot.version) { this.replayRegistration = registration; this.registrationFailed = false; }
    return accepted;
  }
  connect() {
    if (!this.observed() || this.owner.hidden || this.lifetime.signal.aborted || this.registration && !this.registrationFailed) return;
    if (!this.owner.online) {
      this.publish({ ...this.state, loading: this.state.value === undefined, stale: true, error: undefined, errorCode: undefined });
      return;
    }
    if (!this.registration) {
      this.owner.unbind(this.id);
      this.id = crypto.randomUUID(); this.owner.bind(this.id, this);
      this.registration = new AbortController(); this.advanceRegistration();
    }
    // A lost control reply may have admitted this ID. Retry its existing owner;
    // creating another ID or sending a delayed unsubscribe could leak/erase a lease.
    const subscriptionId = this.id, controller = this.registration;
    this.registrationFailed = false;
    this.publish({ ...this.state, loading: this.state.value === undefined, stale: true });
    if (!this.owner.client.isResourceConnectionLive()) {
      // The physical read publishes current failures and fences retired replies.
      void this.read(false, controller.signal).catch(() => {});
    }
    void this.owner.client.waitForResourceConnection(controller.signal, { defer: true }).then(() => this.owner.subscribeRemote(subscriptionId, this.ownedRequest(), controller.signal)).catch(error => {
      if (controller.signal.aborted || this.registration !== controller) return;
      // Not a failure of this view: it registers again on the replacement stream (ResourceClient.start).
      if (error instanceof ResourceChannelExpired) { this.owner.orphan(this); return; }
      if (error instanceof ResourceSubscriptionRefused) this.disconnect();
      this.registrationFailed = true; this.replayRegistration = undefined;
      this.publish({ ...this.state, loading: false, stale: true, error, errorCode: displayErrorCode(error) });
    });
  }
  disconnect() {
    const registered = this.registration; this.registration = undefined; this.registrationFailed = false;
    if (registered) this.advanceRegistration();
    this.replayRegistration = undefined;
    this.owner.unbind(this.id);
    registered?.abort();
    if (registered) this.owner.unsubscribeRemote(this.id);
    this.publish({ ...this.state, stale: true });
  }
  offline() { this.publish({ ...this.state, stale: true }); }
  reset() {
    // The server follows reset with full snapshots for its existing leases.
    // Keep those IDs and visible values, but neither old HTTP reads nor old
    // patch bases may establish freshness in the new replay window.
    this.advanceRegistration(); this.replayRegistration = undefined; this.needsSnapshot = true; this.offline();
  }
  hasReplaySnapshot() { return !!this.registration && this.replayRegistration === this.registration; }
  synced() { if (this.hasReplaySnapshot() && this.snapshot && !this.state.error && this.observedEpoch === this.snapshot.epoch && this.observedVersion === this.snapshot.version) this.accept(this.snapshot); }
  reconnect(resumed: boolean) { if (!resumed) this.disconnect(); this.connect(); }
  private ownedRequest(): ResourceRequest {
    const displayNoteId = this.owner.admission.noteOwners(this)[0];
    return displayNoteId ? { ...this.request, displayNoteId } : this.request;
  }
  private async fetchOnce(force: boolean, signal: AbortSignal): Promise<T> {
    const release = isDisplayResource(this.request.name) ? await this.owner.admission.acquire(this, signal) : () => {};
    const registrationGeneration = this.registrationGeneration;
    const epochAtSend = this.observedEpoch;
    const snapshotGenerationAtSend = this.snapshotGeneration;
    const errorAtSend = this.state.error;
    try {
      signal.throwIfAborted();
      const result = await this.owner.client.rpc(force ? 'resources.revalidate' : 'resources.read', { channel: this.owner.client.resourceChannelId, resource: this.ownedRequest() }, {signal});
      signal.throwIfAborted(); this.lifetime.signal.throwIfAborted();
      if (registrationGeneration !== this.registrationGeneration) throw new ObsoleteResourceRead('registration');
      if (this.retiredEpochs.has(result.epoch)) throw new ObsoleteResourceRead();
      // Only an epoch observed after dispatch can overtake this HTTP reply.
      if (epochAtSend !== this.observedEpoch && result.epoch !== this.observedEpoch) throw new ObsoleteResourceRead();
      if (!this.accept(result)) throw this.state.error ?? new Error('Display resource snapshot was not applied');
      if (this.state.error) throw this.state.error;
      return this.state.value as T;
    } catch (error) {
      // A payload or refusal can supersede this read even at the same cursor.
      const current = registrationGeneration === this.registrationGeneration && epochAtSend === this.observedEpoch
        && snapshotGenerationAtSend === this.snapshotGeneration && this.state.error === errorAtSend;
      if (current && !(error instanceof ObsoleteResourceRead) && !isTransientFetchFailure(error) && !signal.aborted && !this.lifetime.signal.aborted) this.fail(error);
      throw error;
    } finally { release(); }
  }
  /** Read-slot backpressure drains by itself; wait for a slot instead of failing the view. */
  private async fetch(force: boolean, signal: AbortSignal): Promise<T> {
    for (;;) {
      try { return await this.fetchOnce(force, signal); }
      catch (error) {
        if (!isTransientFetchFailure(error) || signal.aborted || this.lifetime.signal.aborted) throw error;
        await capacityBackoff(signal);
      }
    }
  }
  async read(force = false, signal: AbortSignal = new AbortController().signal, noteId?: string): Promise<T> {
    signal = AbortSignal.any([signal, this.lifetime.signal]);
    signal.throwIfAborted();
    if (this.registrationFailed) this.connect();
    if (!force && !this.state.stale && this.state.value !== undefined) return this.state.value;
    if (!force && this.observed() && this.registration && this.owner.client.isResourceConnectionLive()) {
      const releaseDisplay = this.owner.retain(this, noteId);
      return new Promise<T>((resolve, reject) => {
        const release = () => {
          releaseDisplay();
          signal.removeEventListener('abort', abort);
          this.listeners.delete(check);
          if (!this.listeners.size) { this.disconnect(); this.owner.prune(); }
        };
        const abort = () => { release(); reject(signal.reason); };
        const check = () => {
          if (this.state.error) { const error = this.state.error; release(); reject(error); }
          else if (!this.state.stale && this.state.value !== undefined) { const value = this.state.value; release(); resolve(value); }
        };
        this.listeners.add(check); signal.addEventListener('abort', abort, {once:true}); check();
      });
    }
    const releaseDisplay = this.owner.retain(this, noteId);
    this.pending++; this.owner.touch(this);
    try { return await (force ? this.revalidateValue(signal, true) : this.readValue(signal)); }
    finally { this.pending--; releaseDisplay(); if (this.lifetime.signal.aborted) this.discard(); this.owner.prune(); }
  }
}
/** A negotiated hook owns one extra structured-clone result inside its iframe.
 * The copy lease survives display unsubscribe/Activity hiding, and ends only
 * when the hook's insertion lifetime or the actual parent frame ends. */
class ScopedRemoteResource<T> {
  private snapshot?: ResourceSnapshot;
  private state: ResourceState<T> = { loading: false, stale: true };
  private listeners = new Set<() => void>();
  private releaseCopy?: () => void;
  private queued = false;
  private stop?: () => void;
  private lifetime = new AbortController();
  constructor(readonly resource: RemoteResource<T>, private owner: ResourceClient, private noteId: string, private removed: () => void) {}
  get = (): ResourceState<T> => ({ ...this.state, value: this.currentSnapshot()?.data as T | undefined });
  acceptedSnapshot = () => this.snapshot;
  observed = () => this.listeners.size > 0;
  currentSnapshot = (): ResourceSnapshot | undefined => {
    // The actual last-good copy is retained by the hook inside the iframe. Do
    // not keep another host-side business-data copy just to repeat an error.
    // Same-version metadata preserves that hook's existing value on refusal.
    const parent = this.resource.currentSnapshot();
    const data = this.snapshot && parent?.epoch === this.snapshot.epoch && parent.version === this.snapshot.version && 'data' in parent ? { data: parent.data } : {};
    if (this.state.error) return { ...(this.snapshot ?? { key: this.resource.id, epoch: 'pending', version: 0 }), ...data, stale: true,
      error: this.state.error instanceof Error ? this.state.error.message : String(this.state.error), ...(this.state.errorCode ? { errorCode: this.state.errorCode } : {}) };
    return this.snapshot ? { ...this.snapshot, ...data } : undefined;
  };
  retain() {
    this.lifetime.signal.throwIfAborted();
    if (this.releaseCopy) throw new Error('Resource snapshot retention already registered');
    try { this.releaseCopy = this.owner.admission.retain(this, this.noteId, 0, true, 'copy'); }
    catch (error) { this.retire(); throw error; }
    return () => this.retire();
  }
  private publish() { notifyListeners(this.listeners); }
  private update = () => {
    if (this.lifetime.signal.aborted) return;
    const snapshot = this.resource.currentSnapshot(), source = this.resource.get();
    if (snapshot) {
      const retryCopy = this.observed() && snapshot.data !== undefined ? this.changed : undefined;
      try {
        if (!this.releaseCopy) throw new Error('Resource snapshot retention is not active');
        const bytes = utf8Bytes(boundedJsonStringify(snapshot, this.owner.admission.limits.jsonBytes));
        // A pushed copy may fit before there is room to reserve a full reread.
        // On wake, changed() checks visibility and copies the latest parent frame.
        this.owner.admission.replace(this, bytes, false, retryCopy);
        const { data: _data, ...metadata } = snapshot;
        this.snapshot = metadata;
        this.state = { loading: false, stale: source.stale,
          ...(source.error ? { error: source.error } : {}), ...(source.errorCode ? { errorCode: source.errorCode } : {}) };
      } catch (error) {
        const code = displayErrorCode(error);
        // Even during reconnect the last good payload can fill the iframe.
        // Leave the bytes for its copy while the subscription refreshes it.
        const errorCode = retryCopy && !snapshot.error && code === 'display-capacity:retained JSON bytes'
          ? 'display-capacity:pending snapshot copy' : code;
        this.state = { ...this.state, loading: false, stale: true, error, errorCode };
      }
    } else this.state = { ...this.state, errorCode: source.errorCode, loading: source.loading, stale: true, ...(source.error ? { error: source.error } : {}) };
    this.publish();
  };
  private changed = () => {
    if (this.queued) return; this.queued = true;
    queueMicrotask(() => { this.queued = false; if (this.observed()) this.update(); });
  };
  subscribe = (listener: () => void) => {
    this.lifetime.signal.throwIfAborted();
    if (!this.releaseCopy) throw new Error('Resource snapshot retention is not active');
    const notify = () => listener(); this.listeners.add(notify);
    try { if (this.listeners.size === 1) this.stop = this.resource.subscribe(this.changed, this.noteId); }
    catch (error) { this.listeners.delete(notify); throw error; }
    notifyListeners([listener]);
    return () => { if (!this.listeners.delete(notify)) return; if (!this.listeners.size) { this.stop?.(); this.stop = undefined; } this.publish(); };
  };
  async read(force = false, signal = new AbortController().signal) {
    const combined = AbortSignal.any([signal, this.lifetime.signal]);
    await this.resource.read(force, combined, this.noteId); combined.throwIfAborted(); this.update();
    if (this.state.error) throw this.state.error;
    return this.resource.get().value as T;
  }
  retire() {
    if (this.lifetime.signal.aborted) return;
    this.lifetime.abort(); this.stop?.(); this.stop = undefined; this.releaseCopy?.(); this.releaseCopy = undefined;
    this.listeners.clear(); this.publish(); this.snapshot = undefined; this.state = { loading: false, stale: true }; this.removed();
  }
}
class ObsoleteResourceRead extends Error { constructor(reason = 'server epoch') { super(`Resource read belongs to a retired ${reason}`); this.name = 'AbortError'; } }
class ResourceSubscriptionRefused extends WorkbenchApiError {}
class ResourceChannelExpired extends Error { constructor() { super(RESOURCE_CHANNEL_EXPIRED); } }
const SUBSCRIPTION_RETRY_MS = [250, 1_000, 3_000, 8_000, 16_000] as const;
function waitForRelease(requests: Promise<boolean>[]): Promise<boolean> {
  // A delayed or lost unsubscribe reply must not leave the view loading forever.
  let acknowledged = false;
  let timer: ReturnType<typeof setTimeout>;
  const settled = Promise.all(requests.map(request => request.then(accepted => { acknowledged ||= accepted; })));
  const deadline = new Promise<void>(resolve => { timer = setTimeout(resolve, SUBSCRIPTION_RETRY_MS[2]); });
  return Promise.race([settled, deadline]).then(() => { clearTimeout(timer); return acknowledged; });
}
type Registration = {
  id: string; request: ResourceRequest; signal: AbortSignal;
  readyAt: number; attempts: number; retriedAfterRelease?: boolean;
  resolve: () => void; reject: (error: unknown) => void;
};

function canRetryRegistration(error: unknown): boolean {
  if (!(error instanceof WorkbenchApiError)) return false;
  const status = error.status ?? 0;
  return error.code === 'connection_unavailable' || status === 408 || status === 429 || (status >= 500 && status < 600);
}

export interface ResourceView<T> { get(): ResourceState<T>; subscribe(listener: () => void): () => void; read(force?: boolean, signal?: AbortSignal): Promise<T> }
export class ResourceClient {
  constructor(readonly client: WorkbenchClient = defaultWorkbenchClient, readonly admission: DisplayAdmission = pageDisplayAdmission, private readonly options: ResourceClientOptions = {}) {
  }
  applied(request: ResourceRequest, snapshot: ResourceSnapshot) {
    // Storage owns reporting its failures. An observer cannot turn a successful
    // remote read into a query error after that value is already on screen.
    try { this.options.onSnapshot?.(request, snapshot); } catch { /* independent persistence */ }
  }
  private displayLeases = new Map<RemoteResource<unknown>, Set<() => void>>();
  retain(resource: RemoteResource<unknown>, noteId?: string): () => void {
    if (!isDisplayResource(resource.request.name)) return () => {};
    const note = noteId ?? resourceNoteId(resource.request.input);
    let release: () => void;
    let bytesToRetain = resource.bytes();
    for (;;) {
      try { release = this.admission.retain(resource, note, bytesToRetain, resource.request.displayContract === 1); break; }
      catch (error) {
        if (!(error instanceof DisplayCapacityError)) throw error;
        // A replacement may fit even when the idle snapshot does not. Keep the
        // snapshot until admission succeeds in case a key limit also refuses it.
        if (error.budget === 'retained JSON bytes' && bytesToRetain > 0 && !resource.retained()) {
          bytesToRetain = 0;
          continue;
        }
        // A full key ledger first retires the least recently used idle entry; the
        // error reaches the view only when every key is live work. (Read-slot
        // backpressure is transient and retries inside the read itself.)
        if ((error.budget !== 'page query keys' && error.budget !== 'note query keys') || !this.evictIdleEntry(resource)) throw error;
        bytesToRetain = resource.bytes();
      }
    }
    if (bytesToRetain < resource.bytes()) resource.discard();
    let leases = this.displayLeases.get(resource);
    if (!leases) this.displayLeases.set(resource, leases = new Set());
    let active = true;
    const tracked = () => {
      if (!active) return; active = false;
      leases.delete(tracked);
      if (!leases.size) this.displayLeases.delete(resource);
      release();
    };
    leases.add(tracked);
    return tracked;
  }
  /** Eviction targets only entries no view observes and no read holds; their leases release here. */
  private evictIdleEntry(except: RemoteResource<unknown>) {
    const [entry] = this.entries.evictIdle(except);
    if (!entry) return false;
    for (const release of this.displayLeases.get(entry) ?? []) release();
    return true;
  }
  private registrations: Registration[] = [];
  private registrationFlush?: { timer: ReturnType<typeof setTimeout>; at: number };
  private registrationRequests = new Map<string, Promise<void>>();
  private removals = new Map<string, PromiseWithResolvers<boolean>>();
  private removalRequests = new Map<string, Promise<boolean>>();
  subscribeRemote(id: string, request: ResourceRequest, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      this.registrations.push({ id, request, signal, resolve, reject, readyAt: 0, attempts: 0 });
      this.scheduleRegistrations();
    });
  }
  private scheduleRegistrations() {
    const readyAt = this.registrations.reduce((earliest, entry) => Math.min(earliest, entry.readyAt), Infinity);
    const paused = this.connected && !this.client.isResourceConnectionLive();
    const now = performance.now();
    // Collect one frame of admissions. A delayed retry does not hold up new entries.
    const at = Math.max(now + 16, readyAt);
    if (!paused && this.registrationFlush && this.registrationFlush.at <= at && at !== Infinity) return;
    clearTimeout(this.registrationFlush?.timer);
    this.registrationFlush = paused || at === Infinity ? undefined : { at, timer: setTimeout(() => this.flushRegistrations(), at - now) };
  }
  private flushRegistrations() {
    this.registrationFlush = undefined;
    const entries: Registration[] = [];
    const now = performance.now();
    this.registrations = this.registrations.filter(entry => {
      if (entry.readyAt > now) return true;
      if (entry.signal.aborted) entry.reject(entry.signal.reason);
      else if (entry.attempts && this.ids.get(entry.id)?.hasReplaySnapshot()) entry.resolve();
      else entries.push(entry);
      return false;
    });
    this.scheduleRegistrations();
    const pendingReleases = [...this.removalRequests.values()];
    let releaseConfirmed: Promise<boolean> | undefined;
    for(let offset=0;offset<entries.length;offset+=128){
      const batch=entries.slice(offset,offset+128);
      const request = this.client.rpc('resources.subscribeMany',{channel:this.client.resourceChannelId,subscriptions:batch.map(entry=>({subscriptionId:entry.id,resource:entry.request}))}).finally(() => {
        for (const entry of batch) if (this.registrationRequests.get(entry.id) === settled) this.registrationRequests.delete(entry.id);
      });
      const settled = request.then(() => {}, () => {});
      for (const entry of batch) this.registrationRequests.set(entry.id, settled);
      void request.then(results=>{
        const errors=new Map(results.map(result=>[result.subscriptionId,result.error]));
        for(const entry of batch){
          const message = errors.get(entry.id);
          // Cancellation can beat admission on the wire. Release again after acknowledgment.
          if(entry.signal.aborted){this.unsubscribeRemote(entry.id);entry.reject(entry.signal.reason);}
          else if(message===RESOURCE_CHANNEL_EXPIRED)entry.reject(new ResourceChannelExpired());
          else if (message) {
            const code = displayErrorCode(new Error(message));
            const error = ResourceSubscriptionRefused.fromServer(message, { code });
            // Separate RPCs can arrive in reverse order. Retry a refused key
            // once after the releases that overlapped its subscription batch.
            if (pendingReleases.length && !entry.retriedAfterRelease && (code === 'display-capacity:page query keys' || code === 'display-capacity:note query keys')) {
              entry.retriedAfterRelease = true;
              releaseConfirmed ??= waitForRelease(pendingReleases);
              void releaseConfirmed.then(released => {
                if (entry.signal.aborted) entry.reject(entry.signal.reason);
                else if (!released) entry.reject(error);
                else { entry.readyAt = 0; this.registrations.push(entry); this.scheduleRegistrations(); }
              });
            } else entry.reject(error);
          } else entry.resolve();
        }
      }, error => {
        const retryable = canRetryRegistration(error);
        const failedAt = performance.now();
        for (const entry of batch) {
          const owner = this.ids.get(entry.id);
          const delay = retryable ? SUBSCRIPTION_RETRY_MS[entry.attempts] : undefined;
          if (entry.signal.aborted || !owner) {
            this.unsubscribeRemote(entry.id);
            entry.reject(entry.signal.reason ?? error);
          } else if (owner.hasReplaySnapshot()) {
            entry.resolve();
          } else if (delay !== undefined) {
            // The host may already have admitted this ID. Requeue the same lease.
            entry.readyAt = failedAt + delay;
            entry.attempts++;
            this.registrations.push(entry);
          } else {
            entry.reject(error);
          }
        }
        this.scheduleRegistrations();
      });
    }
  }
  unsubscribeRemote(id:string) {
    const queued = this.registrations.findIndex(entry => entry.id === id);
    const entry = this.registrations[queued];
    if (entry) {
      this.registrations.splice(queued, 1);
      entry.reject(entry.signal.reason);
      this.scheduleRegistrations();
    }
    if (this.removalRequests.has(id)) return;
    const early = this.queueRemoval(id);
    const registration = this.registrationRequests.get(id);
    // The first removal can arrive before the subscribe and acknowledge a
    // no-op. A replacement key must wait for cleanup after that request settles.
    const released = registration ? registration.then(() => this.queueRemoval(id)) : early;
    this.removalRequests.set(id, released);
    void released.then(() => this.removalRequests.delete(id));
  }
  private queueRemoval(id: string): Promise<boolean> {
    const queued = this.removals.get(id);
    if (queued) return queued.promise;
    const removal = Promise.withResolvers<boolean>();
    this.removals.set(id, removal);
    if (this.removals.size === 1) queueMicrotask(() => {
      const removals = [...this.removals]; this.removals.clear();
      for (let offset = 0; offset < removals.length; offset += 128) {
        const batch = removals.slice(offset, offset + 128);
        void this.client.rpc('resources.unsubscribeMany', { channel: this.client.resourceChannelId, subscriptionIds: batch.map(([id]) => id) }).then(
          () => { for (const [, removal] of batch) removal.resolve(true); },
          () => { for (const [, removal] of batch) removal.resolve(false); },
        );
      }
    });
    return removal.promise;
  }
  private scoped = new Map<string, ScopedRemoteResource<unknown>>();
  private composites = new ResourceCache<StagedResource<unknown>>(64);
  private entries = new ResourceCache<RemoteResource<unknown>>();
  private ids = new Map<string, RemoteResource<unknown>>();
  private stop?: () => void;
  private connected = false;
  private orphans = new Set<RemoteResource<unknown>>();
  hidden = false;
  online = true;
  /** A view whose subscription reached an expired channel waits, stale but without an error, for the replacement stream. */
  orphan(resource: RemoteResource<unknown>) { this.orphans.add(resource); this.client.restartResourceConnection(); }
  start() {
    if (this.stop) return;
    this.stop = this.client.subscribeToResources(event => this.ids.get(event.subscriptionId)?.receive(event.snapshot, event.baseVersion, event.patch), resumed => {
      const orphans = this.orphans; this.orphans = new Set();
      if (this.connected) for (const resource of this.entries.values()) resource.reconnect(resumed && !orphans.has(resource));
      else for (const resource of this.entries.values()) {
        // Cached startup may have failed before the first ready. connect() is
        // idempotent: preserve healthy/pending registrations and their reads.
        if (orphans.has(resource)) resource.reconnect(false);
        else resource.connect();
      }
      this.connected = true;
      // A ready stream can admit queued subscriptions immediately.
      for (const entry of this.registrations) entry.readyAt = 0;
      this.scheduleRegistrations();
    }, () => {
      for (const resource of this.entries.values()) resource.offline();
      this.scheduleRegistrations();
    }, () => {
      for (const resource of this.entries.values()) resource.synced();
    }, event => {
      if (event.subscriptionId) this.ids.get(event.subscriptionId)?.fail(WorkbenchApiError.fromServer(event.error));
      else for (const resource of this.ids.values()) if (resource.request.displayContract === 1) resource.fail(WorkbenchApiError.fromServer(event.error));
    }, () => {
      for (const resource of this.entries.values()) resource.reset();
    });
  }
  bind(id: string, resource: RemoteResource<unknown>) { this.ids.set(id, resource); }
  unbind(id: string) { this.ids.delete(id); }
  touch(resource: RemoteResource<unknown>) { this.entries.touch(canonical([resource.request.name, resource.request.input, resource.request.displayContract ?? null]), resource); }
  prune() { this.entries.prune(); this.composites.prune(); }
  get<T>(name: string, input: ResourceValue, managed = false): RemoteResource<T> {
    const displayContract = managed && isDisplayResource(name) ? 1 as const : undefined;
    return this.entries.get(canonical([name, input, displayContract ?? null]), () => {
      const resource = new RemoteResource({ name, input, ...(displayContract ? { displayContract } : {}) }, this);
      try { this.options.onCreate?.(resource.request, resource); } catch { /* independent persistence */ }
      return resource;
    }) as RemoteResource<T>;
  }
  /** The parent bridge supplies note identity and negotiated capability, never the iframe. */
  forNote(noteId: string, options: { managed?: boolean; retentionId?: string } = {}) {
    return { get: <T>(name: string, input: ResourceValue) => {
      const resource = this.get<T>(name, input, options.managed === true);
      if (options.managed && options.retentionId && isDisplayResource(name)) {
        const key = canonical([noteId, options.retentionId]);
        let view = this.scoped.get(key);
        if (view && view.resource !== resource) throw new Error('Resource retention identity changed');
        if (!view) {
          if (this.scoped.size >= this.admission.limits.keys) throw new DisplayCapacityError('retained note snapshots');
          const next = new ScopedRemoteResource(resource, this, noteId, () => { if (this.scoped.get(key) === next) this.scoped.delete(key); });
          this.scoped.set(key, view = next);
        }
        return view as ScopedRemoteResource<T>;
      }
      return { retain: () => () => {}, get: resource.get, currentSnapshot: resource.currentSnapshot,
        subscribe: (listener: () => void) => resource.subscribe(listener, noteId),
        read: (force = false, signal?: AbortSignal) => resource.read(force, signal, noteId) };
    } };
  }
  stage<T>(key: string, parts: Record<string, ResourceView<unknown>>, required: readonly string[], project: (values: Record<string, unknown>) => T): StagedResource<T> {
    return this.composites.get(key, () => {
      const view: StagedResource<T> = new StagedResource(parts, required, project, (): void => this.composites.touch(key, view));
      return view;
    }) as StagedResource<T>;
  }
  setHidden(hidden: boolean, retainSubscriptions = false) { this.hidden = hidden && !retainSubscriptions; for (const resource of this.entries.values()) { if (this.hidden) resource.disconnect(); else resource.connect(); } }
  setOnline(online: boolean) { if (this.online === online) return; this.online = online; for (const resource of this.entries.values()) { if (!this.online) resource.disconnect(); else resource.connect(); } }
  reconcile(force = false) { if (force) for (const resource of this.entries.values()) if (resource.observed()) void resource.read(true).catch(() => {}); }
  clear() { this.hidden = true; for (const view of this.scoped.values()) view.retire(); this.scoped.clear(); this.orphans.clear(); for (const resource of this.entries.values()) resource.retire(); this.stop?.(); this.stop = undefined; this.connected = false; this.entries.clear(); this.composites.clear(); }
}
