import type { CoreStore } from './core/store'
import { EXECUTION_HISTORY_PAGE, type ExecutionHistoryRow } from './core/execution-history'
import type { UsageEvent, UsageHistoryContext } from './usage-history-contract'
import { RUN_STAGES } from '@dsh-workbench/runtime/internal'
import { EXECUTION_FAILURE_CLASSES } from './core/run-event-rules'
import { sanitizeUsageErrorText } from './failure-classification'

const stages = new Set<string>(RUN_STAGES)
const actors = new Set(['engine', 'scheduler', 'host', 'action', 'model', 'user', 'daydream'])
const kinds = new Set(['schedule', 'action', 'agent', 'subagent', 'other'])
const repairability = new Set(['retryable', 'diagnose', 'manual'])
const failureClasses = new Set<string>(EXECUTION_FAILURE_CLASSES)

function executionEvent(row: ExecutionHistoryRow, ctx: UsageHistoryContext): UsageEvent {
  const refs: Record<string, string> = { execution: ctx.alias('execution', row.runId) }
  const link = (field: string, type: string, value: unknown) => {
    if (typeof value === 'string' && value.length) refs[field] = ctx.alias(type, value)
  }
  link('note', 'note', row.noteId)
  link('session', 'session', row.sessionId)
  link('schedule', 'schedule', row.scheduleId)
  link('connection', 'connection', row.connectionId)
  link('parentExecution', 'execution', row.parentExecutionId)
  link('evidenceExecution', 'execution', row.evidenceExecution)
  link('evidenceSession', 'session', row.evidenceSession)
  link('evidenceConnection', 'connection', row.evidenceConnection)
  link('evidenceNote', 'note', row.evidenceNote)
  // A revision is scoped to one recorded state reference. Neither free-text
  // state paths nor revision strings need to leave the installation.
  if (typeof row.evidenceState === 'string' && typeof row.evidenceRevision === 'string') {
    refs.stateRevision = ctx.alias('stateRevision', JSON.stringify([row.evidenceNote, row.evidenceState, row.evidenceRevision]))
  }

  const facts: NonNullable<UsageEvent['facts']> = {}
  if (kinds.has(row.runKind)) facts.runKind = row.runKind
  if (row.seq !== undefined) facts.seq = row.seq
  const actor = row.scheduleId === 'workbench:daydream' ? 'daydream' : row.actor
  if (actor && actors.has(actor)) facts.actor = actor
  if (row.repairable && repairability.has(row.repairable)) facts.repairable = row.repairable
  if (row.stage === 'outcome' && row.failureClass && failureClasses.has(row.failureClass)) facts.failureClass = row.failureClass
  if (row.stage === 'outcome') {
    if (typeof row.sourcesProcessed === 'number' && Number.isSafeInteger(row.sourcesProcessed) && row.sourcesProcessed >= 0) facts.sourcesProcessed = row.sourcesProcessed
    if (typeof row.memoryWrites === 'number' && Number.isSafeInteger(row.memoryWrites) && row.memoryWrites >= 0) facts.memoryWrites = row.memoryWrites
    if (row.todosChanged === 1 || row.todosChanged === 0 || typeof row.todosChanged === 'boolean') facts.todosChanged = Boolean(row.todosChanged)
  }
  if (row.backfilled === 1) facts.backfilled = true
  if (row.dryRun === 1) facts.dryRun = true
  // An outcome can carry narration alone. The latest run status or a narrated
  // success is not a receipt for the historical operation.
  const stage = stages.has(row.stage) ? row.stage : 'unknown'
  const text = ctx.includeText && stage === 'outcome' && row.errorText ? sanitizeUsageErrorText(row.errorText) : undefined
  return { at: row.at, kind: `execution.${stage}`, refs, facts, ...(text ? { text } : {}) }
}

export async function* executionHistory(core: Pick<CoreStore, 'openExecutionHistory'>, ctx: UsageHistoryContext): AsyncGenerator<UsageEvent> {
  ctx.signal.throwIfAborted()
  const snapshot = await core.openExecutionHistory(ctx.from ?? -Number.MAX_SAFE_INTEGER, ctx.cutoff, ctx.includeText)
  let closing: Promise<void> | undefined
  const close = () => (closing ??= snapshot.close())
  const abort = () => { void close().catch(() => {}) }
  ctx.signal.addEventListener('abort', abort, { once: true })
  try {
    if (snapshot.oldestRetainedRun !== null) ctx.oldestRetainedRun(snapshot.oldestRetainedRun)
    if (snapshot.missingJournal) ctx.gap('retained-runs-without-journal')
    for (;;) {
      ctx.signal.throwIfAborted()
      const page = await snapshot.read()
      const finalPage = page.length < EXECUTION_HISTORY_PAGE
      if (finalPage) await close()
      for (const row of page) {
        ctx.signal.throwIfAborted()
        yield executionEvent(row, ctx)
      }
      if (finalPage) return
    }
  } finally {
    ctx.signal.removeEventListener('abort', abort)
    await close()
  }
}
