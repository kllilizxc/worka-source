import { canonical } from '../resources/types';
import { isProtectedWorkingSetKind as protectedKind, workingSetMetadata as metadata,
  type WorkingSetBackend, type WorkingSetEntry as StoredEntry, type WorkingSetMetadata as Metadata,
  type WorkingSetIdentity, type WorkingSetKey, type WorkingSetKind, type WorkingSetMutation } from '../working-set-contract';
import { nativeWorkingSetBackend } from './native-working-set';
export type { WorkingSetIdentity, WorkingSetKey, WorkingSetKind, WorkingSetBackend } from '../working-set-contract';

export interface WorkingSetValue<T> { value: T; savedAt?: number; persisted: boolean }
export type WorkingSetSaveResult = { status: 'saved'; savedAt: number } | { status: 'failed'; reason: 'unavailable' | 'invalid-value' | 'budget' | 'storage' } | { status: 'superseded' };
export interface WorkingSetOptions {
  backend?: WorkingSetBackend | null;
  storage?: IDBFactory | null;
  databaseName?: string;
  now?: () => number;
  maxBytes?: number;
  maxDesktops?: number;
  maxNotes?: number;
  maxSessions?: number;
  storageTimeoutMs?: number;
}
interface MemoryEntry extends Metadata { json: string; savedAt?: number; persisted: boolean; lastTouchWrite?: number }
interface PendingWrite { entry: MemoryEntry; resolve(result: WorkingSetSaveResult): void }

const CONTENT = 'content', METADATA = 'metadata', PROTECTED = 'protected';
const noteKind = (kind: WorkingSetKind) => kind === 'resource' || kind === 'projection';
const encoder = new TextEncoder();

function identityKey(identity: WorkingSetIdentity): string {
  const parts = [identity.sourceId, identity.instanceId, identity.accountId, identity.deviceId];
  if (parts.some(part => typeof part !== 'string' || !part.trim())) throw new Error('Working set requires a stable source and identity');
  return canonical(parts);
}
function address(identity: WorkingSetIdentity, key: WorkingSetKey) {
  if (!key.desktopId || !Number.isSafeInteger(key.schema) || key.schema < 1) throw new Error('Invalid working set scope');
  const owner = identityKey(identity), desktop = canonical([owner, key.desktopId]);
  const id = canonical([owner, key.desktopId, key.kind, key.schema, key.objectId ?? null, key.query ?? null, key.input ?? null]);
  return { id, owner, desktop, ...(key.objectId ? { object: canonical([desktop, key.objectId]) } : {}) };
}
/** One host-owned database, with drafts/unknown operations outside cache
 * eviction. Writes to content and its LRU index commit in the same transaction. */
export class WorkingSetStore {
  private readonly backend?: WorkingSetBackend;
  private readonly now: () => number;
  private readonly limits: { bytes: number; desktops: number; notes: number; sessions: number };
  private readonly memory = new Map<string, MemoryEntry>();
  private readonly pending = new Map<string, PendingWrite>();
  private readonly pendingTouches = new Map<string, number>();
  private readonly protectedDesktops = new Map<string, string>();
  private readonly reads = new Map<string, { owner: string; result: Promise<StoredEntry | undefined>; readers: number }>();
  private readonly protectedUpdates = new Map<string, object>();
  private readonly clearedOwners = new Map<string, number>();
  private readonly clearedKeys = new Set<string>();
  private work: Promise<unknown> = Promise.resolve();
  private flushQueued = false;

  constructor(options: WorkingSetOptions = {}) {
    const storage = options.storage === undefined ? (typeof indexedDB === 'undefined' ? undefined : indexedDB) : options.storage ?? undefined;
    this.backend = options.backend === undefined
      ? (options.storage === undefined ? nativeWorkingSetBackend({ timeoutMs: options.storageTimeoutMs }) : undefined)
        ?? (storage ? new IndexedDBWorkingSetBackend(storage, options) : undefined)
      : options.backend ?? undefined;
    this.now = options.now ?? Date.now;
    this.limits = { bytes: options.maxBytes ?? 32 * 1024 * 1024, desktops: options.maxDesktops ?? 3, notes: options.maxNotes ?? 20, sessions: options.maxSessions ?? 5 };
    if (Object.values(this.limits).some(value => !Number.isSafeInteger(value) || value < 1)) throw new Error('Invalid working set limits');
  }

