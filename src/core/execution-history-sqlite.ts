import { DatabaseSync } from 'node:sqlite'
import { type ExecutionHistoryRow, readHistoryPage } from './execution-history'
import { executionFailureClass } from './run-event-rules'
import { sanitizeUsageErrorText } from '../failure-classification'

const links = `m.id AS runId, m.kind AS runKind, m.note_id AS noteId, m.session_id AS sessionId,
  m.connection_id AS connectionId, m.schedule_id AS scheduleId, m.parent_execution_id AS parentExecutionId,
  (json_type(m.metadata_json,'$.dryRun') = 'true') AS dryRun`

function* historyRows(db: DatabaseSync, from: number, cutoff: number, hasPayloads: boolean, includeText: boolean): Generator<ExecutionHistoryRow> {
  // Never select narration, raw evidence, error, summary or payload. The compound
  // order is the cursor of this SQLite iterator across bounded worker replies.
  const errorTextColumn = includeText ? `,
      CASE WHEN e.stage = 'outcome' AND (json_type(e.evidence_json,'$.error') = 'object' OR
          (m.status IN ('failed','ambiguous','needs-input') AND m.finished_at < ? AND
            e.seq=(SELECT max(seq) FROM run_events WHERE run_id=e.run_id AND stage='outcome'))) THEN
        usage_error_text(coalesce(json_extract(e.evidence_json,'$.error.message'), CASE WHEN m.finished_at < ? AND
          e.seq=(SELECT max(seq) FROM run_events WHERE run_id=e.run_id AND stage='outcome') THEN m.error END))
      END AS errorText` : ''
  const payloadColumns = hasPayloads ? `,
      CASE WHEN e.stage = 'outcome' AND m.finished_at < ? AND e.seq=(SELECT max(seq) FROM run_events WHERE run_id=e.run_id AND stage='outcome')
        AND json_type(p.result_json,'$.sourcesProcessed')='integer' THEN json_extract(p.result_json,'$.sourcesProcessed') END AS sourcesProcessed,
      CASE WHEN e.stage = 'outcome' AND m.finished_at < ? AND e.seq=(SELECT max(seq) FROM run_events WHERE run_id=e.run_id AND stage='outcome')
        AND json_type(p.result_json,'$.memoryWrites')='integer' THEN json_extract(p.result_json,'$.memoryWrites') END AS memoryWrites,
      CASE WHEN e.stage = 'outcome' AND m.finished_at < ? AND e.seq=(SELECT max(seq) FROM run_events WHERE run_id=e.run_id AND stage='outcome')
        THEN CASE json_type(p.result_json,'$.todosChanged') WHEN 'true' THEN 1 WHEN 'false' THEN 0 END END AS todosChanged` : ''
  const payloadJoin = hasPayloads ? ` LEFT JOIN execution_payloads p ON p.run_id = e.run_id AND e.stage = 'outcome'` : ''
  const journal = db.prepare(`SELECT e.at, e.seq, e.stage, e.actor, ${links},
      json_extract(e.evidence_json,'$.execution.id') AS evidenceExecution,
      json_extract(e.evidence_json,'$.session.id') AS evidenceSession,
      json_extract(e.evidence_json,'$.connection.id') AS evidenceConnection,
      json_extract(e.evidence_json,'$.state.noteId') AS evidenceNote,
      json_extract(e.evidence_json,'$.state.stateRef') AS evidenceState,
      json_extract(e.evidence_json,'$.state.revision') AS evidenceRevision,
      CASE coalesce(json_extract(e.evidence_json,'$.error.repairable'),
        CASE WHEN e.stage='outcome' AND m.finished_at < ? AND e.seq=(SELECT max(seq) FROM run_events WHERE run_id=e.run_id AND stage='outcome')
          THEN json_extract(m.metadata_json,'$.repairable') END)
        WHEN 'diagnose' THEN 'diagnose' WHEN 'manual' THEN 'manual' WHEN 'retryable' THEN 'retryable' END AS repairable,
      CASE WHEN e.stage = 'outcome' AND (json_type(e.evidence_json,'$.error') = 'object' OR
          (m.status IN ('failed','ambiguous','needs-input') AND m.finished_at < ? AND
            e.seq=(SELECT max(seq) FROM run_events WHERE run_id=e.run_id AND stage='outcome'))) THEN
        usage_failure_class(json_extract(e.evidence_json,'$.error.name'),
          coalesce(json_extract(e.evidence_json,'$.error.message'), CASE WHEN m.finished_at < ? AND
            e.seq=(SELECT max(seq) FROM run_events WHERE run_id=e.run_id AND stage='outcome') THEN m.error END),
          CASE WHEN m.finished_at < ? AND e.seq=(SELECT max(seq) FROM run_events WHERE run_id=e.run_id AND stage='outcome')
            AND json_type(m.metadata_json,'$.hostInterrupted')='true' THEN 1 ELSE 0 END,
          CASE WHEN m.finished_at < ? AND e.seq=(SELECT max(seq) FROM run_events WHERE run_id=e.run_id AND stage='outcome') THEN m.status END,
          json_extract(e.evidence_json,'$.error.code'), json_extract(e.evidence_json,'$.error.status'))
        END AS failureClass,
      (json_type(e.evidence_json,'$.backfilled') = 'true') AS backfilled${errorTextColumn}${payloadColumns}
    FROM run_events e JOIN execution_meta m ON m.id = e.run_id${payloadJoin}
    WHERE e.at >= ? AND e.at < ? ORDER BY e.at, e.run_id, e.seq`)
  const args = [cutoff, cutoff, cutoff, cutoff, cutoff, ...(includeText ? [cutoff, cutoff] : []), ...(hasPayloads ? [cutoff, cutoff, cutoff] : []), from, cutoff]
  yield* journal.iterate(...args) as Iterable<unknown> as Iterable<ExecutionHistoryRow>
}

