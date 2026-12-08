import { briefReply } from './reply-fold';
import type { CoreStore } from './core/store';
import type { NotificationRecord } from './core/types';
import { activeHomeDesktop } from './home-settings';

/** Notification intent is independent of the source task/execution status. */
export type NotificationKind = 'action' | 'info';
export const notificationKinds: readonly string[] = ['action', 'info'];

export function notificationKind(value: unknown): NotificationKind {
  return value === 'action' ? 'action' : 'info';
}
export function plainSummary(body: string): string {
  if (body.trim() === 'needs-input') return '需要补充信息，请打开关联会话查看。';
  return briefReply(body).replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s*[#>]+\s*/gm, '').replace(/[*`~]/g, '').replace(/\s+/g, ' ').trim().slice(0, 220);
}
export const RECENT_INFO_NOTIFICATION_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export interface NoticeEvent {
  occurrenceId?: string; kind?: NotificationKind; readAt?: string | number;
  archivedAt?: string | number; clearedAt?: string | number; resolvedAt?: string | number;
}
export function noticeEnded(item: NoticeEvent): boolean { return Boolean(item.archivedAt || item.clearedAt || item.resolvedAt); }
export function shouldAlert(previous: NoticeEvent | undefined, current: NoticeEvent): boolean {
  return !!current.occurrenceId && previous?.occurrenceId !== current.occurrenceId &&
    (current.kind === 'action' || current.kind === 'info') && !current.readAt && !noticeEnded(current);
}

/** These durable records mirror live requests, not outcomes or general action notices. */
export function isSessionInputNotificationKey(key: string): boolean {
  return key.startsWith('input:') || key.startsWith('session-input:');
}

export function isLiveInputNotification(key: string, notice: NoticeEvent): boolean {
  return isSessionInputNotificationKey(key) && notice.kind === 'action' && !noticeEnded(notice);
}

/** While Home is enabled, only its own proactive messages and alerts may interrupt the user. */
export function isHomeAuthoredNotificationKey(key: string | undefined, homeSessionId: string | undefined): boolean {
  if (!key) return false;
  if (key.startsWith('home-attention:')) return Boolean(homeSessionId);
  return Boolean(homeSessionId && key === `session-reply:${homeSessionId}`);
}

export async function homeAuthoredNotificationOwner(
  core: Pick<CoreStore, 'readRecord' | 'getSession'>,
  record: Pick<NotificationRecord, 'key' | 'notificationSessionId' | 'sourceSessionId'>,
): Promise<{ desktopId: string; sessionId: string } | undefined> {
  if (record.key.startsWith('home-attention:')) {
    const sessionId = record.notificationSessionId ?? record.sourceSessionId;
    const desktopId = sessionId ? await activeHomeDesktop(core, sessionId) : undefined;
    return desktopId && sessionId ? { desktopId, sessionId } : undefined;
  }
  if (record.key.startsWith('session-reply:')) {
    const sessionId = record.key.slice('session-reply:'.length);
    const desktopId = sessionId ? await activeHomeDesktop(core, sessionId) : undefined;
    return desktopId ? { desktopId, sessionId } : undefined;
  }
  return undefined;
}
