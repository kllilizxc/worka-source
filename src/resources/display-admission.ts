import { DISPLAY_RESOURCE_LIMITS, DisplayCapacityError, type DisplayResourceLimits } from './display-limits';

type Key = object | string;
type Entry = { owners: Map<string, number>; directOwners: Map<string, number>; bytes: number; managed: boolean; kind: 'query' | 'copy'; refusedCopy?: { growth: number; retry: () => void } };
type Task = { managed: boolean; key: Key; owners: Set<string>; signal: AbortSignal; state: 'queued' | 'active'; resolve: (release: () => void) => void; reject: (error: unknown) => void; abort: () => void };
/** One ledger per page. Shared keys/results and physical reads are charged once.
 * Leases are generation-owned: their idempotent release cannot settle a replacement. */
export class DisplayAdmission {
  private entries = new Map<Key, Entry>();
  private tasks = new Set<Task>();
  private draining = false;
  constructor(readonly limits: DisplayResourceLimits = DISPLAY_RESOURCE_LIMITS) {}
  noteOwners(key: Key) { return [...this.entries.get(key)?.owners.keys() ?? []].filter(Boolean); }
  private owners(key: Key) { return new Set([...this.entries.get(key)?.owners.keys() ?? []].filter(Boolean)); }
  private retainedBytes() { return [...this.entries.values()].reduce((sum, entry) => sum + entry.bytes, 0); }
  private count(state: Task['state'], note?: string) { return [...this.tasks].filter(task => task.state === state && (note === undefined || task.owners.has(note))).length; }
  private reservedBytes() { return [...this.tasks].filter(task => task.state === 'active' && task.managed).length * this.limits.jsonBytes; }
  retain(key: Key, noteId?: string, bytes = 0, managed = true, kind: 'query' | 'copy' = 'query', derived = false): () => void {
    const owner = noteId ?? '';
    if (!managed) bytes = 0;
    let entry = this.entries.get(key);
    if (!entry) {
      if ([...this.entries.values()].filter(value => value.kind === kind).length >= this.limits.keys) throw new DisplayCapacityError(kind === 'copy' ? 'retained note snapshots' : 'page query keys');
      if (this.retainedBytes() + this.reservedBytes() + bytes > this.limits.retainedBytes) throw new DisplayCapacityError('retained JSON bytes');
    }
    if (owner) {
      if (!derived && !entry?.directOwners.has(owner)) {
        if ([...this.entries.values()].filter(value => value.kind === kind && value.directOwners.has(owner)).length >= this.limits.keysPerNote) throw new DisplayCapacityError(kind === 'copy' ? 'note retained snapshots' : 'note query keys');
      } else if (derived && !entry?.owners.has(owner)) {
        const derivedLimit = Math.min(this.limits.keys, this.limits.keysPerNote * 4);
        if ([...this.entries.values()].filter(value => value.kind === kind && value.owners.has(owner)).length >= derivedLimit) throw new DisplayCapacityError(kind === 'copy' ? 'note retained snapshots' : 'note query keys');
      }
      // Joining existing work does not start another physical read. Charge the
      // owner below; its next read waits until that note has a free slot.
    }
    if (!entry) this.entries.set(key, entry = { owners: new Map(), directOwners: new Map(), bytes, managed, kind });
    entry.owners.set(owner, (entry.owners.get(owner) ?? 0) + 1);
    if (!derived) entry.directOwners.set(owner, (entry.directOwners.get(owner) ?? 0) + 1);
    for (const task of this.tasks) if (task.key === key && owner) task.owners.add(owner);
    let released = false;
    return () => {
      if (released) return; released = true;
      if (this.entries.get(key) !== entry) return;
      if (!derived) {
        const directCount = entry.directOwners.get(owner)! - 1;
        if (directCount) entry.directOwners.set(owner, directCount); else entry.directOwners.delete(owner);
      }
      const count = entry.owners.get(owner)! - 1;
      if (count) entry.owners.set(owner, count); else entry.owners.delete(owner);
      if (!entry.owners.size) this.entries.delete(key);
      this.drain();
    };
  }
  /** Called before accepting a new snapshot; a refusal leaves the old charge intact. */
  replace(key: Key, bytes: number, checkOnly = false, retryCopy?: () => void) {
    const entry = this.entries.get(key);
    if (!entry?.managed) return;
    if (!checkOnly) delete entry.refusedCopy;
    if (bytes > this.limits.jsonBytes) throw new DisplayCapacityError('single JSON result');
    // The active read's reservation pays for its replacement; other reads keep theirs.
    const ownReservation = [...this.tasks].some(task => task.key === key && task.state === 'active') ? this.limits.jsonBytes : 0;
    const growth = bytes - entry.bytes;
    if (this.retainedBytes() + growth + this.reservedBytes() - ownReservation > this.limits.retainedBytes) {
      if (retryCopy) entry.refusedCopy = { growth, retry: retryCopy };
      throw new DisplayCapacityError('retained JSON bytes');
    }
    if (!checkOnly) {
      const previous = entry.bytes;
      entry.bytes = bytes;
      // Streamed snapshots can free capacity without a read or lease ending.
      if (bytes < previous) this.drain();
    }
  }
  acquire(key: Key, signal: AbortSignal, queue = true): Promise<() => void> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const task: Task = { managed: this.entries.get(key)?.managed !== false, key, signal, owners: this.owners(key), state: 'queued', resolve, reject, abort: () => {} };
      const available = this.available(task);
      // Retained query keys are already bounded. Every admitted query must be
      // able to wait; rejecting a startup burst leaves its subscription stuck.
      if (!available && (!queue || !this.entries.has(key) && (this.count('queued') >= this.limits.queued || [...task.owners].some(note => this.count('queued', note) >= this.limits.queuedPerNote)))) {
        reject(new DisplayCapacityError('waiting reads')); return;
      }
      task.abort = () => {
        // Active work keeps its physical slot until its actual promise settles.
        if (task.state !== 'queued' || !this.tasks.delete(task)) return;
        signal.removeEventListener('abort', task.abort); reject(signal.reason ?? new DOMException('Aborted', 'AbortError')); this.drain();
      };
      this.tasks.add(task); signal.addEventListener('abort', task.abort, { once: true });
      if (signal.aborted) task.abort(); else this.drain();
    });
  }
  private available(task: Task) {
    return this.count('active') < this.limits.reads
      && [...task.owners].every(note => this.count('active', note) < this.limits.readsPerNote)
      && this.retainedBytes() + this.reservedBytes() + (task.managed ? this.limits.jsonBytes : 0) <= this.limits.retainedBytes;
  }
  private drain() {
    if (this.draining) return;
    this.draining = true;
    try {
      for (const task of this.tasks) {
        if (task.state !== 'queued' || !this.available(task)) continue;
        if (task.signal.aborted) { task.abort(); continue; }
        task.state = 'active'; task.signal.removeEventListener('abort', task.abort);
        let released = false;
        task.resolve(() => { if (released) return; released = true; this.tasks.delete(task); this.drain(); });
      }
      let freeBytes: number | undefined;
      for (const entry of this.entries.values()) {
        const copy = entry.refusedCopy;
        if (!copy) continue;
        freeBytes ??= this.limits.retainedBytes - this.retainedBytes() - this.reservedBytes();
        if (copy.growth > freeBytes) continue;
        delete entry.refusedCopy;
        copy.retry();
      }
    } finally { this.draining = false; }
  }
  inspect() { return { keys: [...this.entries.values()].filter(entry => entry.kind === 'query').length, copies: [...this.entries.values()].filter(entry => entry.kind === 'copy').length, reads: this.count('active'), queued: this.count('queued'), retainedBytes: this.retainedBytes(), reservedBytes: this.reservedBytes() }; }
}
