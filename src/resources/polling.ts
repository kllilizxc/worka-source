/** Adapters classify provider hints; the host owns scheduling and jitter. */
export interface RetryPolicy {
  maxBackoffMs?: number;
  /** Disable jitter when the adapter targets a wall-clock boundary. */
  jitter?: boolean;
  retry?(error: unknown): { afterMs?: number; backoff?: boolean };
}
export function pollingDelay(intervalMs: number, failures: number, error: unknown, policy: RetryPolicy, random = Math.random) {
  if (!Number.isFinite(intervalMs) || intervalMs < 100) throw new Error('Adapter polling interval must be at least 100ms');
  const maximum = policy.maxBackoffMs ?? intervalMs * 16;
  if (!Number.isFinite(maximum) || maximum < 100) throw new Error('Invalid adapter maximum backoff');
  const retry = failures ? policy.retry?.(error) : undefined;
  const minimum = retry?.afterMs ?? 0;
  if (!Number.isFinite(minimum) || minimum < 0) throw new Error('Invalid adapter retry delay');
  const delay = Math.min(intervalMs * 2 ** (retry?.backoff === false ? 0 : Math.min(failures, 10)), maximum);
  // Never jitter earlier than the provider's Retry-After, even when it exceeds our backoff cap.
  return Math.max(minimum, delay * (policy.jitter === false ? 1 : 0.9 + random() * 0.2));
}
