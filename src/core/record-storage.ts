/** Durable raw-envelope storage. Implementations never retain cold payloads in the host. */
export interface RecordFilter {
  readonly field: string
  readonly op?: 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'in' | 'contains'
  readonly value: unknown
}
export interface RecordQuery {
  readonly prefix?: string
  /** Host-only namespace exclusions; values remain cold. */
  readonly excludePrefixes?: readonly string[]
  readonly keys?: readonly string[]
  readonly filters?: readonly RecordFilter[]
  /** OR of AND groups, intersected with filters and the key selectors. */
  readonly anyOf?: readonly (readonly RecordFilter[])[]
  /** Statistics only; count distinct non-null metadata values. */
  readonly distinct?: string
  /** Field ordering and its UTF-16 key tiebreaker use the same direction. */
  readonly orderBy?: { readonly field: string; readonly direction: 'asc' | 'desc' }
  readonly cursor?: string
  /** Exclusive position in a field-ordered stream, shared when merging selectors. */
  readonly orderAfter?: { readonly key: string; readonly value: string | number | null }
  /** Exclusive key cursor for the default UTF-16 key ordering. */
  readonly after?: string
  /** Host-only reverse traversal of a derived UTF-16 key index. */
  readonly keyDirection?: 'asc' | 'desc'
  readonly limit?: number
  /** Complete encoded response ceiling; callers may lower, never raise it. */
  readonly maxBytes?: number
  /** Ordinary collection queries use metadata fields only, before payload admission. */
  readonly indexedOnly?: true
}
export interface RecordStorageCheck {
  readonly table: string
  readonly key: string
  readonly expectedRevision: string | null
}
export interface RecordStorageWrite extends RecordStorageCheck {
  /** Raw canonical envelope. If a state envelope includes previousValue, it must be the payload at expectedRevision (as supplied by CoreStore), not an arbitrary undo hint. */
  readonly value?: unknown
  readonly delete?: true
}
/** Private SQLite worker transfer; canonical envelopes and ordinary storage callers keep previousValue. */
export interface RecordStorageTransferWrite extends RecordStorageWrite {
  /** Resolve the prior state payload under the same transaction and expectedRevision check. */
  readonly capturePreviousState?: true
}
export interface RecordStoragePage {
  readonly rows: readonly { readonly key: string; readonly value: unknown }[]
  readonly nextCursor?: string
}
/** bytes measures JSON payload bytes; note_db measures its inner private value. */
export interface RecordStorageStats { readonly rows: number; readonly bytes: number; readonly distinct?: number }
/** State directory entry, without current or previous payloads. */
export interface StateRecordMetadata {
  readonly revision: string
  readonly createdAt: number
  readonly updatedAt: number
  /** Complete stored UTF-8 JSON envelope, including any previousValue. */
  readonly bytes: number
  /** UTF-8 JSON returned by getStateRecord, excluding envelope history. */
  readonly currentBytes: number
}
/** Fixed desktop fields only. No state body, business collections or undo payload. */
export interface StateDisplayFields { readonly summary?: string; readonly previewKey?: string }
export interface StateDisplayRecord { readonly revision: string; readonly value: StateDisplayFields }
export type RecordBatchResult = PromiseSettledResult<unknown | undefined> | {readonly status: 'deferred'}
export interface RecordStorage {
  readonly ready: Promise<void>
  getRecord(table: string, key: string): Promise<unknown | undefined>
  /** Optional bounded bulk read. Results correspond to the requested keys. */
  getRecords?(table: string, keys: readonly string[]): Promise<readonly RecordBatchResult[]>
  getStateRecords?(keys: readonly string[]): Promise<readonly RecordBatchResult[]>
  /** Current state envelope only; getRecord still returns full durable history. */
  getStateRecord(key: string): Promise<unknown | undefined>
  getStateDisplay(key: string): Promise<StateDisplayRecord | undefined>
  loadTables(tables: readonly string[]): Promise<{ tables: Record<string, Record<string, unknown>>; global: unknown }>
  /** Metadata-only directory; payloads remain in storage until requested. */
  loadStateMetadata(): Promise<Record<string, StateRecordMetadata>>
  /** Raw notification envelopes without bodies/previousValue; derived previews stay bounded. */
  loadNotificationMetadata(): Promise<Record<string, unknown>>
  queryRecords(table: string, query?: RecordQuery): Promise<RecordStoragePage>
  /** Validate a read set inside one storage snapshot, without writing. */
  checkRecords(checks: readonly RecordStorageCheck[]): Promise<void>
  commit(writes: readonly RecordStorageWrite[], checks?: readonly RecordStorageCheck[]): Promise<void>
  executionReferences(): Promise<readonly string[]>
  stats(table: string, query?: RecordQuery): Promise<RecordStorageStats>
  /** Internal offline maintenance only; raw JSON chunks never decode the full record. */
  readRecordChunk?(table: string, key: string, offset: number): Promise<{ base64: string; bytes: number; total: number } | undefined>
  close(): Promise<void>
}

/** Kept independent of CoreStore so worker imports cannot pull host code into SQLite. */
export const RECORD_STORAGE_TABLES = [
  'desktops', 'connections', 'records', 'notes', 'states', 'canvas_groups', 'canvas_layouts',
  'schedules', 'notifications', 'sessions', 'suggestions', 'observations', 'note_db', 'remote_access',
] as const
