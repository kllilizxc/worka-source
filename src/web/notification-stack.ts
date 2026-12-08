import type { NotificationSummary, SessionSummary } from './api';
import { isHomeAuthoredNotificationKey, isLiveInputNotification, noticeEnded } from '../notification-semantics';
import { ui } from './ui-copy';

export interface NotificationStackEntry {
  /** Stable surface identity. A new occurrence updates the existing session card. */
  id: string;
  item: NotificationSummary;
  members: NotificationSummary[];
  sessionId?: string;
  sessionTitle?: string;
  reply?: { sessionId: string; readThrough: number };
}
export const notificationSession = (item: NotificationSummary) =>
  item.target?.type === 'conversation' ? item.target.id : item.sessionId;
export const notificationOccurrence = (item: NotificationSummary) => JSON.stringify([item.id, item.occurrenceId]);
export const stackReceipt = (entry: NotificationStackEntry) =>
  JSON.stringify([entry.members.map(notificationOccurrence).sort(), entry.reply]);
/** A Home notice may link to a worker. Reading its native row consumes only
 * that exact occurrence, never the worker's remaining notices or reply cursor. */
export function notificationEntriesForReading(entries: readonly NotificationStackEntry[], sessionId: string | undefined): NotificationStackEntry[] {
  if (!sessionId) return [];
  return entries.flatMap(entry => {
    if (entry.sessionId === sessionId) return [entry];
    const members = entry.members.filter(item => item.homeMessage?.sessionId === sessionId);
    return members.length ? [{ ...entry, members, item: members[0]!, reply: undefined }] : [];
  });
}
const priority = (item: NotificationSummary) => item.id.startsWith('input:') ? 4 : item.kind === 'action' ? 3 : 1;
const at = (item: NotificationSummary) => Date.parse(item.occurredAt ?? item.createdAt ?? '') || 0;

/** Home owns interruptions when enabled. With Home off, surface only live input. */
export function notificationStack(notifications: NotificationSummary[], sessions: SessionSummary[] = [], unlistedFailures: ReadonlySet<string> = new Set(), homeSessionId?: string, homeEnabled?: boolean): NotificationStackEntry[] {
  if (!homeSessionId && homeEnabled !== false) return [];
  const groups = new Map<string, NotificationStackEntry>();
  const sessionById = new Map(sessions.map(session => [session.id, session]));
  for (const item of notifications) {
    if (homeEnabled === false ? !isLiveInputNotification(item.id, item) : !isHomeAuthoredNotificationKey(item.id, homeSessionId)) continue;
    if (item.readAt || noticeEnded(item) || !item.occurrenceId) continue;
    if (!item.target && !item.sessionId && !item.noteId && !item.href) continue;
    const sessionId = notificationSession(item), id = sessionId ? `session:${sessionId}` : item.noteId && item.kind === 'action' ? `note:${item.noteId}:attention` : `notice:${item.id}`;
    if (homeEnabled !== false && item.sourceStatus === 'failed' && sessionId) {
      const session = sessionById.get(sessionId);
      if (!session && !unlistedFailures.has(notificationOccurrence(item))
        || session?.status === 'running' || session && item.runId && session.lastRequestId === item.runId && session.status !== 'failed') continue;
    }
    let group = groups.get(id);
    if (!group) {
      group = { id, item, members: [], sessionId, sessionTitle: sessionId && sessionById.has(sessionId) ? sessionById.get(sessionId)?.title ?? ui('新对话') : undefined };
      groups.set(id, group);
    }
    group.members.push(item);
    if (priority(item) > priority(group.item) ||
      (priority(item) === priority(group.item) && at(item) > at(group.item))) group.item = item;
  }
  for (const session of sessions) {
    if (homeEnabled === false || session.id !== homeSessionId || session.replyNotification !== true) continue;
    const readThrough = session.lastReplyAt ?? 0;
    if (readThrough <= (session.seenReplyAt ?? 0) || session.status === 'running') continue;
    const id = `session:${session.id}`, group = groups.get(id);
    const reply = { sessionId: session.id, readThrough };
    if (group) { group.reply = reply; continue; }
    groups.set(id, { id, sessionId: session.id, sessionTitle: session.title ?? ui('新对话'), reply, members: [],
      item: { id: `session-reply:${session.id}`, occurrenceId: String(readThrough), occurredAt: new Date(readThrough).toISOString(),
        source: session.skillConnectionId ? 'connection' : 'conversation', title: session.title ?? ui('新对话'), summary: session.preview, bodyLoaded: true, kind: 'info', target: { type: 'conversation', id: session.id } } });
  }
  const time = (entry: NotificationStackEntry) => Math.max(entry.reply?.readThrough ?? 0, ...entry.members.map(at));
  const urgent = (entry: NotificationStackEntry) => Number(priority(entry.item) >= 3);
  return [...groups.values()].sort((a, b) => urgent(b) - urgent(a) || time(b) - time(a) || a.id.localeCompare(b.id));
}
