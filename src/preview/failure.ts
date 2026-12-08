/**
 * Diagnostic hints from the operation that failed.
 * These do not select a repair owner or authorize retries; the connection decides.
 */
export type FailureOwner = 'framework' | 'project' | 'user';

export class PreviewFailure extends Error {
  readonly owner: FailureOwner;
  readonly retryable: boolean;
  readonly log?: string;
  readonly step?: string;
  constructor(message: string, options: {owner: FailureOwner; retryable?: boolean; log?: string; step?: string; cause?: unknown}) {
    super(message, {cause: options.cause});
    this.owner = options.owner;
    this.retryable = options.retryable ?? options.owner === 'framework';
    this.log = options.log;
    this.step = options.step;
  }
}

export function asFailure(error: unknown, step?: string): PreviewFailure {
  if (error instanceof PreviewFailure) return step && !error.step ? new PreviewFailure(error.message, {owner: error.owner, retryable: error.retryable, log: error.log, step, cause: error.cause}) : error;
  return new PreviewFailure(error instanceof Error ? error.message : String(error), {owner: 'project', step, cause: error});
}

/** Adapter and project output is project-owned; never forward credentials. */
export function redact(value: string, limit = 12000): string {
  return value.replace(/(Bearer\s+)[^\s"']+/gi, '$1[redacted]')
    .replace(/((?:password|passwd|token|secret|authorization|cookie|api[_-]?key)["']?\s*[:=]\s*["']?)[^\s,"';}]+/gi, '$1[redacted]')
    .replace(/(https?:\/\/)[^/@\s]+:[^/@\s]+@/g, '$1[redacted]@').slice(0, limit);
}
