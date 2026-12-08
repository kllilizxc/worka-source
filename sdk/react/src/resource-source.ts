import { notifyListeners, resourceKey, type ResourceRequest, type ResourceSnapshot, type ResourcesClient, type Unsubscribe } from '@dsh-workbench/runtime/view';
import { shareJson } from './share-json';
import { errorCodeOf, isCapacityCode } from './query-error';
import type { DraftRevision, NoteDraftSource } from './note-draft-controller';

export const resourceSource = Symbol('worka.resource-source');
export interface ResourceOwner<T> { readonly [resourceSource]: ResourceSource<T> }
export interface ResourceRecovery<T> {
  readonly identity: string;
  open(): ResourceSource<T>;
}

function snapshotError(snapshot: ResourceSnapshot<unknown>): Error | undefined {
  return snapshot.error ? Object.assign(new Error(snapshot.error), snapshot.errorCode ? {code:snapshot.errorCode} : {}) : undefined;
}

type ResourceState<T> = { snapshot?: ResourceSnapshot<T>; error?: Error };

/** One hook's ordered observation of a resource stream and explicit reads. */
export class ResourceSource<T> {
  private state: ResourceState<T> = {};
  private listeners = new Set<() => void>();
  private retiredEpochs = new Set<string>();
  private observedEpoch?: string;
  private observedVersion = -1;
  private epochGeneration = 0;
  private lifetime = 0;
  private active = false;
  private stop?: Unsubscribe;
  private attachment?: { lifetime: number; promise: Promise<void> };
  private pendingReads = new Set<() => boolean>();
  private retained = false;
  private retentionStarted = false;
  private ownerGeneration = 0;
  private retentionReady: Promise<boolean> = Promise.resolve(true);
  private retentionError?: Error;
  private releaseRetention?: Unsubscribe;

  constructor(private client: ResourcesClient, private request: ResourceRequest) {
    if (request.displayContract === 1) this.request = { ...request, retentionId: crypto.randomUUID() };
  }
  retain() {
    if (this.retained && !this.retentionError) return;
    if (!this.retained && this.request.displayContract === 1 && this.ownerGeneration > 0) this.request = { ...this.request, retentionId: crypto.randomUUID() };
    this.retained = true;
  }
  private beginRetention() {
    const retain = this.client.retain;
    if (this.request.displayContract !== 1 || !retain) return;
    this.retentionStarted = true;
    const owner = this.ownerGeneration, request = this.request;
    this.retentionError = undefined;
    // The insertion owner only schedules the operation. Publishing/react updates
    // happen asynchronously, never inside insertion setup or cleanup.
    this.retentionReady = Promise.resolve().then(() => retain.call(this.client, request)).then(release => {
      if (!this.retained || owner !== this.ownerGeneration) { notifyListeners([release]); return false; }
      this.releaseRetention = release;
      return true;
    }, cause => {
      if (this.retained && owner === this.ownerGeneration) {
        this.retentionError = cause instanceof Error ? cause : new Error(String(cause));
        this.fail(this.retentionError);
      }
      return false;
    });
  }
  dispose() {
    this.retained = false; this.retentionStarted = false; this.ownerGeneration++;
    const release = this.releaseRetention; this.releaseRetention = undefined;
    if (release) notifyListeners([release]);
  }

  get identity() { return resourceKey(this.request.name, this.request.input); }
  get clientIdentity(): object { return this.client; }
  /** An unresolved action keeps the request, never this hook's raw snapshot. */
  recovery(): ResourceRecovery<T> {
    const client = this.client;
    const {retentionId: _retentionId, ...request} = this.request;
    return {identity:this.identity,open:()=>new ResourceSource<T>(client,request)};
  }
  get = () => this.state;

  subscribe = (listener: () => void): Unsubscribe => {
    this.listeners.add(listener);
    if (!this.active) {
      this.active = true;
      void this.attach(++this.lifetime);
    } else this.retryCapacityOnSubscribe();
    return () => {
      if (!this.listeners.delete(listener) || this.listeners.size) return;
      this.active = false;
      this.lifetime++;
      const stop = this.stop;
      this.stop = undefined;
      if (stop) notifyListeners([stop]);
    };
  };

