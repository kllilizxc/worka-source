import { automaticNotification } from '../notification-owner';
import { stageAutomaticActionRelease } from '../execution/automatic-action-fence';
import { createHash } from 'node:crypto';
import { canonical, type ResourceValue } from '../resources/types';
import { isEnglish } from '../generation-locale';
import { isObject } from '../service-helpers';
import { readWorkaLocale } from '../worka-locale';
import type { CoreStore } from './store';
import { isEndedNotification } from './notification-index';
import { RevisionConflictError } from './store-errors';
import type { RecordSnapshot, ScheduleRecord } from './types';

export const scheduleReviewKey = (executionId: string) => `schedule-review:${executionId}`;

/** The admitted operation, excluding its display name and generated language hints. */
export function scheduleTargetIdentity(target: ScheduleRecord['target']): string {
  const { name: _name, locale: _locale, languageContext: _language, ...operation } = target;
  const value = Object.fromEntries(Object.entries(operation).filter(([, item]) => item !== undefined));
  return createHash('sha256').update(canonical(value as ResourceValue)).digest('hex');
}

/** Clock occurrences without an action fence can advance independently of past uncertainty. */
export function blocksNextOccurrence(schedule: ScheduleRecord): boolean {
  return schedule.when.every === 'once' ||
    Boolean(schedule.target.noteId && schedule.target.action) ||
    Boolean(schedule.trigger && schedule.trigger.declaration.kind !== 'schedule');
}

/** Explicit owner confirmation releases an ambiguous schedule fence without forcing an immediate retry. */
export async function resolveScheduleReview(core: CoreStore, notificationId: string, occurrenceId: string | undefined): Promise<void> {
  const notice = await core.getNotification(notificationId);
  if (!notice) return;
  if (occurrenceId && notice.value.occurrenceId && notice.value.occurrenceId !== occurrenceId) {
    throw new Error('Schedule review entry changed; reopen it before confirming');
  }
  const target = notice.value.target;
  const scheduleId = notice.value.sourceScheduleId
    ?? (isObject(target) && target.type === 'schedule' && typeof target.id === 'string' ? target.id : undefined);
  const expectedExecutionId = occurrenceId ?? notice.value.occurrenceId ?? notificationId.slice('schedule-review:'.length);
  if (scheduleId && expectedExecutionId) {
    let released = false;
    for (let attempt = 0; attempt < 4; attempt++) {
      const current = await core.getSchedule(scheduleId);
      if (!current || current.value.dispatch?.status !== 'ambiguous' || current.value.dispatch.executionId !== expectedExecutionId) {
        released = true;
        break;
      }
      const { dispatch: _dispatch, ...rest } = current.value;
      const release = rest.target.noteId && rest.target.action
        ? await stageAutomaticActionRelease(core, rest.target.noteId, rest.target.action, { kind: 'schedule', id: expectedExecutionId })
        : [];
      try {
        await core.commitRecords([
          { table: 'schedules', key: scheduleId, expectedRevision: current.revision, value: { ...rest, updatedAt: Date.now() } },
          ...release,
        ]);
        released = true;
        break;
      } catch (error) {
        if (!(error instanceof RevisionConflictError)) throw error;
      }
    }
    if (!released) {
      const verify = await core.getSchedule(scheduleId);
      if (verify?.value.dispatch?.status === 'ambiguous' && verify.value.dispatch.executionId === expectedExecutionId) {
        throw new Error('Schedule changed concurrently while releasing review fence; please retry');
      }
    }
  }
  await core.resolveNotification(notificationId, { occurrenceId });
}

/** A stalled schedule can lack an execution row. Its durable dispatch owns the review notice. */
export async function notifyScheduleReview(core: CoreStore, row: RecordSnapshot<ScheduleRecord>): Promise<void> {
  const schedule = row.value;
  const dispatch = schedule.dispatch;
  if (schedule.paused || dispatch?.status !== 'ambiguous') return;
  const key = scheduleReviewKey(dispatch.executionId);
  const existing = await core.getNotification(key);
  if (existing && (existing.value.archivedAt !== undefined || !isEndedNotification(existing.value))) return;
  const execution = await core.getExecutionMeta(dispatch.executionId);
  if (execution && ['completed', 'failed', 'cancelled', 'needs-input'].includes(execution.value.status)) return;
  const english = isEnglish(schedule.target.locale ?? await readWorkaLocale(core));
  const name = schedule.target.name ?? schedule.target.action ?? schedule.id;
  const title = english ? `Schedule needs review: ${name}` : `计划需要核对：${name}`;
  const body = !blocksNextOccurrence(schedule)
    ? english ? 'Check whether the interrupted run took effect before retrying. The next scheduled occurrence remains enabled.'
      : '上次运行结果不明。请先核对操作是否生效，再决定是否重试。后续周期会按计划运行。'
    : english
    ? 'Later runs are on hold. Check whether the interrupted run took effect before retrying.'
    : '上次运行结果不明，后续运行已暂停。请先核对上次操作是否生效，再决定是否重试。';
  let target = { type: 'schedule', id: schedule.id };
  if (schedule.trigger && schedule.trigger.declaration.kind !== 'schedule') {
    if (schedule.target.noteId) target = { type: 'note', id: schedule.target.noteId };
    else if (schedule.target.agentObjectKind === 'connection' && typeof schedule.target.agentObjectId === 'string') {
      target = { type: 'connection', id: schedule.target.agentObjectId };
    }
  }
  try {
    const notice = await automaticNotification(core, {
      key, kind: 'action', occurrenceId: dispatch.executionId, title, body, sourceScheduleId: schedule.id,
      sourceNoteId: schedule.target.noteId, sourceExecutionId: execution?.key, target,
    }, {sessionId:execution?.value.sessionId ?? schedule.target.sessionId,noteId:schedule.target.noteId,desktopId:schedule.target.desktopId,execution:execution?.value,needsAttention:true});
    // Reopen a cleared review only while this occurrence still owns the active plan.
    if (notice) await core.commitRecords([
      { table: 'notifications', key, expectedRevision: existing?.revision ?? null, value: core.prepareNotification(notice) },
    ], { checks: [{ table: 'schedules', key: row.key, expectedRevision: row.revision }] });
  } catch (error) {
    if (!(error instanceof RevisionConflictError)) throw error;
  }
}