  protectDesktop(identity: WorkingSetIdentity, desktopId: string | null) {
    const owner = identityKey(identity);
    if (desktopId) this.protectedDesktops.set(owner, canonical([owner, desktopId]));
    else this.protectedDesktops.delete(owner);
  }

  async read<T>(identity: WorkingSetIdentity, key: WorkingSetKey, options: { strict?: boolean } = {}): Promise<WorkingSetValue<T> | undefined> {
    const scope = address(identity, key), cached = this.memory.get(scope.id);
    if (cached) {
      if (options.strict && !cached.persisted) throw new Error('Saved content has not been confirmed on this device');
      cached.touchedAt = this.now(); this.touch(cached); return this.value<T>(cached);
    }
    if (this.clearedKeys.has(scope.id) || !protectedKind(key.kind) && this.clearedOwners.has(scope.owner)) return undefined;
    let token = this.reads.get(scope.id);
    if (!token) {
      // Cold consumers share disk work, not validation or mutable result values.
      // Only a mutation may retire their generation while another reader waits.
      token = { owner: scope.owner, readers: 0,
        result: Promise.resolve().then(() => this.requireBackend().read(scope.id, protectedKind(key.kind))) };
      this.reads.set(scope.id, token);
    }
    token.readers++;
    try {
      const entry = await token.result;
      // A queued save, deletion or revocation always wins over a slow disk read.
      if (this.reads.get(scope.id) !== token) {
        const newer = this.memory.get(scope.id);
        if (options.strict && newer && !newer.persisted) throw new Error('Saved content has not been confirmed on this device');
        return newer ? this.value<T>(newer) : undefined;
      }
      if (!entry) return undefined;
      if (entry.format !== 1 || entry.id !== scope.id || entry.owner !== scope.owner || entry.desktop !== scope.desktop
        || entry.kind !== key.kind || typeof entry.json !== 'string' || !Number.isFinite(entry.savedAt)) {
        if (options.strict) throw new Error('Saved content identity is invalid');
        return undefined;
      }
      JSON.parse(entry.json); // Corrupt local content is a miss, never a render failure.
      const restored: MemoryEntry = { ...entry, persisted: true, touchedAt: this.now() };
      this.memory.set(scope.id, restored); this.pruneMemory();
      this.touch(restored);
      return this.value<T>(restored);
    } catch (error) {
      // A failed draft read is not an empty editor. Callers must not overwrite
      // the unread copy with a clean initial value or a deletion fence.
      if (options.strict) throw error;
      const newer = this.memory.get(scope.id); return newer ? this.value<T>(newer) : undefined;
    }
    finally { if (--token.readers === 0 && this.reads.get(scope.id) === token) this.reads.delete(scope.id); }
  }

  save<T>(identity: WorkingSetIdentity, key: WorkingSetKey, value: T): Promise<WorkingSetSaveResult> {
    let entry: MemoryEntry;
    try {
      const json = JSON.stringify(value);
      if (json === undefined) return Promise.resolve({ status: 'failed', reason: 'invalid-value' });
      const scope = address(identity, key);
      entry = { ...scope, kind: key.kind, bytes: encoder.encode(json).byteLength, json, touchedAt: this.now(), persisted: false };
    } catch { return Promise.resolve({ status: 'failed', reason: 'invalid-value' }); }
    if (!protectedKind(entry.kind) && entry.bytes > this.limits.bytes) return Promise.resolve({ status: 'failed', reason: 'budget' });
    this.protectedUpdates.delete(entry.id);
    this.reads.delete(entry.id);
    this.pendingTouches.delete(entry.id);
    this.memory.set(entry.id, entry); this.pruneMemory();
    this.pending.get(entry.id)?.resolve({ status: 'superseded' });
    const result = new Promise<WorkingSetSaveResult>(resolve => this.pending.set(entry.id, { entry, resolve }));
    this.scheduleFlush();
    return result;
  }

