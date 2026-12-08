import type { NoteSummary, SessionInteraction, SessionSummary, SkillConnectionSummary } from './api';
import { retainRecordListIdentity } from './snapshot-identity';

function isLiveSessionStatus(status: SessionSummary['status']): boolean {
  return status === 'running' || status === 'queued' || status === 'needs-input';
}

function projectCompactRun(run: NoteSummary['activeRun']): NoteSummary['activeRun'] {
  if (!run) return undefined;
  return {
    id: run.id,
    status: run.status,
    ...(run.sessionId ? { sessionId: run.sessionId } : {}),
  };
}

/** Keep only compact-card, arrival, and layout fields at the desktop board boundary. */
export function projectBoardNotes(previous: readonly NoteSummary[], notes: readonly NoteSummary[]): NoteSummary[] {
  const projected = notes.map((note): NoteSummary => {
    const inlineData = !note.storeRef;
    const activeRun = projectCompactRun(note.activeRun);
    const latestRun = projectCompactRun(note.latestRun);
    return {
      id: note.id,
      ...(note.desktopId ? { desktopId: note.desktopId } : {}),
      title: note.title,
      ...(note.presentationLocale ? { presentationLocale: note.presentationLocale } : {}),
      ...(note.icon ? { icon: note.icon } : {}),
      ...(note.eyebrow ? { eyebrow: note.eyebrow } : {}),
      ...(note.summary ? { summary: note.summary } : {}),
      ...(note.purpose ? { purpose: note.purpose } : {}),
      ...(inlineData && note.body !== undefined ? { body: note.body } : {}),
      ...(inlineData && Object.hasOwn(note, 'content') && note.content !== undefined ? { content: note.content } : {}),
      ...(inlineData && Object.hasOwn(note, 'state') && note.state !== undefined ? { state: note.state } : {}),
      ...(note.kind ? { kind: note.kind } : {}),
      ...(note.activity ? { activity: note.activity } : {}),
      ...(note.pinned ? { pinned: true } : {}),
      ...(note.archived ? { archived: true } : {}),
      ...(note.canvasHidden ? { canvasHidden: true } : {}),
      lifecycle: note.lifecycle ?? (note.codeVersion ? 'ready' : 'building'),
      ...(note.candidateVersion ? { candidateVersion: note.candidateVersion } : {}),
      ...(note.candidatePreview ? { candidatePreview: note.candidatePreview } : {}),
      zIndex: note.zIndex,
      x: note.x,
      y: note.y,
      ...(note.width !== undefined ? { width: note.width } : {}),
      ...(note.height !== undefined ? { height: note.height } : {}),
      ...(note.paletteId ? { paletteId: note.paletteId } : {}),
      ...(note.color ? { color: note.color } : {}),
      ...(note.createdAt ? { createdAt: note.createdAt } : {}),
      ...(note.sessionId ? { sessionId: note.sessionId } : {}),
      ...(note.storeRef ? { storeRef: note.storeRef } : {}),
      ...(note.viewUrl ? { viewUrl: note.viewUrl } : {}),
      ...(note.viewUnavailable ? { viewUnavailable: true } : {}),
      ...(note.hasCode ? { hasCode: true } : {}),
      ...(note.codeVersion ? { codeVersion: note.codeVersion } : {}),
      ...(activeRun ? { activeRun } : {}),
      ...(latestRun ? { latestRun } : {}),
      ...(note.activeRunId ? { activeRunId: note.activeRunId } : {}),
      ...(note.source ? { source: note.source } : {}),
    };
  });
  return retainRecordListIdentity(previous, projected) as NoteSummary[];
}

/** Identity, palette, and creator provenance needed by conversation chrome, links, and references. */
export function projectConversationNotes(previous: readonly NoteSummary[], notes: readonly NoteSummary[]): NoteSummary[] {
  const projected = notes.map((note): NoteSummary => ({
    id: note.id,
    title: note.title,
    lifecycle: note.lifecycle ?? 'ready',
    x: 0,
    y: 0,
    ...(note.desktopId ? { desktopId: note.desktopId } : {}),
    ...(note.paletteId ? { paletteId: note.paletteId } : {}),
    ...(note.color ? { color: note.color } : {}),
    ...(note.icon ? { icon: note.icon } : {}),
    ...(note.source ? { source: note.source } : {}),
  }));
  return retainRecordListIdentity(previous, projected) as NoteSummary[];
}

/** Endpoint and name facts for conversation link tags and session title fallbacks. */
export function projectConversationConnections(
  previous: readonly SkillConnectionSummary[],
  connections: readonly SkillConnectionSummary[],
): SkillConnectionSummary[] {
  const projected = connections.map((connection): SkillConnectionSummary => ({
    id: connection.id,
    name: connection.name,
    goal: '',
    nodeIds: connection.nodeIds,
    enabled: connection.enabled,
    archived: connection.archived,
    revision: '',
    status: 'idle',
  }));
  return retainRecordListIdentity(previous, projected) as SkillConnectionSummary[];
}

