/** A registration owns provider work, including work whose last consumer has left. */
export class ResourceLifetime {
  private static readonly closings = new WeakMap<Promise<unknown>, ResourceLifetime>();
  private static readonly cleanupStack: ResourceLifetime[] = [];
  private readonly pending = new Set<Promise<unknown>>();
  private readonly dependencies = new Map<ResourceLifetime, number>();
  private readonly failures: unknown[] = [];
  private closing?: Promise<void>;
  revoked = false;
  constructor(private readonly label: string, private readonly failed: () => void) {}

  track<T>(task: Promise<T>): Promise<T> {
    this.pending.add(task);
    // Observe both outcomes immediately, even when a consumer stops waiting.
    void task.then(() => this.pending.delete(task), () => this.pending.delete(task));
    return task;
  }

  private waitsFor(owner: ResourceLifetime, seen = new Set<ResourceLifetime>()): boolean {
    if (this === owner) return true;
    if (seen.has(this)) return false;
    seen.add(this);
    return [...this.dependencies.keys()].some(dependency => dependency.waitsFor(owner, seen));
  }

  cleanup(operation: () => unknown): void {
    const fail = (error: unknown) => {
      this.failures.push(error);
      // Failure notification is secondary; it cannot interrupt resource cleanup.
      try { this.failed(); } catch (notificationError) { this.failures.push(notificationError); }
    };
    ResourceLifetime.cleanupStack.push(this);
    try {
      const result = operation();
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        const owner = ResourceLifetime.closings.get(result as Promise<unknown>);
        // A disposer can return the close it just reentered. That close already
        // owns this cleanup; awaiting it here would make teardown wait on itself.
        if (owner && (ResourceLifetime.cleanupStack.includes(owner) || owner.waitsFor(this))) return;
        if (owner) this.dependencies.set(owner, (this.dependencies.get(owner) ?? 0) + 1);
        this.track(Promise.resolve(result).then(() => {}, fail).then(() => {
          if (owner) {
            const remaining = this.dependencies.get(owner)! - 1;
            if (remaining) this.dependencies.set(owner, remaining); else this.dependencies.delete(owner);
          }
        }));
      }
    } catch (error) { fail(error); }
    finally { ResourceLifetime.cleanupStack.pop(); }
  }

  close(revoke: () => void, finalize?: () => unknown): Promise<void> {
    if (this.closing) return this.closing;
    this.revoked = true;
    // Install the promise before an adapter can synchronously reenter teardown.
    this.closing = Promise.resolve().then(async () => {
      // Async subscription setup can add its late disposer while draining.
      while (this.pending.size) await Promise.allSettled([...this.pending]);
      if (finalize) {
        this.cleanup(finalize);
        while (this.pending.size) await Promise.allSettled([...this.pending]);
      }
      if (this.failures.length) throw new AggregateError(this.failures, `${this.label} cleanup failed`);
    });
    ResourceLifetime.closings.set(this.closing, this);
    this.cleanup(revoke);
    // Fire-and-forget releases cannot create an unhandled rejection;
    // awaiting the original promise still observes the aggregate failure.
    void this.closing.catch(() => {});
    return this.closing;
  }
}
