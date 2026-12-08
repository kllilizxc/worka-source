import { triggerBudget } from '../agent-triggers';
import { blocksNextOccurrence, notifyScheduleReview, scheduleTargetIdentity } from './schedule-review';
import { SerialLanes } from '../execution/serial-lanes';
import { ExecutionCancellation } from '../execution/cancellation';
import { recoverReceipt, type StartEvidence } from '../execution/receipts';
import { readWorkaLocale } from '../worka-locale';
import { isEnglish } from '../generation-locale';
import { actionLaneKey, actionLanes, finishAutomaticAction, prepareAutomaticActionClaim, stageAutomaticActionRelease } from '../execution/automatic-action-fence';
import {
  CoreRecordNotFoundError,
  CoreStore,
  rearmScheduleOccurrence,
  scheduleRetryAt,
  RevisionConflictError,
} from './store'
import { nextDueAt, validateScheduleRule, weeklyLabel } from './timezone'
import type { ExecutionMeta } from './execution-store'
import { activeExecutionStatus } from './execution-retention'
import type {
  ExecutionRef,
  JsonValue,
  RecordSnapshot,
  RecordWriteOptions,
  ScheduleDispatchStatus,
  ScheduleRecord,
  SessionRef,
} from './types'

export { nextDueAt } from './timezone'

/**
 * A durable `started` marker with no live in-process owner older than this is
 * harvested as ambiguous.  Ten minutes bounds a lost acknowledgement write
 * without touching legitimately long executor runs, which stay inFlight.
 */
const STALE_DISPATCH_MS = 10 * 60_000

export interface ScheduleExecutionContext {
  readonly executionId: string
  readonly scheduleId: string
  /** The due timestamp that was coalesced into this run. */
  readonly dueAt: number
  readonly scheduledAt: number
  readonly signal: AbortSignal
  /** Started by hand (`runNow`), not by the timer. */
  readonly manual?: boolean
}

export interface ScheduleExecutionResult {
  /** A returned runId/externalId means the work was accepted by the executor. */
  readonly status?: 'accepted' | 'completed' | 'failed' | 'needs-input' | 'cancelled' | 'ambiguous'
  /** Whether the execution produced a meaningful target-state change. */
  readonly changed?: boolean
  readonly runId?: string
  readonly externalId?: string
  readonly sessionId?: string
  readonly result?: JsonValue
  readonly error?: string
  readonly repairable?: 'retryable' | 'diagnose' | 'manual'
  readonly session?: SessionRef
}

export type ScheduleExecutor = (
  schedule: RecordSnapshot<ScheduleRecord>,
  context: ScheduleExecutionContext,
) => Promise<ScheduleExecutionResult | void>

/** A read-only executor receipt can settle a lost parent acknowledgement. */
export interface ScheduleExecutionRecovery {
  readonly status: 'completed' | 'failed' | 'cancelled' | 'needs-input'
  readonly externalId: string
  readonly runId?: string
  readonly sessionId?: string
  readonly result?: JsonValue
  readonly error?: string
  readonly finishedAt?: number
}

export interface ScheduleEngineOptions {
  readonly store: CoreStore
  readonly execute: ScheduleExecutor
  /** Other durable host queues share this scheduler clock. */
  readonly onTick?: () => Promise<void>
  /** Return a reason to defer before writing a dispatch receipt. */
  readonly admissionBlock?: (schedule: RecordSnapshot<ScheduleRecord>, manual?: boolean) => Promise<string | undefined>
  /** Inspect only the exact already-bound child; never redispatch work. */
  readonly recoverExecution?: (execution: RecordSnapshot<ExecutionMeta>) => Promise<ScheduleExecutionRecovery | undefined>
  /** Whether an interrupted/uncertain run of this target can safely settle as retryable failure instead of ambiguous. */
  readonly isIdempotentTarget?: (schedule: ScheduleRecord) => Promise<boolean> | boolean
  /** Clock returning milliseconds since the Unix epoch. */
  readonly now?: () => number
  /** Polling period. Omit to drive the engine manually with tick(). */
  readonly tickIntervalMs?: number
  /** Harvest threshold for ownerless `started` markers. */
  readonly staleDispatchMs?: number
  readonly onError?: (error: unknown, scheduleId?: string) => void
}

/** Plain words for a schedule rule, for run narration. */
export function describeRule(when: ScheduleRecord['when']): string {
  if (when.every === 'once') return `一次 ${when.at.replace('T', ' ')}（${when.timeZone}）`
  if (when.every === 'day') return `每天 ${when.at}`
  if (when.every === 'week') return weeklyLabel(when.weekday, when.at)
  const minutes = Math.round(when.intervalMs / 60_000)
  if (minutes < 1) return `每 ${Math.max(1, Math.round(when.intervalMs / 1000))} 秒`
  if (minutes < 60) return `每 ${minutes} 分钟`
  const hours = Math.round(minutes / 60)
  return hours < 24 ? `每 ${hours} 小时` : `每 ${Math.round(hours / 24)} 天`
}

export function scheduleName(schedule: Pick<ScheduleRecord, "id" | "target">): string {
  return String(schedule.target.name ?? schedule.target.action ?? schedule.id)
}