  private capacityCodeWithoutData() {
    const code = errorCodeOf(this.state);
    return this.state.snapshot?.data === undefined && isCapacityCode(code) ? code : undefined;
  }

  private retryCapacityOnSubscribe(awaitingFirstFrame = false) {
    const code = this.capacityCodeWithoutData();
    if (!code) return false;
    // Retired display reads cannot publish here. A retained draft read still can.
    if ([...this.pendingReads].some(current => current())) return true;
    if (this.stop) {
      // A full reread would reserve the bytes the host needs for its pending copy.
      if (code !== 'display-capacity:pending snapshot copy' || awaitingFirstFrame) void this.revalidate().catch(() => {});
    } else {
      const lifetime = this.lifetime;
      // A first frame can mount an observer before attach() stores its promise.
      // Wait for the outstanding admission decision before retrying a refusal.
      queueMicrotask(async () => {
        await this.attachment?.promise;
        if (this.current(lifetime) && !this.stop && this.capacityCodeWithoutData()) void this.attach(lifetime);
      });
    }
    return true;
  }

  private current(lifetime: number) { return this.active && lifetime === this.lifetime; }
  private publish(state: ResourceState<T>) {
    this.state = state;
    notifyListeners(this.listeners);
  }
  private fail(cause: unknown) {
    this.publish({ ...this.state, error: cause instanceof Error ? cause : new Error(String(cause)) });
  }
  private receive(next: ResourceSnapshot<T>) {
    const previous = this.state.snapshot;
    if (this.retiredEpochs.has(next.epoch)) return;
    if (this.observedEpoch === next.epoch && this.observedVersion > next.version) return;
    if (this.observedEpoch !== next.epoch) {
      if (this.observedEpoch) this.retiredEpochs.add(this.observedEpoch);
      this.observedEpoch = next.epoch; this.epochGeneration++;
    }
    this.observedVersion = next.version;
    if (next.data === undefined) {
      // Status frames, including the first error from a replacement host, do
      // not turn the previous payload into an empty result or relabel it with
      // an unobserved data cursor. null/[]/{} remain real authoritative values.
      const error = snapshotError(next) ?? (!next.stale ? new Error('Resource snapshot returned no data') : undefined);
      this.publish({ snapshot: { ...(previous ?? next), stale: true, error: error?.message, errorCode: next.errorCode }, error });
      return;
    }
    if (previous?.data !== undefined && previous.epoch === next.epoch && previous.version === next.version) {
      // Admission failures keep the accepted cursor/data and update only their
      // status. Never discard a same-cursor error or accept replacement data at
      // an unadvanced cursor, including after a display subscription resumes.
      if (previous.stale === next.stale && previous.error === next.error && previous.errorCode === next.errorCode && this.state.error?.message === next.error) return;
      this.publish({ snapshot: { ...previous, stale: next.stale, error: next.error, errorCode: next.errorCode }, error: snapshotError(next) });
      return;
    }
    this.publish({ snapshot: { ...next, data: shareJson(previous?.data, next.data) }, error: snapshotError(next) });
  }
  private attach(lifetime: number): Promise<void> {
    if (this.attachment?.lifetime === lifetime) return this.attachment.promise;
    const promise = this.attachOnce(lifetime).finally(() => { if (this.attachment?.promise === promise) this.attachment = undefined; });
    this.attachment = { lifetime, promise };
    return promise;
  }
  private async attachOnce(lifetime: number) {
    try {
      if (!this.retentionStarted || this.retentionError) this.beginRetention();
      if (this.request.displayContract === 1 && this.client.retain && !await this.retentionReady) throw this.retentionError ?? new Error('Resource owner was retired');
      if (!this.current(lifetime)) return;
      let firstFrame = true;
      const stop = await this.client.subscribe<T>(this.request, next => {
        if (!this.current(lifetime)) return;
        const initial = firstFrame;
        firstFrame = false;
        this.receive(next);
        if (initial && this.current(lifetime) && this.stop) this.retryCapacityOnSubscribe();
      });
      if (this.current(lifetime)) {
        this.stop = stop;
        // The host can replay its refusal before or after acknowledging subscribe,
        // or stay silent while the SDK still holds the previous refusal.
        if (this.retryCapacityOnSubscribe(firstFrame)) firstFrame = false;
      } else notifyListeners([stop]);
    } catch (cause) {
      if (this.current(lifetime)) this.fail(cause);
    }
  }

