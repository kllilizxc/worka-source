import { authorNotificationKey, sendAuthorNotification } from '../author-notifications';
import type { CoreStore } from '../core/store';
import type { ExecutionMeta } from '../core/execution-store';
import type { RecordSnapshot, ScheduleRecord } from '../core/types';
import type { ScheduleExecutionContext, ScheduleExecutionRecovery, ScheduleExecutionResult } from '../core/scheduler';
import { scheduleActionOrigin } from './schedule-origin';

/** An admitted occurrence owns exactly one host delivery, independent of model availability. */
export async function executeReminderSchedule(
  host: { core: CoreStore; replay?: boolean }, schedule: RecordSnapshot<ScheduleRecord>, execution: ScheduleExecutionContext,
): Promise<ScheduleExecutionResult> {
  if (host.replay) throw new Error('试跑或回放不能发送通知');
  execution.signal.throwIfAborted();
  const target = schedule.value.target;
  if (!target.reminder || !schedule.value.userOriginTarget || schedule.value.userOriginTarget !== scheduleActionOrigin(target)) throw new Error('固定提醒缺少当前内容的用户授权');
  const note = target.noteId ? (await host.core.getNote(target.noteId))?.value : undefined;
  if (note && (note.archived || note.followingPaused)) return { status: 'completed', changed: false,
    result: { outcome: 'skipped', reason: 'note-paused', summary: '便笺已暂停或已收起，本次自动计划跳过' } };
  const parent = await host.core.getExecutionMeta(execution.executionId);
  const externalId = `reminder:${execution.executionId}`;
  if (!parent || parent.value.kind !== 'schedule' || parent.value.callerKind !== 'schedule'
    || parent.value.scheduleId !== schedule.value.id || execution.scheduleId !== schedule.value.id
    || parent.value.noteId !== target.noteId || parent.value.status !== 'started'
    || (parent.value.externalId !== undefined && parent.value.externalId !== externalId)) throw new Error('计划执行归属无法核对');
  if (!parent.value.externalId) await host.core.updateExecution(parent.key, { externalId }, { expectedRevision: parent.revision });
  execution.signal.throwIfAborted();
  const sent = await sendAuthorNotification(host.core, target.reminder, {
    noteId: target.noteId, scheduleId: schedule.value.id, requestId: execution.executionId,
  });
  return { status: 'completed', externalId, result: { summary: target.reminder.content, notificationId: sent.id } };
}

/** A retained notification receipt proves delivery after a lost scheduler acknowledgement. */
export async function recoverReminderScheduleExecution(core: CoreStore, parent: RecordSnapshot<ExecutionMeta>): Promise<ScheduleExecutionRecovery | undefined> {
  if (parent.value.kind !== 'schedule' || parent.value.callerKind !== 'schedule' || !parent.value.scheduleId
    || parent.value.externalId !== `reminder:${parent.key}`) return;
  const key = authorNotificationKey({ noteId: parent.value.noteId, scheduleId: parent.value.scheduleId, requestId: parent.key });
  const receipt = await core.getNotification(key);
  if (!receipt || receipt.value.sourceScheduleId !== parent.value.scheduleId || receipt.value.sourceNoteId !== parent.value.noteId) return;
  return { status: 'completed', externalId: parent.value.externalId };
}
