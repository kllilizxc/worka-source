import { shareJson } from './share-json';
import { notifyListeners } from "@dsh-workbench/runtime/view";
import type { JsonValue, ResourceSnapshot, Runtime, StoreRef, StoreSnapshot, Unsubscribe } from "@dsh-workbench/runtime/view";

export function storeRefKey(ref: StoreRef): string {
  return typeof ref === "string" ? ref : JSON.stringify([ref.id, ref.scope ?? null]);
}

export interface StoreEntry<Value = JsonValue> {
  readonly snapshot?: StoreSnapshot<Value>;
  readonly error?: Error;
}

interface SnapshotFence {
  revision: string;
  cursor?: { epoch: string; version: number };
  pending?: ResourceSnapshot<StoreSnapshot>;
  refreshing: boolean;
}

interface EntryRecord {
  ref: StoreRef;
  /** Replaced immutably on every change so external-store readers can compare by identity. */
  current: StoreEntry;
  listeners: Set<() => void>;
  disposed: boolean;
  started: boolean;
  bridgeUnsubscribe?: Unsubscribe;
  cursor?: { epoch: string; version: number };
  retiredEpochs: Set<string>;
  fence?: SnapshotFence;
}

/** One resource stream per store ref. Stream cursors order remote data;
 * bootstrap seeds wait for causal revalidation when the first stream differs. */
export class StoreCache {
  private readonly entries = new Map<string, EntryRecord>();

  constructor(private readonly runtime: Runtime) {}

  getEntry(ref: StoreRef): StoreEntry | undefined {
    return this.entries.get(storeRefKey(ref))?.current;
  }

  private record(ref: StoreRef): EntryRecord {
    const key = storeRefKey(ref);
    let record = this.entries.get(key);
    if (!record) {
      record = { ref, current: {}, listeners: new Set(), disposed: false, started: false,
        retiredEpochs: new Set() };
      this.entries.set(key, record);
    }
    return record;
  }

  subscribe(ref: StoreRef, listener: () => void): Unsubscribe {
    const key = storeRefKey(ref), record = this.record(ref);
    // Every registration owns its release, even if a caller reuses a callback.
    const registered = () => listener();
    record.listeners.add(registered);
    if (!record.started) {
      record.started = true;
      void this.attach(record);
    }
    return () => this.release(key, record, registered);
  }

  /** Seed only: bootstrap data cannot replace a value already observed by this cache. */
  ingest<Value>(ref: StoreRef, snapshot: StoreSnapshot<Value>): void {
    const record = this.record(ref);
    if (record.current.snapshot) return;
    record.fence = { revision: snapshot.revision, cursor: record.cursor, refreshing: false };
    this.publish(record, snapshot as StoreSnapshot);
  }

  private async attach(record: EntryRecord): Promise<void> {
    try {
      const unsubscribe = await this.runtime.resources.subscribe<StoreSnapshot>(
        { name: "state", input: { ref: record.ref } }, next => this.receive(record, next),
      );
      if (record.disposed) notifyListeners([unsubscribe]);
      else record.bridgeUnsubscribe = unsubscribe;
    } catch (cause) {
      if (!record.disposed) this.fail(record, cause);
    }
  }

  private acceptEpoch(record: EntryRecord, epoch: string): boolean {
    if (record.retiredEpochs.has(epoch)) return false;
    if (record.cursor && record.cursor.epoch !== epoch) {
      record.retiredEpochs.add(record.cursor.epoch);
      record.cursor = undefined;
      record.fence = undefined;
    }
    return true;
  }

  private receive(record: EntryRecord, next: ResourceSnapshot<StoreSnapshot>): void {
    if (record.disposed || !this.acceptEpoch(record, next.epoch)) return;
    if (record.cursor && record.cursor.version >= next.version) return;
    record.cursor = { epoch: next.epoch, version: next.version };
    const fence = record.fence;
    if (next.error) {
      if (fence) fence.pending = next;
      this.fail(record, new Error(next.error));
      return;
    }
    if (fence && next.data?.revision !== fence.revision) {
      fence.pending = next;
      this.reconcile(record, fence);
      return;
    }
    record.fence = undefined;
    if (next.data) this.publish(record, next.data);
  }

