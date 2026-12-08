import { expiredMutationReceipt, DEFAULT_MUTATION_RECEIPT_RETENTION, type MutationReceiptRetention } from './mutation-receipt-retention';
import { NOTE_DB_QUERY_FIELDS } from './note-db-index';
/** Canonical SQLite record owner. Imported only by the worker (or disposable storage tests). */
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite'
import { chmodSync, existsSync, mkdirSync, openSync, closeSync, unlinkSync } from 'node:fs'
import { dirname, resolve, join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { registerManagedBackup } from './managed-backups'
import { executionReferences } from './execution-retention'
import { RevisionConflictError } from './store-errors'
import { RecordBudgetError, RECORD_VALUE_BYTES, RECORD_PAGE_ROWS, recordPageBytes, recordResponseBytes } from './record-budget'
import { RECORD_STORAGE_TABLES, type RecordFilter, type RecordQuery, type RecordStorageCheck, type RecordStoragePage, type RecordStorageStats, type RecordStorageWrite, type RecordStorageTransferWrite, type StateRecordMetadata, type StateDisplayRecord } from './record-storage'
import type { RecordSnapshot } from './types'
import { isListedSession } from '../session-list-visibility'
import type { SessionRef } from './types'

function incompatibleRecordFormat(message: string) {
  return Object.assign(new Error(message), { code: 'version-mismatch' })
}

const SCHEMA_VERSION = 3
const TABLES = new Set<string>(RECORD_STORAGE_TABLES)
const COLD_TABLES = new Set(['records', 'note_db'])
const REFERENCE_TABLES = new Set(['records', 'sessions', 'states'])
const MAX_PAGE = RECORD_PAGE_ROWS
const STATEMENT_CACHE_LIMIT = 256
const HOME_ATTENTION_FIELDS = [
  'event.at', 'doneAt', 'decision.reportSubject', 'event.object.executionId', 'decision.outcome', 'decision.reaction.kind',
  'decision.alertedAt', 'decision.reviewRequestId', 'decision.delivery.requestId',
] as const
const INDEX_FIELDS = [
  ...NOTE_DB_QUERY_FIELDS.map(field => `value.${field}`),
  ...HOME_ATTENTION_FIELDS,
  'owner', 'connectionId', 'status', 'phase', 'noteId', 'desktopId', 'canvasPosition.x', '__sessionListed', 'hasMessages', 'kind', 'schemaVersion',
  'at', 'until', 'createdAt', 'updatedAt', 'receivedAt', 'occurredAt', 'startedAt', 'finishedAt',
  'routingComplete', 'answerInboxId', 'eventId', 'sourceEventId', 'sessionId', 'itemKey', 'objectId', 'id', 'origin', 'targetConnectionId',
  'askedAt', 'answeredAt', 'invalidatedAt', 'source.noteId', 'target.noteId', 'source.objectId', 'target.objectId',
] as const
const INDEX_FIELD_SET = new Set<string>(INDEX_FIELDS)
type MetadataIndex = { name: string; table: string; fields: readonly string[]; requirePresent?: readonly string[] }
const OBSERVATION_INDEX: MetadataIndex = { name: 'observation_at', table: 'observations', fields: ['at'] }
const SESSION_ACTIVITY_INDEX: MetadataIndex = { name: 'session_activity', table: 'sessions', fields: ['updatedAt'] }
const SESSION_DESKTOP_ACTIVITY_INDEX: MetadataIndex = { name: 'session_desktop_activity', table: 'sessions', fields: ['desktopId', 'updatedAt'] }
const SESSION_NOTE_ACTIVITY_INDEX: MetadataIndex = { name: 'session_note_activity', table: 'sessions', fields: ['noteId', 'updatedAt'] }
const SESSION_CANVAS_INDEX: MetadataIndex = { name: 'session_canvas', table: 'sessions', fields: ['desktopId', 'canvasPosition.x'] }
const SESSION_DESKTOP_LISTED_INDEX: MetadataIndex = { name: 'session_desktop_listed', table: 'sessions', fields: ['desktopId', '__sessionListed', 'updatedAt'] }
const SESSION_NOTE_LISTED_INDEX: MetadataIndex = { name: 'session_note_listed', table: 'sessions', fields: ['noteId', '__sessionListed', 'updatedAt'] }
const SESSION_LISTED_INDEX: MetadataIndex = { name: 'session_listed', table: 'sessions', fields: ['__sessionListed', 'updatedAt'] }
const SESSION_NOTE_MESSAGES_INDEX: MetadataIndex = { name: 'session_note_messages', table: 'sessions', fields: ['noteId', '__sessionListed', 'hasMessages', 'updatedAt'] }
const HOME_ATTENTION_INDEXES: readonly MetadataIndex[] = [
  { name: 'home_attention_outcome', table: 'records', fields: ['decision.outcome', 'event.at'] },
  { name: 'home_attention_subject', table: 'records', fields: ['decision.reportSubject', 'doneAt'] },
  { name: 'home_attention_feedback', table: 'records', fields: ['event.at'], requirePresent: ['decision.reaction.kind'] },
  { name: 'home_attention_expiry', table: 'records', fields: ['decision.outcome', 'decision.reaction.kind', 'decision.alertedAt'] },
  { name: 'home_attention_execution', table: 'records', fields: ['event.object.executionId'] },
  { name: 'home_attention_review', table: 'records', fields: ['decision.reviewRequestId'] },
  { name: 'home_attention_delivery', table: 'records', fields: ['decision.delivery.requestId'] },
]
const INDEXES: readonly MetadataIndex[] = [
  ...NOTE_DB_QUERY_FIELDS.map(field => ({ name: `note_db_${field.replaceAll('.', '_')}`, table: 'note_db', fields: ['owner', `value.${field}`] })),
  { name: 'owner', table: 'note_db', fields: ['owner'] },
  OBSERVATION_INDEX,
  SESSION_ACTIVITY_INDEX,
  SESSION_DESKTOP_ACTIVITY_INDEX,
  SESSION_NOTE_ACTIVITY_INDEX,
  SESSION_CANVAS_INDEX,
  SESSION_DESKTOP_LISTED_INDEX,
  SESSION_NOTE_LISTED_INDEX,
  SESSION_LISTED_INDEX,
  SESSION_NOTE_MESSAGES_INDEX,
  ...HOME_ATTENTION_INDEXES,
  ...['status', 'phase', 'at', 'until', 'id', 'eventId', 'source.noteId', 'target.noteId'].map(field => ({ name: field.replaceAll('.', '_'), table: 'records', fields: [field] })),
  { name: 'connection', table: 'records', fields: ['connectionId'] },
  { name: 'pending_events', table: 'records', fields: ['schemaVersion', 'routingComplete'] },
  { name: 'pending_target', table: 'records', fields: ['schemaVersion', 'routingComplete', 'targetConnectionId'] },
  { name: 'pending_user', table: 'records', fields: ['schemaVersion', 'routingComplete', 'origin', 'connectionId'] },
  { name: 'undelivered_answers', table: 'records', fields: ['status', 'answerInboxId'] },
  { name: 'pending_answers', table: 'records', fields: ['connectionId', 'status', 'answerInboxId'] },
  { name: 'pending_inbox_received', table: 'records', fields: ['connectionId', 'status', 'receivedAt'] },
  { name: 'connection_item_asked', table: 'records', fields: ['connectionId', 'itemKey', 'askedAt'] },
  ...['startedAt', 'occurredAt', 'askedAt', 'answeredAt', 'invalidatedAt', 'receivedAt', 'status', 'sessionId', 'sourceEventId'].map(field => ({ name: `connection_${field}`, table: 'records', fields: ['connectionId', field] })),
  { name: 'source_object', table: 'records', fields: ['connectionId', 'source.noteId', 'source.objectId'] },
  { name: 'target_object', table: 'records', fields: ['connectionId', 'target.noteId', 'target.objectId'] },
]
type StoredRow = { key: string; value: string; sort_value?: string | number | null }
type Envelope = { __dshWorkbenchRecord: 1; revision: string; value: unknown; createdAt: number; updatedAt: number; origin?: RecordSnapshot['origin'] }
type Cursor = { v: 1; query: string; key: string; value: string | number | null }
type QueryParts = { where: string; params: SQLInputValue[]; expression?: string; direction: 'asc' | 'desc'; signature: string; index?: string }

export class SqliteRecordRuntime {
  private readonly db: DatabaseSync
  /** Prepared statements keyed by their SQL; closed databases finalize them, so the cache is dropped on close. */
  private readonly statements = new Map<string, StatementSync>()
  private closed = false
  private receiptPruneCursor: string | undefined
  /** Counters expose bounded decoding in storage regressions; no payloads are retained. */
  readonly diagnostics = { parsedPayloads: 0, indexedRecords: 0, fetchedPayloads: 0, fetchedPayloadBytes: 0,
    parsedNotificationMetadata: 0, fetchedNotificationMetadataBytes: 0 }
  readonly path: string

  constructor(path: string) {
    if (typeof path !== 'string' || !path) throw new TypeError('Record database path is required')
    this.path = path === ':memory:' ? path : resolve(path)
    const existed = this.path !== ':memory:' && existsSync(this.path)
    if (this.path !== ':memory:') {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
      if (!existsSync(this.path)) closeSync(openSync(this.path, 'wx', 0o600))
    }
    this.db = new DatabaseSync(this.path, { timeout: 5000, enableForeignKeyConstraints: true })
    try {
      const unitVersion = this.validateSource()
      const version = this.hasTable('worka_record_storage_meta')
        ? this.prepare('SELECT version FROM worka_record_storage_meta WHERE id = 1').get()?.version : undefined
      if (version === undefined && RECORD_STORAGE_TABLES.some(table => this.hasTable(`u_workbench_${table}`))) throw incompatibleRecordFormat('Unsupported Workbench storage; use a fresh data directory')
      if (version !== undefined && version !== 2 && version !== SCHEMA_VERSION) throw incompatibleRecordFormat(`Unsupported Worka record index version ${version}`)
      if (unitVersion !== undefined && (unitVersion !== 2 || (version !== 2 && version !== SCHEMA_VERSION))) throw incompatibleRecordFormat('Unsupported Workbench storage; use a fresh data directory')
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000')
      if (version === 2) this.upgradeRecordIndexV2()
      if (version === undefined) this.transaction(() => {
        this.ensureSchema()
        this.prepare('INSERT OR IGNORE INTO worka_record_storage_meta(id,version) VALUES(1,?)').run(SCHEMA_VERSION)
      })
      // Existing stores already project both fields. Install these indexes
      // without rewriting source payloads or rebuilding metadata.
      if (version === SCHEMA_VERSION) {
        this.ensureMetadataIndex(OBSERVATION_INDEX)
        this.ensureMetadataIndex(SESSION_ACTIVITY_INDEX)
        this.ensureSessionScopeIndexes()
      }
      this.ensureHomeAttentionIndexes()
      if (!existed) this.restrictPermissions()
    } catch (error) { this.statements.clear(); this.db.close(); throw error }
  }

  private validateSource(): number | undefined {
    const version = this.prepare('PRAGMA user_version').get()?.user_version
    if (version !== 0 && version !== 1) throw incompatibleRecordFormat(`Unsupported DSH SQLite schema version ${version}`)
    let unitVersion: number | undefined
    if (this.hasTable('units')) {
      const unit = this.prepare("SELECT version FROM units WHERE name='workbench'").get()
      if (unit && unit.version !== 2) throw incompatibleRecordFormat(`Unsupported Workbench unit version ${unit.version}`)
      if (unit) unitVersion = Number(unit.version)
    }
    for (const table of RECORD_STORAGE_TABLES) if (this.hasTable(`u_workbench_${table}`)) {
      const columns = this.prepare(`PRAGMA table_info(${physical(table)})`).all()
      if (!columns.some(row => row.name === 'key' && row.type === 'TEXT' && row.pk === 1)
        || !columns.some(row => row.name === 'value' && row.type === 'TEXT')) throw new Error(`Malformed record table ${table}`)
    }
    return unitVersion
  }

  /** v2 owns the same canonical tables. Upgrade only its derived v3 projections. */
  private upgradeRecordIndexV2(): void {
    if (!this.hasTable('worka_record_index') ||
        !this.prepare('PRAGMA table_info(worka_record_index)').all().some(row => row.name === 'encoded_bytes'))
      throw incompatibleRecordFormat('Unsupported Worka v2 record index layout; source records were not changed')
    if (this.path !== ':memory:') this.backupRecordIndexV2()
    this.transaction(() => {
      if (this.prepare('SELECT version FROM worka_record_storage_meta WHERE id=1').get()?.version !== 2)
        throw new Error('Worka record index changed during migration')
      // Reinstall projection triggers from the current schema instead of
      // inheriting a v2 trigger body with the same name.
      this.db.exec('DROP TRIGGER IF EXISTS worka_note_db_fields_insert; DROP TRIGGER IF EXISTS worka_note_db_fields_update')
      this.ensureSchema(false)
      // Some v2 installations predate these projections. Recover missing rows
      // from canonical source tables, never replacing existing metadata.
      this.db.exec(`INSERT OR IGNORE INTO worka_state_metadata(key,revision,created_at,updated_at,bytes,current_bytes)
        SELECT key,${stateMetadataSql('value', 'document')}
        FROM (SELECT key,value,jsonb(value) AS document FROM u_workbench_states)`)
      this.db.exec(`INSERT OR IGNORE INTO worka_notification_metadata(key,value)
        SELECT key,${notificationMetadataSql('value')} FROM u_workbench_notifications`)
      // v2 note_db rows predate fixed value.* scalars. The trigger updates only
      // the disposable index projection, not the source note records.
      this.db.exec("UPDATE worka_record_index SET fields=fields WHERE table_name='note_db'")
      this.backfillSessionScope()
      this.backfillSessionVisibility()
      this.backfillSessionMessages()
      // v2 index names were shared, but lacked v3's sparse predicates.
      for (const index of INDEXES) {
        this.db.exec(`DROP INDEX IF EXISTS worka_record_${index.name}`)
        this.ensureMetadataIndex(index)
      }
      const stamp = this.prepare('UPDATE worka_record_storage_meta SET version=? WHERE id=1 AND version=2').run(SCHEMA_VERSION)
      if (stamp.changes !== 1) throw new Error('Worka record index upgrade version was not committed')
    })
  }

  private backupRecordIndexV2(): void {
    if (Object.values(this.prepare('PRAGMA quick_check').get() ?? {})[0] !== 'ok')
      throw new Error('Worka record database failed integrity verification; no migration performed')
    const backupPath = `${this.path}.before-record-index-v3-${randomUUID()}.sqlite`
    closeSync(openSync(backupPath, 'wx', 0o600))
    let complete = false
    try {
      this.db.exec(`VACUUM INTO ${literal(backupPath)}`)
      chmodSync(backupPath, 0o600)
      const check = new DatabaseSync(backupPath, { readOnly: true })
      try {
        if (Object.values(check.prepare('PRAGMA quick_check').get() ?? {})[0] !== 'ok')
          throw new Error('Worka v2 database backup failed integrity verification')
      } finally { check.close() }
      // Preserve this verified pre-upgrade state until the user retires it.
      registerManagedBackup(this.path, backupPath, Date.now(), true)
      complete = true
    } finally {
      if (!complete) { try { unlinkSync(backupPath) } catch {} }
    }
  }

  private ensureSchema(withIndexes = true): void {
    this.db.exec(`CREATE TABLE IF NOT EXISTS units(name TEXT PRIMARY KEY,version INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS unit_globals(unit TEXT PRIMARY KEY REFERENCES units(name),value TEXT NOT NULL) STRICT;
      INSERT OR IGNORE INTO units(name,version) VALUES('workbench',2);
      CREATE TABLE IF NOT EXISTS worka_record_storage_meta(id INTEGER PRIMARY KEY CHECK(id=1),version INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS worka_record_index(table_name TEXT NOT NULL,key TEXT NOT NULL,key_order BLOB NOT NULL,bytes INTEGER NOT NULL,encoded_bytes INTEGER NOT NULL,fields TEXT NOT NULL,PRIMARY KEY(table_name,key)) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS worka_record_key ON worka_record_index(table_name,key_order);
      CREATE TABLE IF NOT EXISTS worka_record_execution_refs(table_name TEXT NOT NULL,key TEXT NOT NULL,execution_id TEXT NOT NULL,PRIMARY KEY(table_name,key,execution_id)) STRICT;
      CREATE INDEX IF NOT EXISTS worka_record_execution_id ON worka_record_execution_refs(execution_id);`)
    for (const table of RECORD_STORAGE_TABLES) this.db.exec(`CREATE TABLE IF NOT EXISTS ${physical(table)}(key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT`)
    this.ensureNotificationMetadata()
    this.ensureStateMetadata()
    this.ensureNoteDbMetadata()
    // Cold-query indexes are partial: hot-table writes do not fill cold-table index trees.
    if (withIndexes) for (const index of INDEXES) this.ensureMetadataIndex(index)
    if (this.prepare('PRAGMA user_version').get()?.user_version === 0) this.db.exec('PRAGMA user_version = 1')
  }

  private ensureMetadataIndex({ name, table, fields, requirePresent = [] }: MetadataIndex): void {
    const present = [fields[0]!, ...requirePresent].map(field => `${metadataExpression(field)} IS NOT NULL`).join(' AND ')
    this.db.exec(`CREATE INDEX IF NOT EXISTS worka_record_${name} ON worka_record_index(${fields.map(field => metadataExpression(field)).join(',')},key_order) WHERE table_name=${literal(table)} AND ${present}`)
  }

  /** Add only the Home query projection; source envelopes and their revisions never change. */
  private ensureHomeAttentionIndexes(): void {
    const name = 'worka_home_attention_fields'
    const installed = this.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='trigger' AND name IN (?,?)").get(`${name}_insert`, `${name}_update`)?.n === 2
    if (!installed) this.transaction(() => {
      const raw = '(SELECT value FROM u_workbench_records WHERE key=NEW.key)'
      const projected = `json_object(${HOME_ATTENTION_FIELDS.flatMap(field => {
        const path = literal(`$.value.${field}`)
        return [literal(field), `CASE WHEN json_type(${raw},${path}) IN ('text','true','false','integer','real','null') THEN json(${raw} -> ${path}) ELSE NULL END`]
      }).join(',')})`
      for (const event of ['insert', 'update']) this.db.exec(`CREATE TRIGGER IF NOT EXISTS ${name}_${event}
        AFTER ${event.toUpperCase()} ON worka_record_index
        WHEN NEW.table_name='records' AND NEW.key>='home:attention:event:' AND NEW.key<'home:attention:event;' BEGIN
          UPDATE worka_record_index SET fields=json_patch(NEW.fields,${projected})
            WHERE table_name=NEW.table_name AND key=NEW.key AND fields IS NOT json_patch(NEW.fields,${projected});
        END;`)
      // The same trigger keeps projections intact when a compatible older host rewrites metadata.
      this.db.exec("UPDATE worka_record_index SET fields=fields WHERE table_name='records' AND key>='home:attention:event:' AND key<'home:attention:event;'")
      for (const index of HOME_ATTENTION_INDEXES) this.ensureMetadataIndex(index)
    })
    else for (const index of HOME_ATTENTION_INDEXES) this.ensureMetadataIndex(index)
  }

  /** Older indexes lack desktop and canvas fields; backfill only once. */
  private ensureSessionScopeIndexes(): void {
    if (!this.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='worka_record_session_desktop_activity'").get()) {
      this.transaction(() => {
        if (this.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='worka_record_session_desktop_activity'").get()) return
        this.backfillSessionScope()
        this.ensureMetadataIndex(SESSION_DESKTOP_ACTIVITY_INDEX)
      })
    }
    this.ensureMetadataIndex(SESSION_NOTE_ACTIVITY_INDEX)
    this.ensureMetadataIndex(SESSION_CANVAS_INDEX)
    if (!this.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='worka_record_session_listed'").get()) {
      this.transaction(() => {
        if (this.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='worka_record_session_listed'").get()) return
        this.backfillSessionVisibility()
        this.ensureMetadataIndex(SESSION_LISTED_INDEX)
      })
    }
    this.ensureMetadataIndex(SESSION_DESKTOP_LISTED_INDEX)
    this.ensureMetadataIndex(SESSION_NOTE_LISTED_INDEX)
    if (!this.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='worka_record_session_note_messages'").get()) {
      this.transaction(() => {
        if (this.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='worka_record_session_note_messages'").get()) return
        this.backfillSessionMessages()
        this.ensureMetadataIndex(SESSION_NOTE_MESSAGES_INDEX)
      })
    }
  }

  private backfillSessionScope(): void {
    this.db.exec(`UPDATE worka_record_index SET fields=json_set(fields,
      '$."desktopId"', json_extract((SELECT value FROM u_workbench_sessions WHERE key=worka_record_index.key), '$.value.desktopId'),
      '$."canvasPosition.x"', json_extract((SELECT value FROM u_workbench_sessions WHERE key=worka_record_index.key), '$.value.canvasPosition.x'))
      WHERE table_name='sessions'`)
  }

  private backfillSessionVisibility(): void {
    const update = this.prepare(`UPDATE worka_record_index SET fields=json_set(fields,'$."__sessionListed"',json(?)) WHERE table_name='sessions' AND key=?`)
    for (const row of this.prepare('SELECT key,value FROM u_workbench_sessions').iterate()) {
      const value = payload(JSON.parse(String(row.value))) as SessionRef
      update.run(isListedSession(value) ? 'true' : 'false', String(row.key))
    }
  }

  private backfillSessionMessages():void {
    this.db.exec(`UPDATE worka_record_index SET fields=json_set(fields,'$."hasMessages"',
      json(COALESCE((SELECT value -> '$.value.hasMessages' FROM u_workbench_sessions WHERE key=worka_record_index.key),'null')))
      WHERE table_name='sessions'`)
  }

  private ensureNoteDbMetadata(): void {
    const name = 'worka_note_db_fields';
    const raw = '(SELECT value FROM u_workbench_note_db WHERE key=NEW.key)';
    const projected = `json_object(${NOTE_DB_QUERY_FIELDS.flatMap(field => {
      const path=literal(`$.value.value.${field}`);
      return [literal(`value.${field}`),`CASE WHEN json_type(${raw},${path}) IN ('text','true','false','integer','real','null') THEN json(${raw} -> ${path}) ELSE NULL END`];
    }).join(',')})`;
    // Triggers maintain the bounded projection; canonical private values stay cold.
    for (const event of ['insert', 'update']) this.db.exec(`CREATE TRIGGER IF NOT EXISTS ${name}_${event}
      AFTER ${event.toUpperCase()} ON worka_record_index
      WHEN NEW.table_name='note_db' BEGIN
        UPDATE worka_record_index SET fields=json_patch(NEW.fields,${projected})
          WHERE table_name=NEW.table_name AND key=NEW.key AND fields IS NOT json_patch(NEW.fields,${projected});
      END;`);
  }

  private ensureNotificationMetadata(): void {
    // Metadata and trigger installation share the startup writer transaction.
    // Routine reopen never scans notification bodies.
    this.db.exec(`CREATE TABLE IF NOT EXISTS worka_notification_metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT;
      CREATE TRIGGER IF NOT EXISTS worka_notification_metadata_insert AFTER INSERT ON u_workbench_notifications BEGIN
        INSERT INTO worka_notification_metadata(key,value) VALUES(NEW.key,${notificationMetadataSql('NEW.value')})
          ON CONFLICT(key) DO UPDATE SET value=excluded.value;
      END;
      CREATE TRIGGER IF NOT EXISTS worka_notification_metadata_update AFTER UPDATE ON u_workbench_notifications BEGIN
        DELETE FROM worka_notification_metadata WHERE key=OLD.key;
        INSERT INTO worka_notification_metadata(key,value) VALUES(NEW.key,${notificationMetadataSql('NEW.value')})
          ON CONFLICT(key) DO UPDATE SET value=excluded.value;
      END;
      CREATE TRIGGER IF NOT EXISTS worka_notification_metadata_delete AFTER DELETE ON u_workbench_notifications BEGIN
        DELETE FROM worka_notification_metadata WHERE key=OLD.key;
      END;`)
  }

  private ensureStateMetadata(): void {
    // Routine startup reads this small directory. Schema and triggers share
    // the startup writer transaction.
    this.db.exec(`CREATE TABLE IF NOT EXISTS worka_state_metadata(
      key TEXT PRIMARY KEY,revision TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,bytes INTEGER NOT NULL,current_bytes INTEGER NOT NULL) STRICT`)
    // Parse each changed envelope once. Repeating JSON text extraction for every
    // scalar would multiply the full-payload parse cost.
    this.db.exec(`CREATE TRIGGER IF NOT EXISTS worka_state_metadata_insert AFTER INSERT ON u_workbench_states BEGIN
        INSERT INTO worka_state_metadata(key,revision,created_at,updated_at,bytes,current_bytes)
          SELECT NEW.key,${stateMetadataSql('NEW.value', 'document')}
          FROM (WITH state AS MATERIALIZED (SELECT jsonb(NEW.value) AS document) SELECT document FROM state) WHERE 1
          ON CONFLICT(key) DO UPDATE SET revision=excluded.revision,created_at=excluded.created_at,updated_at=excluded.updated_at,bytes=excluded.bytes,current_bytes=excluded.current_bytes;
      END;
      CREATE TRIGGER IF NOT EXISTS worka_state_metadata_update AFTER UPDATE ON u_workbench_states BEGIN
        DELETE FROM worka_state_metadata WHERE key=OLD.key;
        INSERT INTO worka_state_metadata(key,revision,created_at,updated_at,bytes,current_bytes)
          SELECT NEW.key,${stateMetadataSql('NEW.value', 'document')}
          FROM (WITH state AS MATERIALIZED (SELECT jsonb(NEW.value) AS document) SELECT document FROM state) WHERE 1
          ON CONFLICT(key) DO UPDATE SET revision=excluded.revision,created_at=excluded.created_at,updated_at=excluded.updated_at,bytes=excluded.bytes,current_bytes=excluded.current_bytes;
      END;
      CREATE TRIGGER IF NOT EXISTS worka_state_metadata_delete AFTER DELETE ON u_workbench_states BEGIN
        DELETE FROM worka_state_metadata WHERE key=OLD.key;
      END;`)
  }

  private hasTable(name: string): boolean { return Boolean(this.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name)) }

  /** One bounded physical-record sweep; unresolved execution ownership is never inferred away. */
  pruneMutationReceipts(now = Date.now(), options: MutationReceiptRetention = {}): number {
    this.ensureOpen();
    const executionPath=join(dirname(this.path),'executions.sqlite');
    if (!existsSync(executionPath)) return 0;
    const protectedNotes=new Set<string>(),executions=new DatabaseSync(executionPath,{readOnly:true});
    try {
      for(const row of executions.prepare("SELECT note_id FROM execution_meta WHERE status NOT IN ('completed','failed','cancelled')").iterate())
        if(typeof row.note_id==='string')protectedNotes.add(row.note_id);
    } finally {executions.close();}
    const after=this.receiptPruneCursor;
    const rows=this.prepare(`SELECT key,value FROM u_workbench_records WHERE key${after?'>' : '>='}? AND key<? ORDER BY key LIMIT ?`)
      .all(after??'note-mutation/','note-mutation0',options.batchSize??DEFAULT_MUTATION_RECEIPT_RETENTION.batchSize) as StoredRow[];
    const writes:RecordStorageWrite[]=[],versions=new Map<string,string|undefined>();
    for(const row of rows){
      const raw=JSON.parse(row.value),noteId=raw?.value?.noteId;
      if(typeof noteId==='string'&&!versions.has(noteId)){
        const stored=this.prepare('SELECT value FROM u_workbench_notes WHERE key=?').get(noteId);
        const note=stored?JSON.parse(String(stored.value)):undefined;
        versions.set(noteId,note?.value?.codeVersion);
      }
      if(expiredMutationReceipt(raw,now,versions.get(noteId),protectedNotes,options))writes.push({table:'records',key:row.key,delete:true,expectedRevision:String(raw.revision)});
    }
    if(writes.length)this.commit(writes);
    this.receiptPruneCursor=rows.length===(options.batchSize??DEFAULT_MUTATION_RECEIPT_RETENTION.batchSize)?rows.at(-1)!.key:undefined;
    return writes.length;
  }

  getRecord(table: string, key: string): unknown | undefined {
    this.ensureOpen(); tableName(table); keyName(key)
    return this.readSnapshot(() => {
      const meta = this.prepare('SELECT encoded_bytes FROM worka_record_index WHERE table_name=? AND key=?').get(table, key)
      if (COLD_TABLES.has(table) && !meta) {
        if (this.prepare(`SELECT 1 FROM ${physical(table)} WHERE key=?`).get(key)) throw new Error(`Missing record size metadata for ${table}/${key}; use internal maintenance to repair the index`)
        return undefined
      }
      if (COLD_TABLES.has(table) && meta && recordResponseBytes(table, key, Number(meta.encoded_bytes)) > RECORD_VALUE_BYTES)
        throw new RecordBudgetError(table, key, recordResponseBytes(table, key, Number(meta.encoded_bytes)), RECORD_VALUE_BYTES)
      const row = this.prepare(`SELECT value FROM ${physical(table)} WHERE key=?`).get(key)
      if (row === undefined) return undefined
      const encoded = String(row.value)
      this.diagnostics.fetchedPayloads++; this.diagnostics.fetchedPayloadBytes += Buffer.byteLength(encoded, 'utf8')
      return this.parseRaw(encoded)
    })
  }

  getStateRecord(key: string): unknown | undefined {
    this.ensureOpen(); keyName(key)
    // Keep undo history durable, but never fetch or JS-decode it during ordinary
    // state reads.
    const row = this.prepare(`WITH state AS MATERIALIZED (
      SELECT value,jsonb(value) AS document FROM u_workbench_states WHERE key=?)
      SELECT ${currentStateSql('value', 'document')} AS value FROM state`).get(key)
    if (row === undefined) return undefined
    const encoded = String(row.value)
    this.diagnostics.fetchedPayloads++; this.diagnostics.fetchedPayloadBytes += Buffer.byteLength(encoded, 'utf8')
    return this.parseRaw(encoded)
  }

  /** Metadata-only estimate before a bulk transfer; no payload is fetched. */
  bulkRecordBytes(table: string, key: string, currentState = false): number {
    this.ensureOpen(); tableName(table); keyName(key)
    const row = currentState
      ? this.prepare('SELECT current_bytes AS bytes FROM worka_state_metadata WHERE key=?').get(key)
      : this.prepare('SELECT encoded_bytes AS bytes FROM worka_record_index WHERE table_name=? AND key=?').get(table,key)
    return row ? Number(row.bytes) : 0
  }

  /** SQLite may parse the stored JSON; only the selected scalars leave SQLite/the worker. */
  getStateDisplay(key: string): StateDisplayRecord | undefined {
    this.ensureOpen(); keyName(key)
    const row = this.prepare(`WITH state AS MATERIALIZED (
      SELECT jsonb(value) AS document FROM u_workbench_states WHERE key=?),
      current AS MATERIALIZED (SELECT document -> '$.value' AS body FROM state)
      SELECT m.revision,
        CASE WHEN json_type(body,'$.summary')='text' THEN json_extract(body,'$.summary') END AS summary,
        CASE WHEN json_type(body,'$.preview.key')='text' THEN json_extract(body,'$.preview.key') END AS preview_key
      FROM current JOIN worka_state_metadata m ON m.key=?`).get(key, key)
    if (!row) return undefined
    return { revision: String(JSON.parse(String(row.revision))), value: {
      ...(typeof row.summary === 'string' ? { summary: row.summary } : {}),
      ...(typeof row.preview_key === 'string' ? { previewKey: row.preview_key } : {}),
    } }
  }

  loadTables(tables: readonly string[]): { tables: Record<string, Record<string, unknown>>; global: unknown } {
    this.ensureOpen()
    if (!Array.isArray(tables)) throw new TypeError('Tables must be an array')
    const loaded: Record<string, Record<string, unknown>> = Object.create(null)
    for (const table of tables) {
      tableName(table)
      if (COLD_TABLES.has(table)) throw new TypeError(`Cold table ${table} requires bounded queryRecords`)
      const rows: Record<string, unknown> = Object.create(null)
      for (const row of this.prepare(`SELECT key,value FROM ${physical(table)}`).iterate() as Iterable<StoredRow>) rows[row.key] = this.parseRaw(row.value)
      loaded[table] = rows
    }
    return { tables: loaded, global: null }
  }

  loadStateMetadata(): Record<string, StateRecordMetadata> {
    this.ensureOpen()
    return this.readSnapshot(() => {
      const missing = this.prepare(`SELECT m.key FROM worka_record_index m
        LEFT JOIN worka_state_metadata s ON s.key=m.key
        WHERE m.table_name='states' AND s.key IS NULL LIMIT 1`).get()
      if (missing) throw new Error(`Missing state metadata for states/${missing.key}; use internal maintenance to rebuild the state metadata projection`)
      // Decode only scalar metadata, without fetching state payload pages.
      const rows: Record<string, StateRecordMetadata> = Object.create(null)
      for (const row of this.prepare('SELECT key,revision,created_at,updated_at,bytes,current_bytes FROM worka_state_metadata').iterate()) {
        const createdAt = JSON.parse(String(row.created_at))
        const updatedAt = JSON.parse(String(row.updated_at))
        if (typeof createdAt !== 'number' || !Number.isFinite(createdAt) || typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) throw new Error('Invalid current state metadata')
        rows[String(row.key)] = {
          revision: String(JSON.parse(String(row.revision))), bytes: Number(row.bytes), currentBytes: Number(row.current_bytes),
          createdAt, updatedAt,
        }
      }
      return rows
    })
  }

  loadNotificationMetadata(): Record<string, unknown> {
    this.ensureOpen()
    return this.readSnapshot(() => {
      // Detect incomplete derived state without touching canonical body pages.
      // Compatible workers already maintain this record-key index atomically.
      const missing = this.prepare(`SELECT m.key FROM worka_record_index m
        LEFT JOIN worka_notification_metadata n ON n.key=m.key
        WHERE m.table_name='notifications' AND n.key IS NULL LIMIT 1`).get()
      if (missing) throw new Error(`Missing notification metadata for notifications/${missing.key}; use internal maintenance to rebuild the notification metadata projection`)
      const rows: Record<string, unknown> = Object.create(null)
      for (const row of this.prepare('SELECT key,value FROM worka_notification_metadata').iterate() as Iterable<StoredRow>)
        rows[row.key] = this.parseNotificationMetadata(row.value)
      return rows
    })
  }

  private parseNotificationMetadata(text: string): unknown {
    this.diagnostics.parsedNotificationMetadata++
    this.diagnostics.fetchedNotificationMetadataBytes += Buffer.byteLength(text, 'utf8')
    return JSON.parse(text)
  }

  queryRecords(table: string, query: RecordQuery = {}): RecordStoragePage {
    this.ensureOpen(); tableName(table)
    const limit = query.limit ?? 100
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE) throw new TypeError(`Record page limit must be 1..${MAX_PAGE}`)
    const parts = this.queryParts(table, query, true)
    const maxBytes = recordPageBytes(query.maxBytes)
    return this.readSnapshot(() => {
      const sql = this.pageQuerySql(table, query, parts)
      const candidates = this.prepare(sql).all(...parts.params, limit + 1) as Array<{ key: string; encoded_bytes: number; sort_value?: string | number | null }>
      const accepted: typeof candidates = []
      let used = 64, nextCursor: string | undefined
      for (const candidate of candidates.slice(0, limit)) {
        const bytes = recordResponseBytes(table, candidate.key, Number(candidate.encoded_bytes))
        if (COLD_TABLES.has(table) && bytes > RECORD_VALUE_BYTES) {
          if (!accepted.length) throw new RecordBudgetError(table, candidate.key, bytes, RECORD_VALUE_BYTES)
          break
        }
        const more = candidates.length > accepted.length + 1
        const cursor = more ? Buffer.from(JSON.stringify({ v: 1, query: parts.signature, key: candidate.key, value: candidate.sort_value ?? null } satisfies Cursor)).toString('base64url') : undefined
        const required = used + bytes + (cursor ? Buffer.byteLength(cursor, 'utf8') + 32 : 0)
        if (required > maxBytes) {
          if (!accepted.length) throw new RecordBudgetError(table, candidate.key, required, maxBytes)
          break
        }
        accepted.push(candidate); used += bytes; nextCursor = cursor
      }
      // An unaccepted row is never skipped: the cursor names the last accepted
      // row, so the next page either accepts it or returns an explicit error.
      const statement = this.prepare(`SELECT value FROM ${physical(table)} WHERE key=?`)
      const rows = accepted.map(candidate => {
        const encoded = String(statement.get(candidate.key)!.value)
        this.diagnostics.fetchedPayloads++; this.diagnostics.fetchedPayloadBytes += Buffer.byteLength(encoded, 'utf8')
        return { key: candidate.key, value: this.parseRaw(encoded) }
      })
      return { rows, ...(nextCursor ? { nextCursor } : {}) }
    })
  }



  stats(table: string, query: RecordQuery = {}): RecordStorageStats {
    this.ensureOpen(); tableName(table)
    const parts = this.queryParts(table, query, false)
    const from = `FROM worka_record_index m${parts.index ? ` INDEXED BY ${parts.index}` : ''}${query.indexedOnly ? '' : ` JOIN ${physical(table)} r ON r.key=m.key`} WHERE ${parts.where}`
    // SQLite extracts booleans as 0/1. Group by the JSON kind as well so false,
    // 0 and "0" stay distinct, while integer/real share JavaScript's number kind.
    const expression = query.distinct && fieldExpression(query.distinct)
    const type = query.distinct && fieldExpression(query.distinct, true)
    const sql = query.distinct
      ? `SELECT COALESCE(sum(n),0) AS rows,COALESCE(sum(b),0) AS bytes,COALESCE(sum(present),0) AS distinct_values FROM (
          SELECT count(*) AS n,sum(m.bytes) AS b,CASE WHEN ${expression} IS NULL THEN 0 ELSE 1 END AS present ${from}
          GROUP BY CASE WHEN ${type} IN ('integer','real') THEN 'number' ELSE ${type} END,${expression})`
      : `SELECT count(*) AS rows,COALESCE(sum(m.bytes),0) AS bytes ${from}`
    const row = this.prepare(sql).get(...parts.params)!
    return { rows: Number(row.rows), bytes: Number(row.bytes), ...(query.distinct ? { distinct: Number(row.distinct_values) } : {}) }
  }

  /** Read-only diagnostics used by query-plan regression tests. */
  explainQuery(table: string, query: RecordQuery = {}): readonly string[] {
    const parts = this.queryParts(table, query, true)
    return this.prepare(`EXPLAIN QUERY PLAN ${this.pageQuerySql(table, query, parts)}`).all(...parts.params, (query.limit ?? 100) + 1).map(row => String(row.detail))
  }

  private pageQuerySql(table: string, query: RecordQuery, parts: QueryParts): string {
    return `SELECT m.key,m.encoded_bytes${parts.expression ? `,${parts.expression} AS sort_value` : ''} FROM worka_record_index m${parts.index ? ` INDEXED BY ${parts.index}` : ''}${query.indexedOnly ? '' : ` JOIN ${physical(table)} r ON r.key=m.key`} WHERE ${parts.where} ORDER BY ${parts.expression ? `${parts.expression} ${parts.direction},` : ''}m.key_order ${parts.direction} LIMIT ?`
  }

  private queryParts(table: string, query: RecordQuery, pagination: boolean): QueryParts {
    tableName(table)
    if (!query || typeof query !== 'object' || Array.isArray(query)) throw new TypeError('Invalid record query')
    if (query.indexedOnly) for (const field of [...(query.filters ?? []), ...(query.anyOf ?? []).flat()].map(filter => filter.field).concat(query.orderBy ? [query.orderBy.field] : []).concat(query.distinct ? [query.distinct] : [])) {
      if (!INDEX_FIELD_SET.has(field)) throw new TypeError(`Ordinary record queries require an indexed field: ${field}`)
    }
    // table is a static whitelist member; a literal makes partial-index eligibility explicit.
    const conditions = [`m.table_name=${literal(table)}`]; const params: SQLInputValue[] = []
    const direction = query.orderBy?.direction ?? query.keyDirection ?? 'asc'
    if (!['asc', 'desc'].includes(direction)) throw new TypeError('Invalid record ordering')
    const expression = query.orderBy ? fieldExpression(query.orderBy.field) : undefined
    if (query.prefix !== undefined) {
      keyName(query.prefix)
      const lower = keyOrder(query.prefix), upper = prefixUpper(lower)
      conditions.push('m.key_order>=?'); params.push(lower)
      if (upper) { conditions.push('m.key_order<?'); params.push(upper) }
    }
    if (query.excludePrefixes !== undefined) {
      if (!Array.isArray(query.excludePrefixes) || query.excludePrefixes.length > 8) throw new TypeError('Invalid excluded record prefixes')
      for (const prefix of query.excludePrefixes) {
        keyName(prefix)
        const lower=keyOrder(prefix),upper=prefixUpper(lower)
        conditions.push(upper?'(m.key_order<? OR m.key_order>=?)':'m.key_order<?');params.push(lower);if(upper)params.push(upper)
      }
    }
    if (query.keys !== undefined) {
      if (!Array.isArray(query.keys) || query.keys.length > 1000) throw new TypeError('Record keys must contain at most 1000 keys')
      query.keys.forEach(keyName)
      conditions.push(query.keys.length ? `m.key IN (${query.keys.map(() => '?').join(',')})` : '0')
      params.push(...query.keys)
    }
    if (query.filters !== undefined) {
      if (!Array.isArray(query.filters) || query.filters.length > 100) throw new TypeError('Invalid record filters')
      conditions.push(...query.filters.map(filter => filterSql(filter, params)))
    }
    if (query.anyOf !== undefined) {
      if (!Array.isArray(query.anyOf) || query.anyOf.length > 100) throw new TypeError('Invalid record filter groups')
      conditions.push(query.anyOf.length ? `(${query.anyOf.map(group => {
        if (!Array.isArray(group) || group.length > 100) throw new TypeError('Invalid record filter group')
        return `(${group.length ? group.map(filter => filterSql(filter, params)).join(' AND ') : '1'})`
      }).join(' OR ')})` : '0')
    }
    if (query.after !== undefined) {
      if (query.orderBy) throw new TypeError('after requires key ordering')
      keyName(query.after); conditions.push(`m.key_order${direction === 'asc' ? '>' : '<'}?`); params.push(keyOrder(query.after))
    }
    const { cursor: _cursor, limit: _limit, maxBytes: _maxBytes, ...identity } = query
    const signature = createHash('sha256').update(JSON.stringify([table, identity])).digest('hex')
    if (query.orderAfter !== undefined && (!query.orderBy || query.cursor !== undefined || query.after !== undefined))
      throw new TypeError('orderAfter requires field ordering and no other cursor')
    let position: {key:string;value:string|number|null} | undefined
    if (query.orderAfter !== undefined) {
      const input = query.orderAfter
      if (!input || typeof input.key !== 'string' || !isScalar(input.value) || typeof input.value === 'boolean') throw new TypeError('Invalid ordered position')
      keyName(input.key)
      position = input
    }
    if (pagination && query.cursor !== undefined) {
      if (typeof query.cursor !== 'string' || query.cursor.length > 32768) throw new TypeError('Invalid record cursor')
      let cursor: Cursor
      try { cursor = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8')) } catch { throw new TypeError('Invalid record cursor') }
      if (cursor.v !== 1 || cursor.query !== signature || typeof cursor.key !== 'string' || !isScalar(cursor.value)) throw new TypeError('Record cursor does not match query')
      position = cursor
    }
    if (pagination && position) {
      const cursor = position
      const op = direction === 'asc' ? '>' : '<', key = keyOrder(cursor.key)
      if (!expression) { conditions.push(`m.key_order${op}?`); params.push(key) }
      else if (cursor.value === null) {
        conditions.push(direction === 'asc' ? `(${expression} IS NOT NULL OR (${expression} IS NULL AND m.key_order>?))` : `(${expression} IS NULL AND m.key_order<?)`)
        params.push(key)
      } else if (direction === 'asc') {
        // Put the cursor's scalar lower bound before the original time-window
        // filter. SQLite otherwise seeks to the window start again on every page.
        conditions.unshift(`${expression}>=? AND (${expression},m.key_order)>(?,?)`)
        params.unshift(cursor.value, cursor.value, key)
      } else if ((query.filters ?? []).some(filter => filter.field === query.orderBy?.field && ['gt','gte','lt','lte'].includes(filter.op ?? '') && filter.value != null)) {
        // A non-null range already excludes the NULL tail. Seek directly to
        // the boundary instead of walking every earlier page again.
        conditions.unshift(`${expression}<=? AND (${expression},m.key_order)<(?,?)`)
        params.unshift(cursor.value, cursor.value, key)
      } else {
        conditions.push(`(${expression}${op}? OR ${expression} IS NULL OR (${expression} IS ? AND m.key_order${op}?))`)
        params.push(cursor.value, cursor.value, key)
      }
    }
    const equalities = new Set((query.filters ?? []).filter(filter => !filter.op || filter.op === 'eq' || !query.orderBy && filter.op === 'in').map(filter => filter.field))
    const ranges = new Set((query.filters ?? []).filter(filter => ['gt', 'gte', 'lt', 'lte'].includes(filter.op ?? '')).map(filter => filter.field))
    const present = new Set((query.filters ?? []).filter(filter => {
      const op = filter.op ?? 'eq';
      return op === 'contains' || op === 'in' && Array.isArray(filter.value) && filter.value.length > 0 && filter.value.every((value: unknown) => value !== null && value !== undefined)
        || op === 'ne' && filter.value == null
        || ['eq','gt','gte','lt','lte'].includes(op) && filter.value !== null && filter.value !== undefined;
    }).map(filter => filter.field));
    const indexes = INDEXES.filter(index => index.table === table && present.has(index.fields[0]!) && (index.requirePresent ?? []).every(field => present.has(field)) && (query.orderBy
      ? index.fields.at(-1) === query.orderBy.field && index.fields.slice(0, -1).every(field => equalities.has(field))
      : index.fields.slice(0, -1).every(field => equalities.has(field)) && (equalities.has(index.fields.at(-1)!) || ranges.has(index.fields.at(-1)!))))
    indexes.sort((a, b) => b.fields.length - a.fields.length)
    const selected = query.keys === undefined && query.anyOf === undefined ? indexes[0] : undefined;
    const index = selected ? `worka_record_${selected.name}` : undefined;
    if (selected) conditions.push(...[selected.fields[0]!, ...(selected.requirePresent ?? [])].map(field => `${metadataExpression(field, 'm.')} IS NOT NULL`));
    return { where: conditions.join(' AND '), params, expression, direction, signature, index }
  }

  checkRecords(checks: readonly RecordStorageCheck[]): void {
    this.ensureOpen()
    for (const check of checks) { tableName(check.table); keyName(check.key); if (check.expectedRevision !== null && typeof check.expectedRevision !== 'string') throw new TypeError('Invalid read revision') }
    this.readSnapshot(() => { for (const check of checks) this.assertRevision(check) })
  }

  commit(writes: readonly RecordStorageTransferWrite[], checks: readonly RecordStorageCheck[] = []): void {
    this.ensureOpen()
    if (!Array.isArray(writes) || !Array.isArray(checks)) throw new TypeError('Invalid record commit')
    const locations = new Set<string>()
    for (const row of [...writes, ...checks]) { tableName(row.table); keyName(row.key); if (row.expectedRevision !== null && typeof row.expectedRevision !== 'string') throw new TypeError('A storage commit requires an expected revision') }
    const encoded = writes.map(row => {
      const location = JSON.stringify([row.table, row.key])
      if (locations.has(location)) throw new TypeError('Duplicate commit target')
      locations.add(location)
      if (row.capturePreviousState !== undefined && (row.capturePreviousState !== true || row.table !== 'states'
        || row.delete || typeof row.expectedRevision !== 'string' || !isEnvelope(row.value)
        || Object.hasOwn(row.value, 'previousValue'))) throw new TypeError('Invalid prior-state capture')
      if (!row.delete && !isEnvelope(row.value)) throw new TypeError('A canonical record envelope is required')
      const value = row.delete ? undefined : JSON.stringify(row.value)
      if (!row.delete && value === undefined) throw new TypeError('Record value must be JSON serializable')
      return { ...row, encoded: value }
    })
    this.transaction(() => {
      for (const check of [...writes, ...checks]) this.assertRevision(check)
      for (const row of encoded) {
        if (row.delete) {
          this.prepare(`DELETE FROM ${physical(row.table)} WHERE key=?`).run(row.key)
          this.removeIndex(row.table, row.key)
        } else {
          let encoded = row.encoded!
          let stored = JSON.parse(encoded)
          if (row.capturePreviousState) {
            // Every CAS has passed and the writer transaction owns this row.
            // Select only its current payload, never the older previousValue.
            const prior = this.prepare(`SELECT value -> '$.value' AS value FROM ${physical(row.table)} WHERE key=?`).get(row.key)
            if (!prior) throw new Error('Prior state disappeared during commit')
            stored = { ...stored, previousValue: JSON.parse(String(prior.value)) }
            encoded = JSON.stringify(stored)
          }
          this.prepare(`INSERT INTO ${physical(row.table)}(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(row.key, encoded)
          this.indexRecord(row.table, row.key, stored, Buffer.byteLength(encoded, 'utf8'))
        }
      }
    })
  }

  private assertRevision(check: RecordStorageCheck): void {
    // Decode only the revision scalar.
    const row = this.prepare(`SELECT value -> '$.revision' AS revision FROM ${physical(check.table)} WHERE key=?`).get(check.key)
    const revision = row === undefined ? undefined : String(JSON.parse(String(row.revision)))
    if (check.expectedRevision === null ? row === undefined : revision === check.expectedRevision) return
    const raw = this.getRecord(check.table, check.key)
    const current: RecordSnapshot | undefined = raw === undefined ? undefined : {
      table: check.table, key: check.key, value: payload(raw), revision: (raw as Envelope).revision,
      createdAt: (raw as Envelope).createdAt,
      updatedAt: (raw as Envelope).updatedAt,
      ...((raw as Envelope).origin ? { origin: (raw as Envelope).origin } : {}),
    }
    throw new RevisionConflictError(check.table, check.key, check.expectedRevision, current)
  }

  private indexRecord(table: string, key: string, raw: unknown, encodedBytes = Buffer.byteLength(JSON.stringify(raw), 'utf8'), payloadBytes?: number): void {
    this.diagnostics.indexedRecords++
    const value = payload(raw)
    const fields: Record<string, unknown> = Object.create(null)
    for (const field of INDEX_FIELDS) {
      if (field.startsWith('value.') && table !== 'note_db') continue
      const found = fieldValue(value, field)
      if (isScalar(found)) fields[field] = found
    }
    if (table === 'sessions') fields.__sessionListed = isListedSession(value as SessionRef)
    const counted = table === 'note_db' ? fieldValue(value, 'value') : value
    const bytes = payloadBytes ?? Buffer.byteLength(JSON.stringify(counted) ?? '', 'utf8')
    this.prepare('INSERT INTO worka_record_index(table_name,key,key_order,bytes,fields,encoded_bytes) VALUES(?,?,?,?,?,?) ON CONFLICT(table_name,key) DO UPDATE SET key_order=excluded.key_order,bytes=excluded.bytes,fields=excluded.fields,encoded_bytes=excluded.encoded_bytes').run(table, key, keyOrder(key), bytes, JSON.stringify(fields), encodedBytes)
    this.prepare('DELETE FROM worka_record_execution_refs WHERE table_name=? AND key=?').run(table, key)
    if (REFERENCE_TABLES.has(table)) {
      const insert = this.prepare('INSERT INTO worka_record_execution_refs(table_name,key,execution_id) VALUES(?,?,?)')
      for (const reference of new Set(executionReferences(value))) insert.run(table, key, reference)
    }
  }

  private removeIndex(table: string, key: string): void {
    this.prepare('DELETE FROM worka_record_index WHERE table_name=? AND key=?').run(table, key)
    this.prepare('DELETE FROM worka_record_execution_refs WHERE table_name=? AND key=?').run(table, key)
  }
  private parseRaw(text: string): unknown { this.diagnostics.parsedPayloads++; return JSON.parse(text) }

  executionReferences(): readonly string[] {
    this.ensureOpen()
    return this.prepare('SELECT DISTINCT execution_id FROM worka_record_execution_refs ORDER BY execution_id').all().map(row => String(row.execution_id))
  }
  close(): void { if (!this.closed) { this.closed = true; this.statements.clear(); this.db.close() } }
  private prepare(sql: string): StatementSync {
    let statement = this.statements.get(sql)
    if (!statement) {
      statement = this.db.prepare(sql)
      if (this.statements.size < STATEMENT_CACHE_LIMIT) this.statements.set(sql, statement)
    }
    return statement
  }
  private ensureOpen(): void { if (this.closed) throw Object.assign(new Error('Record storage is closed'), { code: 'closed' }) }
  private transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try { const result = operation(); this.db.exec('COMMIT'); return result }
    catch (error) { try { this.db.exec('ROLLBACK') } catch { /* preserve original failure */ } throw error }
  }
  /** Candidate admission and payload retrieval see one WAL read snapshot. */
  private readSnapshot<T>(operation: () => T): T {
    if (this.db.isTransaction) return operation()
    this.db.exec('BEGIN')
    try { const result = operation(); this.db.exec('COMMIT'); return result }
    catch (error) { try { this.db.exec('ROLLBACK') } catch {} throw error }
  }

  /** Internal offline recovery/export; the caller stops writers or uses a backup. */
  readRecordChunk(table: string, key: string, offset: number) {
    this.ensureOpen(); tableName(table); keyName(key)
    if (!Number.isSafeInteger(offset) || offset < 0) throw new TypeError('Invalid record export offset')
    const row = this.db.prepare(`SELECT length(CAST(value AS BLOB)) AS total,substr(CAST(value AS BLOB),?,65536) AS chunk FROM ${physical(table)} WHERE key=?`).get(offset + 1, key)
    if (!row) return undefined
    const bytes = Buffer.from(row.chunk as Uint8Array)
    return { base64: bytes.toString('base64'), bytes: bytes.length, total: Number(row.total) }
  }
  private restrictPermissions(): void {
    if (this.path === ':memory:') return
    for (const path of [this.path, `${this.path}-wal`, `${this.path}-shm`]) if (existsSync(path)) chmodSync(path, 0o600)
  }
}

function tableName(table: string): void { if (!TABLES.has(table)) throw new TypeError(`Unsupported record table ${table}`) }
function keyName(key: string): void { if (typeof key !== 'string' || key.includes('\0')) throw new TypeError('Record key must be a string without NUL') }
function physical(table: string): string { tableName(table); return `"u_workbench_${table}"` }
function literal(value: string): string { return `'${value.replaceAll("'", "''")}'` }
function stateMetadataSql(source: string, document = source): string {
  return `${document} -> '$.revision', ${document} -> '$.createdAt', ${document} -> '$.updatedAt',
    length(CAST(${source} AS BLOB)),length(CAST(${currentStateSql(source, document)} AS BLOB))`
}
function currentStateSql(_source: string, document = _source): string {
  return `json_remove(${document},'$.previousValue')`
}
function notificationMetadataSql(source: string): string {
  const stripped = `json_remove(${source},'$.value.body','$.value.bodyPreview','$.previousValue')`
  // SQLite substr uses Unicode code points; the full body remains unrestricted.
  return `CASE WHEN json_type(${source},'$.value.body')='text'
    THEN json_set(${stripped},'$.value.bodyPreview',substr(json_extract(${source},'$.value.body'),1,240))
    ELSE ${stripped} END`
}
function isEnvelope(raw: unknown): raw is Envelope {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const value = raw as Envelope
  return value.__dshWorkbenchRecord === 1 && typeof value.revision === 'string' && Number.isFinite(value.createdAt) && Number.isFinite(value.updatedAt) && Object.hasOwn(value, 'value')
}
function payload(raw: unknown): unknown {
  if (!isEnvelope(raw)) throw new TypeError('A canonical record envelope is required')
  return raw.value
}
function fieldValue(value: unknown, field: string): unknown {
  for (const part of field.split('.')) value = value && typeof value === 'object' ? (value as Record<string, unknown>)[part] : undefined
  return value
}
function isScalar(value: unknown): value is string | number | boolean | null { return value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value) }
function keyOrder(key: string): Buffer { return Buffer.from(key, 'utf16le').swap16() }
function prefixUpper(prefix: Buffer): Buffer | undefined {
  const upper = Buffer.from(prefix)
  for (let index = upper.length - 1; index >= 0; index--) if (upper[index]! < 255) { upper[index] = upper[index]! + 1; return upper.subarray(0, index + 1) }
  return undefined
}
function metadataExpression(field: string, alias = ''): string { return `json_extract(${alias}fields,${literal(`$.${JSON.stringify(field)}`)})` }
function fieldExpression(field: string, type = false): string {
  if (typeof field !== 'string' || !/^[A-Za-z_][A-Za-z0-9_-]*(\.[A-Za-z_][A-Za-z0-9_-]*)*$/.test(field)) throw new TypeError('Invalid record field path')
  if (INDEX_FIELD_SET.has(field)) return type ? metadataExpression(field, 'm.').replace('json_extract(', 'json_type(') : metadataExpression(field, 'm.')
  const path = field.split('.').map(part => `.${JSON.stringify(part)}`).join('')
  return `${type ? 'json_type' : 'json_extract'}(r.value,${literal(`$."value"${path}`)})`
}
function filterSql(filter: RecordFilter, params: SQLInputValue[]): string {
  if (!filter || typeof filter !== 'object') throw new TypeError('Invalid record filter')
  const expression = fieldExpression(filter.field), op = filter.op ?? 'eq'
  if (op === 'contains') {
    if (typeof filter.value !== 'string') throw new TypeError('contains requires text');
    params.push(filter.value);
    return `(${fieldExpression(filter.field, true)} IS 'text' AND instr(${expression},?)>0)`;
  }
  if (op === 'in') {
    if (!Array.isArray(filter.value) || !filter.value.every(isScalar)) throw new TypeError('in requires scalar values')
    if (!filter.value.length) return '0'
    // One bounded RPC value becomes one SQL parameter, independent of source
    // count. Avoid SQLite variable/expression limits without truncating matches.
    params.push(JSON.stringify(filter.value))
    const kind = typeof filter.value[0], type = fieldExpression(filter.field, true)
    if (['string', 'number', 'boolean'].includes(kind) && filter.value.every(value => typeof value === kind)) {
      const guard = kind === 'number' ? `${type} IN ('integer','real')` : kind === 'boolean' ? `${type} IN ('true','false')` : `${type} IS 'text'`
      return `(${expression} IN (SELECT atom FROM json_each(?)) AND ${guard})`
    }
    // json_each keeps true/false distinct from numeric 1/0. Missing metadata and
    // JSON null intentionally share null equality, as in scalar eq and Memory.
    return `EXISTS (SELECT 1 FROM json_each(?) AS allowed WHERE ${expression} IS allowed.atom AND (
      ${type} IS allowed.type OR (${type} IN ('integer','real') AND allowed.type IN ('integer','real'))
      OR (allowed.type='null' AND ${expression} IS NULL)))`
  }
  if (!['eq', 'ne', 'gt', 'gte', 'lt', 'lte'].includes(op)) throw new TypeError('Invalid record filter operator')
  const value = filter.value === undefined ? null : filter.value
  if (!isScalar(value)) throw new TypeError('Record filters require scalar values')
  params.push(typeof value === 'boolean' ? Number(value) : value)
  const comparison = `${expression} ${{ eq: 'IS', ne: 'IS NOT', gt: '>', gte: '>=', lt: '<', lte: '<=' }[op]} ?`
  if (value === null) return comparison
  const type = fieldExpression(filter.field, true)
  const guard = typeof value === 'boolean' ? `${type} IS ${literal(value ? 'true' : 'false')}`
    : typeof value === 'number' ? `${type} IN ('integer','real')` : `${type} IS 'text'`
  // IS makes absence/null comparisons deterministic. Other scalar comparisons preserve JSON types.
  return op === 'ne' ? `(${comparison} OR COALESCE((${guard}),0)=0)` : `(${comparison} AND ${guard})`
}
