/** A provider explicitly rejected the requested operation. This never grants replay permission. */
export class OperationRejectedError extends Error {
  readonly code = 'operation-rejected';
  constructor(message: string) { super(message); this.name = 'OperationRejectedError'; }
}

/** Structural because extensions and action workers load separate module instances. */
export function isOperationRejectedError(error: unknown): error is Error & {code: 'operation-rejected'} {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'operation-rejected';
}