function targetSentence(schedule: ScheduleRecord): string {
  const target = schedule.target
  if (typeof target.connectionId === 'string') return '触发连线'
  if (target.action) return `调用动作 ${target.action}`
  if (typeof target.query === 'string') return `刷新查询 ${target.query}`
  return '发起会话'
}

function outcomeSentence(status: string, result: ScheduleExecutionResult | { error?: string } | void, locale: string): string {
  const error = result && 'error' in result ? result.error : undefined
  const changed = result && 'changed' in result && result.changed === true
  // An executor that states what it did (daydream lists files and new cards) is quoted as is.
  const stated = result && 'result' in result && result.result && typeof result.result === 'object' && !Array.isArray(result.result) ? (result.result as { summary?: unknown }).summary : undefined
  switch (status) {
    case 'completed': return typeof stated === 'string' && stated.trim() ? stated : changed ? '完成，内容有变化' : '完成'
    case 'failed': return isEnglish(locale) ? `Failed: ${error ?? 'Executor failed'}` : `失败：${error ?? '执行器失败'}`
    case 'needs-input': return '等待你的输入'
    case 'cancelled': return error ? `已停止：${error}` : '已停止'
    case 'ambiguous': return `结果不明：${error ?? '宿主未收到结果'}`
    default: return '已交给会话继续'
  }
}

/**
 * Persistent, host-owned schedule runner.
 *
 * A dispatch is durably marked `started` before the executor is called.  A
 * process crash in that window leaves enough information for recovery to mark
 * the dispatch `ambiguous`; the engine never silently replays such work.
 * Ordinary overdue occurrences coalesce into one current run, and a schedule
 * has at most one executor Promise in flight.
 */
export class ScheduleEngine {
  private readonly store: CoreStore
  private readonly execute: ScheduleExecutor
  private readonly onTick?: () => Promise<void>
  private readonly admissionBlock?: ScheduleEngineOptions['admissionBlock']
  private readonly recoverExecution?: ScheduleEngineOptions['recoverExecution']
  private readonly isIdempotentTarget?: ScheduleEngineOptions['isIdempotentTarget']
  private readonly now: () => number
  private readonly tickIntervalMs?: number
  private readonly staleDispatchMs: number
  private readonly onError?: (error: unknown, scheduleId?: string) => void
  private readonly inFlight = new SerialLanes()
  private readonly cancellations = new Map<string, ExecutionCancellation>()
  private timer: ReturnType<typeof setInterval> | undefined
  private recovered = false
  private recoveryPromise: Promise<void> | undefined
  private stopped = false
  private started = false
  private executionCounter = 0
  private ticking = 0

  constructor(options: ScheduleEngineOptions) {
    this.store = options.store
    this.execute = options.execute
    this.onTick = options.onTick
    this.admissionBlock = options.admissionBlock
    this.recoverExecution = options.recoverExecution
    this.isIdempotentTarget = options.isIdempotentTarget
    this.now = options.now ?? Date.now
    this.tickIntervalMs = options.tickIntervalMs
    this.staleDispatchMs = options.staleDispatchMs ?? STALE_DISPATCH_MS
    this.onError = options.onError
    if (this.tickIntervalMs !== undefined &&
      (!Number.isFinite(this.tickIntervalMs) || this.tickIntervalMs <= 0)) {
      throw new TypeError('tickIntervalMs must be a positive finite number')
    }
  }

  get running(): boolean {
    return this.started && !this.stopped
  }

  /** Recover durable dispatch markers and begin host polling. */
  async start(): Promise<void> {
    this.stopped = false
    this.started = true
    await this.recover()
    if (this.stopped) return
    if (this.tickIntervalMs !== undefined && this.timer === undefined) {
      this.timer = setInterval(() => {
        void this.tick().catch((error) => this.report(error))
      }, this.tickIntervalMs)
    }
    // Boot must not wait for a due action to finish; an executor may be a
    // long agent run or may be waiting for user input.  Its durable claim and
    // eventual outcome are handled by the normal tick path.
    void this.tick().catch((error) => this.report(error))
  }

