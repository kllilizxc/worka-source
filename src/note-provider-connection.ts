import type {CoreStore} from './core/store';
import type {SessionRef} from './core/types';
import {sessionParentId} from './service-helpers';
import {noteConfigRef} from '@dsh-workbench/runtime/internal';

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

export function ordinaryInitializationSession(session: SessionRef, noteId: string | undefined, desktopId?: string): boolean {
  const sharedDesktopHandoff = noteId !== undefined && !session.noteId && !!session.handoffDesktopId
    && session.desktopId === session.handoffDesktopId && (!desktopId || session.desktopId === desktopId);
  return (session.noteId === noteId || sharedDesktopHandoff)
    && (!desktopId || (session.desktopId === desktopId && session.scope !== 'workspace'))
    && !session.purpose && session.contextMode !== 'task' && !session.skillConnectionId && !session.delegationId && !sessionParentId(session);
}

/** Resolve a note's saved connection choice; provider input never supplies this authority. */
export async function resolveNoteProviderConnection(
  core: Pick<CoreStore, 'readRecord' | 'getNote'>, noteId: string | undefined, alias: unknown, provider: string,
): Promise<import('./application/contracts').Caller['providerConnection']> {
  if (alias === undefined) return undefined;
  if (typeof alias !== 'string' || !alias.trim() || alias !== alias.trim() || alias.length > 200)
    throw new Error('Provider connection needs a configured connection name');
  if (!noteId) throw new Error('Provider connections require a real note');
  const [note, config] = await Promise.all([core.getNote(noteId), core.readRecord<Record<string, unknown>>('states', noteConfigRef(noteId))]);
  if (!note) throw new Error('Provider connections require a real note');
  const {desktopId} = note.value;
  const connections = config?.value.connections;
  const reference = object(connections) && Object.hasOwn(connections, alias) ? connections[alias] : undefined;
  if (!object(reference) || typeof reference.provider !== 'string' || typeof reference.connectionId !== 'string'
    || !reference.connectionId.trim() || reference.connectionId !== reference.connectionId.trim() || reference.connectionId.length > 1000)
    throw new Error(`Configure provider connection "${alias}" for this note`);
  if (reference.provider !== provider) throw new Error(`Connection "${alias}" belongs to provider ${reference.provider}, not ${provider}`);
  return Object.freeze({provider, connectionId: reference.connectionId, ...(desktopId ? {desktopId} : {})});
}
