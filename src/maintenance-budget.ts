/** A native tool admission budget for one isolated maintenance request. */
export const MAINTENANCE_TOOL_LIMIT = 200;
export const MAINTENANCE_TIME_LIMIT_MS = 10 * 60_000;
export type MaintenanceBudgetReason = 'tool-calls' | 'wall-time';

interface Entry {
  requestId: string;
  calls: number;
  reason?: MaintenanceBudgetReason;
  stopping?: Promise<boolean>;
  stopAbort: AbortController;
  timer?: ReturnType<typeof setTimeout>;
}

export class MaintenanceBudgets {
  private readonly entries = new Map<string, Entry>();
  constructor(private readonly stop: (sessionId: string, requestId: string, signal: AbortSignal) => Promise<void>,
    private readonly report: (error: unknown) => void,
    private readonly limits: { calls: number; timeMs: number; stopWaitMs?: number } = { calls: MAINTENANCE_TOOL_LIMIT, timeMs: MAINTENANCE_TIME_LIMIT_MS }) {}

  start(sessionId: string, requestId: string): void {
    if (this.entries.has(sessionId)) throw new Error('维护会话已有预算');
    const entry: Entry = { requestId, calls: 0, stopAbort: new AbortController() };
    this.entries.set(sessionId, entry);
  }

  /** Start wall time at the actual native turn, not while its input is queued. */
  activate(sessionId: string, isCurrent: (requestId: string) => boolean): void {
    const entry = this.entries.get(sessionId);
    if (!entry || entry.timer || entry.reason || !isCurrent(entry.requestId)) return;
    entry.timer = setTimeout(() => this.exhaust(sessionId, entry, 'wall-time'), this.limits.timeMs);
    entry.timer.unref?.();
  }

  /** Called synchronously by the native tool registry, including parallel calls. */
  admit(sessionId?: string, isCurrent?: (requestId: string) => boolean): string | undefined {
    const entry = sessionId && this.entries.get(sessionId);
    if (!entry) return;
    // A direct native prompt can race admission outside Worka's session lane.
    // Never charge or stop a different request that became active first.
    if (isCurrent && !isCurrent(entry.requestId)) return;
    this.activate(sessionId!, isCurrent ?? (() => true));
    if (entry.reason || entry.calls >= this.limits.calls) {
      this.exhaust(sessionId!, entry, 'tool-calls');
      return '维护本轮工具调用预算已用完';
    }
    entry.calls++;
  }

  private exhaust(sessionId: string, entry: Entry, reason: MaintenanceBudgetReason): void {
    if (this.entries.get(sessionId) !== entry || entry.reason) return;
    entry.reason = reason;
    entry.stopping = this.stop(sessionId, entry.requestId, entry.stopAbort.signal).then(() => true, error => { if (!entry.stopAbort.signal.aborted) this.report(error); return false; });
  }

  /** Do not ascribe a cancelled turn to this budget until the exact stop is confirmed. */
  async finish(sessionId: string, requestId: string): Promise<MaintenanceBudgetReason | undefined> {
    const entry = this.entries.get(sessionId);
    if (!entry || entry.requestId !== requestId) return;
    clearTimeout(entry.timer);
    this.entries.delete(sessionId);
    entry.stopAbort.abort();
    if (!entry.stopping) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const stopped = await Promise.race([entry.stopping, new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), this.limits.stopWaitMs ?? 1_000); })]);
      return stopped ? entry.reason : undefined;
    } finally { clearTimeout(timer); }
  }

  close(): void {
    for (const entry of this.entries.values()) { clearTimeout(entry.timer); entry.stopAbort.abort(); }
    this.entries.clear();
  }
}