  /** Protected records are merged from the latest durable value, including
   * other tabs or native candidate documents. Failed reads are never treated
   * as an empty draft. No acknowledgement or memory publication precedes the
   * commit. The transform must have no externally visible side effects. */
  async updateProtected<T, R>(identity: WorkingSetIdentity, key: WorkingSetKey,
    transform: (current: T | undefined) => { value?: T; result: R }): Promise<R> {
    if (!protectedKind(key.kind)) throw new Error('Atomic updates require a protected working set record');
    const scope = address(identity, key), token = {};
    this.flush();
    this.reads.delete(scope.id); this.protectedUpdates.set(scope.id, token);
    return this.enqueue(async () => {
      let result!: R;
      try {
        const committed = await this.requireBackend().updateProtected(scope.id, previous => {
          if (previous && (previous.format !== 1 || previous.id !== scope.id || previous.owner !== scope.owner
            || previous.desktop !== scope.desktop || previous.kind !== key.kind || previous.object !== scope.object
            || typeof previous.json !== 'string' || !Number.isFinite(previous.savedAt))) throw new Error('Saved content identity is invalid');
          const updated = transform(previous ? JSON.parse(previous.json) as T : undefined);
          result = updated.result;
          if (updated.value === undefined) return;
          const json = JSON.stringify(updated.value);
          if (json === undefined) throw new Error('Invalid protected working set value');
          const savedAt = this.now();
          return { ...scope, kind: key.kind, format: 1, json, bytes: encoder.encode(json).byteLength, touchedAt: savedAt, savedAt };
        });
        if (this.protectedUpdates.get(scope.id) === token) {
          this.reads.delete(scope.id); this.clearedKeys.delete(scope.id);
          if (committed) this.memory.set(scope.id, { ...committed, persisted: true });
          else this.memory.delete(scope.id);
        }
        return result;
      } catch (error) {
        // A preceding concurrent transform may have committed while this one
        // failed. Drop only our stale cache, never a newer pending live input.
        if (this.protectedUpdates.get(scope.id) === token) { this.reads.delete(scope.id); this.memory.delete(scope.id); }
        throw error;
      } finally { if (this.protectedUpdates.get(scope.id) === token) this.protectedUpdates.delete(scope.id); }
    });
  }

  /** Authoritative deletion. Network failures must never call this method. */
  async remove(identity: WorkingSetIdentity, key: WorkingSetKey): Promise<boolean> {
    const scope = address(identity, key);
    this.flush();
    this.protectedUpdates.delete(scope.id);
    this.reads.delete(scope.id); this.clearedKeys.add(scope.id); this.memory.delete(scope.id);
    try {
      await this.enqueue(() => this.requireBackend().mutate(() => ({
        put: [], delete: [{ id: scope.id, protected: protectedKind(key.kind) }], touch: [],
      })));
      this.clearedKeys.delete(scope.id);
      return true;
    } catch { return false; }
  }

  /** Confirmed revocation/removal discards display data. User-owned drafts stay
   * isolated under their original identity until explicitly removed/exported. */
  async clearContent(identity: WorkingSetIdentity): Promise<boolean> {
    const owner = identityKey(identity);
    const clearing = (this.clearedOwners.get(owner) ?? 0) + 1;
    this.flush(); this.clearedOwners.set(owner, clearing);
    for (const [id, read] of this.reads) if (read.owner === owner) this.reads.delete(id);
    for (const [id, entry] of this.memory) if (entry.owner === owner && !protectedKind(entry.kind)) this.memory.delete(id);
    this.protectedDesktops.delete(owner);
    try {
      await this.enqueue(() => this.requireBackend().mutate(entries => ({
        put: [], delete: entries.filter(entry => entry.owner === owner).map(entry => ({ id: entry.id, protected: false })), touch: [],
      })));
      if (this.clearedOwners.get(owner) === clearing) this.clearedOwners.delete(owner);
      return true;
    } catch { return false; }
  }

