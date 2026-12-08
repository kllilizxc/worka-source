/**
 * SQLite implementation for the execution worker.
 *
 * This module is loaded only from execution-worker.ts inside a real
 * worker_threads thread.  It deliberately has no CoreStore dependency: the
 * worker is the only owner of the execution database and this is the single
 * place that defines its schema, indexes, and retention rules.
 */

import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { chmodSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { settledReceiptStatus, utf8Bytes } from './execution-budget'
import { nextRecordRevision } from './record-revision'
import { captureExecutionHistory } from './execution-history-sqlite'
import { RUN_EVENTS_CAPACITY_DDL, RUN_EVENTS_TABLE_DDL } from './run-events-schema'
import { FAILURE_GROUP_PAGE_LIMIT, failureStamp, isFailureStatus, parseEventDraft, previewTarget, transitionEvents, type RunNarration } from './run-event-rules'
import type { RunEvent, RunEventDraft } from '@dsh-workbench/runtime/internal'
import {
  boundedMetadata,
  executionError,
  finiteTime,
  nonNegative,
  numberValue,
  objectArgs,
  positiveOr,
  requestHashForMetadata,
  requiredText,
  truncateText,
  type ParsedExecution,
} from './execution-wire'

const SCHEMA_VERSION = 2
const DEFAULT_MAX_INPUT_BYTES = 1 * 1024 * 1024
const DEFAULT_MAX_RESULT_BYTES = 1 * 1024 * 1024
const DEFAULT_MAX_METADATA_BYTES = 128 * 1024
const DEFAULT_MAX_PAYLOAD_BYTES = 256 * 1024 * 1024
const DEFAULT_PAYLOAD_TTL_MS = 7 * 24 * 60 * 60 * 1000
const DEFAULT_MAX_METADATA_ROWS = 5_000
const DEFAULT_MAX_ACTIVE_ROWS = 32
const DEFAULT_MAX_RECEIPTS = 10_000
const DEFAULT_MAX_QUERY_LIMIT = 100
const DEFAULT_MAX_DETAIL_BYTES = 64 * 1024
const DEFAULT_GC_BATCH_SIZE = 32
const ACTIVE_STATUSES = ['queued', 'started', 'accepted', 'running', 'cancel-requested'] as const
const EXECUTION_KINDS = new Set(['schedule', 'action', 'agent', 'subagent', 'other'])
const EXECUTION_STATUSES = new Set([
  'queued', 'started', 'accepted', 'running', 'completed', 'failed', 'needs-input',
  'cancel-requested', 'cancelled', 'ambiguous', 'unknown',
])

type SqlValue = string | number | null
type SqlRow = Record<string, unknown>

interface RuntimeBudgets {
  readonly maxInputBytes: number
  readonly maxResultBytes: number
  readonly maxMetadataBytes: number
  readonly maxPayloadBytes: number
  readonly payloadTtlMs: number
  readonly maxMetadataRows: number
  readonly maxActiveRows: number
  readonly maxReceipts: number
  readonly maxQueryLimit: number
  readonly maxDetailBytes: number
  readonly gcBatchSize: number
}

interface MetaRow extends SqlRow {
  id: string
  revision: string
  kind: string
  status: string
  note_id: string | null
  schedule_id: string | null
  session_id: string | null
  parent_execution_id: string | null
  external_id: string | null
  connection_id: string | null
  started_at: number
  finished_at: number | null
  created_at: number
  updated_at: number
  metadata_json: string
  summary: string | null
  error: string | null
  input_bytes: number
  result_bytes: number
  payload_dropped: number
  payload_reserved_bytes: number
  request_hash: string
}

interface PayloadRow extends SqlRow {
  execution_id: string
  input_json: string | null
  result_json: string | null
  input_bytes: number
  result_bytes: number
  updated_at: number
}

let database: DatabaseSync | undefined
let databasePath: string | undefined
/** Prepared statements keyed by their SQL; closing the database finalizes them, so the cache is dropped with it. */
const statements = new Map<string, StatementSync>()
let budgets: RuntimeBudgets = defaults()
let revisionSequence = 0
let nextHistoryId = 0
// A connected download may stall without an abort. Its WAL snapshot must
// release old pages even if the consumer never asks for the next page.
const HISTORY_IDLE_MS = 60_000
const historyReaders = new Map<number, { reader: ReturnType<typeof captureExecutionHistory>; idle: NodeJS.Timeout }>()

function releaseHistory(id: number) {
  const slot = historyReaders.get(id)
  if (!slot) return
  historyReaders.delete(id)
  clearTimeout(slot.idle)
  slot.reader.close()
}

const STATEMENT_CACHE_LIMIT = 256

/** Open (or validate) the one SQLite database owned by this worker. */
export function openExecutionWorkerRuntime(path: string, options: Readonly<Record<string, unknown>> = {}): void {
  if (!path) throw executionError('Execution database path is required', 'invalid-path')
  if (database) {
    if (databasePath === path) return
    closeExecutionWorkerRuntime()
  }
  if (path !== ':memory:') {
    const directory = dirname(resolve(path))
    mkdirSync(directory, { recursive: true, mode: 0o700 })
  }
  budgets = normalizeBudgets(options)
  database = new DatabaseSync(path, { timeout: 5_000, enableForeignKeyConstraints: true })
  databasePath = path
  try {
    // SQLite creates a new database with the process umask (often 0644). The
    // execution store contains prompts and results, so keep the database and
    // its WAL sidecars owner-only on both first creation and every reopen.
    restrictDatabasePermissions(path)
    // A completion/receipt is the durable admission record. FULL waits for
    // the WAL fsync so an acknowledged side effect is not lost on power loss.
    database.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')
    ensureSchema(database)
    if (path !== ':memory:') enableIncrementalVacuum(database)
    restrictDatabasePermissions(path)
  } catch (error) {
    statements.clear()
    database.close()
    database = undefined
    databasePath = undefined
    throw error
  }
}

/**
 * Deleted executions leave free pages that SQLite keeps inside the file. The
 * database switches once to incremental auto-vacuum (a full VACUUM, which
 * copies only live rows), after which retention passes hand free pages back
 * to the file system a bounded batch at a time.
 */
function enableIncrementalVacuum(db: DatabaseSync): void {
  if (numberValue(db.prepare('PRAGMA auto_vacuum').get(), 'auto_vacuum') === 2) return
  try {
    db.exec('PRAGMA auto_vacuum = INCREMENTAL; VACUUM;')
  } catch {
    // Space reclamation is housekeeping: a busy or full disk must not stop the store from opening.
  }
}

/** Free pages worth releasing, and how many one retention pass releases at most (with 4KB pages: 16MB and 32MB). */
const RECLAIM_MIN_FREE_PAGES = 4_096
const RECLAIM_MAX_PAGES = 8_192

function reclaimFreePages(): void {
  if (!database || databasePath === ':memory:') return
  const free = numberValue(database.prepare('PRAGMA freelist_count').get(), 'freelist_count')
  if (free < RECLAIM_MIN_FREE_PAGES) return
  database.exec(`PRAGMA incremental_vacuum(${Math.min(free, RECLAIM_MAX_PAGES)})`)
}

function restrictDatabasePermissions(path: string): void {
  if (path === ':memory:') return
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    if (existsSync(file)) chmodSync(file, 0o600)
  }
}

export function closeExecutionWorkerRuntime(): void {
  for (const id of historyReaders.keys()) releaseHistory(id)
  statements.clear()
  database?.close()
  database = undefined
  databasePath = undefined
}

