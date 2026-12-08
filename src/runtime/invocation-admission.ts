import {AsyncLocalStorage} from 'node:async_hooks';

/** Bounded invocation lanes; queued calls retain their own dependency/caller context. */
export class NoteActionAdmission {
  private readonly queues = new Map<string, Array<{ run: () => Promise<unknown>; resolve: (value: unknown) => void; reject: (error: unknown) => void }>>();
  private readonly active = new Set<string>();
  private queued = 0;
  private closed = false;
  private waiters: (() => void)[] = [];
  constructor(private readonly concurrency = 4, private readonly perNote = 64, private readonly total = 256) {}

  run<T>(noteId: string, run: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Action admission is closed'));
    const queue = this.queues.get(noteId) ?? [];
    if (queue.length >= this.perNote || this.queued >= this.total) return Promise.reject(new Error('Action queue capacity exceeded'));
    const result = new Promise<T>((resolve, reject) => {
      const restore=AsyncLocalStorage.snapshot();
      queue.push({ run:()=>restore(run), resolve: value => resolve(value as T), reject });
    });
    this.queues.set(noteId, queue); this.queued++;
    this.pump();
    return result;
  }
  private pump(): void {
    for (const [noteId, queue] of this.queues) {
      if (this.active.size >= this.concurrency) break;
      if (this.active.has(noteId)) continue;
      const next = queue.shift();
      if (!next) { this.queues.delete(noteId); continue; }
      this.queued--; this.active.add(noteId);
      // Rotate this note behind other waiting notes instead of draining a hot note first.
      this.queues.delete(noteId);
      if (queue.length) this.queues.set(noteId, queue);
      void Promise.resolve().then(next.run).then(next.resolve, next.reject).finally(() => {
        this.active.delete(noteId); this.pump();
        if (!this.active.size && !this.queued) for (const resolve of this.waiters.splice(0)) resolve();
      });
    }
  }
  close(): void {
    this.closed = true;
    for (const queue of this.queues.values()) for (const task of queue) task.reject(new Error('Action admission is closed'));
    this.queues.clear(); this.queued = 0;
  }
  drain(): Promise<void> { return !this.active.size && !this.queued ? Promise.resolve() : new Promise(resolve => this.waiters.push(resolve)); }
}
