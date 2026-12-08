import { parseWorkbenchHref } from '@dsh-workbench/runtime';
import { HttpError } from '../http/status-error';
import { callerDesktop, requireSameDesktop } from '../note-control';
import { notificationProjector } from '../notification-projection';
import { clean, optionalText, text } from '../service-helpers';
import { notificationView } from '../view-projections';
import { isSessionInputNotificationKey, notificationKinds } from '../notification-semantics';
import type { NotificationKind } from '../notification-semantics';
import type { JsonValue } from '../core/types';
import type { DispatchHandlers } from './types';
import { notificationHref, sendAuthorNotification } from '../author-notifications';
import { requestNavigation } from '../navigation-requests';
import { resolveActionRepair } from '../execution/automatic-action-fence';
import { resolveScheduleReview } from '../core/schedule-review';

const NOTIFICATION_PAGE_LIMIT = 50;
const NOTIFICATION_PAGE_MAX = 100;

function boundedLimit(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw new HttpError(400, 'limit 需要正整数');
  return Math.min(value, NOTIFICATION_PAGE_MAX);
}

export const notificationHandlers = {
  'navigation.open': async ({ service, input, caller }) => {
    if (service.replay || caller.replay || caller.dryRun) throw new HttpError(403, '试跑或回放不能导航用户界面');
    const normalized = notificationHref(input.href);
    const parsed = parseWorkbenchHref(normalized);
    if (parsed?.noteId) {
      const target = (await service.core.getNote(parsed.noteId))?.value;
      if (target) await requireSameDesktop(service.core, caller, target.desktopId);
    }
    const desktopId = await callerDesktop(service.core, caller)
      ?? (caller.noteId ? (await service.core.getNote(caller.noteId))?.value.desktopId : undefined);
    const request = requestNavigation(service.core, normalized, desktopId);
    return { requested: true as const, requestId: request.requestId };
  },
  'notification.send': async ({ service, input, caller }) => {
    if (service.replay || caller.replay || caller.dryRun) throw new HttpError(403, '试跑或回放不能发送通知');
    const session = caller.sessionId ? (await service.core.getSession(caller.sessionId))?.value : undefined;
    const sent = await sendAuthorNotification(service.core, input, {
      noteId: caller.noteId ?? session?.noteId,
      scheduleId: caller.scheduleId,
      sessionId: caller.sessionId,
      connectionId: session?.skillConnectionId,
      requestId: caller.toolCallId,
      originRequestId: caller.originRequestId ?? caller.requestId,
    });
    return { id: sent.id, href: sent.href };
  },
  'notification.list': async ({ service, input }) => {
    const project = notificationProjector(service.core, service.notePorts?.tasks);
    return Promise.all((await service.core.listNotifications({ includeResolved: input.includeResolved === true })).map(row => project(row.value)));
  },
  'notification.page': async ({ service, input }) => {
    const requestedLimit = input.limit === undefined ? undefined : boundedLimit(input.limit);
    const options = {
      includeResolved: input.includeResolved === true,
      historyOnly: input.historyOnly === true,
      limit: requestedLimit ?? NOTIFICATION_PAGE_LIMIT,
      cursor: optionalText(input.cursor),
    };
    // Keep the original page shape for clients that still expect full bodies.
    const page = input.metadataOnly === true
      ? await service.core.listNotificationMetadataPage(options, notificationView)
      : await service.core.listNotificationPage(options);
    const project = notificationProjector(service.core, service.notePorts?.tasks);
    return { items: await Promise.all(page.items.map(row => project(row.value))), nextCursor: page.nextCursor };
  },
  'notification.get': async ({ service, input }) => {
    const notificationId = text(input.notificationId, 'notificationId');
    const row = await service.core.getNotification(notificationId);
    if (!row) throw new HttpError(404, '通知不存在或已清理');
    const occurrenceId = optionalText(input.occurrenceId);
    if (occurrenceId && occurrenceId !== row.value.occurrenceId) throw new HttpError(409, '通知已有新事件，请返回后重新打开');
    return notificationProjector(service.core, service.notePorts?.tasks)(row.value);
  },
  'notification.upsert': async ({ service, input, caller }) => {
    if (input.kind !== undefined && !notificationKinds.includes(String(input.kind))) throw new HttpError(400, '未知通知类型');
    const key = text(input.key, 'key');
    if (caller.kind !== 'user' && isSessionInputNotificationKey(key)) throw new HttpError(403, '输入请求由原会话管理');
    const spec = clean({ key, kind: input.kind as NotificationKind | undefined,
      occurrenceId: optionalText(input.occurrenceId), summary: optionalText(input.summary),
      title: optionalText(input.title), body: optionalText(input.body) ?? '', sourceNoteId: optionalText(input.noteId) ?? caller.noteId,
      ...(caller.kind !== 'user' && caller.sessionId ? { sourceSessionId: caller.sessionId } : {}),
      sourceExecutionId: optionalText(input.runId), target: input.target as JsonValue | undefined,
      unread: input.status === undefined ? undefined : input.status === 'unread', resolved: input.status === undefined ? undefined : input.status === 'resolved' });
    return service.core.upsertNotification(spec);
  },
  'notification.read': async ({ service, input }) => { await service.core.markNotificationRead(text(input.notificationId, 'notificationId'), { occurrenceId: optionalText(input.occurrenceId) }); return { accepted: true }; },
  'notification.archive': async ({ service, input }) => { await service.core.archiveNotification(text(input.notificationId, 'notificationId'), { occurrenceId: optionalText(input.occurrenceId) }); return { accepted: true }; },
  'notification.unarchive': async ({ service, input }) => { await service.core.reopenNotification(text(input.notificationId, 'notificationId')); return { accepted: true }; },
  'notification.clear': async ({ service, input }) => { await service.core.clearNotification(text(input.notificationId, 'notificationId'), { occurrenceId: optionalText(input.occurrenceId) }); return { accepted: true }; },
  'notification.resolve': async ({ service, input }) => {
    const id = text(input.notificationId, 'notificationId'), occurrenceId = optionalText(input.occurrenceId);
    if (id.startsWith('action-repair:')) await resolveActionRepair(service.core, id, occurrenceId);
    else if (id.startsWith('schedule-review:')) await resolveScheduleReview(service.core, id, occurrenceId);
    else await service.core.resolveNotification(id, { occurrenceId });
    return { accepted: true };
  },
} satisfies DispatchHandlers;