/** Dispatch one bounded RPC operation. */
export function handleExecutionWorkerRequest(operation: string, args: unknown): unknown {
  switch (operation) {
    case 'init': {
      const object = objectArgs(args)
      const configured = objectArgs(object.budgets ?? {})
      openExecutionWorkerRuntime(requiredText(object.path, 'path'), {
        ...configured,
      })
      return { schemaVersion: SCHEMA_VERSION }
    }
    case 'getMeta': return getMeta(objectArgs(args))
    case 'openHistory': {
      const { from, cutoff, includeText } = objectArgs(args)
      if (!database || !databasePath || typeof from !== 'number' || typeof cutoff !== 'number' || !Number.isFinite(from) || !Number.isFinite(cutoff))
        throw executionError('Invalid execution history range', 'invalid-execution')
      if (historyReaders.size >= 4) throw executionError('Too many concurrent execution history readers', 'execution-capacity')
      const reader = captureExecutionHistory(database, databasePath, from, cutoff, includeText === true)
      const id = ++nextHistoryId
      const idle = setTimeout(() => releaseHistory(id), HISTORY_IDLE_MS).unref()
      historyReaders.set(id, { reader, idle })
      return { id, oldestRetainedRun: reader.oldestRetainedRun, missingJournal: reader.missingJournal }
    }
    case 'readHistory': {
      const slot = historyReaders.get(Number(objectArgs(args).id))
      if (!slot) throw executionError('Execution history reader has closed', 'history-snapshot-expired')
      slot.idle.refresh()
      return slot.reader.read()
    }
    case 'closeHistory': {
      releaseHistory(Number(objectArgs(args).id))
      return null
    }
    case 'queryMeta': return queryMeta(objectArgs(args))
    case 'readDetail': return readDetail(objectArgs(args))
    case 'getReceipt': return getReceipt(objectArgs(args))
    case 'save': return saveExecution(objectArgs(args))
    case 'update': return updateExecution(objectArgs(args))
    case 'delete': return deleteExecution(objectArgs(args))
    case 'prune': return pruneExecutions(objectArgs(args))
    case 'stats': return executionStats()
    case 'appendEvents': return appendEvents(objectArgs(args))
    case 'registerOutcomeConsumer': {
      run('INSERT OR IGNORE INTO run_outcome_consumers(id) VALUES (?)', String(objectArgs(args).consumer));
      return {};
    }
    case 'unregisterOutcomeConsumer': {
      const consumer = String(objectArgs(args).consumer);
      withTransaction(() => {
        run('DELETE FROM run_outcome_inbox WHERE consumer=?', consumer);
        run('DELETE FROM run_outcome_consumers WHERE id=?', consumer);
      });
      return {};
    }
    case 'pendingOutcomes': {
      const input = objectArgs(args);
      const direction = input.order === 'newest' ? 'DESC' : 'ASC';
      return { events: rowsOf<EventRow>(`SELECT e.* FROM run_outcome_inbox i JOIN run_events e ON e.run_id=i.run_id AND e.seq=i.seq
        WHERE i.consumer=? ORDER BY e.at ${direction}, e.run_id ${direction}, e.seq ${direction} LIMIT ?`, String(input.consumer), Math.min(positiveOr(input.limit, 40), EVENT_LIMIT)).map(eventFrom) };
    }
    case 'acknowledgeOutcomes': {
      const input = objectArgs(args);
      for (const event of (input.events ?? []) as {runId: string; seq: number}[])
        run('DELETE FROM run_outcome_inbox WHERE consumer=? AND run_id=? AND seq=?', String(input.consumer), event.runId, event.seq);
      return {};
    }
    case 'listEvents': return listEvents(objectArgs(args))
    case 'latestEvents': return latestEvents(objectArgs(args))
    case 'recentEvents': return recentEvents(objectArgs(args))
    case 'failureGroups': return failureGroups(objectArgs(args))
    case 'failureRecovered': { const input = objectArgs(args); return { recovered: recoveredSince(String(input.runId ?? ''), finiteTime(input.since, 0)) } }
    case 'close': closeExecutionWorkerRuntime(); return null
    default: throw executionError(`Unknown execution worker operation: ${operation}`, 'unknown-operation')
  }
}

