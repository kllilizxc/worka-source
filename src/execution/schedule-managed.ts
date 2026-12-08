import type { CoreStore } from '../core/store';
import type { ExecutionMeta } from '../core/execution-store';
import type { JsonValue, RecordSnapshot } from '../core/types';
import type { ScheduleExecutionRecovery, ScheduleExecutionResult } from '../core/scheduler';
import { MANAGED_JOB_PREFIX, type ManagedJob, type NoteManagedJobs } from '../runtime/managed-jobs';
import type { InvocationOutcome } from '../runtime/triggers';
import { commandRequestId } from '../resources/command-request';
import { isObject } from '../service-helpers';
import { scheduleOutcome } from './schedule-native';

export const scheduleActionRequestId = (executionId: string) => commandRequestId(`schedule-action:${executionId}`);

/** Keep the schedule control-plane record to a small, useful summary. */
export function summarizeActionResult(value: unknown): JsonValue | undefined {
  if (typeof value === 'string') return value.slice(0, 1_024);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (!isObject(value)) return undefined;
  const summary = typeof value.summary === 'string' ? value.summary : typeof value.message === 'string' ? value.message : undefined;
  if (summary !== undefined) return { summary: summary.slice(0, 1_024) };
  const status = typeof value.status === 'string' ? value.status.slice(0, 128) : undefined;
  const accepted = typeof value.accepted === 'boolean' ? value.accepted : undefined;
  if (status === undefined && accepted === undefined) return undefined;
  return { ...(status === undefined ? {} : { status }), ...(accepted === undefined ? {} : { accepted }) };
}

/** A queued business record can look like an SDK task. Only trust the job created by this command. */
export async function scheduledManagedTask(
  core: Pick<CoreStore, 'readRecord'>, result: unknown, noteId: string, commandId: string,
): Promise<string | undefined> {
  if (!isObject(result)) return;
  if (typeof result.managedTaskId === 'string') return result.managedTaskId;
  if (result.status !== 'queued' || typeof result.id !== 'string') return;
  const job = await core.readRecord<ManagedJob>('records', MANAGED_JOB_PREFIX + result.id);
  if (job?.value.noteId === noteId && job.value.ownerId === commandId) return job.value.id;
}

export function managedScheduleResult(outcome: InvocationOutcome): ScheduleExecutionResult {
  return {status:outcome.status === 'completed' || outcome.status === 'failed' ? outcome.status : 'ambiguous',
    ...(outcome.error ? {error:outcome.error} : {})};
}

/**
 * Reconcile a scheduled action from its already-bound command receipt (`command:<requestId>`),
 * sharing the same terminal outcome rules across ordinary actions, child runs, and managed tasks.
 */
export async function recoverManagedScheduleExecution(
  core: Pick<CoreStore, 'getExecution' | 'getExecutionMeta' | 'readRecord'>,
  jobs: Pick<NoteManagedJobs, 'outcome'>,
  parent: RecordSnapshot<ExecutionMeta>,
): Promise<ScheduleExecutionRecovery | undefined> {
  const externalId = `command:${scheduleActionRequestId(parent.key)}`;
  if (parent.value.kind !== 'schedule' || parent.value.callerKind !== 'schedule' || !parent.value.noteId
    || !parent.value.scheduleId || parent.value.externalId !== externalId) return;
  const action = (await core.getExecution(externalId))?.value;
  if (!action || action.kind !== 'action' || action.callerKind !== 'schedule' || action.noteId !== parent.value.noteId) return;
  if (action.status === 'failed' || action.status === 'cancelled' || action.status === 'needs-input') {
    return {
      status: action.status,
      externalId,
      ...(action.error ? { error: action.error } : {}),
      ...(action.finishedAt !== undefined ? { finishedAt: action.finishedAt } : {}),
    };
  }
  if (action.status !== 'completed') return;
  if (action.result === undefined && (action.payloadDropped || action.detailExpired || action.detailTruncated)) return;
  const taskId = await scheduledManagedTask(core, action.result, parent.value.noteId, externalId);
  if (taskId) {
    const outcome = await jobs.outcome(taskId, parent.value.noteId);
    if (outcome.status !== 'completed' && outcome.status !== 'failed') return;
    return { status: outcome.status, externalId, ...(outcome.error ? { error: outcome.error } : {}) };
  }
  if (isObject(action.result) && typeof action.result.runId === 'string') {
    const childRun = (await core.getExecutionMeta?.(action.result.runId))?.value
      ?? (await core.getExecution(action.result.runId))?.value;
    if (!childRun) return;
    const mapped = scheduleOutcome(childRun.status);
    if (mapped === 'ambiguous') return;
    return {
      status: mapped,
      externalId,
      runId: action.result.runId,
      ...(childRun.error ? { error: childRun.error } : {}),
      ...(childRun.finishedAt !== undefined ? { finishedAt: childRun.finishedAt } : {}),
    };
  }
  const summary = summarizeActionResult(action.result);
  return {
    status: 'completed',
    externalId,
    ...(summary === undefined ? {} : { result: summary }),
    ...(action.finishedAt !== undefined ? { finishedAt: action.finishedAt } : {}),
  };
}
