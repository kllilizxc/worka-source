import type { ConversationTarget } from './ui-types';

const key = (profile: string, desktopId: string) => `worka:pending-conversation:${JSON.stringify([profile, desktopId])}`;
/** Persist before prepare so a lost response does not become a new creation after refresh. */
export function saveConversationCreation(storage: Pick<Storage, 'setItem'>, profile: string, target: ConversationTarget) {
  if (!target.creationRequestId || !target.desktopId || target.noteId) return;
  storage.setItem(key(profile, target.desktopId), JSON.stringify(target));
}
export function readConversationCreation(storage: Pick<Storage, 'getItem'>, profile: string, desktopId: string): ConversationTarget | undefined {
  try {
    const value = JSON.parse(storage.getItem(key(profile, desktopId)) ?? 'null');
    if (!value || value.desktopId !== desktopId || value.noteId || value.sessionId || value.parentSessionId || value.childId
      || typeof value.creationRequestId !== 'string' || !value.creationRequestId
      || !Number.isFinite(value.anchor?.x) || !Number.isFinite(value.anchor?.y)) return;
    return value as ConversationTarget;
  } catch { return; }
}
export function finishConversationCreation(storage: Pick<Storage, 'getItem' | 'removeItem'>, profile: string, desktopId: string, requestId: string) {
  if (readConversationCreation(storage, profile, desktopId)?.creationRequestId === requestId) storage.removeItem(key(profile, desktopId));
}
