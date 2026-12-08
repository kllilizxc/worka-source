import { isEnglish } from './generation-locale';
import { createHash, randomUUID } from 'node:crypto';
import { CoreStore, RevisionConflictError } from './core/store';
import type { NotificationSendInput } from '@dsh-workbench/runtime/internal';
import { parseWorkbenchHref } from '@dsh-workbench/runtime';

/** Caller identity comes from the host, never from the message or its link. */
export interface NotificationSender {
  noteId?: string;
  scheduleId?: string;
  sessionId?: string;
  connectionId?: string;
  requestId?: string;
  originRequestId?: string;
}

export function notificationHref(value: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 16_384 || /[\u0000-\u0020\u007f]/.test(value)) throw new Error('通知需要有效的 href');
  if (/^https?:\/\//i.test(value)) {
    const url = new URL(value);
    if (url.username || url.password) throw new Error('通知地址不能携带访问凭据');
    return url.href;
  }
  // Use the host's address grammar; bare note-local /tasks/... has no source identity.
  const parsed = value.startsWith('/') && parseWorkbenchHref(value);
  if (!parsed) throw new Error('通知 href 需要 Worka 应用地址（如 /notes/<id>/）或完整 http(s) 地址');
  return parsed.href;
}

export function authorNotificationKey(sender: NotificationSender): string {
  const identity = sender.requestId ? createHash('sha256').update(JSON.stringify([sender.noteId, sender.scheduleId, sender.sessionId, sender.requestId])).digest('hex') : randomUUID();
  return `notice:${identity}`;
}

/** Explicit intents create silent history records and wake Home's attention filter; retries remain idempotent. */
export async function sendAuthorNotification(core: CoreStore, input: NotificationSendInput, sender: NotificationSender = {}): Promise<{id:string;href:string}> {
  if (typeof input.content !== 'string' || !input.content.trim() || Buffer.byteLength(input.content, 'utf8') > 256 * 1024) throw new Error('通知 content 需要 256 KiB 以内的非空文本');
  const href = notificationHref(input.href);
  const key = authorNotificationKey(sender);
  const session = sender.sessionId ? (await core.getSession(sender.sessionId))?.value : undefined;
  const execution = sender.originRequestId ? (await core.getExecutionMeta(sender.originRequestId))?.value : undefined;
  // Only host-recorded provenance can identify a scheduled delivery.
  const scheduledDelivery = execution?.kind === 'agent' && execution.callerKind === 'schedule'
    && Boolean(execution.scheduleId) && execution.sessionId === sender.sessionId;
  const scheduleId = scheduledDelivery ? execution.scheduleId : sender.scheduleId;
  const inputRecord = { key, occurrenceId: key, body: input.content, href, kind: 'info' as const,
    ...(scheduledDelivery ? { title: isEnglish(execution.locale ?? session?.locale) ? 'Worka update' : '工作台更新' } : {}),
    ...(sender.noteId ? { sourceNoteId: sender.noteId } : {}), ...(scheduleId ? { sourceScheduleId: scheduleId } : {}),
    ...(sender.sessionId ? { sourceSessionId: sender.sessionId } : {}), ...(sender.connectionId ? { sourceConnectionId: sender.connectionId } : {}) };
  const existing = await core.getNotification(key);
  if (existing) {
    if (existing.value.body !== input.content || existing.value.href !== href) throw new Error('同一次通知调用的内容或地址已变化，请发起新的调用');
    return {id:key,href};
  }
  try { await core.upsertNotification(inputRecord, { expectedRevision: null }); }
  catch (error) {
    if (!(error instanceof RevisionConflictError)) throw error;
    const previous = await core.getNotification(key);
    if (!previous || previous.value.body !== input.content || previous.value.href !== href) throw new Error('同一次通知调用的内容或地址已变化，请发起新的调用');
  }
  return {id:key,href};
}
