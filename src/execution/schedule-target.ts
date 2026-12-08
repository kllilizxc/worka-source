import { executeReminderSchedule } from './schedule-reminder';
import {externalProposal} from '../external-actions';
import {scheduleActionOrigin} from './schedule-origin';
import type { RecordSnapshot, ScheduleRecord, JsonValue } from '../core/types';
import type { ScheduleExecutionContext, ScheduleExecutionResult } from '../core/scheduler';
import { DAYDREAM_SCHEDULE_ID } from '../file-memory';
import type { MemoryDaydream } from '../memory-daydream';
import type { NoteIntegration } from '../notes';
import type { Workbench } from '../service';
import { isObject } from '../service-helpers';
import { hasStoredModelContract, isIdempotentNoteAction, readableExecutableContract } from '../note-capabilities';
import { NoteDocuments } from '../core/note-documents';
import { RevisionConflictError } from '../core/store-errors';
import { managedScheduleResult, scheduleActionRequestId, scheduledManagedTask, summarizeActionResult } from './schedule-managed';
import { executeNativeSchedule, scheduleOutcome, scheduleWakeReason } from './schedule-native';
import { backgroundLanguageContext } from '../request-language-context';
import { resolveRoleModel } from '../model-preferences';
import { AutomaticWorkPausedError } from '../object-agents';
import { readHomeSettings } from '../home-settings';
import { decideHomeWake, formatHomeWakePrompt, prehydrateDesktopForHome } from '../home-proactive-wake';
import { userTimeZone } from '../profile';

const TRANSIENT_WAKE_NETWORK_RE = /\b(?:curl code (?:6|7|28)|ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|fetch failed|socket hang up)\b/iu;

async function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(signal.reason ?? new Error('Aborted')); };
    signal.addEventListener('abort', onAbort, { once: true });
    timer.unref?.();
  });
}

