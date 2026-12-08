/** Initial conservative admission policy, not a browser heap or CPU guarantee. */
import { JsonLimitError } from './bounded-json';
import { DISPLAY_JSON_BYTES } from '../../sdk/runtime/src/display-budget';
export const DISPLAY_RESOURCE_LIMITS = Object.freeze({
  initializing: 2,
  reads: 8,
  readsPerNote: 4,
  queued: 512,
  queuedPerNote: 64,
  keys: 512,
  keysPerNote: 32,
  retainedBytes: 32 * 1024 * 1024,
  jsonBytes: DISPLAY_JSON_BYTES,
});
export type DisplayResourceLimits = { readonly [K in 'reads' | 'readsPerNote' | 'queued' | 'queuedPerNote' | 'keys' | 'keysPerNote' | 'retainedBytes' | 'jsonBytes']: number };
export class DisplayCapacityError extends Error {
  readonly code = 'display-capacity';
  constructor(readonly budget: string) { super(`Waiting for available resources (${budget})`); this.name = 'DisplayCapacityError'; }
}
/** Read-slot backpressure frees itself within milliseconds; only retention budgets (keys/bytes) are real capacity failures. */
export function isTransientDisplayCapacity(error: unknown): error is DisplayCapacityError {
  return error instanceof DisplayCapacityError && error.budget.endsWith('reads');
}
/** Stable code a view can localize from; the English message stays for debugging. Business errors stay unstructured. */
export function displayErrorCode(error: unknown): string | undefined {
  if (error instanceof DisplayCapacityError) return `${error.code}:${error.budget}`;
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' && (error.code === 'display-capacity' || error.code.startsWith('display-capacity:'))) return error.code;
  if (error instanceof Error) {
    const match = /^Waiting for available resources \(([^)]+)\)$/.exec(error.message);
    if (match) return `display-capacity:${match[1]}`;
  }
  if (error instanceof JsonLimitError || error && typeof error === 'object' && 'code' in error && (error.code === 'resource_json_limit' || error.code === 'json-limit')) return 'json-limit';
  if (error && typeof error === 'object' && 'code' in error && error.code === 'collection-stale') return 'collection-stale';
  return undefined;
}
/** RPC transport drops the error class; the budget text survives in the message. */
export function isTransientDisplayCapacityMessage(message: string): boolean {
  return /^Waiting for available resources \(.*reads\b/.test(message);
}
/** Commands and accepted command-result reconciliation use their independent control path. */
export function isDisplayResource(name: string) { return name !== 'command.get'; }
export function resourceNoteId(input: unknown): string | undefined {
  if (input && typeof input === 'object' && 'noteId' in input && typeof input.noteId === 'string') return input.noteId;
  return undefined;
}