  private reconcile(record: EntryRecord, fence: SnapshotFence): void {
    if (fence.refreshing) return;
    fence.refreshing = true;
    let requestedFrom: ResourceSnapshot<StoreSnapshot> | undefined;
    const retryNewer = () => {
      // One newer usable event can retry a failed attempt. A read failure's own
      // error publication must not trigger an unbounded refresh/error loop.
      if (!record.disposed && record.fence === fence && fence.pending !== requestedFrom && fence.pending?.data && !fence.pending.error) {
        this.reconcile(record, fence);
      }
    };
    // Calling inside the promise also catches a synchronously throwing transport.
    void Promise.resolve().then(() => {
      if (record.disposed || record.fence !== fence) return;
      requestedFrom = fence.pending;
      return this.runtime.resources.revalidate<StoreSnapshot>({ name: "state", input: { ref: record.ref } });
    }).then(next => {
      fence.refreshing = false;
      if (!next || record.disposed || record.fence !== fence) return;
      if (!this.acceptEpoch(record, next.epoch)) return;
      if (next.error) { this.fail(record, new Error(next.error)); retryNewer(); return; }
      if (!next.data) { this.fail(record, new Error("State resource returned no snapshot")); retryNewer(); return; }
      if (fence.cursor?.epoch === next.epoch && next.version <= fence.cursor.version && next.data.revision !== fence.revision) {
        this.fail(record, new Error("State revalidation returned an older snapshot")); retryNewer(); return;
      }
      // A stream event can overtake this read's response. Its cursor, not its
      // opaque revision, proves it is at least as fresh as the causal read.
      const pending = fence.pending?.epoch === next.epoch && fence.pending.version > next.version ? fence.pending : undefined;
      const latest = pending && !pending.error && pending.data ? pending : next;
      if (!record.cursor || next.version > record.cursor.version) record.cursor = { epoch: next.epoch, version: next.version };
      record.fence = undefined;
      this.publish(record, latest.data!, pending?.error ? new Error(pending.error) : undefined);
    }).catch(cause => {
      fence.refreshing = false;
      if (!record.disposed && record.fence === fence) { this.fail(record, cause); retryNewer(); }
    });
  }

  private notify(record: EntryRecord): void {
    notifyListeners([...record.listeners].map(listener => () => {
      if (!record.disposed && record.listeners.has(listener)) return listener();
    }));
  }

  private publish(record: EntryRecord, snapshot: StoreSnapshot, error?: Error): void {
    if (!error && !record.current.error && record.current.snapshot?.revision === snapshot.revision) return;
    snapshot = { ...snapshot, value: shareJson(record.current.snapshot?.value, snapshot.value) };
    record.current = error ? { snapshot, error } : { snapshot };
    this.notify(record);
  }

  private fail(record: EntryRecord, cause: unknown): void {
    record.current = { ...record.current, error: cause instanceof Error ? cause : new Error(String(cause)) };
    this.notify(record);
  }

  private release(key: string, record: EntryRecord, listener: () => void): void {
    if (!record.listeners.delete(listener) || record.listeners.size > 0) return;
    record.disposed = true;
    if (this.entries.get(key) === record) this.entries.delete(key);
    // attach() owns cancellation if registration is still in flight. Detach
    // before calling user code so reentrant release cannot cancel twice.
    const unsubscribe = record.bridgeUnsubscribe;
    record.bridgeUnsubscribe = undefined;
    if (unsubscribe) notifyListeners([unsubscribe]);
  }
}

/**
 * Selector memo in the spirit of useSyncExternalStoreWithSelector: a selection
 * keeps its previous reference while the snapshot is unchanged or the selected
 * value compares equal, so React can bail out of the re-render.
 */
export class SelectionMemo {
  private snapshot: unknown;
  private selection: unknown;
  private selector: unknown;
  private isEqual: unknown;
  private ready = false;

  reset(): void {
    this.ready = false;
    this.snapshot = undefined;
    this.selection = undefined;
  }

  select<Value, Selected>(
    snapshot: StoreSnapshot<Value>,
    selector: ((value: Value) => Selected) | undefined,
    isEqual: (a: Selected, b: Selected) => boolean = Object.is,
  ): Selected {
    return this.selectValue(snapshot, snapshot.value, selector, isEqual);
  }

  /** Resource snapshots keep their own identity and transport cursor. */
  selectValue<Value, Selected>(
    snapshot: unknown,
    value: Value,
    selector: ((value: Value) => Selected) | undefined,
    isEqual: (a: Selected, b: Selected) => boolean = Object.is,
  ): Selected {
    if (this.ready && snapshot === this.snapshot && selector === this.selector && isEqual === this.isEqual) {
      return this.selection as Selected;
    }
    const next = selector ? selector(value) : (value as unknown as Selected);
    if (this.ready && isEqual(next, this.selection as Selected)) {
      this.snapshot = snapshot;
      this.selector = selector;
      this.isEqual = isEqual;
      return this.selection as Selected;
    }
    this.ready = true;
    this.snapshot = snapshot;
    this.selection = next;
    this.selector = selector;
    this.isEqual = isEqual;
    return next;
  }
}

const caches = new WeakMap<Runtime, StoreCache>();

/** One store cache per runtime (i.e. per iframe), garbage-collected with it. */
export function getStoreCache(runtime: Runtime): StoreCache {
  let cache = caches.get(runtime);
  if (!cache) {
    cache = new StoreCache(runtime);
    caches.set(runtime, cache);
  }
  return cache;
}
