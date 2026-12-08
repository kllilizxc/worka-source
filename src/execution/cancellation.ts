/**
 * Local execution transitions, not durable business outcomes. Cancellation only
 * signals intent. The domain decides whether an entered effect is known or uncertain.
 */
export class ExecutionCancellation {
  private phase: 'queued' | 'running' | 'settling' = 'queued';
  private readonly controller = new AbortController();
  private cancellationWrite: Promise<unknown> = Promise.resolve();

  get signal(): AbortSignal { return this.controller.signal; }
  get settling(): boolean { return this.phase === 'settling'; }

  /** The last cancellable boundary before entering provider work. */
  enter(): boolean {
    if (this.phase !== 'queued') throw new Error(`Cannot enter execution while ${this.phase}`);
    if (this.signal.aborted) return false;
    this.phase = 'running';
    return true;
  }

  cancel(reason?: unknown, persist?: () => Promise<unknown>): boolean {
    if (this.settling) return false;
    if (!this.signal.aborted) {
      try { this.cancellationWrite = persist?.() ?? Promise.resolve(); }
      catch (error) { this.cancellationWrite = Promise.reject(error); }
      // A caller may wait later; observe failure now without hiding it from settlement.
      void this.cancellationWrite.catch(() => undefined);
      this.controller.abort(reason);
    }
    return true;
  }

  async flushCancellation(): Promise<void> { await this.cancellationWrite; }

  /** Freeze cancellation before any terminal receipt write, then order its pending intent write. */
  async settle(): Promise<void> {
    this.phase = 'settling';
    await this.flushCancellation();
  }
}