  /** Stable per resource identity; a late read never rolls back a newer stream. */
  revalidate = (): Promise<ResourceSnapshot<T>> => this.read(false);

  /** Accepted saves retain causal verification independently of display reads. */
  revalidateForDraft = (): Promise<ResourceSnapshot<T>> => this.read(true);

  private async read(forDraft: boolean): Promise<ResourceSnapshot<T>> {
    if (forDraft ? !this.retained : !this.active) throw new Error('Resource is not active');
    const lifetime = this.lifetime, owner = this.ownerGeneration, epoch = this.epochGeneration, started = this.state;
    const current = () => forDraft ? this.retained && owner === this.ownerGeneration : this.current(lifetime);
    this.pendingReads.add(current);
    try {
      if (!this.retentionStarted || this.retentionError) this.beginRetention();
      if (this.request.displayContract === 1 && this.client.retain && !await this.retentionReady) throw this.retentionError ?? new Error('Resource owner was retired');
      if (!current()) throw new Error('Resource is no longer active');
      if (this.request.displayContract === 1 && this.client.retain && this.active && !this.stop) {
        await this.attach(this.lifetime);
        if (!current()) throw new Error('Resource is no longer active');
      }
      const beforeRequest = this.state;
      const next = await this.client.revalidate<T>(this.request);
      if (!current()) throw new Error('Resource is no longer active');
      // Verification cannot turn a missing receipt/read payload into an empty
      // authoritative value or erase the display's last useful snapshot.
      if (forDraft && next.data === undefined) throw snapshotError(next) ?? new Error('Resource revalidation returned no data');
      if (epoch === this.epochGeneration && started.snapshot?.epoch === next.epoch && next.version < started.snapshot.version) {
        throw new Error('Resource revalidation returned an older cursor');
      }
      const observed = this.state.snapshot;
      // Capacity and offline status can change without advancing the cursor.
      // If the payload is already present, keep status observed during the read.
      const newerObservationAtCursor = this.state !== beforeRequest && observed?.data !== undefined
        && next.epoch === observed.epoch && next.version === observed.version;
      // A status-only frame can announce the new host while the display keeps its previous cursor.
      if (!newerObservationAtCursor && (epoch === this.epochGeneration || next.epoch === this.observedEpoch)) this.receive(next);
      const { snapshot, error } = this.state;
      // A transport failure can outlive an ignored response and sit outside its snapshot.
      if (error && !snapshot?.error) throw error;
      return snapshot!;
    } catch (cause) {
      if (current() && this.state === started) this.fail(cause);
      throw cause;
    } finally {
      this.pendingReads.delete(current);
    }
  };
}

/** The same business projection is used for rendered and post-receipt data. */
export function resourceDraftSource<T, Value>(
  snapshot: ResourceSnapshot<T> | undefined,
  select: (data: T | undefined) => { value: Value; revision?: DraftRevision },
  revalidate: () => Promise<ResourceSnapshot<T>>,
  error?: Error,
): NoteDraftSource<Value> {
  const project = (next: ResourceSnapshot<T> | undefined) => ({
    ...select(next?.data),
    cursor: next ? { epoch: next.epoch, version: next.version } : undefined,
  });
  return {
    ...project(snapshot),
    ready: snapshot?.data !== undefined && !error && !snapshot?.error,
    error: error ?? (snapshot ? snapshotError(snapshot) : undefined),
    async refresh() {
      const next = await revalidate();
      if (next.error) throw snapshotError(next)!;
      if (next.data === undefined) throw new Error('Resource revalidation returned no data');
      return project(next);
    },
  };
}