  private value<T>(entry: MemoryEntry): WorkingSetValue<T> {
    return { value: JSON.parse(entry.json) as T, ...(entry.savedAt === undefined ? {} : { savedAt: entry.savedAt }), persisted: entry.persisted };
  }
  private scheduleFlush() {
    if (this.flushQueued) return;
    this.flushQueued = true;
    queueMicrotask(() => { this.flushQueued = false; this.flush(); });
  }
  private touch(entry: MemoryEntry) {
    if (!entry.persisted || protectedKind(entry.kind)) return;
    const touchedAt = entry.touchedAt;
    if (entry.lastTouchWrite !== undefined && touchedAt - entry.lastTouchWrite < 5_000) return;
    entry.lastTouchWrite = touchedAt;
    this.pendingTouches.set(entry.id, Math.max(this.pendingTouches.get(entry.id) ?? 0, touchedAt));
    this.scheduleFlush();
  }
  private pinned(entry: Metadata) {
    // The source directory is the entry point to saved workspaces. It consumes
    // bytes, but is neither an extra desktop nor ordinary evictable content.
    return entry.kind === 'directory' || entry.kind === 'overview' && this.protectedDesktops.get(entry.owner) === entry.desktop;
  }
  private eviction(entries: Metadata[]): Set<string> | undefined {
    const kept = new Map(entries.map(entry => [entry.id, entry]));
    const removed = new Set<string>();
    const evictGroups = (limit: number, group: (entry: Metadata) => string | undefined) => {
      const groups = new Map<string, Metadata[]>();
      for (const entry of kept.values()) { const id = group(entry); if (id) groups.set(id, [...(groups.get(id) ?? []), entry]); }
      const oldest = [...groups.values()].sort((a, b) => Math.max(...a.map(item => item.touchedAt)) - Math.max(...b.map(item => item.touchedAt)));
      let count = groups.size;
      for (const items of oldest) {
        if (count <= limit) break;
        if (items.some(entry => this.pinned(entry))) continue;
        for (const entry of items) { kept.delete(entry.id); removed.add(entry.id); }
        count--;
      }
      return count <= limit;
    };
    if (!evictGroups(this.limits.desktops, entry => entry.kind === 'directory' ? undefined : entry.desktop)
      || !evictGroups(this.limits.notes, entry => noteKind(entry.kind) ? entry.object : undefined)
      || !evictGroups(this.limits.sessions, entry => entry.kind === 'messages' ? entry.object : undefined)) return undefined;
    let bytes = [...kept.values()].reduce((sum, entry) => sum + entry.bytes, 0);
    for (const entry of [...kept.values()].sort((a, b) => a.touchedAt - b.touchedAt)) {
      if (bytes <= this.limits.bytes) break;
      if (this.pinned(entry)) continue;
      removed.add(entry.id); bytes -= entry.bytes;
    }
    return bytes <= this.limits.bytes ? removed : undefined;
  }
  private pruneMemory() {
    const entries = [...this.memory.values()].filter(entry => !protectedKind(entry.kind));
    const evicted = this.eviction(entries);
    // Multiple active workspaces can pin more overviews than the configured
    // disk budget. That must not turn the rest of the memory cache unbounded.
    for (const id of evicted ?? entries.filter(entry => !this.pinned(entry)).map(entry => entry.id)) this.memory.delete(id);
  }
  private flush() {
    if (!this.pending.size && !this.pendingTouches.size) return;
    const batch = [...this.pending.values()]; this.pending.clear();
    const pendingIds = new Set(batch.map(({ entry }) => entry.id));
    const touches = [...this.pendingTouches.entries()].filter(([id]) => !pendingIds.has(id)).map(([id, touchedAt]) => ({ id, touchedAt }));
    this.pendingTouches.clear();
    void this.enqueue(async () => {
      if (!batch.length) {
        try { await this.requireBackend().mutate(() => ({ put: [], delete: [], touch: touches })); } catch {}
        return;
      }
      const savedAt = this.now();
      let evicted = new Set<string>();
      const rejected = new Set<string>();
      try {
        await this.requireBackend().mutate(rows => {
          // Native CAS can retry this callback against fresher metadata.
          evicted = new Set(); rejected.clear();
          const existing = new Map(rows.map(entry => [entry.id, entry]));
          for (const item of touches) {
            const entry = existing.get(item.id);
            if (entry && item.touchedAt > entry.touchedAt) existing.set(item.id, { ...entry, touchedAt: item.touchedAt });
          }
          for (;;) {
            const entries = new Map(existing);
            for (const { entry } of batch) if (!protectedKind(entry.kind) && !rejected.has(entry.id)) entries.set(entry.id, metadata(entry));
            const deletions = this.eviction([...entries.values()]);
            if (!deletions) {
              // Drafts still commit when protected overviews exhaust capacity.
              for (const { entry } of batch) if (!protectedKind(entry.kind)) rejected.add(entry.id);
              break;
            }
            const refused = batch.filter(({ entry }) => !rejected.has(entry.id) && deletions.has(entry.id));
            if (!refused.length) { evicted = deletions; break; }
            for (const { entry } of refused) rejected.add(entry.id);
          }
          return {
            put: batch.filter(({ entry }) => !rejected.has(entry.id)).map(({ entry }) => ({ ...metadata(entry), format: 1, json: entry.json, savedAt })),
            delete: [...evicted].map(id => ({ id, protected: false })),
            touch: touches.filter(item => !evicted.has(item.id)),
          };
        });
        for (const id of evicted) { const current = this.memory.get(id); if (current?.persisted) this.memory.delete(id); }
        for (const { entry, resolve } of batch) {
          if (rejected.has(entry.id)) { resolve({ status: 'failed', reason: 'budget' }); continue; }
          if (this.memory.get(entry.id) === entry) { entry.savedAt = savedAt; entry.persisted = true; }
          resolve({ status: 'saved', savedAt });
        }
      } catch {
        for (const { resolve } of batch) resolve({ status: 'failed', reason: this.backend ? 'storage' : 'unavailable' });
      }
    });
  }
  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const next = this.work.catch(() => undefined).then(run); this.work = next; return next;
  }
  private requireBackend(): WorkingSetBackend {
    if (!this.backend) throw new Error('Local storage unavailable');
    return this.backend;
  }
}

