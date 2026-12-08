/** Observers may fail independently; a committed transition still reaches its peers. */
export function reportObserverError(cause: unknown): void {
  if (cause instanceof DOMException && cause.name === 'AbortError') return;
  // Keep the diagnostic stack without retaining the failed observer's realm.
  const detail = cause instanceof Error ? cause.stack ?? cause.message : String(cause);
  try { console.error('Worka observer failed', detail); } catch { /* Reporting cannot break cleanup. */ }
}
export function notifyListeners(listeners: Iterable<() => void>): void {
  for (const listener of [...listeners]) {
    try {
      const result: unknown = listener();
      if (result && (typeof result === 'object' || typeof result === 'function') && typeof (result as { then?: unknown }).then === 'function') {
        void Promise.resolve(result).catch(reportObserverError);
      }
    } catch (cause) { reportObserverError(cause); }
  }
}