  /** Stop accepting new due work. In-flight executor calls are left intact. */
  stop(): void {
    this.stopped = true
    this.started = false
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  /** Only live work blocks parking. A fenced one-time schedule waits for evidence or user action. */
  async parkSnapshot(): Promise<{ idle: boolean; nextWakeAt: number | null }> {
    if (!this.stopped) throw new Error('Stop scheduler admission before inspecting idle state')
    let idle = this.ticking === 0
    let nextWakeAt: number | null = null
    for (const { value: schedule } of await this.store.listSchedules()) {
      if (this.inFlight.has(schedule.id) || schedule.dispatch?.status === 'started') idle = false
      if (schedule.paused || schedule.dispatch?.status === 'ambiguous' && blocksNextOccurrence(schedule) || schedule.when.every === 'once' && schedule.consumedAt !== undefined && schedule.dispatch?.retryAt === undefined ||
        schedule.trigger && schedule.trigger.declaration.kind !== 'schedule' && !schedule.trigger.pending) continue
      const wakeAt = schedule.dispatch?.retryAt ?? schedule.dueAt
      if (wakeAt < Number.MAX_SAFE_INTEGER) nextWakeAt = Math.min(nextWakeAt ?? Infinity, wakeAt)
    }
    return { idle, nextWakeAt }
  }

  /** Order the stop receipt before settlement of this exact in-flight execution. */
  async cancelExecution(executionId: string): Promise<boolean> {
    const cancellation = this.cancellations.get(executionId)
    if (!cancellation?.cancel(undefined, async () => {
      const current = await this.store.getExecutionMeta(executionId)
      if (current && activeExecutionStatus(current.value.status)) {
        await this.store.updateExecution(executionId, { status: 'cancel-requested' }, { expectedRevision: current.revision })
      }
    })) return false
    await cancellation.flushCancellation()
    return true
  }

  async close(): Promise<void> {
    this.stop()
    for (const cancellation of this.cancellations.values()) cancellation.cancel()
    await this.inFlight.drain()
  }

  /**
   * Recheck all persisted schedules.  Calls for different schedules can run
   * concurrently, while the per-schedule inFlight map prevents overlap.
   */
  async tick(atMs = this.now()): Promise<void> {
    if (this.stopped) return
    this.ticking++
    try {
    // Scans may overlap (for example a timer tick arriving while a manual
    // check is still waiting on an executor).  The inFlight map and the
    // per-record CoreStore chain make the claim itself single-owner; waiting
    // for a run here must not delay the next scan from observing that owner.
    await this.recover()
    if (this.stopped) return
    await this.onTick?.()
    const schedules = await this.store.listSchedules()
    const runs: Promise<void>[] = []
    for (const schedule of schedules) {
      if (this.stopped) break
      const dispatchMarker = schedule.value.dispatch
      if (dispatchMarker && (dispatchMarker.status === 'started' || dispatchMarker.status === 'ambiguous')
        && !this.inFlight.has(schedule.value.id)) {
        try {
          if (await this.reconcileTerminal(schedule)) continue
        } catch (error) {
          // An unavailable or stale receipt is this occurrence's problem.
          // Leave its fence intact and keep processing other due schedules.
          this.report(error, schedule.value.id)
          if (dispatchMarker.status === 'started' || blocksNextOccurrence(schedule.value)) continue
        }
      }
      if (dispatchMarker?.status === 'ambiguous' && !this.inFlight.has(schedule.key)) {
        // The marker survives both a missed notification write and an absent execution row.
        await notifyScheduleReview(this.store, schedule).catch(error => this.report(error, schedule.key))
      }
      // A failed startup settlement still owns its marker, even after a long downtime.
      if (this.recovered && dispatchMarker?.status === 'started' &&
        !this.inFlight.has(schedule.value.id) &&
        atMs - dispatchMarker.startedAt >= this.staleDispatchMs) {
        if (await this.checkIdempotent(schedule.value)) {
          await this.markFailed(schedule.value.id, dispatchMarker.executionId, '上次幂等同步未确认完成，已释放供后续自动运行。')
          if (schedule.value.target.noteId && schedule.value.target.action) {
            await finishAutomaticAction(this.store, schedule.value.target.noteId, schedule.value.target.action,
              { kind: 'schedule', id: dispatchMarker.executionId }, false)
          }
          continue
        }
        // The dispatch owner is gone without writing an acknowledgement (for
        // example its durable confirmation write failed).  recover() only
        // fences such markers once at boot; harvest them here so the schedule
        // is not silently stalled for the rest of this process.
        await this.markAmbiguous(schedule.value.id, dispatchMarker, '执行确认未能持久化，结果待核对。')
        continue
      }
      if (!this.isDue(schedule, atMs)) continue
      const run = this.dispatch(schedule, atMs)
      if (run) runs.push(run)
    }
    await Promise.allSettled(runs)
    } finally { this.ticking-- }
  }

  private async readManualSchedule(scheduleId: string, options: Pick<RecordWriteOptions, 'expectedRevision'>) {
    const row = await this.store.getSchedule(scheduleId)
    const expected = options.expectedRevision
    if (expected !== undefined && (row?.revision ?? null) !== (expected === null ? null : String(expected))) {
      throw new RevisionConflictError('schedules', scheduleId, expected, row)
    }
    if (!row) throw new CoreRecordNotFoundError('schedules', scheduleId)
    return row
  }

  /** Explicit run shares the same claim/in-flight guard as timer dispatch. */
  async runNow(scheduleId: string, options: Pick<RecordWriteOptions, 'expectedRevision'> = {}): Promise<RecordSnapshot<ScheduleRecord>> {
    if (this.stopped) throw new Error('计划引擎已停止')
    await this.recover()
    const row = await this.readManualSchedule(scheduleId, options)
    const blocked = await this.admissionBlock?.(row, true)
    if (blocked) throw new Error(blocked)
    if (this.stopped) throw new Error('计划引擎已停止')
    if (this.inFlight.has(scheduleId) || row.value.dispatch?.status === 'started') return row
    if (row.value.dispatch?.status === 'ambiguous') throw new Error('计划结果待核对，请先核对已有执行')
    if (row.value.when.every === 'once' && row.value.consumedAt !== undefined && row.value.dispatch?.status !== 'failed') throw new Error('一次性计划已运行；请修改时间以再次安排')
    const at = this.now()
    await this.dispatch({ ...row, value: { ...row.value, dueAt: at } }, at, true)
    return (await this.store.getSchedule(scheduleId))!
  }

  /** Use the existing user control for either a confirmed failure or an uncertain result. */
  async retrySchedule(scheduleId: string, options: Pick<RecordWriteOptions, 'expectedRevision'> = {}): Promise<RecordSnapshot<ScheduleRecord>> {
    const current = await this.readManualSchedule(scheduleId, options)
    if (current.value.dispatch?.status === 'failed') return this.runNow(scheduleId, { expectedRevision: current.revision })
    return this.retryAmbiguous(scheduleId, { expectedRevision: current.revision })
  }

  /** Make an ambiguous marker eligible for one explicit retry. */
  async retryAmbiguous(scheduleId: string, options: Pick<RecordWriteOptions, 'expectedRevision'> = {}): Promise<RecordSnapshot<ScheduleRecord>> {
    const current = await this.readManualSchedule(scheduleId, options)
    if (current.value.dispatch?.status !== 'ambiguous' || await this.reconcileTerminal(current)) {
      throw new Error(`Schedule ${scheduleId} has no ambiguous dispatch to retry`)
    }
    return this.requeueDispatch(current)
  }

  /** Release the occurrence and its action fence together before the next claim. */
  private async requeueDispatch(current: RecordSnapshot<ScheduleRecord>): Promise<RecordSnapshot<ScheduleRecord>> {
    const { dispatch, ...value } = current.value, at = this.now()
    const target = value.target
    const owner = { kind: 'schedule' as const, id: dispatch!.executionId }
    const release = target.noteId && target.action ? await stageAutomaticActionRelease(this.store, target.noteId, target.action, owner) : []
    const queued = dispatch?.status === 'started' && dispatch.retryAttempt
      ? { ...value, dispatch: { ...dispatch, status: 'failed', retryAt: value.when.every === 'once' ? at : Math.min(at, value.dueAt), retryAttempt: dispatch.retryAttempt - 1 } }
      : rearmScheduleOccurrence(value, Math.min(value.dueAt, at))
    const [retried] = await this.store.commitRecords([{ table: 'schedules', key: current.key, expectedRevision: current.revision,
      value: { ...queued, updatedAt: at } }, ...release])
    if (target.noteId && target.action) await finishAutomaticAction(this.store, target.noteId, target.action, owner, false)
      .catch(error => this.report(error, current.key))
    return retried as RecordSnapshot<ScheduleRecord>
  }

  async recover(): Promise<void> {
    if (this.recovered) return
    if (this.recoveryPromise) return this.recoveryPromise
    this.recoveryPromise = (async () => {
      let failed = false
      const schedules = await this.store.listSchedules()
      for (const schedule of schedules) {
        if (this.inFlight.has(schedule.value.id)) continue
        const dispatch = schedule.value.dispatch
        if (!dispatch || (dispatch.status !== 'started' && dispatch.status !== 'ambiguous')) continue
        try {
          if (await this.reconcileTerminal(schedule)) continue
        } catch (error) {
          failed = true
          this.report(error, schedule.value.id)
          continue
        }
        const recovery = recoverReceipt(dispatch.status === 'started' ? await this.startEvidence(dispatch.executionId) : 'possibly-started')
        if (recovery.kind === 'not-started') {
          // Only a host interruption requeues work that never entered the executor.
          try {
            const execution = await this.store.getExecutionMeta(dispatch.executionId)
            if (execution?.value.status === 'cancel-requested') {
              // Keep the claimed due time and acknowledge the user's stop.
              const finishedAt = this.now()
              await this.store.updateExecution(execution.key, { status: 'cancelled', finishedAt }, { expectedRevision: execution.revision })
              await this.store.finishScheduleDispatch(schedule.key, { ...dispatch, status: 'cancelled', finishedAt })
              continue
            }
            if (execution && execution.value.status === 'started') {
              await this.store.updateExecution(dispatch.executionId, { status: 'cancelled', interruptedAtStage: 'trigger', error: '宿主重启，计划在开始执行前中断，已重新排队', finishedAt: this.now() },
                { expectedRevision: execution.revision, narration: { outcome: { stage: 'outcome', actor: 'host', text: '宿主重启，计划在开始执行前中断，已重新排队' } } })
            }
            await this.requeueDispatch(schedule)
          } catch (error) {
            failed = true
            this.report(error, schedule.value.id)
          }
          continue
        }
        const idempotent = await this.checkIdempotent(schedule.value)
        if (dispatch.status === 'started') {
          const settled: ScheduleRecord['dispatch'] = {
            ...dispatch,
            status: idempotent ? 'failed' : 'ambiguous',
            ...(idempotent ? { finishedAt: this.now(), error: '宿主重启中断了上次幂等同步，后续计划将正常继续。' } : {}),
          }
          let nextDue = schedule.value.dueAt
          if (schedule.value.when.every !== 'once' && nextDue <= dispatch.startedAt) {
            try { nextDue = nextDueAt(schedule.value.when, dispatch.startedAt) } catch { /* keep dueAt */ }
          }
          try {
            const retryAt = idempotent ? scheduleRetryAt({ ...schedule.value, dueAt: nextDue }, this.now()) : undefined
            await this.store.updateSchedule(schedule.value.id, {
              dueAt: nextDue,
              ...(schedule.value.when.every === 'once' ? { consumedAt: schedule.value.consumedAt ?? dispatch.startedAt } : {}),
              dispatch: { ...settled, ...(retryAt === undefined ? {} : { retryAt }) },
            }, { expectedRevision: schedule.revision })
            if (idempotent && schedule.value.target.noteId && schedule.value.target.action) {
              await finishAutomaticAction(this.store, schedule.value.target.noteId, schedule.value.target.action,
                { kind: 'schedule', id: dispatch.executionId }, false)
            }
          } catch (error) {
            failed = true
            this.report(error, schedule.value.id)
            continue
          }
        }
        const execution = await this.store.getExecutionMeta(dispatch.executionId)
        if (execution && (execution.value.status === 'started' || execution.value.status === 'cancel-requested')) {
          try {
            if (idempotent) {
              await this.store.updateExecution(dispatch.executionId, {
                status: 'failed',
                error: '宿主重启中断了上次幂等同步，后续计划将正常继续。',
                repairable: 'retryable', finishedAt: this.now(), hostInterrupted: true,
              }, { expectedRevision: execution.revision, narration: { outcome: { stage: 'outcome', actor: 'host', text: '宿主重启中断了上次幂等同步，后续计划将正常继续' } } })
            } else {
              const events = await this.store.listRunEvents(dispatch.executionId).catch(error => { this.report(error, schedule.value.id); return [] })
              const stage = events.filter(event => event.stage !== 'outcome').length
              await this.store.updateExecution(dispatch.executionId, {
                status: 'ambiguous',
                error: 'The host stopped after dispatch started; external execution is unknown.',
                interruptedAtStage: 'act', repairable: 'manual', finishedAt: this.now(),
              }, { expectedRevision: execution.revision, narration: { outcome: { stage: 'outcome', actor: 'host', text: `宿主中断于第 ${stage} 段：计划已经开始执行，需要核对它是否完成` } } })
            }
          } catch (error) {
            failed = true
            this.report(error, schedule.value.id)
          }
        }
      }
      // A plan may be deleted while its executor is running. Its execution and
      // shared action fence survive the plan, even across a subsequent crash.
      let cursor: string | undefined
      do {
        const page = await this.store.queryExecutionMeta({ kind: 'schedule', activeOnly: true, cursor })
        for (const execution of page.rows) {
          const { scheduleId, status } = execution.value
          if (!scheduleId || (status !== 'started' && status !== 'cancel-requested') || this.cancellations.has(execution.key)) continue
          try {
            const owner = await this.store.getSchedule(scheduleId)
            if (owner?.value.dispatch?.executionId === execution.key) continue
            if (await this.recoverFromReceipt(execution)) continue
            const unstarted = !execution.value.externalId && await this.startEvidence(execution.key) === 'not-started'
            await this.store.updateExecution(execution.key, {
              status: unstarted ? 'cancelled' : 'ambiguous', finishedAt: this.now(),
              interruptedAtStage: unstarted ? 'trigger' : 'act',
              repairable: unstarted ? undefined : 'manual',
              error: unstarted ? '原计划已删除，执行尚未开始。' : '原计划已删除，宿主中断后执行结果待核对。',
            }, { expectedRevision: execution.revision })
          } catch (error) {
            failed = true
            this.report(error, scheduleId)
          }
        }
        cursor = page.nextCursor
      } while (cursor)
      this.recovered = !failed
    })()
    try {
      await this.recoveryPromise
    } finally {
      this.recoveryPromise = undefined
    }
  }

  private async recoverFromReceipt(execution: RecordSnapshot<ExecutionMeta>) {
    const recovered = await this.recoverExecution?.(execution)
    if (!recovered) return
    const locale = await readWorkaLocale(this.store).catch(() => 'zh-CN')
    const prefix = isEnglish(locale) ? 'Reconciled from the original session receipt: ' : '根据原会话持久回执核对：'
    return this.store.updateExecution(execution.key, {
      status: recovered.status, externalId: recovered.externalId, sessionId: recovered.sessionId,
      ...(recovered.runId ? { runId: recovered.runId } : {}),
      ...(recovered.result !== undefined ? { result: recovered.result } : {}),
      error: recovered.error, finishedAt: recovered.finishedAt ?? this.now(),
      fingerprint: undefined, repairable: undefined, interruptedAtStage: undefined, hostInterrupted: undefined,
      // The pre-run note-state snapshot did not survive the host. Do not
      // infer a meaningful content change from a native terminal receipt.
      changed: undefined,
    }, { expectedRevision: execution.revision, narration: { outcome: {
      stage: 'outcome', actor: 'scheduler', text: `${prefix}${outcomeSentence(recovered.status, recovered, locale)}`,
    } } })
  }

  /** A saved terminal execution is authoritative even if the schedule acknowledgement failed. */
  private async reconcileTerminal(schedule: RecordSnapshot<ScheduleRecord>): Promise<boolean> {
    const dispatch = schedule.value.dispatch!
    let execution = await this.store.getExecutionMeta(dispatch.executionId)
    if (execution && ['started', 'cancel-requested', 'ambiguous'].includes(execution.value.status)
      && execution.value.kind === 'schedule' && execution.value.scheduleId === schedule.value.id) {
      execution = await this.recoverFromReceipt(execution) ?? execution
    }
    if (!execution || !['completed', 'failed', 'cancelled', 'needs-input'].includes(execution.value.status)) return false
    // A lost cancellation acknowledgement leaves the requeue pending on this exact dispatch.
    if (dispatch.status === 'started' && execution.value.status === 'cancelled' && execution.value.interruptedAtStage === 'trigger') {
      await this.requeueDispatch(schedule)
      return true
    }
    const retryAt = execution.value.status === 'failed'
      && execution.value.scheduleTargetIdentity === scheduleTargetIdentity(schedule.value.target)
      && (execution.value.repairable === 'retryable' || execution.value.repairable === undefined && await this.checkIdempotent(schedule.value))
      ? scheduleRetryAt(schedule.value, execution.value.finishedAt ?? this.now()) : undefined
    await this.store.updateSchedule(schedule.value.id, {
      dispatch: {
        ...dispatch,
        retryAt,
        status: execution.value.status as 'completed' | 'failed' | 'cancelled' | 'needs-input',
        finishedAt: execution.value.finishedAt ?? this.now(),
        ...(execution.value.error ? { error: execution.value.error } : {}),
      },
    }, { expectedRevision: schedule.revision })
    return true
  }

  /** Whether the run log shows the executor was entered. */
  private async startEvidence(executionId: string): Promise<StartEvidence> {
    try {
      return (await this.store.listRunEvents(executionId)).some(event => event.stage === 'act') ? 'possibly-started' : 'not-started'
    } catch {
      return 'unavailable'
    }
  }

  private isDue(schedule: RecordSnapshot<ScheduleRecord>, atMs: number): boolean {
    if (schedule.value.paused || schedule.value.when.every === 'once' && schedule.value.consumedAt !== undefined && schedule.value.dispatch?.retryAt === undefined) return false
    if (schedule.value.trigger && schedule.value.trigger.declaration.kind !== 'schedule' && !schedule.value.trigger.pending) return false
    if (schedule.value.trigger && !triggerBudget(schedule.value.trigger, atMs)) return false
    const dispatchStatus = schedule.value.dispatch?.status
    if (dispatchStatus === 'started' || dispatchStatus === 'ambiguous' && blocksNextOccurrence(schedule.value)) return false
    if ((schedule.value.dispatch?.retryAt ?? schedule.value.dueAt) > atMs) return false
    if (this.inFlight.has(schedule.value.id)) return false
    return true
  }

  private dispatch(
    schedule: RecordSnapshot<ScheduleRecord>,
    atMs: number,
    manual = false,
  ): Promise<void> | undefined {
    if (this.inFlight.has(schedule.value.id)) return undefined
    const target = schedule.value.target
    if (target.noteId && target.action) return actionLanes(this.store).tryRun(actionLaneKey(target.noteId, target.action), async () => {
      if (!this.stopped) await this.dispatchInLane(schedule, atMs, manual)
    })
    return this.dispatchInLane(schedule, atMs, manual)
  }
  private dispatchInLane(schedule: RecordSnapshot<ScheduleRecord>, atMs: number, manual: boolean): Promise<void> | undefined {
    if (this.inFlight.has(schedule.value.id)) return undefined
    const executionId = this.makeExecutionId(schedule.value.id, atMs)
    const cancellation = new ExecutionCancellation()
    this.cancellations.set(executionId, cancellation)
    return this.inFlight.tryRun(schedule.value.id, async () => {
      try { await this.dispatchOne(schedule, executionId, atMs, cancellation, manual) }
      finally { this.cancellations.delete(executionId) }
    })
  }

  private async dispatchOne(
    schedule: RecordSnapshot<ScheduleRecord>,
    executionId: string,
    atMs: number,
    cancellation: ExecutionCancellation,
    manual = false,
  ): Promise<void> {
    if (cancellation.signal.aborted) return
    const blocked = await this.admissionBlock?.(schedule, manual)
    if (blocked) { if (manual) throw new Error(blocked); return }
    if (cancellation.signal.aborted || this.stopped) return
    if (schedule.value.target.desktopId && !await this.store.desktopRunnable(schedule.value.target.desktopId)) return
    const connectionId = schedule.value.target.agentObjectKind === 'connection' ? schedule.value.target.agentObjectId : schedule.value.target.agentConnectionId;
    if (typeof connectionId === 'string') {
      const connection = await this.store.readRecord<import('../skill-connection-model').SkillConnectionRecord>('connections', connectionId);
      if (!connection || connection.value.archived || !connection.value.enabled || !await this.store.desktopRunnable(connection.value.desktopId)) return;
    }
    if (schedule.value.target.sessionId && !schedule.value.target.noteId) {
      const session = await this.store.getSession(schedule.value.target.sessionId);
      if (session && !await this.store.desktopRunnable(session.value.desktopId)) return;
    }
    const retry = !manual && schedule.value.dispatch?.retryAt !== undefined && (schedule.value.when.every === 'once' || atMs < schedule.value.dueAt)
    const occurrenceDue = retry ? schedule.value.lastDueAt ?? schedule.value.dueAt : schedule.value.dueAt
    let nextDue: number
    try {
      validateScheduleRule(schedule.value.when)
      nextDue = retry ? schedule.value.dueAt : nextDueAt(schedule.value.when, atMs)
    } catch (error) {
      this.report(error, schedule.value.id)
      return
    }
    const trigger = schedule.value.trigger;
    const usage = trigger?.declaration.kind === 'schedule' ? triggerBudget(trigger, atMs) : trigger?.usage;
    if (trigger?.declaration.kind === 'schedule' && !usage) return;
    const target = schedule.value.target;
    const action = target.noteId && target.action ? { noteId: target.noteId, name: target.action, owner: { kind: 'schedule' as const, id: executionId } } : undefined;
    const claimAction = action && await prepareAutomaticActionClaim(this.store, action.noteId, action.name, action.owner, manual);
    if (action && !claimAction) return;
    const started: ScheduleRecord['dispatch'] = {
      executionId,
      status: 'started',
      startedAt: atMs,
      ...(retry ? { retryAttempt: (schedule.value.dispatch?.retryAttempt ?? 0) + 1 } : {}),
    }
    let claimed: RecordSnapshot<ScheduleRecord> | undefined
    try {
      // A stale schedule must lose its CAS before it can replace the shared action fence.
      claimed = await this.store.updateSchedule(schedule.value.id, {
        dueAt: nextDue,
        ...(schedule.value.when.every === 'once' ? { consumedAt: atMs } : {}),
        lastDueAt: occurrenceDue,
        dispatch: started,
        ...(trigger ? { trigger: { ...trigger, usage, pending: false } } : {}),
      }, { expectedRevision: schedule.revision })
      if (claimAction) await claimAction()
      await this.store.saveExecution({
        id: executionId,
        kind: 'schedule',
        // The durable schedule dispatch marker owns crash recovery; this
        // random per-occurrence ID is not a caller's replayable request.
        retainReceipt: false,
        status: 'started',
        scheduleId: schedule.value.id,
        scheduleTargetIdentity: scheduleTargetIdentity(schedule.value.target),
        scheduleSourceRevision: claimed.revision,
        ...(manual ? { scheduleManual: true } : {}),
        ...(schedule.value.target.noteId === undefined ? {} : { noteId: schedule.value.target.noteId }),
        startedAt: atMs,
        input: schedule.value.target.input,
        summary: scheduleName(schedule.value),
        callerKind: 'schedule',
      }, { expectedRevision: null, narration: { trigger: { stage: 'trigger', actor: 'scheduler', text: `计划「${scheduleName(schedule.value)}」到点（${describeRule(schedule.value.when)}）` } } })
    } catch (error) {
      if (!claimed && error instanceof RevisionConflictError) {
        if (manual) throw error
        return
      }
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
      if (claimed && (code === 'execution-capacity' || code === 'execution-receipt-capacity')) {
        // Admission failed before execute was called. No external result is
        // uncertain; retain the failure and retry no faster than once a minute.
        this.report(error, schedule.value.id)
        let ambiguous = false
        try {
          await this.store.finishScheduleDispatch(schedule.value.id, {
            ...started, status: 'failed', finishedAt: this.now(), error: errorMessage(error),
          }, { source: schedule.value, admissionRejected: true })
        } catch (writeError) {
          ambiguous = true
          this.report(writeError, schedule.value.id)
          await this.markAmbiguous(schedule.value.id, started, errorMessage(writeError))
        }
        if (action) await finishAutomaticAction(this.store, action.noteId, action.name, action.owner, ambiguous)
        return
      }
      // A durable started marker may have been claimed without its execution
      // reference.  Fence it as ambiguous right away instead of leaving the
      // schedule stalled until the next process start.
      this.report(error, schedule.value.id)
      await this.markAmbiguous(schedule.value.id, started, errorMessage(error))
      if (action) await finishAutomaticAction(this.store, action.noteId, action.name, action.owner, true)
      return
    }

    let result: ScheduleExecutionResult | void
    try {
      // This durable boundary must succeed before any external effect. Without
      // it, crash recovery could incorrectly conclude that execute never ran.
      await this.store.appendRunEvents([{ runId: executionId, stage: 'act', actor: 'scheduler', text: `启动：${targetSentence(schedule.value)}` }])
      if (cancellation.enter()) {
        result = await this.execute(claimed, {
          executionId,
          scheduleId: schedule.value.id,
          dueAt: occurrenceDue,
          scheduledAt: atMs,
          signal: cancellation.signal,
          ...(manual ? { manual } : {}),
        })
      } else {
        result = { status: 'cancelled' }
      }
    } catch (error) {
      result = { status: cancellation.signal.aborted ? 'cancelled' : 'failed', error: errorMessage(error) }
    }
    // A failed stop write belongs to the requester. Still record the executor's outcome.
    await cancellation.settle().catch(error => this.report(error, schedule.key))

    const status = result?.status ?? (result?.runId || result?.externalId ? 'accepted' : 'completed')
    const finishedAt = this.now()
    const externalId = result?.externalId ?? result?.runId
    const retryable = status === 'failed' && (result?.repairable === 'retryable'
      || result?.repairable === undefined && await this.checkIdempotent(schedule.value))
    try {
      const execution = await this.store.getExecutionMeta(executionId)
      if (execution) {
        await this.store.updateExecution(executionId, {
          status: statusToExecutionStatus(status),
          ...(externalId === undefined ? {} : { externalId }),
          ...(result?.sessionId === undefined ? {} : { sessionId: result.sessionId }),
          ...(result?.result === undefined ? {} : { result: result.result }),
          ...(result?.error === undefined ? {} : { error: result.error }),
          ...(result?.repairable === undefined ? {} : { repairable: result.repairable }),
          ...(result?.changed === undefined ? {} : { changed: result.changed }),
          finishedAt,
        }, { expectedRevision: execution.revision, narration: { outcome: { stage: 'outcome', actor: 'scheduler', text: outcomeSentence(status, result, await readWorkaLocale(this.store).catch(() => 'zh-CN')) } } })
        if (status === 'accepted') await this.store.appendRunEvents([{ runId: executionId, stage: 'act', actor: 'scheduler', text: '已交给会话继续', ...(externalId ? { evidence: { execution: { id: externalId } } } : {}) }]).catch(error => this.report(error, schedule.value.id))
      }
      if (action) await finishAutomaticAction(this.store, action.noteId, action.name, action.owner,
        status === 'needs-input' || status === 'ambiguous' || status === 'failed' && result?.repairable === 'manual')
      if (result?.session) {
        await this.store.saveSession(result.session, { expectedRevision: null })
      }
      await this.store.finishScheduleDispatch(schedule.value.id, {
        ...started,
        status,
        finishedAt,
        // The execution row is the source of truth for a run result.  Keep
        // the schedule record as a small control-plane acknowledgement so a
        // large action/agent result is not persisted a second time.
        ...(result?.error === undefined ? {} : { error: result.error }),
      }, retryable ? { source: schedule.value } : undefined)
    } catch (error) {
      // Settlement lost its acknowledgement. Fence the original occurrence
      // until its durable receipt or an explicit review resolves it.
      this.report(error, schedule.value.id)
      await this.markAmbiguous(schedule.value.id, started, errorMessage(error))
    }
  }

  private async checkIdempotent(schedule: ScheduleRecord): Promise<boolean> {
    if (!this.isIdempotentTarget) return false
    try { return Boolean(await this.isIdempotentTarget(schedule)) }
    catch { return false }
  }

  private async markFailed(scheduleId: string, executionId: string, reason: string): Promise<void> {
    try {
      const latest = await this.store.getSchedule(scheduleId)
      const current = latest?.value.dispatch
      if (!latest || current?.executionId !== executionId || current.status !== 'started') return
      await this.store.updateSchedule(scheduleId, {
        dispatch: { ...current, status: 'failed', finishedAt: this.now(), error: reason, retryAt: scheduleRetryAt(latest.value, this.now()) },
      }, { expectedRevision: latest.revision })
      const execution = await this.store.getExecutionMeta(executionId)
      if (execution && execution.value.status === 'started') {
        await this.store.updateExecution(executionId, {
          status: 'failed', error: reason, finishedAt: this.now(), repairable: 'retryable',
        }, { expectedRevision: execution.revision, narration: { outcome: { stage: 'outcome', actor: 'scheduler', text: reason } } })
      }
    } catch (error) {
      this.report(error, scheduleId)
    }
  }

  /** Fence the matching dispatch and settle its execution even if the plan was deleted. */
  private async markAmbiguous(scheduleId: string, started: NonNullable<ScheduleRecord['dispatch']>, reason: string): Promise<void> {
    const { executionId } = started
    const finishedAt = this.now()
    try {
      await this.store.finishScheduleDispatch(scheduleId, { ...started, status: 'ambiguous', finishedAt, error: reason })
    } catch (error) {
      this.report(error, scheduleId)
    }
    try {
      const execution = await this.store.getExecutionMeta(executionId)
      if (execution && (execution.value.status === 'started' || execution.value.status === 'cancel-requested')) {
        await this.store.updateExecution(executionId, {
          status: 'ambiguous',
          error: reason,
          finishedAt,
          repairable: 'manual',
        }, { expectedRevision: execution.revision, narration: { outcome: { stage: 'outcome', actor: 'scheduler', text: `宿主未收到结果：${reason}` } } })
      }
    } catch (error) {
      this.report(error, scheduleId)
    }
  }

  private makeExecutionId(scheduleId: string, atMs: number): string {
    this.executionCounter += 1
    const random = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto?.randomUUID?.()
    return random ?? `schedule-${scheduleId}-${Math.trunc(atMs).toString(36)}-${this.executionCounter.toString(36)}`
  }

  private report(error: unknown, scheduleId?: string): void {
    if (this.onError) {
      try {
        this.onError(error, scheduleId)
      } catch {
        // Error observers cannot disrupt schedule processing.
      }
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function statusToExecutionStatus(
  status: Exclude<ScheduleDispatchStatus, 'started'>,
): ExecutionRef['status'] {
  switch (status) {
    case 'accepted': return 'accepted'
    case 'completed': return 'completed'
    case 'failed': return 'failed'
    case 'needs-input': return 'needs-input'
    case 'cancelled': return 'cancelled'
    case 'ambiguous': return 'ambiguous'
  }
}
