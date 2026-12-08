/** Observe native tool boundaries without retaining arguments or results. */
export class ShutdownToolDrain {
  private readonly active = new Map<string, Set<string>>();
  private readonly listeners = new Set<() => void>();

  observe(sessionId: string, event: { type: string; data?: unknown }): void {
    const data = event.data && typeof event.data === 'object' ? event.data as Record<string, unknown> : {};
    if (event.type === 'tool/call' && typeof data.callId === 'string') {
      let calls = this.active.get(sessionId);
      if (!calls) this.active.set(sessionId, calls = new Set());
      calls.add(data.callId);
      return;
    }
    const message = data.message && typeof data.message === 'object' ? data.message as Record<string, unknown> : {};
    const source = message.source && typeof message.source === 'object' ? message.source as Record<string, unknown> : {};
    const id = data.callId ?? source.callId ?? message.toolCallId;
    if (event.type === 'tool/result' && typeof id === 'string') {
      const calls = this.active.get(sessionId);
      calls?.delete(id);
      if (!calls?.size) this.active.delete(sessionId);
    } else if (event.type === 'turn/end') this.active.delete(sessionId);
    else return;
    for (const listener of this.listeners) listener();
  }

  /** Wait only for calls already observed at the shutdown boundary. */
  // DSH's SIGTERM shutdown has a fixed five-second process deadline. Leave
  // time for cancellation and durable cleanup before that deadline expires.
  wait(timeoutMs = 3_000): Promise<void> {
    const pending = new Map([...this.active].map(([sessionId, calls]) => [sessionId, new Set(calls)]));
    if (!pending.size) return Promise.resolve();
    return new Promise(resolve => {
      let timer: ReturnType<typeof setTimeout>;
      const finish = () => { clearTimeout(timer); this.listeners.delete(check); resolve(); };
      const check = () => {
        for (const [sessionId, calls] of pending) {
          const current = this.active.get(sessionId);
          for (const id of calls) if (!current?.has(id)) calls.delete(id);
          if (!calls.size) pending.delete(sessionId);
        }
        if (!pending.size) finish();
      };
      this.listeners.add(check);
      timer = setTimeout(finish, timeoutMs);
      check();
    });
  }
}
