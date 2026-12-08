import type { NoteSummary, SessionSummary } from './api';
import type { ConversationTarget } from './ui-types';

/** Remember identity after opening, without replaying the one-shot creation/prefill intent. */
export function rememberedConversationTarget(target: ConversationTarget, sessionId: string): ConversationTarget {
  const { prefill, creationRequestId, newSession, ...identity } = target;
  return { ...identity, sessionId };
}

/**
 * Only ordinary desktop conversations own placed bubbles; opening a connection or task
 * conversation may leave a saved position, but does not place it on the desktop.
 * Selection changes presentation, never membership of the desktop's placed bubbles. The one
 * exception is the conversation being composed right now: it already owns its seat, so its bubble
 * is there to fly into the composer, and it leaves again if the user walks away without sending.
 */
export function canvasConversations(sessions: readonly SessionSummary[], notes: readonly NoteSummary[], composingId?: string) {
  const noteIds = new Set(notes.map(note => note.id));
  const sessionIds = new Set(notes.map(note => note.sessionId));
  return sessions.filter(session => session.desktopConversation === true && session.canvasPosition && (session.hasMessages || session.id === composingId)
    && !noteIds.has(session.noteId!) && !sessionIds.has(session.id));
}

export function desktopConversations(sessions: readonly SessionSummary[], desktopId: string) {
  return sessions.filter(session => session.desktopConversation === true && session.desktopId === desktopId);
}
export function selectedDesktopConversation(sessions: readonly SessionSummary[], desktopId: string, selectedId?: string) {
  const eligible = desktopConversations(sessions, desktopId);
  return eligible.find(session => session.id === selectedId)
    ?? [...eligible].sort((a, b) => (Date.parse(b.updatedAt ?? '') || 0) - (Date.parse(a.updatedAt ?? '') || 0) || a.id.localeCompare(b.id))[0];
}
export function desktopSelectionKey(profile: string, desktopId: string) {
  return `worka:conversation-selection:${JSON.stringify([profile, desktopId])}`;
}

/** Reuse only the still-selected empty desktop draft, never a context-bearing New intent. */
export function canReuseEmptyConversation(
  request: { sessionId?: string; noteId?: string; childId?: string; prefill?: string; context?: unknown; newSession?: boolean },
  current: { sessionId?: string; desktopId?: string; noteId?: string; childId?: string } | null,
  desktopId: string | undefined,
  state: { target: object | null; sessionId: string; empty: boolean } | undefined,
) {
  return !request.newSession && !request.sessionId && !request.noteId && !request.childId && !request.prefill && !request.context
    && state?.empty === true && state.target === current && !!desktopId && current?.desktopId === desktopId
    && (!current.sessionId || current.sessionId === state.sessionId) && !current.noteId && !current.childId;
}

/** An enabled desktop chooses its stable Home identity; off leaves the existing selection path untouched. */
export function homeDesktopSelection(enabled: boolean, desktopId: string, homeSessionId?: string): Pick<ConversationTarget, 'desktopId' | 'sessionId' | 'newSession' | 'creationRequestId'> | undefined {
  if (!enabled) return undefined;
  return homeSessionId ? { desktopId, sessionId: homeSessionId }
    : { desktopId, newSession: true, creationRequestId: `home:${desktopId}` };
}

/** The creation target remains the panel owner after the prepared ID arrives. */
export function isHomeConversation(target: ConversationTarget | null, desktopId: string, homeSessionId?: string) {
  return Boolean(target && (target.creationRequestId === `home:${desktopId}` || homeSessionId && target.sessionId === homeSessionId));
}

/** An enabled Home owns desktop selection; note surfaces keep their remembered conversations. */
export function surfaceConversationSelection(
  remembered: ConversationTarget | null | undefined,
  noteSurface: boolean,
  homeEnabled: boolean,
  desktopId: string,
  homeSessionId?: string,
) {
  const home = !noteSurface && homeDesktopSelection(homeEnabled, desktopId, homeSessionId);
  if (home) return { kind: 'home' as const, target: home };
  return remembered != null ? { kind: 'remembered' as const, target: remembered } : undefined;
}

/** A committed model successor replaces the temporary identity learned at creation. */
export function currentHomeSessionId(desktopId: string, persistedId?: string, prepared?: { desktopId: string; sessionId: string }) {
  return persistedId ?? (prepared?.desktopId === desktopId ? prepared.sessionId : undefined);
}

/** Offer a return to Home for any non-Home conversation while on the desktop homescreen. */
export function canReturnToHome(options: {
  homeEnabled?: boolean;
  homeSessionId?: string;
  desktopId?: string;
  target?: ConversationTarget | null;
  sessionId?: string;
  desktopConversation?: boolean;
  noteSurface?: string;
  noteId?: string;
}) {
  if (!options.homeEnabled || options.noteSurface) return false;
  if (options.target !== undefined && options.desktopId !== undefined) {
    return Boolean(options.target) && !isHomeConversation(options.target, options.desktopId, options.homeSessionId);
  }
  return Boolean(options.sessionId && options.sessionId !== options.homeSessionId);
}