export async function executeScheduleTarget(
  workbench: Workbench,
  daydream: MemoryDaydream,
  schedule: RecordSnapshot<ScheduleRecord>,
  execution: ScheduleExecutionContext,
  onError: (error: unknown) => void,
): Promise<ScheduleExecutionResult> {
  const { core } = workbench;
  execution.signal.throwIfAborted();
  const target = schedule.value.target;
  if (target.reminder !== undefined) return executeReminderSchedule(workbench, schedule, execution);
  if (typeof target.agentConnectionId === 'string') {
    const result = await workbench.skillCoordinator.process(target.agentConnectionId);
    return result?.error ? { status: 'needs-input', error: result.error } : { status: 'completed' };
  }
  const objectTarget = typeof target.agentObjectId === 'string' && (target.agentObjectKind === 'note' || target.agentObjectKind === 'connection');
  const note = target.noteId ? (await core.getNote(target.noteId))?.value : undefined;
  if (!objectTarget && note && (note.archived || note.followingPaused)) {
    return { status: 'completed', changed: false, result: { outcome: 'skipped', reason: 'note-paused', summary: '便笺已暂停或已收起，本次自动计划跳过' } };
  }
  // An object Agent resolves its own attachment/owner policy. Do not turn an
  // unset timer choice into a global override of that object's current default.
  const scheduleModel = schedule.value.modelSelection ?? (objectTarget ? undefined
    : note?.sessionModel ?? (note ? await resolveRoleModel(core, workbench.native, 'note') : workbench.native.defaultModel()));
  const approvedAction = !!schedule.value.userOriginTarget && schedule.value.userOriginTarget === scheduleActionOrigin(target);
  const scheduleCaller = {
    kind: 'schedule' as const,
    ...(target.workOrigin ? {workOrigin:target.workOrigin} : {}),
    locale: target.locale,
    noteId: target.noteId,
    scheduleId: schedule.value.id,
    scheduleModel,
    ...(approvedAction ? { userOrigin: true } : {}),
  };
  if (scheduleModel) await core.updateExecution(execution.executionId, { modelSelection: { ...scheduleModel } });
  if (typeof target.agentObjectId === 'string' && (target.agentObjectKind === 'note' || target.agentObjectKind === 'connection')) {
    let run: Awaited<ReturnType<typeof workbench.objectAgents.run>>;
    try {
      run = await workbench.objectAgents.run({ kind: target.agentObjectKind, id: target.agentObjectId },
        { requestId: `agent:${execution.executionId}`, wakeReason: scheduleWakeReason(execution) + backgroundLanguageContext(target.languageContext) }, scheduleCaller);
    } catch (error) {
      if (!(error instanceof AutomaticWorkPausedError)) throw error;
      return { status: 'completed', changed: false, result: { outcome: 'skipped', reason: 'object-paused', summary: error.message } };
    }
    const cancel = () => { void workbench.stopRun(run.runId).catch(onError); };
    execution.signal.addEventListener('abort', cancel, { once: true });
    try {
      if (execution.signal.aborted) await workbench.stopRun(run.runId);
      await workbench.work.get(run.runId);
      const result = (await core.getExecutionMeta(run.runId))?.value;
      if (result?.modelSelection) await core.updateExecution(execution.executionId, { modelSelection: { ...result.modelSelection } });
      const status = result?.status;
      return { runId: run.runId, sessionId: run.sessionId,
        status: status === 'completed' || status === 'failed' || status === 'cancelled' || status === 'needs-input' ? status : 'ambiguous' };
    } finally { execution.signal.removeEventListener('abort', cancel); }
  }
  if (schedule.value.id === DAYDREAM_SCHEDULE_ID) return daydream.execute(execution, scheduleCaller);
  if (typeof target.query === 'string' && target.noteId) {
    // A scheduled refresh of a note's query: retry once after a short delay on transient wake-from-sleep DNS/network errors.
    try {
      await workbench.dispatch('note.query.revalidate', { noteId: target.noteId, name: target.query, input: target.input ?? {} }, scheduleCaller, execution.signal);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (!TRANSIENT_WAKE_NETWORK_RE.test(msg)) throw error;
      await sleepAbortable(4_000, execution.signal);
      await workbench.dispatch('note.query.revalidate', { noteId: target.noteId, name: target.query, input: target.input ?? {} }, scheduleCaller, execution.signal);
    }
    return { status: 'completed', result: { summary: `已刷新查询 ${target.query}` } };
  }
  const stateRef = note?.stateRef;
  const before = stateRef ? await core.readRecord('states', stateRef) : undefined;
  const documents = note && hasStoredModelContract(note) ? new NoteDocuments(core) : undefined;
  const dataRevision = async () => {
    if (!documents || !target.noteId) return;
    // Reading a collection generation can race a commit. Observing changes must never replay a successful action.
    for (let attempt = 0; attempt < 2; attempt++) {
      try { return (await documents.readVersion(target.noteId)).revision; }
      catch (error) {
        if (error instanceof RevisionConflictError) continue;
        onError(error);
        return;
      }
    }
  };
  const beforeData = await dataRevision();
  const changed = async () => {
    if (stateRef && JSON.stringify((await core.readRecord('states', stateRef))?.value) !== JSON.stringify(before?.value)) return true;
    if (beforeData === undefined) return false;
    const afterData = await dataRevision();
    return afterData !== undefined && afterData !== beforeData;
  };
  if (target.action && target.noteId) {
    const contract=note && readableExecutableContract(note);
    // A removed action is known to be unavailable before dispatch. Do not
    // reserve an action receipt and then report its outcome as uncertain.
    if(contract && !contract.actions.some(action=>action.name===target.action))
      return {status:'failed',changed:false,error:`Unknown action: ${target.action}`};
    const idempotent = Boolean(note && isIdempotentNoteAction(note, target.action));
    const normalizeIdempotent = (outcome: ScheduleExecutionResult): ScheduleExecutionResult =>
      idempotent && outcome.status === 'ambiguous'
        ? { ...outcome, status: 'failed', repairable: 'retryable', error: outcome.error ?? '幂等动作未确认完成，后续可安全重跑' }
        : outcome;
    let runId: string | undefined;
    let managedTaskId: string | undefined;
    let actionStop: Promise<void> | undefined;
    let runStop: Promise<void> | undefined;
    const safeStop = <T>(task: Promise<T>): Promise<void> => task.then(() => undefined, onError);
    const waitForStops = async () => { await Promise.all([actionStop, runStop].filter((task): task is Promise<void> => task !== undefined)); };
    const onAbort = () => {
      if (managedTaskId !== undefined) return; // Managed task observation owns its cancellation.
      if (runId !== undefined) {
        if (!runStop) {
          runStop = safeStop(workbench.stopRun(runId));
        }
        return;
      }
      if (!actionStop) {
        actionStop = safeStop(workbench.requireEngine().stop(target.noteId!));
      }
    };
    execution.signal.addEventListener('abort', onAbort, { once: true });
    // State observation is advisory. Once the action reports a result, a
    // failed comparison must not reclassify the action itself.
    const observeChange = () => changed().catch(error => { onError(error); return undefined; });
    let result: unknown;
    let returned = false;
    try {
      execution.signal.throwIfAborted();
      const requestId = scheduleActionRequestId(execution.executionId);
      await core.updateExecution(execution.executionId, {externalId:`command:${requestId}`});
      execution.signal.throwIfAborted();
      const commandId = `command:${requestId}`;
      try {
        result = await workbench.requireEngine().invoke(target.noteId, target.action, target.input ?? {}, {...scheduleCaller,requestId});
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (idempotent && TRANSIENT_WAKE_NETWORK_RE.test(msg) && !execution.signal.aborted) {
          await sleepAbortable(4_000, execution.signal);
          const retryRequestId = `${requestId}:wake-retry`;
          await core.updateExecution(execution.executionId, { externalId: `command:${retryRequestId}` });
          result = await workbench.requireEngine().invoke(target.noteId, target.action, target.input ?? {}, { ...scheduleCaller, requestId: retryRequestId });
        } else {
          const proposal = externalProposal(error);
          if (proposal) return {status:'needs-input',error:msg,result:{proposal} as unknown as JsonValue};
          const command = (await core.getExecutionMeta(commandId))?.value;
          if (command?.kind === 'action' && command.noteId === target.noteId && command.callerKind === 'schedule' && command.status === 'ambiguous')
            return normalizeIdempotent({ status: 'ambiguous', error: command.error ?? 'Action outcome requires verification' });
          throw error;
        }
      }
      returned = true;
      // A failed or truncated command returns its receipt, not a business result.
      // Verify and unwrap the durable command so oversized action results still
      // wait on returned runId/managedTaskId (or stay ambiguous when dropped).
      if (isObject(result) && result.accepted === true && result.executionId === commandId) {
        const command = (await core.getExecutionMeta(commandId))?.value;
        if (!command || command.kind !== 'action' || command.noteId !== target.noteId || command.callerKind !== 'schedule')
          return normalizeIdempotent({ status: 'ambiguous', error: 'Cannot verify the scheduled action receipt' });
        if (command.status === 'failed' || command.status === 'cancelled' || command.status === 'ambiguous' || command.status === 'needs-input')
          return normalizeIdempotent({ status: command.status, ...(command.error ? { error: command.error } : {}),
            ...(command.repairable ? { repairable: command.repairable } : {}) });
        if (command.status !== 'completed') return normalizeIdempotent({ status: 'ambiguous', error: 'Scheduled action has not reached a confirmed outcome' });
        const rawReceipt = result;
        const fullCommand = core.getExecution ? (await core.getExecution(commandId))?.value : undefined;
        if (fullCommand && fullCommand.result !== undefined) {
          result = fullCommand.result;
        } else if (command.payloadDropped || command.detailExpired || command.detailTruncated
          || fullCommand?.payloadDropped || fullCommand?.detailExpired || fullCommand?.detailTruncated
          || rawReceipt.detailExpired === true || rawReceipt.detailTruncated === true) {
          return normalizeIdempotent({ status: 'ambiguous', error: 'Scheduled action result exceeded storage limits and requires verification' });
        }
      }
      // The action owner may prove that its own paused sub-operation did not
      // execute. Never infer this from a message or an unrelated config flag.
      if (isObject(result) && result.outcome === 'skipped' && result.changed === false
        && result.runId === undefined && result.managedTaskId === undefined) {
        return { status: 'completed', changed: false, result: { outcome: 'skipped',
          ...(typeof result.reason === 'string' ? { reason: result.reason.slice(0, 128) } : {}),
          ...(typeof result.summary === 'string' ? { summary: result.summary.slice(0, 1024) } : {}) } };
      }
      managedTaskId = await scheduledManagedTask(core, result, target.noteId, `command:${requestId}`);
      if (managedTaskId) {
        const outcome = await (workbench.engine as NoteIntegration).jobs.waitFor(managedTaskId, target.noteId, execution.signal);
        return normalizeIdempotent({...managedScheduleResult(outcome), changed:isObject(result) && result.changed === true || await observeChange()});
      }
      if (isObject(result) && typeof result.runId === 'string') {
        runId = result.runId;
        if (execution.signal.aborted) onAbort();
        await workbench.work.get(runId);
        await waitForStops();
        const run = await core.getExecutionMeta(runId);
        if (!run) throw new Error('动作返回的运行引用无法核对');
        // The child run owns its payload. The schedule acknowledgement only
        // needs the child id and status, otherwise a large action result is
        // duplicated into the schedule execution.
        const status = scheduleOutcome(run.value.status);
        return normalizeIdempotent({ status, ...(status === 'ambiguous' ? {} : { runId }), error: run.value.error,
          changed: result.changed === true || await observeChange() });
      }
      await waitForStops();
      const changedResult = isObject(result) && result.changed === true;
      const summary = summarizeActionResult(result);
      return { status: 'completed', ...(summary === undefined ? {} : { result: summary }), changed: changedResult || await observeChange() };
    } catch (error) {
      if (!returned) throw error;
      // The action has already returned. Keep the original command binding
      // so recovery can verify the existing child without redispatch.
      onError(error);
      return normalizeIdempotent({ status: 'ambiguous', error: error instanceof Error ? error.message : String(error) });
    } finally {
      execution.signal.removeEventListener('abort', onAbort);
      await waitForStops();
    }
  }
  const homeEnabled = typeof workbench.sessions?.ensureHome === 'function'
    ? (await readHomeSettings(core)).enabled
    : false;
  const isHomeSchedule = Boolean(
    typeof workbench.sessions?.ensureHome === 'function'
    && target.desktopId
    && !target.noteId
    && !target.connectionId
    && !target.sessionId
    && (target.home === true || (target.home !== false && !schedule.value.modelSelection && homeEnabled)),
  );
  if (isHomeSchedule) {
    const home = await workbench.sessions.ensureHome(target.desktopId!);
    const zone = await userTimeZone(core);
    const now = Date.now();
    const snapshot = await prehydrateDesktopForHome({
      core,
      desktopId: target.desktopId!,
      homeSessionId: home.sessionId,
      timeZone: zone,
      now,
      sinceAt: schedule.value.lastDueAt,
    });
    if (!execution.manual) {
      const rawRecent = (await workbench.native?.recentMessages?.(home.sessionId, 12).catch(() => [])) ?? [];
      const recentHomeMessages = rawRecent
        .filter(m => m.role === 'user' || m.role === 'assistant')
        .slice(-6)
        .map(m => [m.role, m.text.slice(0, 200)] as const);
      const verdict = await decideHomeWake({
        decisions: workbench.decisions,
        kind: 'schedule',
        goal: `${target.name ?? schedule.value.id}\n${target.prompt ?? ''}`.trim(),
        recentHomeMessages,
        snapshot,
        signal: execution.signal,
      });
      if (verdict === 'skip') {
        return {
          status: 'completed',
          changed: false,
          result: { outcome: 'skipped', reason: 'decision-skip', summary: '初筛无新增事项，本轮静默跳过' },
        };
      }
    }
    const homeGoal = formatHomeWakePrompt({
      kind: 'schedule',
      title: target.name,
      goal: target.prompt,
      timeZone: zone,
      now,
      sinceAt: schedule.value.lastDueAt,
      snapshot,
    });
    const homeCaller = {
      ...scheduleCaller,
      scheduleModel: schedule.value.modelSelection ?? undefined,
    };
    return executeNativeSchedule(
      { core, run: workbench.runAgent.bind(workbench), stopRun: workbench.stopRun.bind(workbench), work: workbench.work, onError },
      schedule,
      execution,
      homeCaller,
      changed,
      { sessionId: home.sessionId, goal: homeGoal },
    );
  }
  return executeNativeSchedule({ core, run: workbench.runAgent.bind(workbench), stopRun: workbench.stopRun.bind(workbench),
    work: workbench.work, onError }, schedule, execution, scheduleCaller, changed);
}