function ensureSchema(db: DatabaseSync): void {
  const current = numberValue(db.prepare('PRAGMA user_version').get(), 'user_version')
  if (current !== 0 && current !== SCHEMA_VERSION) {
    throw executionError(`Unsupported execution schema version ${current}`, 'version-mismatch')
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS execution_meta (
      id TEXT PRIMARY KEY,
      revision TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      note_id TEXT,
      schedule_id TEXT,
      session_id TEXT,
      parent_execution_id TEXT,
      external_id TEXT,
      connection_id TEXT,
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      metadata_json TEXT NOT NULL,
      summary TEXT,
      error TEXT,
      input_bytes INTEGER NOT NULL DEFAULT 0,
      result_bytes INTEGER NOT NULL DEFAULT 0,
      payload_dropped INTEGER NOT NULL DEFAULT 0
      ,payload_reserved_bytes INTEGER NOT NULL DEFAULT 0
      ,request_hash TEXT NOT NULL DEFAULT ''
    ) STRICT;
    CREATE TABLE IF NOT EXISTS execution_payload (
      execution_id TEXT PRIMARY KEY REFERENCES execution_meta(id) ON DELETE CASCADE,
      input_json TEXT,
      result_json TEXT,
      input_bytes INTEGER NOT NULL DEFAULT 0,
      result_bytes INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS execution_receipt (
      request_id TEXT PRIMARY KEY,
      execution_id TEXT,
      status TEXT NOT NULL,
      session_id TEXT,
      note_id TEXT,
      response_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      request_hash TEXT NOT NULL DEFAULT ''
    ) STRICT;
    CREATE INDEX IF NOT EXISTS execution_meta_note_started
      ON execution_meta(note_id, started_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS execution_meta_status_started
      ON execution_meta(status, started_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS execution_meta_connection_started
      ON execution_meta(connection_id, started_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS execution_meta_external_started
      ON execution_meta(external_id, started_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS execution_meta_session_started
      ON execution_meta(session_id, started_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS execution_meta_started
      ON execution_meta(started_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS execution_receipt_execution
      ON execution_receipt(execution_id);
    CREATE INDEX IF NOT EXISTS execution_receipt_unresolved
      ON execution_receipt(status) WHERE status NOT IN ('completed', 'failed', 'cancelled');
    ${RUN_EVENTS_TABLE_DDL}
  `)
  // Capacity triggers install atomically with the initial totals and
  // participate in each writer transaction, including rollback and cascades.
  db.exec(`BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS execution_capacity (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      actual_bytes INTEGER NOT NULL,
      reserved_bytes INTEGER NOT NULL
    ) STRICT;
    INSERT OR IGNORE INTO execution_capacity (id, actual_bytes, reserved_bytes)
      SELECT 1, (SELECT COALESCE(sum(input_bytes + result_bytes), 0) FROM execution_payload),
                (SELECT COALESCE(sum(payload_reserved_bytes), 0) FROM execution_meta)
      WHERE NOT EXISTS (SELECT 1 FROM execution_capacity WHERE id = 1);
    CREATE TRIGGER IF NOT EXISTS execution_payload_capacity_insert AFTER INSERT ON execution_payload
      BEGIN UPDATE execution_capacity SET actual_bytes = actual_bytes + (NEW.input_bytes + NEW.result_bytes) WHERE id = 1; END;
    CREATE TRIGGER IF NOT EXISTS execution_payload_capacity_delete AFTER DELETE ON execution_payload
      BEGIN UPDATE execution_capacity SET actual_bytes = actual_bytes + -(OLD.input_bytes + OLD.result_bytes) WHERE id = 1; END;
    CREATE TRIGGER IF NOT EXISTS execution_payload_capacity_update AFTER UPDATE OF input_bytes, result_bytes ON execution_payload
      BEGIN UPDATE execution_capacity SET actual_bytes = actual_bytes + (NEW.input_bytes + NEW.result_bytes) - (OLD.input_bytes + OLD.result_bytes) WHERE id = 1; END;
    CREATE TRIGGER IF NOT EXISTS execution_meta_capacity_insert AFTER INSERT ON execution_meta
      BEGIN UPDATE execution_capacity SET reserved_bytes = reserved_bytes + (NEW.payload_reserved_bytes) WHERE id = 1; END;
    CREATE TRIGGER IF NOT EXISTS execution_meta_capacity_delete AFTER DELETE ON execution_meta
      BEGIN UPDATE execution_capacity SET reserved_bytes = reserved_bytes + -(OLD.payload_reserved_bytes) WHERE id = 1; END;
    CREATE TRIGGER IF NOT EXISTS execution_meta_capacity_update AFTER UPDATE OF payload_reserved_bytes ON execution_meta
      BEGIN UPDATE execution_capacity SET reserved_bytes = reserved_bytes + (NEW.payload_reserved_bytes) - (OLD.payload_reserved_bytes) WHERE id = 1; END;
    ${RUN_EVENTS_CAPACITY_DDL}
    COMMIT;`)
  if (current !== SCHEMA_VERSION) db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
}

function getMeta(args: Record<string, unknown>): unknown {
  const row = selectMeta(requiredText(args.id, 'id'))
  if (!row) return undefined
  const snapshot = snapshotMeta(row)
  if (args.includePayload !== true) return snapshot
  const maxBytes = positiveOr(args.maxBytes, Math.max(budgets.maxInputBytes, budgets.maxResultBytes))
  return snapshotFull(row, maxBytes)
}

function queryMeta(args: Record<string, unknown>): unknown {
  const limit = Math.min(positiveOr(args.limit, DEFAULT_MAX_QUERY_LIMIT), budgets.maxQueryLimit)
  const where: string[] = []
  const values: SqlValue[] = []
  const noteIds = Array.isArray(args.noteIds) ? [...new Set(args.noteIds.map(id => requiredText(id, 'noteId')))] : undefined
  if (noteIds && noteIds.length > budgets.maxQueryLimit) throw executionError('Too many note ids', 'execution-budget')
  if (noteIds && args.latestPerNote !== true) { where.push('note_id IN (SELECT value FROM json_each(?))'); values.push(JSON.stringify(noteIds)) }
  const noteId = optionalText(args.noteId)
  const connectionId = optionalText(args.connectionId)
  const sessionId = optionalText(args.sessionId)
  const externalId = optionalText(args.externalId)
  const kind = optionalText(args.kind)
  const status = optionalText(args.status)
  const statuses = Array.isArray(args.statuses)
    ? args.statuses.filter((value): value is string => typeof value === 'string').slice(0, 16)
    : []
  if (noteId !== undefined) { where.push('note_id = ?'); values.push(noteId) }
  if (connectionId !== undefined) { where.push('connection_id = ?'); values.push(connectionId) }
  if (sessionId !== undefined) { where.push('session_id = ?'); values.push(sessionId) }
  if (externalId !== undefined) { where.push('external_id = ?'); values.push(externalId) }
  if (kind !== undefined) { where.push('kind = ?'); values.push(kind) }
  if (status !== undefined) { where.push('status = ?'); values.push(status) }
  if (statuses.length > 0) { where.push(`status IN (${statuses.map(() => '?').join(',')})`); values.push(...statuses) }
  if (args.activeOnly === true) where.push(`status IN (${ACTIVE_STATUSES.map(() => '?').join(',')})`), values.push(...ACTIVE_STATUSES)
  if (args.latestPerNote === true) {
    if (noteIds) {
      const selected = `SELECT latest.id FROM execution_meta latest WHERE latest.note_id = requested.value${where.length ? ` AND ${where.join(' AND ')}` : ''} ORDER BY latest.started_at DESC, latest.id DESC LIMIT 1`;
      const filters = [...values];
      where.splice(0, where.length, `id IN (SELECT (${selected}) FROM json_each(?) requested)`);
      values.splice(0, values.length, ...filters, JSON.stringify(noteIds));
    } else {
      const filters = [...values];
      where.push(`id IN (SELECT id FROM (SELECT id, note_id, row_number() OVER (PARTITION BY note_id ORDER BY started_at DESC, id DESC) AS rank FROM execution_meta${where.length ? ` WHERE ${where.join(' AND ')}` : ''}) WHERE rank = 1 OR note_id IS NULL)`);
      values.push(...filters);
    }
  }
  const cursor = parseCursor(args.cursor)
  if (cursor) {
    where.push('(started_at < ? OR (started_at = ? AND id < ?))')
    values.push(cursor.startedAt, cursor.startedAt, cursor.id)
  }
  const rows = rowsOf<MetaRow>(
    `SELECT * FROM execution_meta${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY started_at DESC, id DESC LIMIT ?`,
    ...values, limit + 1,
  )
  const hasNext = rows.length > limit
  const visible = hasNext ? rows.slice(0, limit) : rows
  return {
    rows: visible.map(snapshotMeta),
    ...(hasNext && visible.length ? { nextCursor: encodeCursor(visible[visible.length - 1]!) } : {}),
  }
}

function readDetail(args: Record<string, unknown>): unknown {
  const id = requiredText(args.id, 'id')
  const row = selectMeta(id)
  if (!row) throw executionError(`Execution ${id} was not found`, 'not-found')
  // Ask SQLite for the character count and then a BLOB slice.  The host never
  // receives the complete result: the slice is at most the requested byte
  // limit plus four bytes for one UTF-8 scalar at the edge.
  const payload = one<{ total_chars: number; has_result: number }>(
    'SELECT length(result_json) AS total_chars, result_json IS NOT NULL AS has_result FROM execution_payload WHERE execution_id = ?',
    id,
  )
  const total = payload?.has_result === 1 ? numberValue(payload, 'total_chars') : 0
  const resultBytes = row.result_bytes
  const expired = total === 0 && resultBytes > 0
  const offset = nonNegative(args.offset, 0)
  const limit = Math.min(positiveOr(args.limit, DEFAULT_MAX_DETAIL_BYTES), budgets.maxDetailBytes)
  if (expired || total === 0 || offset >= total) return { text: '', done: true, expired }
  // `offset` is a Unicode scalar cursor.  SQLite's TEXT functions use the
  // same unit, which lets us locate the byte boundary without fetching a
  // prefix into JavaScript.
  const start = offset
  const startBytes = numberValue(one<SqlRow>(
    'SELECT length(CAST(substr(result_json, 1, ?) AS BLOB)) AS bytes FROM execution_payload WHERE execution_id = ?',
    start,
    id,
  ), 'bytes')
  const raw = one<{ chunk: unknown }>(
    'SELECT substr(CAST(result_json AS BLOB), ?, ?) AS chunk FROM execution_payload WHERE execution_id = ?',
    startBytes + 1,
    limit + 4,
    id,
  )
  const bytes = sqliteBlobBytes(raw?.chunk)
  const decoded = decodeUtf8Prefix(bytes, limit)
  const text = decoded.text
  // A single Unicode scalar can be wider than an unusually small byte limit
  // (for example, a 4-byte emoji with limit=1).  Make the cursor progress
  // past that scalar while returning no malformed UTF-16 or over-budget text.
  if (text.length === 0 && start < total) {
    const next = start + firstUtf8ScalarCount(bytes)
    return { text: '', ...(next < total ? { nextOffset: next } : {}), done: next >= total, expired: false }
  }
  const next = start + unicodeScalarCount(text)
  return { text, ...(next < total ? { nextOffset: next } : {}), done: next >= total, expired: false }
}

function getReceipt(args: Record<string, unknown>): unknown {
  const requestId = requiredText(args.id ?? args.requestId, 'requestId')
  const row = one<SqlRow>('SELECT execution_id, status, session_id, note_id, response_json, request_hash FROM execution_receipt WHERE request_id = ?', requestId)
  if (!row) return undefined
  const response=parseMetadata(String(row.response_json ?? '{}'));
  return {
    requestId,
    executionId: String(row.execution_id ?? ''),
    status: String(row.status),
    ...(typeof row.session_id === 'string' ? { sessionId: row.session_id } : {}),
    ...(typeof response.componentId === 'string' ? {componentId:response.componentId} : {}),
    ...(typeof row.note_id === 'string' ? { noteId: row.note_id } : {}),
    requestHash: row.request_hash,
  }
}

function saveExecution(args: Record<string, unknown>): unknown {
  const existing = selectMeta(requiredText(args.id, 'id'))
  const parsed = parseWireExecution(args, existing?.revision)
  const priorReceipt = one<SqlRow>('SELECT request_hash, execution_id FROM execution_receipt WHERE request_id = ?', parsed.id)
  if (!existing && priorReceipt) {
    if (priorReceipt.request_hash !== parsed.requestHash) {
      throw executionError(`Execution id '${parsed.id}' is already used`, 'execution-id-reuse')
    }
    // A detached receipt is still the durable idempotency fence. Replaying it
    // after metadata GC must never dispatch the external side effect again.
    throw executionError(`Request id '${parsed.id}' already has a durable receipt; replay is denied`, 'execution-replay-denied')
  }
  if (existing) {
    // `expectedRevision: null` is the admission/idempotency form. It must not
    // be treated as a normal CAS failure: an exact retry is safe, while the
    // same id with another payload is a hard id-reuse error.
    if (args.expectedRevision === null) {
      if (sameExecutionInput(existing, parsed)) return mutationWire(existing)
      throw executionError(`Execution id '${parsed.id}' is already used`, 'execution-id-reuse')
    }
    assertRevision(existing, args.expectedRevision, parsed.id, false)
  }
  if (!existing && args.expectedRevision !== undefined && args.expectedRevision !== null) {
    throw executionError(`Execution ${parsed.id} was not found`, 'revision-conflict')
  }
  ensureActiveCapacity(existing, String(parsed.metadata.status ?? 'unknown'))
  const now = finiteTime(args.now, Date.now())
  const events: RunEvent[] = []
  const row = writeExecution(parsed, existing, now, { narration: parseNarration(args.narrationJson), events })
  return mutationWire(row, existing ? snapshotMeta(existing) : undefined, events)
}

function updateExecution(args: Record<string, unknown>): unknown {
  const id = requiredText(args.id, 'id')
  const current = selectMeta(id)
  if (!current) throw executionError(`Execution ${id} was not found`, 'not-found')
  assertRevision(current, args.expectedRevision, id, true)
  const currentMetadata = parseMetadata(current.metadata_json)
  const patch = parseMetadata(args.patchJson, 'patchJson')
  if (Array.isArray(args.clearMetadataKeys)) {
    for (const key of args.clearMetadataKeys) {
      if (typeof key === 'string') delete patch[key]
    }
  }
  if (Object.hasOwn(patch, 'componentId') || (Array.isArray(args.clearMetadataKeys) && args.clearMetadataKeys.includes('componentId'))) throw executionError('Component owner is immutable after admission', 'execution-id-reuse')
  if (Object.hasOwn(patch, 'retainReceipt') || (Array.isArray(args.clearMetadataKeys) && args.clearMetadataKeys.includes('retainReceipt'))) throw executionError('Receipt retention is immutable after admission', 'execution-id-reuse')
  const merged = { ...currentMetadata, ...patch }
  if (Array.isArray(args.clearMetadataKeys)) for (const key of args.clearMetadataKeys) if (typeof key === 'string') delete merged[key]
  const payload = one<PayloadRow>('SELECT * FROM execution_payload WHERE execution_id = ?', id)
  const input = args.clearInput === true
    ? { json: undefined, bytes: 0, dropped: false }
    : Object.prototype.hasOwnProperty.call(args, 'inputJson')
      ? payloadInput(args)
      : { json: payload?.input_json ?? undefined, bytes: payload?.input_bytes ?? current.input_bytes, dropped: false }
  const result = args.clearResult === true
    ? { json: undefined, bytes: 0, dropped: false }
    : Object.prototype.hasOwnProperty.call(args, 'resultJson')
      ? payloadResult(args)
      : { json: payload?.result_json ?? undefined, bytes: payload?.result_bytes ?? current.result_bytes, dropped: false }
  const parsed: ParsedExecution = {
    id,
    metadata: merged,
    inputJson: input.json,
    resultJson: result.json,
    inputBytes: input.bytes,
    resultBytes: result.bytes,
    payloadDropped: current.payload_dropped !== 0 || input.dropped || result.dropped,
    requestHash: current.request_hash,
    revision: nextRevision(finiteTime(args.now, Date.now()), current.revision),
    createdAt: current.created_at,
    updatedAt: finiteTime(args.now, Date.now()),
  }
  ensureActiveCapacity(current, String(merged.status ?? current.status))
  const events: RunEvent[] = []
  const row = writeExecution(parsed, current, parsed.updatedAt, { previousPayload: payload, narration: parseNarration(args.narrationJson), events })
  return mutationWire(row, snapshotMeta(current), events)
}

function deleteExecution(args: Record<string, unknown>): unknown {
  const id = requiredText(args.id, 'id')
  const current = selectMeta(id)
  if (!current) return { deleted: false }
  assertRevision(current, args.expectedRevision, id, true)
  withTransaction(() => {
    run('DELETE FROM execution_meta WHERE id = ?', id)
  })
  return { deleted: true, previous: snapshotMeta(current) }
}

function pruneExecutions(args: Record<string, unknown>): number {
  const maxExecutions = positiveOr(args.maxExecutions, budgets.maxMetadataRows)
  const perNote = nonNegative(args.perNote, 20)
  const batchSize = Math.min(positiveOr(args.batchSize, budgets.gcBatchSize), 1_000)
  const protectedIds = new Set(
    Array.isArray(args.protectedIds)
      ? args.protectedIds.filter((id): id is string => typeof id === 'string').slice(0, 100_000)
      : [],
  )
  const now = finiteTime(args.now, Date.now())
  let removed = 0
  // Payload GC is separate from metadata deletion. It preserves the compact
  // row used for status/recovery while reclaiming old result text first.
  removed += expirePayloads(now, batchSize)
  removed += trimPayloadBudget(Number.MAX_SAFE_INTEGER)
  // Keep selection narrow. The old implementation selected `*` (including
  // metadata_json) once per pass, which made pruning itself a memory spike.
  // One ID/relationship scan is enough to derive the retention set; deletion
  // is then performed in small transactions.
  const pendingResumeCutoff = now - 7 * 86_400_000
  const rows = rowsOf<{
    id: string
    kind: string
    status: string
    note_id: string | null
    parent_execution_id: string | null
    started_at: number
    pending_host_resume: number
  }>(`SELECT id, kind, status, note_id, parent_execution_id, started_at,
      (json_type(metadata_json,'$.hostInterrupted') = 'true' AND json_type(metadata_json,'$.shutdownResumeUsed') IS NOT 'true') AS pending_host_resume
    FROM execution_meta ORDER BY started_at DESC, id DESC`)
  const byId = new Map(rows.map(row => [row.id, row]))
  const retained = new Set<string>()
  const noteCounts = new Map<string, number>()
  for (const row of rows) {
    if (activeStatus(row.status)) continue
    if (row.note_id !== null && (noteCounts.get(row.note_id) ?? 0) < perNote) {
      noteCounts.set(row.note_id, (noteCounts.get(row.note_id) ?? 0) + 1)
      retained.add(row.id)
    }
  }
  for (const row of rows) {
    if (retained.size >= maxExecutions) break
    if (activeStatus(row.status)) continue
    retained.add(row.id)
  }
  const keep = new Set<string>(retained)
  for (const id of protectedIds) if (byId.has(id)) keep.add(id)
  for (const row of rows) {
    if (activeStatus(row.status)
      || (row.kind === 'agent' && row.pending_host_resume === 1 && row.started_at >= pendingResumeCutoff)) {
      keep.add(row.id)
    }
  }
  // A retained child keeps its execution parent. Start the closure only from
  // the base retention set; an old child outside that set is not a permanent
  // graph root and therefore cannot pin the entire history.
  const pending = [...keep]
  for (const id of pending) {
    const parent = byId.get(id)?.parent_execution_id
    if (parent !== null && parent !== undefined && byId.has(parent) && !keep.has(parent)) {
      keep.add(parent)
      pending.push(parent)
    }
  }
  const candidates = rows
    .filter(row => !activeStatus(row.status) && !keep.has(row.id))
    .map(row => row.id)
  for (let start = 0; start < candidates.length; start += batchSize) {
    const batch = candidates.slice(start, start + batchSize)
    withTransaction(() => {
      for (const id of batch) run('DELETE FROM execution_meta WHERE id = ?', id)
    })
    removed += batch.length
  }
  if (removed > 0) reclaimFreePages()
  return removed
}

function executionStats(): unknown {
  const meta = one<SqlRow>('SELECT count(*) AS rows FROM execution_meta')
  const active = one<SqlRow>(`SELECT count(*) AS rows FROM execution_meta WHERE status IN (${ACTIVE_STATUSES.map(() => '?').join(',')})`, ...ACTIVE_STATUSES)
  const receipts = one<SqlRow>('SELECT count(*) AS rows FROM execution_receipt')
  const payload = one<SqlRow>('SELECT count(*) AS rows, COALESCE(sum(input_bytes + result_bytes), 0) AS bytes FROM execution_payload WHERE input_json IS NOT NULL OR result_json IS NOT NULL')
  const reserved = one<SqlRow>('SELECT COALESCE(sum(payload_reserved_bytes), 0) AS bytes FROM execution_meta')
  return {
    metadataRows: numberValue(meta, 'rows'),
    activeRows: numberValue(active, 'rows'),
    receiptRows: numberValue(receipts, 'rows'),
    payloadRows: numberValue(payload, 'rows'),
    payloadBytes: numberValue(payload, 'bytes'),
    reservedPayloadBytes: numberValue(reserved, 'bytes'),
    payloadBudgetBytes: budgets.maxPayloadBytes,
    schemaVersion: numberValue(database?.prepare('PRAGMA user_version').get(), 'user_version'),
  }
}

function parseWireExecution(args: Record<string, unknown>, previousRevision?: string): ParsedExecution {
  const id = requiredText(args.id, 'id')
  const metadata = parseMetadata(args.metadataJson)
  if (metadata.id !== undefined && String(metadata.id) !== id) throw executionError(`Execution metadata id does not match ${id}`, 'invalid-execution')
  const input = Object.prototype.hasOwnProperty.call(args, 'inputJson') ? payloadInput(args) : { json: undefined, bytes: 0, dropped: false }
  const result = Object.prototype.hasOwnProperty.call(args, 'resultJson') ? payloadResult(args) : { json: undefined, bytes: 0, dropped: Boolean(args.resultTooLarge) }
  return {
    id,
    metadata,
    inputJson: input.json,
    resultJson: result.json,
    inputBytes: input.bytes,
    resultBytes: result.bytes,
    payloadDropped: input.dropped || result.dropped,
    requestHash: typeof args.requestHash === 'string' && args.requestHash.length > 0
      ? args.requestHash
      : requestHashForMetadata(metadata, input.json),
    revision: nextRevision(finiteTime(args.now, Date.now()), previousRevision),
    createdAt: finiteTime(metadata.createdAt, finiteTime(args.now, Date.now())),
    updatedAt: finiteTime(metadata.updatedAt, finiteTime(args.now, Date.now())),
  }
}

function writeExecution(parsed: ParsedExecution, existing: MetaRow | undefined, now: number, options?: { previousPayload?: PayloadRow; inTransaction?: boolean; narration?: RunNarration; events?: RunEvent[] }): MetaRow {
  const stamped: Record<string, unknown> = { ...parsed.metadata }
  if ((!existing || existing.status !== stamped.status) && isFailureStatus(String(stamped.status ?? ''))) {
    const stamp = failureStamp(stamped as Record<string, unknown>)
    if (stamp) { stamped.fingerprint = stamp.fingerprint; stamped.repairable = stamp.repairable }
  }
  const metadata = boundedMetadata({ ...stamped, id: parsed.id }, budgets.maxMetadataBytes)
  if (existing && (parseMetadata(existing.metadata_json).retainReceipt === false) !== (metadata.retainReceipt === false)) throw executionError('Receipt retention is immutable after admission', 'execution-id-reuse')
  const kind = validKind(metadata.kind)
  const status = validStatus(metadata.status)
  const noteId = optionalText(metadata.noteId)
  const scheduleId = optionalText(metadata.scheduleId)
  const sessionId = optionalText(metadata.sessionId)
  const parentExecutionId = optionalText(metadata.parentExecutionId)
  const externalId = optionalText(metadata.externalId)
  const connectionId = optionalText(metadata.connectionId)
  const startedAt = finiteTime(metadata.startedAt, existing?.started_at ?? now)
  const finishedAt = metadata.finishedAt === undefined ? null : Math.floor(finiteTime(metadata.finishedAt, now))
  const createdAt = finiteTime(parsed.createdAt, existing?.created_at ?? now)
  const updatedAt = finiteTime(parsed.updatedAt, now)
  const summary = typeof metadata.summary === 'string'
    ? truncateText(metadata.summary, 4_096)
    : parsed.resultJson === undefined ? existing?.summary ?? null : truncateText(parsed.resultJson, 4_096)
  const error = typeof metadata.error === 'string' ? truncateText(metadata.error, 4_096) : null
  const requestedInputJson = parsed.inputJson
  const requestedResultJson = parsed.resultJson
  const inputBytes = Math.max(0, parsed.inputBytes)
  const resultBytes = Math.max(0, parsed.resultBytes)
  const currentPayload = options?.previousPayload ?? (existing ? one<PayloadRow>('SELECT * FROM execution_payload WHERE execution_id = ?', existing.id) : undefined)
  const reservedBytes = activeStatus(status) ? budgets.maxInputBytes + budgets.maxResultBytes : 0
  if (inputBytes > budgets.maxInputBytes) throw executionError('input exceeds its configured byte limit', 'execution-budget')
  if (resultBytes > budgets.maxResultBytes) throw executionError('result exceeds its configured byte limit', 'execution-budget')
  // Active executions reserve the largest input plus completion result they
  // may need. A later terminal update converts this reservation to its actual
  // bytes, so a successful completion can never be blocked by newer writes.
  // Terminal history is allowed to lose payload text when the fixed budget is
  // exhausted; its metadata, receipt, and logical byte counts remain.
  let storedInputJson = requestedInputJson
  let storedResultJson = requestedResultJson
  let storedInputBytes = requestedInputJson === undefined ? 0 : inputBytes
  let storedResultBytes = requestedResultJson === undefined ? 0 : resultBytes
  const canStore = () => {
    const usage = payloadUsage()
    const currentActual = (currentPayload?.input_bytes ?? 0) + (currentPayload?.result_bytes ?? 0)
    const currentReserved = existing?.payload_reserved_bytes ?? 0
    return usage - currentActual - currentReserved + reservedBytes + storedInputBytes + storedResultBytes <= budgets.maxPayloadBytes
  }
  if (!canStore()) {
    // A hard total budget cannot rely on eventually running another write.
    // Walk one narrow payload row at a time until old terminal payload is
    // actually below the limit.
    trimPayloadBudget(Number.MAX_SAFE_INTEGER)
  }
  if (!canStore()) {
    if (activeStatus(status)) throw executionError('payload budget reserved for active execution is full', 'execution-capacity')
    storedInputJson = undefined
    storedResultJson = undefined
    storedInputBytes = 0
    storedResultBytes = 0
  }
  const payloadDropped = parsed.payloadDropped || storedInputBytes !== inputBytes || storedResultBytes !== resultBytes
  const revision = parsed.revision || nextRevision(now, existing?.revision)
  const payloadUpdatedAt = now
  const write = () => {
    if (existing) {
      run(`UPDATE execution_meta SET revision = ?, kind = ?, status = ?, note_id = ?, schedule_id = ?, session_id = ?, parent_execution_id = ?, external_id = ?, connection_id = ?, started_at = ?, finished_at = ?, created_at = ?, updated_at = ?, metadata_json = ?, summary = ?, error = ?, input_bytes = ?, result_bytes = ?, payload_dropped = ?, payload_reserved_bytes = ?, request_hash = ? WHERE id = ?`,
        revision, kind, status, noteId ?? null, scheduleId ?? null, sessionId ?? null, parentExecutionId ?? null, externalId ?? null, connectionId ?? null, startedAt, finishedAt, createdAt, updatedAt, JSON.stringify(metadata), summary, error, inputBytes, resultBytes, payloadDropped ? 1 : 0, reservedBytes, parsed.requestHash, parsed.id)
    } else {
      run(`INSERT INTO execution_meta (id, revision, kind, status, note_id, schedule_id, session_id, parent_execution_id, external_id, connection_id, started_at, finished_at, created_at, updated_at, metadata_json, summary, error, input_bytes, result_bytes, payload_dropped, payload_reserved_bytes, request_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        parsed.id, revision, kind, status, noteId ?? null, scheduleId ?? null, sessionId ?? null, parentExecutionId ?? null, externalId ?? null, connectionId ?? null, startedAt, finishedAt, createdAt, updatedAt, JSON.stringify(metadata), summary, error, inputBytes, resultBytes, payloadDropped ? 1 : 0, reservedBytes, parsed.requestHash)
    }
    if (storedInputJson !== undefined || storedResultJson !== undefined) {
      run(`INSERT INTO execution_payload (execution_id, input_json, result_json, input_bytes, result_bytes, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(execution_id) DO UPDATE SET input_json = excluded.input_json, result_json = excluded.result_json, input_bytes = excluded.input_bytes, result_bytes = excluded.result_bytes, updated_at = excluded.updated_at`,
        parsed.id, storedInputJson ?? null, storedResultJson ?? null, storedInputBytes, storedResultBytes, payloadUpdatedAt)
    } else {
      run('DELETE FROM execution_payload WHERE execution_id = ?', parsed.id)
    }
    if (metadata.retainReceipt !== false) writeReceipts(parsed.id, status, sessionId ?? null, noteId ?? null, createdAt, updatedAt, metadata, parsed.requestHash)
    const drafts = transitionEvents(existing?.status, { ...metadata, status, error: error ?? undefined, summary: summary ?? undefined }, options?.narration, now)
    if (drafts.length) options?.events?.push(...insertEvents(parsed.id, drafts, now))
  }
  if (options?.inTransaction) write()
  else withTransaction(write)
  const row = selectMeta(parsed.id)
  if (!row) throw executionError(`Execution ${parsed.id} disappeared after write`, 'storage-corrupt')
  expirePayloads(now, budgets.gcBatchSize)
  trimPayloadBudget(budgets.gcBatchSize)
  return row
}

function writeReceipts(id: string, status: string, sessionId: string | null, noteId: string | null, createdAt: number, updatedAt: number, metadata: Record<string, unknown>, requestHash: string): void {
  const requestIds = new Set<string>([id])
  // A prerequisite points to another execution; its requestId is provenance,
  // never an admission alias owned by this continuation. Other aliases remain.
  const {prerequisiteParent: _prerequisiteParent, ...receiptIdentity} = metadata
  collectRequestIds(receiptIdentity, requestIds, 32)
  const placeholders = [...requestIds].map(() => '?').join(',')
  const existingRows = rowsOf<SqlRow>(`SELECT request_id, execution_id, request_hash, status FROM execution_receipt WHERE request_id IN (${placeholders})`, ...requestIds)
  for (const row of existingRows) {
    if ((row.request_hash !== requestHash) || (row.execution_id !== null && row.execution_id !== id)) {
      throw executionError(`Request id '${String(row.request_id)}' is already used`, 'execution-id-reuse')
    }
  }
  // Existing receipts must remain writable during recovery, even above a lowered budget.
  if (!settledReceiptStatus(status)) {
    const existing = existingRows.filter(row => !settledReceiptStatus(String(row.status))).length
    const added = requestIds.size - existing
    if (added > 0) {
      const unresolved = numberValue(one<SqlRow>("SELECT count(*) AS rows FROM execution_receipt WHERE status NOT IN ('completed', 'failed', 'cancelled')"), 'rows')
      if (unresolved + added > budgets.maxReceipts) {
        throw executionError('Unresolved idempotency receipt limit reached; refusing a new execution', 'execution-receipt-capacity')
      }
    }
  }
  const response = JSON.stringify({ executionId: id, status, ...(typeof metadata.componentId === 'string' ? {componentId:metadata.componentId} : {}), ...(sessionId === null ? {} : { sessionId }), ...(noteId === null ? {} : { noteId }) })
  for (const requestId of requestIds) {
    run(`INSERT INTO execution_receipt (request_id, execution_id, status, session_id, note_id, response_json, created_at, updated_at, request_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(request_id) DO UPDATE SET status = excluded.status, session_id = excluded.session_id, note_id = excluded.note_id, response_json = excluded.response_json, updated_at = excluded.updated_at, request_hash = excluded.request_hash`,
      requestId, id, status, sessionId, noteId, response, createdAt, updatedAt, requestHash)
  }
}

function collectRequestIds(value: unknown, output: Set<string>, remaining: number, seen = new WeakSet<object>()): void {
  if (remaining <= 0 || value === null || typeof value !== 'object' || seen.has(value)) return
  seen.add(value)
  if (Array.isArray(value)) {
    for (const child of value) { if (output.size >= remaining) break; collectRequestIds(child, output, remaining, seen) }
    return
  }
  for (const [key, child] of Object.entries(value)) {
    if (output.size >= remaining) break
    if ((key === 'requestId' || key === 'deliveryId' || key === 'idempotencyKey') && typeof child === 'string' && child.length > 0 && child.length <= 512) output.add(child)
    collectRequestIds(child, output, remaining, seen)
  }
}

function mutationWire(row: MetaRow, previous?: unknown, events?: readonly RunEvent[]): unknown {
  return {
    ...(events && events.length ? { events } : {}),
    // A mutation acknowledgement is used for invalidation and revision
    // chaining. Returning the payload here would immediately reintroduce a
    // large structured clone on every completed execution.
    snapshot: snapshotMeta(row),
    ...(previous === undefined ? {} : { previous }),
    current: snapshotMeta(row),
  }
}

function snapshotMeta(row: MetaRow): unknown {
  const metadata = parseMetadata(row.metadata_json)
  const value: Record<string, unknown> = { ...metadata }
  value.id = row.id
  value.kind = row.kind
  value.status = row.status
  if (row.note_id === null) delete value.noteId; else value.noteId = row.note_id
  if (row.schedule_id === null) delete value.scheduleId; else value.scheduleId = row.schedule_id
  if (row.session_id === null) delete value.sessionId; else value.sessionId = row.session_id
  if (row.parent_execution_id === null) delete value.parentExecutionId; else value.parentExecutionId = row.parent_execution_id
  if (row.external_id === null) delete value.externalId; else value.externalId = row.external_id
  if (row.connection_id === null) delete value.connectionId; else value.connectionId = row.connection_id
  value.startedAt = row.started_at
  if (row.finished_at === null) delete value.finishedAt; else value.finishedAt = finiteTime(metadata.finishedAt, row.finished_at)
  if (row.error === null) delete value.error; else value.error = row.error
  if (row.summary === null) delete value.summary; else value.summary = row.summary
  if (row.input_bytes > 0) value.inputBytes = row.input_bytes
  if (row.result_bytes > 0) value.resultBytes = row.result_bytes
  if (row.payload_dropped !== 0) value.payloadDropped = true
  // Metadata/list reads must never materialize payload text. Fetch only a
  // one-byte existence flag; explicit detail reads fetch the bounded result.
  const payload = one<{ has_result: number }>('SELECT result_json IS NOT NULL AS has_result FROM execution_payload WHERE execution_id = ?', row.id)
  if (row.result_bytes > 0 && (!payload || payload.has_result === 0)) value.detailExpired = true
  return snapshot(row, value)
}

function snapshotFull(row: MetaRow, maxBytes: number): unknown {
  const metaSnapshot = snapshotMeta(row) as { value: Record<string, unknown>; [key: string]: unknown }
  const value = { ...metaSnapshot.value }
  const payload = one<PayloadRow>('SELECT * FROM execution_payload WHERE execution_id = ?', row.id)
  if (payload?.input_json !== null && payload?.input_json !== undefined && payload.input_bytes <= maxBytes) {
    try { value.input = JSON.parse(payload.input_json) } catch { value.payloadDropped = true }
  } else if (row.input_bytes > 0) value.payloadDropped = true
  if (payload?.result_json !== null && payload?.result_json !== undefined && payload.result_bytes <= maxBytes) {
    try { value.result = JSON.parse(payload.result_json) } catch { value.payloadDropped = true }
  } else if (row.result_bytes > 0) value.payloadDropped = true
  return { ...metaSnapshot, value }
}

function snapshot(row: MetaRow, value: unknown): unknown {
  const metadata = parseMetadata(row.metadata_json)
  return {
    table: 'executions',
    key: row.id,
    value,
    ...(metadata.origin === undefined ? {} : { origin: metadata.origin }),
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function selectMeta(id: string): MetaRow | undefined {
  return one<MetaRow>('SELECT * FROM execution_meta WHERE id = ?', id)
}

function sameExecutionInput(current: MetaRow, parsed: ParsedExecution): boolean {
  const existing = one<PayloadRow>('SELECT * FROM execution_payload WHERE execution_id = ?', parsed.id)
  if (current.request_hash && parsed.requestHash && current.request_hash === parsed.requestHash) return true
  // Rows created before request_hash was added can only be compared while
  // their bounded payload still exists. New rows always take the hash path.
  return !current.request_hash && current.metadata_json === JSON.stringify(boundedMetadata({ ...parsed.metadata, id: parsed.id }, budgets.maxMetadataBytes)) &&
    (existing?.input_json ?? undefined) === parsed.inputJson && (existing?.result_json ?? undefined) === parsed.resultJson
}

function assertRevision(current: MetaRow, expected: unknown, id: string, required: boolean): void {
  if (expected === undefined) return
  if (expected !== null && String(expected) === current.revision) return
  if (expected === undefined && !required) return
  throw executionError(`Execution revision conflict for ${id}`, 'execution-revision-conflict')
}

function ensureActiveCapacity(existing: MetaRow | undefined, status: string): void {
  if (existing && ACTIVE_STATUSES.includes(existing.status as typeof ACTIVE_STATUSES[number])) return
  if (!ACTIVE_STATUSES.includes(status as typeof ACTIVE_STATUSES[number])) return
  const count = numberValue(one<SqlRow>(`SELECT count(*) AS rows FROM execution_meta WHERE status IN (${ACTIVE_STATUSES.map(() => '?').join(',')})`, ...ACTIVE_STATUSES), 'rows')
  if (count >= budgets.maxActiveRows) throw executionError('active execution limit reached', 'execution-capacity')
}

function expirePayloads(now: number, batchSize: number): number {
  const cutoff = now - budgets.payloadTtlMs
  const rows = rowsOf<SqlRow>(
    `SELECT p.execution_id FROM execution_payload p JOIN execution_meta m ON m.id = p.execution_id
     WHERE m.status NOT IN (${ACTIVE_STATUSES.map(() => '?').join(',')}) AND p.updated_at < ? LIMIT ?`,
    ...ACTIVE_STATUSES, cutoff, batchSize,
  )
  if (rows.length === 0) return 0
  withTransaction(() => { for (const row of rows) run('DELETE FROM execution_payload WHERE execution_id = ?', String(row.execution_id)) })
  return rows.length
}

function trimPayloadBudget(batchSize: number): number {
  let removed = 0
  let total = payloadUsage()
  while (total > budgets.maxPayloadBytes && removed < batchSize) {
    const row = one<Pick<PayloadRow, 'execution_id' | 'input_bytes' | 'result_bytes'>>(
      `SELECT p.execution_id, p.input_bytes, p.result_bytes FROM execution_payload p JOIN execution_meta m ON m.id = p.execution_id
       WHERE m.status NOT IN (${ACTIVE_STATUSES.map(() => '?').join(',')}) ORDER BY p.updated_at ASC, p.execution_id ASC LIMIT 1`,
      ...ACTIVE_STATUSES,
    )
    if (!row) break
    run('DELETE FROM execution_payload WHERE execution_id = ?', row.execution_id)
    total -= row.input_bytes + row.result_bytes
    removed += 1
  }
  return removed
}

function unicodeScalarCount(value: string): number {
  return [...value].length
}

function sqliteBlobBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value
  if (typeof value === 'string') return new TextEncoder().encode(value)
  return new Uint8Array()
}

function decodeUtf8Prefix(value: Uint8Array, maxBytes: number): { text: string; bytes: number } {
  let end = Math.min(value.byteLength, maxBytes)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  while (end > 0) {
    try {
      return { text: decoder.decode(value.subarray(0, end)), bytes: end }
    } catch {
      end -= 1
    }
  }
  return { text: '', bytes: 0 }
}

function firstUtf8ScalarCount(value: Uint8Array): number {
  if (value.byteLength === 0) return 1
  const first = value[0]!
  const width = first <= 0x7f ? 1 : first >= 0xc2 && first <= 0xdf ? 2 : first >= 0xe0 && first <= 0xef ? 3 : first >= 0xf0 && first <= 0xf4 ? 4 : 1
  if (value.byteLength < width) return 1
  try {
    const scalar = new TextDecoder('utf-8', { fatal: true }).decode(value.subarray(0, width))
    return scalar.length > 0 ? [...scalar].length : 1
  } catch {
    return 1
  }
}

function payloadUsage(): number {
  return numberValue(one<SqlRow>('SELECT actual_bytes + reserved_bytes AS bytes FROM execution_capacity WHERE id = 1'), 'bytes')
}

function parseCursor(value: unknown): { startedAt: number; id: string } | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined
  try {
    const object = JSON.parse(value) as { startedAt?: unknown; id?: unknown }
    if (typeof object.startedAt === 'number' && Number.isFinite(object.startedAt) && typeof object.id === 'string') return { startedAt: object.startedAt, id: object.id }
  } catch { /* invalid cursor behaves as absent; caller already bounds page size */ }
  return undefined
}

function encodeCursor(row: MetaRow): string {
  return JSON.stringify({ startedAt: row.started_at, id: row.id })
}

function parseMetadata(value: unknown, field = 'metadataJson'): Record<string, unknown> {
  if (typeof value !== 'string' || value.length === 0) throw executionError(`${field} is required`, 'invalid-arguments')
  if (utf8Bytes(value) > budgets.maxMetadataBytes) throw executionError('Execution metadata exceeds its configured byte limit', 'execution-budget')
  const parsed = JSON.parse(value) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw executionError('Execution metadata must be an object', 'invalid-execution')
  return parsed as Record<string, unknown>
}

function payloadInput(args: Record<string, unknown>): { json?: string; bytes: number; dropped: boolean } {
  return payloadArg(args.inputJson, args.inputBytes, budgets.maxInputBytes)
}

function payloadResult(args: Record<string, unknown>): { json?: string; bytes: number; dropped: boolean } {
  return payloadArg(args.resultJson, args.resultBytes, budgets.maxResultBytes, args.resultTooLarge === true)
}

function payloadArg(value: unknown, bytesValue: unknown, limit: number, forcedDropped = false): { json?: string; bytes: number; dropped: boolean } {
  const bytes = nonNegative(bytesValue, typeof value === 'string' ? utf8Bytes(value) : 0)
  if (typeof value !== 'string' || value.length === 0) return { bytes, dropped: forcedDropped || bytes > 0 }
  if (utf8Bytes(value) > limit || bytes > limit) return { bytes, dropped: true }
  return { json: value, bytes, dropped: forcedDropped }
}

function validKind(value: unknown): string {
  return typeof value === 'string' && EXECUTION_KINDS.has(value) ? value : 'other'
}

function validStatus(value: unknown): string {
  return typeof value === 'string' && EXECUTION_STATUSES.has(value) ? value : 'unknown'
}

function activeStatus(value: string): boolean {
  return ACTIVE_STATUSES.includes(value as typeof ACTIVE_STATUSES[number])
}

function normalizeBudgets(options: Readonly<Record<string, unknown>>): RuntimeBudgets {
  const value = {
    maxInputBytes: positiveOr(options.maxInputBytes, DEFAULT_MAX_INPUT_BYTES),
    maxResultBytes: positiveOr(options.maxResultBytes, DEFAULT_MAX_RESULT_BYTES),
    maxMetadataBytes: positiveOr(options.maxMetadataBytes, DEFAULT_MAX_METADATA_BYTES),
    maxPayloadBytes: positiveOr(options.maxPayloadBytes, DEFAULT_MAX_PAYLOAD_BYTES),
    payloadTtlMs: positiveOr(options.payloadTtlMs, DEFAULT_PAYLOAD_TTL_MS),
    maxMetadataRows: positiveOr(options.maxMetadataRows, DEFAULT_MAX_METADATA_ROWS),
    maxActiveRows: positiveOr(options.maxActiveRows, DEFAULT_MAX_ACTIVE_ROWS),
    maxReceipts: positiveOr(options.maxReceipts, DEFAULT_MAX_RECEIPTS),
    maxQueryLimit: positiveOr(options.maxQueryLimit, DEFAULT_MAX_QUERY_LIMIT),
    maxDetailBytes: positiveOr(options.maxDetailBytes, DEFAULT_MAX_DETAIL_BYTES),
    gcBatchSize: positiveOr(options.gcBatchSize, DEFAULT_GC_BATCH_SIZE),
  }
  return value
}

function defaults(): RuntimeBudgets {
  return normalizeBudgets({})
}

function databaseRequired(): DatabaseSync {
  if (!database) throw executionError('Execution worker is not initialized', 'not-initialized')
  return database
}

function run(sql: string, ...values: SqlValue[]): void {
  prepareCached(sql).run(...values)
}

function one<T extends SqlRow>(sql: string, ...values: SqlValue[]): T | undefined {
  const row = prepareCached(sql).get(...values) as T | undefined
  return row
}

function rowsOf<T extends SqlRow>(sql: string, ...values: SqlValue[]): T[] {
  return prepareCached(sql).all(...values) as T[]
}

function prepareCached(sql: string): StatementSync {
  let statement = statements.get(sql)
  if (!statement) {
    statement = databaseRequired().prepare(sql)
    if (statements.size < STATEMENT_CACHE_LIMIT) statements.set(sql, statement)
  }
  return statement
}

function withTransaction(action: () => void): void {
  const db = databaseRequired()
  db.exec('BEGIN IMMEDIATE')
  try { action(); db.exec('COMMIT') } catch (error) { try { db.exec('ROLLBACK') } catch { /* preserve original */ } throw error }
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function nextRevision(now: number, previous?: string): string {
  revisionSequence = (revisionSequence + 1) % 1_000_000
  return nextRecordRevision(previous, now, revisionSequence)
}

/* ------------------------------ Run events ------------------------------ */

interface EventRow extends SqlRow {
  run_id: string
  seq: number
  stage: string
  actor: string
  text: string
  evidence_json: string | null
  at: number
  origin_device: string | null
  origin_session: string | null
}

const EVENT_LIMIT = 500

function parseNarration(value: unknown): RunNarration | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined
  const parsed = JSON.parse(value) as { trigger?: unknown; outcome?: unknown; device?: unknown }
  return {
    ...(typeof parsed.device === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(parsed.device) ? { device: parsed.device } : {}),
    ...(parsed.trigger ? { trigger: parseEventDraft({ ...(parsed.trigger as object), stage: 'trigger' }) } : {}),
    ...(parsed.outcome ? { outcome: parseEventDraft({ ...(parsed.outcome as object), stage: 'outcome' }) } : {}),
  }
}

/** Insert inside the caller's transaction; seq continues from the current maximum. */
function insertEvents(runId: string, drafts: readonly RunEventDraft[], now: number): RunEvent[] {
  const max = one<{ seq: number | null }>('SELECT max(seq) AS seq FROM run_events WHERE run_id = ?', runId)
  let seq = max?.seq === null || max?.seq === undefined ? -1 : Number(max.seq)
  const written: RunEvent[] = []
  for (const draft of drafts) {
    seq += 1
    const evidenceJson = draft.evidence === undefined ? null : JSON.stringify(draft.evidence)
    if (evidenceJson !== null && utf8Bytes(evidenceJson) > 16 * 1024) throw executionError('run event evidence exceeds 16 KiB', 'execution-budget')
    const at = typeof draft.at === 'number' && Number.isFinite(draft.at) ? Math.trunc(draft.at) : now
    run('INSERT INTO run_events (run_id, seq, stage, actor, text, evidence_json, at, origin_device, origin_session) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      runId, seq, draft.stage, draft.actor, draft.text, evidenceJson, at, draft.origin?.device ?? null, draft.origin?.sessionId ?? null)
    written.push(eventFrom({ run_id: runId, seq, stage: draft.stage, actor: draft.actor, text: draft.text, evidence_json: evidenceJson, at, origin_device: draft.origin?.device ?? null, origin_session: draft.origin?.sessionId ?? null }))
  }
  return written
}

function eventFrom(row: EventRow): RunEvent {
  const origin = row.origin_device || row.origin_session
    ? { ...(row.origin_device ? { device: row.origin_device } : {}), ...(row.origin_session ? { sessionId: row.origin_session } : {}) }
    : undefined
  let evidence: RunEvent['evidence']
  if (row.evidence_json) { try { evidence = JSON.parse(row.evidence_json) } catch { evidence = undefined } }
  return {
    runId: row.run_id, seq: Number(row.seq), stage: row.stage as RunEvent['stage'], actor: row.actor as RunEvent['actor'],
    text: row.text, at: Number(row.at), ...(evidence ? { evidence } : {}), ...(origin ? { origin } : {}),
  }
}

function appendEvents(args: Record<string, unknown>): unknown {
  if (!Array.isArray(args.events)) throw executionError('events must be an array', 'invalid-execution')
  const byRun = new Map<string, RunEventDraft[]>()
  for (const value of args.events.slice(0, EVENT_LIMIT)) {
    const runId = requiredText((value as { runId?: unknown })?.runId, 'runId')
    const draft = parseEventDraft(value)
    const list = byRun.get(runId) ?? []
    list.push(draft)
    byRun.set(runId, list)
  }
  const now = finiteTime(args.now, Date.now())
  const written: RunEvent[] = []
  withTransaction(() => {
    for (const [runId, drafts] of byRun) {
      if (!selectMeta(runId)) throw executionError(`Execution ${runId} was not found`, 'not-found')
      written.push(...insertEvents(runId, drafts, now))
    }
  })
  return { events: written }
}

function listEvents(args: Record<string, unknown>): unknown {
  const runId = requiredText(args.runId, 'runId')
  const after = typeof args.afterSeq === 'number' ? args.afterSeq : -1
  const limit = Math.min(positiveOr(args.limit, EVENT_LIMIT), EVENT_LIMIT)
  return { events: rowsOf<EventRow>('SELECT * FROM run_events WHERE run_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?', runId, after, limit).map(eventFrom) }
}

function latestEvents(args: Record<string, unknown>): unknown {
  const ids = Array.isArray(args.runIds) ? [...new Set(args.runIds.filter((id): id is string => typeof id === 'string'))].slice(0, budgets.maxQueryLimit * 10) : []
  if (!ids.length) return { events: [] }
  const stage = args.stage
  if (stage !== undefined && (typeof stage !== 'string' || !['trigger', 'read', 'decide', 'act', 'outcome', 'next'].includes(stage))) throw executionError('invalid run event stage', 'invalid-execution')
  return {
    events: rowsOf<EventRow>(`SELECT e.* FROM run_events e JOIN (SELECT run_id, max(seq) AS seq FROM run_events WHERE run_id IN (SELECT value FROM json_each(?))${stage === undefined ? '' : ' AND stage = ?'} GROUP BY run_id) latest
      ON latest.run_id = e.run_id AND latest.seq = e.seq`, JSON.stringify(ids), ...(stage === undefined ? [] : [String(stage)])).map(eventFrom),
  }
}

function recentEvents(args: Record<string, unknown>): unknown {
  const since = finiteTime(args.since, 0)
  const limit = Math.min(positiveOr(args.limit, 20), EVENT_LIMIT)
  const stages = Array.isArray(args.stages) ? args.stages.filter((stage): stage is string => typeof stage === 'string').slice(0, 6) : []
  const noteIds = Array.isArray(args.noteIds) ? args.noteIds.filter((id): id is string => typeof id === 'string').slice(0, 1_000) : undefined
  const where = ['e.at >= ?']
  const values: SqlValue[] = [since]
  if (stages.length) { where.push(`e.stage IN (${stages.map(() => '?').join(',')})`); values.push(...stages) }
  if (noteIds) { where.push('m.note_id IN (SELECT value FROM json_each(?))'); values.push(JSON.stringify(noteIds)) }
  if (args.excludeDryRun !== false) where.push("coalesce(json_extract(m.metadata_json, '$.dryRun'), 0) = 0")
  // Same rule as notableRun in execution-store.ts.
  if (args.notable === true) where.push("coalesce(json_extract(m.metadata_json, '$.silent'), 0) = 0 AND NOT ((m.kind = 'schedule' OR coalesce(json_extract(m.metadata_json, '$.callerKind'), '') = 'schedule') AND coalesce(json_extract(m.metadata_json, '$.changed'), 0) = 0)")
  const rows = rowsOf<EventRow & { kind: string; status: string; note_id: string | null; connection_id: string | null }>(
    `SELECT e.*, m.kind, m.status, m.note_id, m.connection_id FROM run_events e JOIN execution_meta m ON m.id = e.run_id
     WHERE ${where.join(' AND ')} ORDER BY e.at DESC, e.run_id DESC, e.seq DESC LIMIT ?`, ...values, limit)
  return {
    events: rows.map(row => ({
      ...eventFrom(row),
      run: { kind: row.kind, status: row.status, ...(row.note_id ? { noteId: row.note_id } : {}), ...(row.connection_id ? { connectionId: row.connection_id } : {}) },
    })),
  }
}

/** Aggregate failures by fingerprint; only concrete recovery evidence closes them automatically. */
function failureGroups(args: Record<string, unknown>): unknown {
  const since = finiteTime(args.since, 0)
  const noteIds = Array.isArray(args.noteIds) ? args.noteIds.filter((id): id is string => typeof id === 'string').slice(0, 1_000) : undefined
  const values: SqlValue[] = [since]
  let noteFilter = ''
  if (noteIds) { noteFilter = ' AND (note_id IN (SELECT value FROM json_each(?)) OR note_id IS NULL)'; values.push(JSON.stringify(noteIds)) }
  const fingerprintFilter = Array.isArray(args.fingerprints)
    ? " AND json_extract(outer_meta.metadata_json, '$.fingerprint') IN (SELECT value FROM json_each(?))" : ''
  if (fingerprintFilter) values.push(JSON.stringify(args.fingerprints))
  const rows = rowsOf<{ fingerprint: string; count: number; first_at: number; last_at: number; latest_id: string }>(
    `SELECT json_extract(metadata_json, '$.fingerprint') AS fingerprint, count(*) AS count, min(started_at) AS first_at, max(coalesce(finished_at, started_at)) AS last_at,
       (SELECT id FROM execution_meta latest WHERE json_extract(latest.metadata_json, '$.fingerprint') = json_extract(outer_meta.metadata_json, '$.fingerprint')
         AND latest.status IN ('failed', 'ambiguous', 'needs-input') ORDER BY coalesce(latest.finished_at, latest.started_at) DESC, latest.id DESC LIMIT 1) AS latest_id
     FROM execution_meta outer_meta
     WHERE status IN ('failed', 'ambiguous', 'needs-input') AND coalesce(finished_at, started_at) >= ?${noteFilter}${fingerprintFilter}
       AND json_extract(metadata_json, '$.fingerprint') IS NOT NULL
       AND coalesce(json_extract(metadata_json, '$.dryRun'), 0) = 0
       ${args.includeResolved === true ? '' : "AND coalesce(json_extract(metadata_json, '$.resolvedAt'), 0) = 0"}
       AND NOT EXISTS (SELECT 1 FROM execution_meta parent WHERE parent.external_id = outer_meta.id AND parent.status IN ('failed', 'ambiguous', 'needs-input'))
     GROUP BY json_extract(metadata_json, '$.fingerprint')
     ORDER BY last_at DESC LIMIT ?`, ...values, Math.min(positiveOr(args.limit, 100), FAILURE_GROUP_PAGE_LIMIT))
  return {
    groups: rows.map(row => ({ row, resolved: recoveredSince(row.latest_id, Number(row.last_at)) })).filter(({ resolved }) => args.includeResolved === true || !resolved).map(({ row, resolved }) => {
      const latest = selectMeta(row.latest_id)
      const metadata = latest ? parseMetadata(latest.metadata_json) : {}
      const closed = resolved || typeof metadata.resolvedAt === 'number'
      const outcome = one<EventRow>("SELECT * FROM run_events WHERE run_id = ? AND stage = 'outcome' ORDER BY seq DESC LIMIT 1", row.latest_id)
      return {
        fingerprint: row.fingerprint, count: Number(row.count), firstAt: Number(row.first_at), lastAt: Number(row.last_at), latestRunId: row.latest_id,
        repairable: typeof metadata.repairable === 'string' ? metadata.repairable : 'diagnose',
        text: outcome?.text ?? latest?.error ?? '运行失败',
        status: latest?.status ?? 'failed',
        ...(latest?.note_id ? { noteId: latest.note_id } : {}),
        ...(latest?.connection_id ? { connectionId: latest.connection_id } : {}),
        ...(closed ? { resolved: true } : {}),
        ...(resolved ? { recovered: true } : {}),
      }
    }),
  }
}

/**
 * Preview identity and verified readiness survive payload expiry. A later
 * business run, including a retry, does not prove the failed operation recovered.
 * Mirrored by the in-memory store.
 */
function recoveredSince(latestId: string, since: number): boolean {
  const latest = selectMeta(latestId)
  if (!latest) return true
  const target = previewTarget(latestId)
  const hash = parseMetadata(latest.metadata_json).previewInputHash
  if (!target || typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) return false
  return one<SqlRow>(`SELECT 1 AS hit FROM execution_meta
    WHERE id >= ? AND id < ? AND status IN ('running', 'completed')
    AND coalesce(finished_at, started_at) >= ?
    AND coalesce(json_extract(metadata_json, '$.dryRun'), 0) = 0
    AND json_extract(metadata_json, '$.previewInputHash') = ?
    AND json_extract(metadata_json, '$.previewReady') = 1 LIMIT 1`,
    target, `${target}\uffff`, since, hash) !== undefined
}
