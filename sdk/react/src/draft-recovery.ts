import type { JsonValue } from '@dsh-workbench/runtime/view';
import type { NoteDraftCheckpoint } from './note-draft-controller';

const MAX_CHECKPOINT_BYTES = 512 * 1024;
/** Reject lossy JSON conversion: a checkpoint must preserve the draft exactly. */
export function checkpointJson(checkpoint: NoteDraftCheckpoint<unknown>): JsonValue {
  const seen = new Set<object>();
  let nodes = 0;
  const visit = (value: unknown, depth = 0): void => {
    if (++nodes > 16_384 || depth > 32) throw new Error('Draft recovery checkpoint is too complex');
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
    if (typeof value === 'number' && Number.isFinite(value)) return;
    if (typeof value !== 'object' || !value) throw new Error('This draft contains non-JSON values and cannot be recovered after a frontend failure');
    if (seen.has(value)) throw new Error('This draft contains a cycle and cannot be checkpointed');
    if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) throw new Error('This draft contains a custom object and cannot be checkpointed');
    seen.add(value);
    const keys = Object.keys(value);
    if (Array.isArray(value)) {
      if (keys.length !== value.length || keys.some((key, index) => key !== String(index))) throw new Error('Sparse or decorated arrays cannot be checkpointed exactly');
    } else if (Reflect.ownKeys(value).length !== keys.length) throw new Error('Hidden object fields cannot be checkpointed exactly');
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      if (!('value' in descriptor)) throw new Error('Draft recovery does not serialize accessor properties');
      const child: unknown = descriptor.value;
      // Revision is an optional metadata field; undefined business values are lossy.
      if (child === undefined && key === 'revision' && (value === checkpoint || value === checkpoint.intent)) continue;
      visit(child, depth + 1);
    }
    seen.delete(value);
  };
  visit(checkpoint);
  const encoded = JSON.stringify(checkpoint);
  if (new TextEncoder().encode(encoded).byteLength > MAX_CHECKPOINT_BYTES) throw new Error('Draft recovery checkpoint exceeds 512 KiB');
  return JSON.parse(encoded) as JsonValue;
}
export function readCheckpoint(value: unknown, key: string): NoteDraftCheckpoint<unknown> | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid recovered draft');
  const row = value as Record<string, unknown>;
  if (row.version !== 1 || row.key !== key || !('value' in row) || !('baseline' in row) || typeof row.uncertain !== 'boolean') throw new Error('Invalid recovered draft identity');
  if (row.identityOnly !== undefined && row.identityOnly !== true) throw new Error('Invalid identity-only recovery marker');
  if (row.identityOnly === true && (!row.intent || !row.command || row.value !== null || row.baseline !== null || (row.intent as Record<string,unknown>).value !== null || (row.intent as Record<string,unknown>).baseline !== null || (row.command as Record<string,unknown>).input !== null || row.uncertain !== true)) throw new Error('Invalid identity-only recovery envelope');
  if (row.intent !== undefined && (typeof row.intent !== 'object' || !row.intent || typeof (row.intent as Record<string, unknown>).requestId !== 'string' || !('value' in row.intent) || !('baseline' in row.intent))) throw new Error('Invalid recovered save intent');
  if (row.command !== undefined && (!row.command || typeof row.command !== 'object' || typeof (row.command as Record<string,unknown>).name !== 'string' || !('input' in row.command))) throw new Error('Invalid recovered command identity');
  if (row.receipt !== undefined && (!row.receipt || typeof row.receipt !== 'object' || Array.isArray(row.receipt))) throw new Error('Invalid recovered command receipt');
  checkpointJson(row as NoteDraftCheckpoint<unknown>);
  return row as NoteDraftCheckpoint<unknown>;
}
/** Keep the original execution address in the same bounded store when values are too large. */
export function identityCheckpoint(checkpoint: NoteDraftCheckpoint<unknown>): NoteDraftCheckpoint<null> {
  if (!checkpoint.intent || !checkpoint.command) throw new Error('No command identity is available for recovery');
  return { version: 1, key: checkpoint.key, value: null, baseline: null, identityOnly: true,
    ...(checkpoint.revision === undefined ? {} : { revision: checkpoint.revision }),
    intent: { value: null, baseline: null, requestId: checkpoint.intent.requestId,
      ...(checkpoint.intent.revision === undefined ? {} : { revision: checkpoint.intent.revision }) },
    uncertain: true, command: { name: checkpoint.command.name, input: null } };
}
