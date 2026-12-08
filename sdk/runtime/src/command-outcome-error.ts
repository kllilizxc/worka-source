/** Host-confirmed terminal command facts. No status grants permission to replay. */
export type CommandOutcomeStatus = 'failed' | 'ambiguous' | 'cancelled' | 'completed';

/** A terminal command could not return a usable result. Local wait failures stay separate. */
export class CommandOutcomeError extends Error {
  readonly code = 'command-outcome';
  constructor(message: string, readonly executionId: string, readonly status: CommandOutcomeStatus, readonly detailExpired = false) {
    super(message);
    this.name = 'CommandOutcomeError';
  }
}

/** Structural because note bundles and host clients can load separate SDK instances. */
export function isCommandOutcomeError(error: unknown): error is CommandOutcomeError {
  if (typeof error !== 'object' || error === null) return false;
  const value = error as Partial<CommandOutcomeError>;
  return value.code === 'command-outcome' && typeof value.message === 'string'
    && typeof value.executionId === 'string' && typeof value.detailExpired === 'boolean'
    && (value.status === 'failed' || value.status === 'ambiguous' || value.status === 'cancelled' || value.status === 'completed');
}
