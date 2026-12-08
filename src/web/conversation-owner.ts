import type { ConversationTarget } from './ui-types';

type Owner = Pick<ConversationTarget, 'desktopId' | 'noteId' | 'sessionId' | 'creationRequestId'>;

export function conversationIdentityKey(target: Owner | null) {
  return target ? JSON.stringify([target.desktopId, target.noteId, target.sessionId, target.creationRequestId]) : '';
}

/** A bound session owns its draft even if its note association changes while
 * a selection is being accepted. An unbound creation still has its own key. */
export function conversationInputKey(target: Owner | null) {
  return target ? JSON.stringify([target.desktopId, target.sessionId ? undefined : target.noteId, target.sessionId, target.creationRequestId]) : '';
}

export function inputKeyFromIdentity(key: string) {
  if (!key) return '';
  const [desktopId, noteId, sessionId, creationRequestId] = JSON.parse(key) as [string | undefined, string | undefined, string | undefined, string | undefined];
  return conversationInputKey({ desktopId, noteId, sessionId, creationRequestId });
}

/** The same lookup is used by selection and its early input handoff. */
export function resolveConversationNote<T extends { id: string; sessionId?: string }>(notes: readonly T[] | undefined, noteId?: string, sessionNoteId?: string, sessionId?: string) {
  return notes?.find(note => note.id === (noteId ?? sessionNoteId) || Boolean(sessionId && note.sessionId === sessionId));
}
