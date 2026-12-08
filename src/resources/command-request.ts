import { createHash } from 'node:crypto';

export const COMMAND_REQUEST_ID_LIMIT = 128;

/** Preserve existing receipt keys; bound composed host IDs without truncating identity. */
export function commandRequestId(id: string): string {
  return id.length <= COMMAND_REQUEST_ID_LIMIT ? id : `sha256:${createHash('sha256').update(id).digest('hex')}`;
}

/** Admission was rejected before any command side effect. Retrying needs corrected input. */
export class CommandValidationError extends Error {
  readonly code = 'command-invalid-request';
}
