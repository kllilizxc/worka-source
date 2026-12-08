/** A registration lifetime: revoke queued/new calls immediately, drain calls already running. */
export class AdmissionOwner {
  private accepting = true;
  private readonly pending = new Set<Promise<unknown>>();
  private closing?: Promise<void>;
  constructor(label: string, private readonly unloaded: () => Error = () => new Error(`${label} was unloaded`)) {}

  get inFlightCount(): number {
    return this.pending.size;
  }

  run<T>(operation: () => T | PromiseLike<T>): Promise<T> {
    if (!this.accepting) return Promise.reject(this.unloaded());
    const task = Promise.resolve().then(() => {
      if (!this.accepting) throw this.unloaded();
      return operation();
    });
    this.pending.add(task);
    void task.then(() => this.pending.delete(task), () => this.pending.delete(task));
    return task;
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.accepting = false;
    // Operation errors belong to their callers, not provider teardown.
    return this.closing = Promise.allSettled([...this.pending]).then(() => {});
  }
}
