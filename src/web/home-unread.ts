import { mascotUnreadReceipt, type MascotUnreadProjection } from '../native-conversation-contract';
import { isHomeAuthoredNotificationKey, noticeEnded } from '../notification-semantics';
import type { NotificationSummary, SessionSummary } from './api';

/** Only a confirmed Home-authored native message contributes a stack card. */
export function homeUnreadNoticeIds(notifications: readonly NotificationSummary[] | undefined, homeSessionId: string | undefined): string[] {
  return homeSessionId ? [...new Set((notifications ?? []).flatMap(notice =>
    isHomeAuthoredNotificationKey(notice.id, homeSessionId) && notice.homeMessage?.sessionId === homeSessionId && !notice.readAt && !noticeEnded(notice) && notice.occurrenceId ? [notice.homeMessage.messageId] : []))] : [];
}
export function homeUnreadProjection(session: Pick<SessionSummary, 'id' | 'seenReplyAt' | 'lastReplyAt' | 'lastReplyRequestId'> | undefined,
  noticeIds: readonly string[]): MascotUnreadProjection | undefined {
  return session && { sessionId: session.id, seenReplyAt: session.seenReplyAt ?? 0,
    lastReplyAt: session.lastReplyAt ?? 0, lastReplyRequestId: session.lastReplyRequestId, noticeIds };
}
/** Gate in the parent render, before any read effects run. A newer workspace
 * snapshot must not be consumed by the previous native paint acknowledgement. */
export function homeReadableSession(reading: { sessionId?: string; receipt?: string }, homeSessionId: string | undefined,
  projection: MascotUnreadProjection | undefined): string | undefined {
  if (!reading.sessionId || reading.sessionId !== homeSessionId) return reading.sessionId;
  return projection && reading.receipt === mascotUnreadReceipt(projection) ? reading.sessionId : undefined;
}
