/** Page-wide initialization admission. Explicitly opened views have no residency count cap.
 * Keeping an iframe hidden does not release its resident/initializing lease.
 * Unknown external state is never automatically evicted by this ledger.
 */
import { compareReadingPosition } from '../mobile-note-order';
import { DISPLAY_RESOURCE_LIMITS } from '../resources/display-limits';
export const FRONTEND_LIMITS = Object.freeze({ initializing: DISPLAY_RESOURCE_LIMITS.initializing, waiting: DISPLAY_RESOURCE_LIMITS.queued });
export type FrontendLeaseKind = 'note' | 'embed';
export type FrontendLeaseState = 'waiting' | 'admitted' | 'released' | 'rejected';
export type FrontendLease = {
  readonly id: number;
  readonly owner: string;
  readonly generation: string;
  readonly kind: FrontendLeaseKind;
  readonly key: string;
  readonly state: FrontendLeaseState;
  ready(): void;
  release(): void;
  subscribe(listener: () => void): () => void;
};
export type FrontendPosition = { top: number; left: number; visible?: boolean };
type Entry = { id: number; owner: string; generation: string; key: string; kind: FrontendLeaseKind; priority: number; position?: () => FrontendPosition | undefined; state: FrontendLeaseState; initializing: boolean; listeners: Set<() => void> };

export class FrontendAdmission {
  private sequence = 0;
  private entries = new Map<number, Entry>();
  private drainScheduled = false;
  private noteInitializingLimit?: number;
  private activityListeners = new Set<() => void>();
  private notifyActivity() {
    for (const listener of [...this.activityListeners]) {
      try { listener(); } catch (error) { globalThis.reportError?.(error); }
    }
  }
  private scheduleDrain() {
    if (this.drainScheduled) return;
    this.drainScheduled = true;
    queueMicrotask(() => { this.drainScheduled = false; this.drain(); });
  }
  constructor(readonly limits = FRONTEND_LIMITS) {}

  setNoteInitializingLimit(limit: number | undefined) {
    if (this.noteInitializingLimit === limit) return;
    this.noteInitializingLimit = limit;
    this.drain();
  }
  isIdle(): boolean {
    for (const entry of this.entries.values()) {
      if (entry.initializing || entry.state === 'waiting') return false;
    }
    return true;
  }
  subscribeActivity(listener: () => void): () => void {
    this.activityListeners.add(listener);
    return () => { this.activityListeners.delete(listener); };
  }

  private emit(entry: Entry) { for (const listener of [...entry.listeners]) { try { listener(); } catch (error) { globalThis.reportError?.(error); } } }
  private fits(entry: Entry): boolean {
    const admitted = [...this.entries.values()].filter(value => value.state === 'admitted');
    const limit = entry.kind === 'note' && this.noteInitializingLimit !== undefined
      ? this.noteInitializingLimit
      : this.limits.initializing;
    const initializing = entry.kind === 'embed'
      ? admitted.filter(value => value.kind === 'embed' && value.initializing).length
      : admitted.filter(value => value.initializing).length;
    if (initializing >= limit) return false;
    if (entry.kind === 'note') return true;
    return admitted.some(value => value.kind === 'note' && value.owner === entry.owner && value.generation === entry.generation);
  }
  private drain() {
    const waiting = [...this.entries.values()].filter(value => value.state === 'waiting')
      .map(entry => ({ entry, at: entry.position?.() }));
    waiting.sort(({entry: a, at: pa}, {entry: b, at: pb}) => {
      const priority = Math.max(b.priority, pb?.visible ? 2 : 0) - Math.max(a.priority, pa?.visible ? 2 : 0);
      if (priority) return priority;
      return compareReadingPosition(pa, pb) || a.id - b.id;
    });
    for (const {entry} of waiting) {
      if (!this.fits(entry)) continue;
      entry.state = 'admitted'; entry.initializing = true;
      this.emit(entry);
    }
    this.notifyActivity();
  }
  request(input: { owner: string; generation: string; kind?: FrontendLeaseKind; key?: string; priority?: number; position?: () => FrontendPosition | undefined; queue?: boolean; immediate?: boolean }): FrontendLease {
    const entry: Entry = { id: ++this.sequence, owner: input.owner, generation: input.generation, kind: input.kind ?? 'note', key: input.key ?? '', priority: input.priority ?? 0, position: input.position, state: 'waiting', initializing: false, listeners: new Set() };
    // Never count duplicate physical instances as one. Keys are diagnostic;
    // owner+generation callbacks can only retire the exact returned lease.
    const waiting = [...this.entries.values()].filter(value => value.state === 'waiting').length;
    // Opening a note is immediate. Count that startup when admitting more
    // background work, and retain normal ownership until the frame is released.
    const openNow = entry.kind === 'note' && input.immediate;
    if (openNow || (!input.position && this.fits(entry))) { entry.state = 'admitted'; entry.initializing = true; }
    else if (input.queue === false || (entry.kind === 'embed' && waiting >= this.limits.waiting)) entry.state = 'rejected';
    if (entry.state !== 'rejected') {
      this.entries.set(entry.id, entry);
      if (entry.state === 'waiting' && input.position) this.scheduleDrain();
      else this.notifyActivity();
    }
    const release = () => {
      if (entry.state === 'released') return;
      entry.state = 'released'; entry.initializing = false; this.entries.delete(entry.id);
      if (entry.kind === 'note') {
        for (const child of [...this.entries.values()]) if (child.kind === 'embed' && child.owner === entry.owner && child.generation === entry.generation) {
          child.state = 'released'; child.initializing = false; this.entries.delete(child.id); this.emit(child);
        }
      }
      this.emit(entry); this.drain();
    };
    return Object.freeze({ id: entry.id, owner: entry.owner, generation: entry.generation, kind: entry.kind, key: entry.key,
      get state() { return entry.state; },
      ready: () => { if (entry.state !== 'admitted' || !entry.initializing) return; entry.initializing = false; this.drain(); },
      release,
      subscribe: (listener: () => void) => { entry.listeners.add(listener); return () => { entry.listeners.delete(listener); }; },
    });
  }
  snapshot() {
    const entries = [...this.entries.values()];
    return Object.freeze({ notes: entries.filter(e => e.state === 'admitted' && e.kind === 'note').length,
      embeds: entries.filter(e => e.state === 'admitted' && e.kind === 'embed').length,
      initializing: entries.filter(e => e.initializing).length, waiting: entries.filter(e => e.state === 'waiting').length });
  }
}
/** One ledger per host document, shared across desktops and held notes. */
export const frontendAdmission = new FrontendAdmission();
