import type { ResourceRequest, ResourceValue } from '../resources/types';
import type { StoreRef } from './types';

function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }

export function bridgeStoreRef(value: unknown): StoreRef {
  if (typeof value === "string" && value) return value;
  if (isRecord(value) && typeof value.id === "string" && value.id) return { id: value.id, ...(typeof value.scope === "string" ? { scope: value.scope } : {}) };
  throw new Error("状态引用无效");
}

/** A widget can only select resources owned by the note its parent authenticated. */
export function widgetResource(noteId: string, stateRef: string | undefined, requested: unknown): ResourceRequest {
  if (!isRecord(requested) || typeof requested.name !== 'string') throw new Error('无效资源');
  if (requested.connection !== undefined) throw new Error('Provider connections are selected by note queries and actions, not by views');
  const input = isRecord(requested.input) ? requested.input : {};
  if (requested.name === 'record.links') {
    return input.recordId === undefined
      ? { name: 'note.recordLinks', input: { noteId } }
      : { name: 'note.recordLinks', input: { noteId, recordId: typeof input.recordId === 'string' ? input.recordId : '' } };
  }
  if (requested.name === 'links') return { name: 'note.links', input: { noteId } };
  if (requested.name === 'relatedObjects') return { name: 'note.relatedObjects', input: { noteId } };
  if (requested.name === 'connectedNodes') return { name: 'note.connectedNodes', input: { noteId } };
  if (requested.name === 'readiness') return { name: 'note.readiness', input: { noteId } };
  if (requested.name === 'command') return { name: 'command.get', input: { noteId, executionId: typeof input.executionId === 'string' ? input.executionId : '' } };
  if (requested.name === 'state') return { name: 'note.state', input: { noteId, ref: bridgeStoreRef(input.ref ?? stateRef ?? `${noteId}:state`) as ResourceValue } };
  return { name: 'note.query', input: { noteId, name: requested.name, input: (requested.input === undefined ? {} : requested.input) as ResourceValue } };
}