/** Strip streaming preview/timestamp churn while keeping Home handoff, attention, and link facts. */
export function projectConversationSessions(previous: readonly SessionSummary[], sessions: readonly SessionSummary[]): SessionSummary[] {
  const priorById = new Map(previous.map(session => [session.id, session]));
  const projected = sessions.map((session): SessionSummary => {
    const prior = priorById.get(session.id);
    const live = isLiveSessionStatus(session.status);
    const updatedAt = live && prior && isLiveSessionStatus(prior.status)
      ? prior.updatedAt ?? session.updatedAt
      : session.updatedAt;
    return {
      id: session.id,
      ...(session.parentId ? { parentId: session.parentId } : {}),
      ...(session.title ? { title: session.title } : {}),
      ...(session.desktopId ? { desktopId: session.desktopId } : {}),
      ...(session.paletteId ? { paletteId: session.paletteId } : {}),
      ...(session.noteId ? { noteId: session.noteId } : {}),
      ...(session.skillConnectionId ? { skillConnectionId: session.skillConnectionId } : {}),
      ...(session.conversationId ? { conversationId: session.conversationId } : {}),
      ...(session.continuedFromSessionId ? { continuedFromSessionId: session.continuedFromSessionId } : {}),
      status: session.status,
      ...(session.hasMessages ? { hasMessages: true } : {}),
      ...(session.seenReplyAt !== undefined ? { seenReplyAt: session.seenReplyAt } : {}),
      ...(session.lastReplyAt !== undefined ? { lastReplyAt: session.lastReplyAt } : {}),
      ...(session.lastReplyRequestId ? { lastReplyRequestId: session.lastReplyRequestId } : {}),
      ...(session.homeAttentionSessionId ? { homeAttentionSessionId: session.homeAttentionSessionId } : {}),
      ...(session.homeAttentionPending !== undefined ? { homeAttentionPending: session.homeAttentionPending } : {}),
      ...(session.homeAttentionNativePending !== undefined ? { homeAttentionNativePending: session.homeAttentionNativePending } : {}),
      ...(session.homeAttentionNativeLinkOnly !== undefined ? { homeAttentionNativeLinkOnly: session.homeAttentionNativeLinkOnly } : {}),
      ...(session.homeUnblocks?.length ? { homeUnblocks: session.homeUnblocks } : {}),
      ...(session.createdAt ? { createdAt: session.createdAt } : {}),
      ...(updatedAt ? { updatedAt } : {}),
    };
  });
  return retainRecordListIdentity(previous, projected) as SessionSummary[];
}

/** Pending interaction facts used by Home handoffs and native host-owned forms. */
export function projectConversationInteractions(
  previous: readonly SessionInteraction[],
  interactions: readonly SessionInteraction[],
): SessionInteraction[] {
  const projected = interactions
    .filter(item => !item.status || item.status === 'pending')
    .map((item): SessionInteraction => ({
      id: item.id,
      ...(item.sessionId ? { sessionId: item.sessionId } : {}),
      kind: item.kind,
      prompt: '',
      status: 'pending',
      ...(item.notificationOwner ? { notificationOwner: item.notificationOwner } : {}),
      ...(item.notificationSessionId ? { notificationSessionId: item.notificationSessionId } : {}),
      ...(item.createdAt !== undefined ? { createdAt: item.createdAt } : {}),
    }));
  return retainRecordListIdentity(previous, projected) as SessionInteraction[];
}

/** Session fields read by NotificationToasts and Home arrival tracking. */
export function projectToastSessions(
  previous: readonly SessionSummary[],
  sessions: readonly SessionSummary[],
  homeSessionId?: string,
): SessionSummary[] {
  const projected = sessions.map((session): SessionSummary => {
    const includeReplySummary = session.id === homeSessionId
      && session.replyNotification === true
      && session.status !== 'running'
      && (session.lastReplyAt ?? 0) > (session.seenReplyAt ?? 0);
    return {
      id: session.id,
      ...(session.title ? { title: session.title } : {}),
      status: session.status,
      ...(session.lastRequestId ? { lastRequestId: session.lastRequestId } : {}),
      ...(session.skillConnectionId ? { skillConnectionId: session.skillConnectionId } : {}),
      ...(session.replyNotification ? { replyNotification: true } : {}),
      ...(session.lastReplyAt !== undefined ? { lastReplyAt: session.lastReplyAt } : {}),
      ...(session.seenReplyAt !== undefined ? { seenReplyAt: session.seenReplyAt } : {}),
      ...(includeReplySummary && session.preview ? { preview: session.preview } : {}),
    };
  });
  return retainRecordListIdentity(previous, projected) as SessionSummary[];
}

/** Note titles needed while rendering annotation popovers; capture reads live metadata at selection time. */
export function projectAnnotationNotes(previous: readonly NoteSummary[], notes: readonly NoteSummary[]): NoteSummary[] {
  const projected = notes.map((note): NoteSummary => ({ id: note.id, title: note.title, lifecycle: note.lifecycle ?? 'ready', x: 0, y: 0 }));
  return retainRecordListIdentity(previous, projected) as NoteSummary[];
}
