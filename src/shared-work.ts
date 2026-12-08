import { waitWithSignal } from './runtime/rpc';

interface Job {
  controller: AbortController;
  callers: Set<symbol>;
  task: Promise<unknown>;
  settled: boolean;
}

/**
 * One in-flight job per key, shared by every caller that asks for the same key.
 * A caller that stops waiting leaves the job running for the others; the job is
 * cancelled only when its last caller leaves, and that caller waits for it to
 * settle. A finished job is never remembered as a success: the next call runs again.
 * Providers use it so that notes needing the same connection prepare it once.
 */
export class SharedWork {
  private readonly jobs = new Map<string, Job>();
  private readonly stopped = new AbortController();

  async run<T>(key: string, work: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const callerSignal = signal ? AbortSignal.any([signal, this.stopped.signal]) : this.stopped.signal;
    callerSignal.throwIfAborted();
    let job = this.jobs.get(key);
    if (!job) {
      const controller = new AbortController();
      const created: Job = { controller, callers: new Set(), task: Promise.resolve(), settled: false };
      created.task = Promise.resolve().then(() => { controller.signal.throwIfAborted(); return work(controller.signal); })
        .finally(() => {
          created.settled = true;
          if (!created.callers.size && this.jobs.get(key) === created) this.jobs.delete(key);
        });
      this.jobs.set(key, created);
      job = created;
    }
    // A cancelled job keeps its key until it settles, so a new caller cannot
    // start a competing job while the old one may still be changing things.
    job.controller.signal.throwIfAborted();
    const caller = Symbol();
    job.callers.add(caller);
    try {
      return await waitWithSignal(job.task, callerSignal) as T;
    } finally {
      job.callers.delete(caller);
      if (!job.callers.size && !job.settled) {
        job.controller.abort(callerSignal.reason ?? new Error('No caller is waiting for this work'));
        await job.task.catch(() => {});
      }
      if (!job.callers.size && job.settled && this.jobs.get(key) === job) this.jobs.delete(key);
    }
  }

  /** Cancel every job, for example when the provider unloads. */
  close(reason: unknown = new Error('Shared work was closed')) {
    this.stopped.abort(reason);
    for (const job of this.jobs.values()) job.controller.abort(reason);
  }
}