/** IndexedDB is only the storage driver. Both this driver and the native bridge
 * run the same WorkingSetStore policy callback inside an atomic write. */
class IndexedDBWorkingSetBackend implements WorkingSetBackend {
  private database?: Promise<IDBDatabase>;
  constructor(private readonly storage: IDBFactory, private readonly options: WorkingSetOptions) {}
  async read(id: string, protectedRecord: boolean): Promise<StoredEntry | undefined> {
    const db = await this.open();
    return await new Promise<StoredEntry | undefined>((resolve, reject) => {
      const tx = db.transaction(protectedRecord ? PROTECTED : CONTENT, 'readonly');
      const request = tx.objectStore(protectedRecord ? PROTECTED : CONTENT).get(id);
      const timer = setTimeout(() => { tx.abort(); reject(new Error('Local read timed out')); }, this.options.storageTimeoutMs ?? 2_000);
      request.onsuccess = () => { clearTimeout(timer); resolve(request.result as StoredEntry | undefined); };
      request.onerror = () => { clearTimeout(timer); reject(request.error); };
      tx.onabort = () => { clearTimeout(timer); reject(tx.error); };
    });
  }
  async mutate(build: (metadata: readonly Metadata[]) => WorkingSetMutation): Promise<void> {
    await this.transact([CONTENT, METADATA, PROTECTED], tx => {
      const index = tx.objectStore(METADATA), content = tx.objectStore(CONTENT), protectedStore = tx.objectStore(PROTECTED);
      const request = index.getAll();
      request.onsuccess = () => {
        try {
          const rows = request.result as Metadata[];
          const mutation = build(rows);
          for (const deletion of mutation.delete) {
            (deletion.protected ? protectedStore : content).delete(deletion.id);
            if (!deletion.protected) index.delete(deletion.id);
          }
          for (const entry of mutation.put) {
            if (protectedKind(entry.kind)) protectedStore.put(entry);
            else { content.put(entry); index.put(metadata(entry)); }
          }
          const current = new Map(rows.map(entry => [entry.id, entry]));
          for (const touch of mutation.touch) {
            const entry = current.get(touch.id);
            // Never resurrect deleted data or replace a concurrent save's metadata.
            if (entry && !mutation.delete.some(deletion => deletion.id === entry.id)) index.put({ ...entry, touchedAt: Math.max(entry.touchedAt, touch.touchedAt) });
          }
        } catch { tx.abort(); }
      };
    });
  }
  async updateProtected(id: string, build: (current: StoredEntry | undefined) => StoredEntry | undefined): Promise<StoredEntry | undefined> {
    let committed: StoredEntry | undefined;
    let failure: unknown;
    try {
      await this.transact([PROTECTED], tx => {
        const store = tx.objectStore(PROTECTED), request = store.get(id);
        request.onsuccess = () => {
          try {
            const previous = request.result as StoredEntry | undefined;
            const next = build(previous);
            if (next && (next.id !== id || !protectedKind(next.kind))) throw new Error('Invalid protected storage update');
            if (next) store.put(next);
            committed = next ?? previous;
          } catch (error) { failure = error; tx.abort(); }
        };
      });
    } catch (error) { throw failure ?? error; }
    return committed;
  }
  private open(): Promise<IDBDatabase> {
    if (!this.storage) return Promise.reject(new Error('Local storage unavailable'));
    return this.database ??= new Promise<IDBDatabase>((resolve, reject) => {
      let retired = false;
      const timer = setTimeout(() => { retired = true; reject(new Error('Local storage open timed out')); }, this.options.storageTimeoutMs ?? 2_000);
      const request = this.storage!.open(this.options.databaseName ?? 'worka-working-set', 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore(CONTENT, { keyPath: 'id' });
        request.result.createObjectStore(PROTECTED, { keyPath: 'id' });
        request.result.createObjectStore(METADATA, { keyPath: 'id' }).createIndex('owner', 'owner');
      };
      request.onerror = () => { clearTimeout(timer); reject(request.error); };
      request.onblocked = () => { clearTimeout(timer); retired = true; reject(new Error('Local storage upgrade blocked')); };
      request.onsuccess = () => {
        const db = request.result;
        clearTimeout(timer);
        if (retired) { db.close(); return; }
        db.onversionchange = () => { db.close(); this.database = undefined; };
        resolve(db);
      };
    }).catch(error => { this.database = undefined; throw error; });
  }
  private async transact(stores: string[], run: (tx: IDBTransaction) => void): Promise<void> {
    const db = await this.open();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(stores, 'readwrite');
      const timer = setTimeout(() => { tx.abort(); reject(new Error('Local save timed out')); }, this.options.storageTimeoutMs ?? 2_000);
      tx.oncomplete = () => { clearTimeout(timer); resolve(); };
      tx.onerror = () => { clearTimeout(timer); reject(tx.error); };
      tx.onabort = () => { clearTimeout(timer); reject(tx.error ?? new Error('Local save aborted')); };
      try { run(tx); } catch (error) { tx.abort(); reject(error); }
    });
  }
}

let shared: WorkingSetStore | undefined;
export function getWorkingSetStore(): WorkingSetStore { return shared ??= new WorkingSetStore(); }
