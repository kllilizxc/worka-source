/** In-process ordering only. Durable admission and business identity belong to callers. */
export class SerialLanes<Key = string> {
  private readonly tails = new Map<Key, Promise<unknown>>();

  has(key: Key): boolean { return this.tails.has(key); }

  /** The current tail, including its rejection; awaiting it waits for everything queued so far. */
  peek(key: Key): Promise<unknown> | undefined { return this.tails.get(key); }

  run<T>(key: Key, operation: () => Promise<T> | T): Promise<T> {
    const predecessor = this.tails.get(key);
    const task = (predecessor ?? Promise.resolve()).catch(() => undefined).then(operation);
    this.tails.set(key, task);
    const release = () => { if (this.tails.get(key) === task) this.tails.delete(key); };
    // Observe both outcomes without creating an unhandled rejecting finally branch.
    void task.then(release, release);
    return task;
  }

  /** Claim synchronously, before the operation can yield. Busy lanes never queue a duplicate. */
  tryRun<T>(key: Key, operation: () => Promise<T> | T): Promise<T> | undefined {
    return this.has(key) ? undefined : this.run(key, operation);
  }

  /** In-flight sharing: a busy key returns the running task instead of queueing behind it. */
  coalesce<T>(key: Key, operation: () => Promise<T> | T): Promise<T> {
    const running = this.tails.get(key);
    return running !== undefined ? running as Promise<T> : this.run(key, operation);
  }

  async drain(key?: Key): Promise<void> {
    // Work accepted while the current tail is running also belongs to the drain.
    while (key === undefined ? this.tails.size : this.tails.has(key)) {
      await Promise.allSettled(key === undefined ? this.tails.values() : [this.tails.get(key)!]);
    }
  }
}

/** Revocable queue admission; unlike cancellation, closing never claims an effect was undone. */
export class ExecutionAdmission<Key = string> {
  private state: 'open' | 'closed' = 'open';
  private readonly lanes = new SerialLanes<Key>();
  constructor(private readonly closedMessage: string) {}

  assertOpen(): void { if (this.state === 'closed') throw new Error(this.closedMessage); }
  close(): void { this.state = 'closed'; }
  enqueue<T>(key: Key, operation: () => Promise<T> | T): Promise<T> {
    try { this.assertOpen(); } catch (error) { return Promise.reject(error); }
    return this.lanes.run(key, () => { this.assertOpen(); return operation(); });
  }
  drain(key?: Key): Promise<void> { return this.lanes.drain(key); }
}
