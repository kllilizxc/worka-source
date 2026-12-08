/** Framework-free error channel: it never creates sessions or reports a false ready. */
export function installBootStatus(target: Window, envelope: { readonly bridge: string; readonly version: number }) {
  let disposed = false;
  let failure: string | undefined;
  let binding: { token: string; sessionId: string; connectionId?: string } | undefined;
  let sent = '';
  const report = () => {
    if (disposed || failure === undefined || binding === undefined) return;
    const key = JSON.stringify([binding.token, binding.sessionId, binding.connectionId ?? '', failure]);
    if (key === sent) return;
    try {
      target.parent.postMessage({ ...envelope, ...binding, type: 'error', boot: true, message: failure, retryable: false }, target.location.origin);
      sent = key;
    } catch { /* A departing parent cannot break boot or teardown. */ }
  };
  const receive = (event: MessageEvent) => {
    if (disposed || target.parent === target || event.source !== target.parent || event.origin !== target.location.origin) return;
    const data = event.data as Record<string, unknown> | null;
    if (!data || typeof data !== 'object' || data.bridge !== envelope.bridge || data.version !== envelope.version || data.type !== 'init') return;
    if (typeof data.token !== 'string' || !data.token || data.token.length > 1024
      || typeof data.sessionId !== 'string' || !data.sessionId || data.sessionId.length > 1024) return;
    const connectionId = typeof data.connectionId === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(data.connectionId) ? data.connectionId : undefined;
    binding = { token: data.token, sessionId: data.sessionId, ...(connectionId ? { connectionId } : {}) };
    report();
  };
  target.addEventListener('message', receive);
  return {
    failed(error: unknown) {
      if (disposed) return;
      try { failure = (error instanceof Error ? error.message : String(error)).slice(0, 4096); }
      catch { failure = 'Native client startup failed'; }
      report();
    },
    ready() { failure = undefined; sent = ''; },
    dispose() { disposed = true; binding = undefined; target.removeEventListener('message', receive); },
  };
}