/** A separate read connection pins a WAL snapshot while the owner continues serving writes. */
export function captureExecutionHistory(database: DatabaseSync, path: string, from: number, cutoff: number, includeText = false) {
  // A private :memory: database cannot be reopened by another connection.
  // Its lightweight embedding path snapshots just the permitted columns instead.
  const db = path === ':memory:' ? database : new DatabaseSync(path, { readOnly: true })
  try {
    db.function('usage_failure_class', { deterministic: true }, (name, message, interrupted, status, code, httpStatus) =>
      executionFailureClass(name, message, interrupted === 1, status, code, httpStatus))
    if (includeText) {
      db.function('usage_error_text', { deterministic: true }, message => sanitizeUsageErrorText(message) ?? null)
    }
    if (db !== database) db.exec('BEGIN')
    const hasPayloads = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='execution_payloads'").get()
    const oldest = db.prepare('SELECT min(started_at) AS at FROM execution_meta').get()!.at
    // Retained metadata can predate the journal. It describes coverage only.
    const missingJournal = !!db.prepare(`SELECT 1 FROM execution_meta m
      WHERE m.started_at < ? AND (m.finished_at IS NULL OR m.finished_at >= ?)
        AND NOT EXISTS (SELECT 1 FROM run_events e WHERE e.run_id=m.id) LIMIT 1`).get(cutoff, from)
    const rows = historyRows(db, from, cutoff, hasPayloads, includeText)
    const iterator: Iterator<ExecutionHistoryRow> = db === database ? [...rows][Symbol.iterator]() : rows
    return {
      oldestRetainedRun: typeof oldest === 'number' ? oldest : null, missingJournal,
      read: () => readHistoryPage(iterator),
      close() {
        try { iterator.return?.(undefined) } finally { if (db !== database) db.close() }
      },
    }
  } catch (error) {
    if (db !== database) db.close()
    throw error
  }
}
