/** Internal fields permitted across the execution worker boundary for a usage export. */
export interface ExecutionHistoryRow {
  at: number
  runId: string
  seq?: number
  stage: string
  actor?: string | null
  runKind: string
  noteId?: string | null
  sessionId?: string | null
  connectionId?: string | null
  scheduleId?: string | null
  parentExecutionId?: string | null
  evidenceExecution?: string | null
  evidenceSession?: string | null
  evidenceConnection?: string | null
  evidenceNote?: string | null
  evidenceState?: string | null
  evidenceRevision?: string | null
  dryRun?: number | null
  repairable?: string | null
  failureClass?: string | null
  errorText?: string | null
  backfilled?: number | null
  sourcesProcessed?: number | null
  memoryWrites?: number | null
  todosChanged?: number | boolean | null
}

export interface ExecutionHistorySnapshot {
  oldestRetainedRun: number | null
  missingJournal: boolean
  read(): Promise<ExecutionHistoryRow[]>
  close(): Promise<void>
}

export const EXECUTION_HISTORY_PAGE = 256

/** Hold the iterator between reads so every row is consumed just once. */
export function readHistoryPage(iterator: Iterator<ExecutionHistoryRow>): ExecutionHistoryRow[] {
  const rows: ExecutionHistoryRow[] = []
  while (rows.length < EXECUTION_HISTORY_PAGE) {
    const next = iterator.next()
    if (next.done) break
    rows.push(next.value)
  }
  return rows
}
