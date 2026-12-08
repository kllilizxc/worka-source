export const SESSION_REFRESH_MS = 8_000;

/** A hung credential request must not poison the shared refresh promise. The
 * race also bounds adapters that fail to reject when their signal is aborted. */
export function createSessionRefresh(refresh: (signal: AbortSignal) => Promise<void>): () => Promise<void> {
  let inFlight: Promise<void> | undefined;
  return () => {
    if (inFlight) return inFlight;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new DOMException('Worka session refresh timed out', 'TimeoutError');
        controller.abort(error); reject(error);
      }, SESSION_REFRESH_MS);
    });
    const current = Promise.race([Promise.resolve().then(() => refresh(controller.signal)), expired]).finally(() => {
      clearTimeout(timer);
      if (inFlight === current) inFlight = undefined;
    });
    inFlight = current;
    return current;
  };
}
