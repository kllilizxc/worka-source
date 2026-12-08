import type { WorkaAgentRun } from '../agent-runtime';
import type { Caller } from '../application/contracts';
import type { CoreStore } from '../core/store';
import type { ExecutionMeta } from '../core/execution-store';
import type { RecordSnapshot, ScheduleRecord } from '../core/types';
import type { ScheduleExecutionContext, ScheduleExecutionRecovery, ScheduleExecutionResult } from '../core/scheduler';
import { clean } from '../service-helpers';
import { backgroundLanguageContext } from '../request-language-context';

interface NativeScheduleHost {
  readonly core: Pick<CoreStore, 'getExecutionMeta' | 'updateExecution'>;
  readonly run: (run: WorkaAgentRun, input: Record<string, unknown>, caller: Caller) => Promise<{ runId: string; sessionId: string }>;
  readonly stopRun: (id: string) => Promise<unknown>;
  readonly work: ReadonlyMap<string, Promise<unknown>>;
  readonly onError: (error: unknown) => void;
}

export function scheduleOutcome(status: string): ScheduleExecutionRecovery['status'] | 'ambiguous' {
  if (status === 'completed' || status === 'cancelled' || status === 'needs-input') return status;
  return status === 'failed' ? 'failed' : 'ambiguous';
}

/** The native branch owns this binding; action, query and maintenance runs do not. */
export async function executeNativeSchedule(
  host: NativeScheduleHost,
  schedule: RecordSnapshot<ScheduleRecord>,
  execution: ScheduleExecutionContext,
  caller: Caller,
  changed: () => Promise<boolean>,
  overrides?: { readonly sessionId?: string; readonly goal?: string },
): Promise<ScheduleExecutionResult> {
  const requestId = `agent:${execution.executionId}`;
  const parent = await host.core.getExecutionMeta(execution.executionId);
  if (!parent || parent.value.kind !== 'schedule' || parent.value.scheduleId !== execution.scheduleId
    || parent.value.status !== 'started' || (parent.value.externalId !== undefined && parent.value.externalId !== requestId)) {
    throw new Error('计划执行归属无法核对');
  }
  // This must commit before native admission. A failed/lost write never sends.
  await host.core.updateExecution(parent.key, { externalId: requestId }, { expectedRevision: parent.revision });
  execution.signal.throwIfAborted();
  const target = schedule.value.target;
  const baseGoal = overrides?.goal ?? (target.prompt ?? '');
  const started = await host.run({ goal: baseGoal + backgroundLanguageContext(target.languageContext), contextFiles: [], grant: null,
    wakeReason: scheduleWakeReason(execution), ...(caller.scheduleModel ? { model: caller.scheduleModel } : {}) },
    clean({ desktopId: target.desktopId, noteId: target.noteId, locale: target.locale, sessionId: overrides?.sessionId ?? target.sessionId, requestId }),
    {...caller, ...(target.workOrigin ? {workOrigin:target.workOrigin} : {})});
  const cancel = () => { void host.stopRun(started.runId).catch(host.onError); };
  execution.signal.addEventListener('abort', cancel, { once: true });
  if (execution.signal.aborted) cancel();
  try {
    await host.work.get(started.runId);
    const run = (await host.core.getExecutionMeta(started.runId))!.value;
    return clean({ status: scheduleOutcome(run.status), runId: started.runId, sessionId: started.sessionId,
      error: run.error, changed: await changed() });
  } finally { execution.signal.removeEventListener('abort', cancel); }
}

/** Inspect the existing receipt only. Missing, active and unrelated receipts remain unconfirmed. */
export async function recoverNativeScheduleExecution(
  core: Pick<CoreStore, 'getExecutionMeta'>,
  parent: RecordSnapshot<ExecutionMeta>,
): Promise<ScheduleExecutionRecovery | undefined> {
  const expectedId = `agent:${parent.key}`;
  if (parent.value.kind !== 'schedule' || parent.value.callerKind !== 'schedule' || !parent.value.scheduleId
    || parent.value.externalId !== expectedId) return;
  const child = (await core.getExecutionMeta(expectedId))?.value;
  if (!child || child.id !== expectedId || child.kind !== 'agent' || child.callerKind !== 'schedule'
    || child.scheduleId !== parent.value.scheduleId || !child.sessionId
    || (child.parentExecutionId !== undefined && child.parentExecutionId !== parent.key)
    || (parent.value.sessionId !== undefined && parent.value.sessionId !== child.sessionId)) return;
  if (!['completed', 'failed', 'cancelled', 'needs-input'].includes(child.status)) return;
  return { status: child.status as ScheduleExecutionRecovery['status'], externalId: expectedId,
    sessionId: child.sessionId, error: child.error, finishedAt: child.finishedAt };
}

/** Occurrence timing is context, not a new grant or a requirement to notify. */
export function scheduleWakeReason(execution: ScheduleExecutionContext): string {
  return `计划 ${execution.scheduleId}：${execution.manual ? '用户要求立即运行本次计划，不必等待原定时间' : '调度器到期或补发本次计划，当前时间较晚不代表取消'}。原定时间 ${new Date(execution.dueAt).toISOString()}，开始时间 ${new Date(execution.scheduledAt).toISOString()}。仅执行原有授权范围内的任务。`;
}
