import { isDeepStrictEqual } from 'node:util';
import { nextRecordRevision as nextRevision } from './record-revision';
import { isTurnStorageRead } from './turn-storage';
import { scheduleActionOrigin } from '../execution/schedule-origin';
import { provisionalConversationTitle } from '../conversation-title';
import { HttpError } from '../http/status-error';
import { StatePayloadCache, immutableJsonSizer } from './state-payload-cache';
import { QueryDependencies, indexedValue, dependencyKey } from './query-dependencies';
import { admitRecordValue, RECORD_PAGE_BYTES, RecordBudgetError } from './record-budget';
import { RECORD_STORAGE_TABLES, type RecordQuery, type RecordFilter, type RecordStorageStats, type StateRecordMetadata, type StateDisplayFields } from './record-storage';
import { isSessionInputNotificationKey, notificationKind, plainSummary } from '../notification-semantics';
import { CanvasStore } from './canvas-store';
import {
  activeExecutionStatus,
  executionIndexSnapshot,
  normalizeExecutionRetention,
  type ExecutionIndex,
  type ExecutionRetentionOptions,
} from './execution-retention';
import {
  memoryExecutionStoreFor,
  type ExecutionIdentity,
  type ExecutionMeta,
  type ExecutionMetaPage,
  type ExecutionQuery,
  type ExecutionStoreChange,
  type ExecutionStoreLike,
  type FailureGroupQuery,
  type RecentRunEvent,
  type RunEventQuery,
} from './execution-store';
import { defaultNotePalette, randomNotePalette, type FailureGroup, type RunEvent, type RunEventDraft } from '@dsh-workbench/runtime/internal';
import { NoteIndex } from './note-index';
import { SessionCountIndex } from './session-count-index';
import { isListedSession } from '../session-list-visibility';
import { NoteStore } from './note-store';
import {
  isClearedNotification,
  encodeNotificationCursor,
  normalizeNotificationRetention,
  NotificationIndex,
  type NotificationIndexQuery,
  type NotificationPage,
  type NotificationRetentionOptions,
  type NormalizedNotificationRetention,
} from './notification-index';
import { applyPatch } from './record-patch';
import { currentDevice, currentRequestCaller, originWithDevice } from './request-origin';
import { CoreRecordNotFoundError, CoreStoreClosedError, RevisionConflictError } from './store-errors';
import { nextDueAt, validateScheduleRule } from './timezone';
import type { CloudProducer } from '../cloud-quiescence';
import type {
  ExecutionRef,
  JsonValue,
  KvUnitLike,
  NoteRecord,
  NotificationInput,
  NotificationRecord,
  NotificationMetadata,
  RecordChange,
  RecordSnapshot,
  RecordWriteOptions,
  RecordCommitWrite,
  RecordCommitScope,
  RecordCommitOptions,
  ScheduleInput,
  ScheduleRecord,
  SessionRef,
  SubscriptionCallback,
  SubscriptionEvent,
  SubscriptionOptions,
} from './types';

/** Restore the eligibility consumed by a dispatch claim, including a deferred event wake. */
export function rearmScheduleOccurrence(schedule: ScheduleRecord, dueAt: number): ScheduleRecord {
  const { consumedAt: _consumedAt, ...rest } = schedule
  const trigger = rest.trigger
  return {
    ...rest,
    dueAt,
    ...(trigger?.pending === false && trigger.declaration.kind !== 'schedule' ? { trigger: { ...trigger, pending: true } } : {}),
  }
}

/** Retry the same clock occurrence at most twice, yielding to the next regular occurrence. */
export function scheduleRetryAt(schedule: ScheduleRecord, finishedAt: number): number | undefined {
  const attempt = schedule.dispatch?.retryAttempt ?? 0
  if (attempt >= 2 || schedule.trigger && schedule.trigger.declaration.kind !== 'schedule') return undefined
  const retryAt = finishedAt + 60_000 * 2 ** attempt
  if (schedule.when.every === 'once' || retryAt < schedule.dueAt) return retryAt
  return undefined
}

/** Keep earlier names when callers save or rename the same conversation. */
function sessionTitleHistory(current: SessionRef | undefined, next: Partial<SessionRef>): Pick<SessionRef, 'previousTitles'> {
  const title = next.title ?? current?.title;
  const names = [...new Set([...(current?.previousTitles ?? []), ...(next.previousTitles ?? []), ...(current?.title ? [current.title] : [])])]
    .filter(name => name !== title);
  return names.length ? {previousTitles: names} : {};
}

const ENVELOPE_MARKER = '__dshWorkbenchRecord'
const ENVELOPE_VERSION = 1
const COMMIT_PREFIX = 'core:record-commit:'
const COLD_TABLES = new Set(['records', 'note_db'])
const matchesCommitScope = (scope: RecordCommitScope, table: string, key: string) => scope.table === table
  && (scope.key === key || scope.prefix !== undefined && key.startsWith(scope.prefix))

interface PersistedEnvelope {
  readonly provisionalFor?: string
  readonly previousValue?: JsonValue
  readonly origin?: RecordWriteOptions['origin'];
  readonly [ENVELOPE_MARKER]: typeof ENVELOPE_VERSION
  readonly value: JsonValue
  readonly revision: string
  readonly createdAt: number
  readonly updatedAt: number
}

interface InternalCell {
  provisionalFor?: string
  previousValue?: JsonValue
  origin?: RecordWriteOptions['origin'];
  value: JsonValue
  revision: string
  createdAt: number
  updatedAt: number
}

export interface CoreStoreOptions {
  /** Idle canonical payload budget; active callers own their snapshots independently. */
  readonly stateCache?: { readonly maxEntries?: number; readonly maxBytes?: number }
  /** Clock used for record metadata and deterministic tests. */
  readonly now?: () => number
  /** Injectable ID source for notes, groups, and other generated records. */
  readonly idFactory?: () => string
  /** Subscriber failures do not reject a committed write. */
  readonly onSubscriberError?: (error: unknown) => void
  /** Optional bounds for the durable execution history. */
  readonly executionRetention?: ExecutionRetentionOptions
  /**
   * Bounds for history that a producer explicitly marked cleared. Archive is
   * only acknowledgement and is never eligible for this cleanup. Omit to use
   * the conservative 30-day/1000-record defaults; pass false to disable it.
   */
  readonly notificationRetention?: NotificationRetentionOptions | false
  /** Dedicated execution database client; executions never enter record storage. */
  readonly executionStore?: ExecutionStoreLike
  /**
   * Called when one write spends at least `slowWriteMs` (default 20) on preparation and end-to-end persistence latency: copying the value and
   * committing it through the storage worker. This is not a CPU-time measure. It names the record that has grown too large.
   */
  readonly onSlowWrite?: (write: SlowWrite) => void
  readonly slowWriteMs?: number
}

/** Write times kept per state for write-rate feedback. */
const ACTIVITY_KEPT = 200
const EXECUTION_PRUNE_INTERVAL_MS = 60_000

/** One write whose preparation and end-to-end persistence exceeded the latency threshold. */
export interface SlowWrite {
  readonly table: string
  readonly key: string
  /** Committed revision, when supplied by the store; older producers may omit it. */
  readonly revision?: string
  /** Lazily measured once from the immutable committed value, before a later update can replace it. */
  readonly valueBytes: number
  /** Copying and freezing the new value. */
  readonly prepareMs: number
  /** Elapsed storage commit latency, including worker, queue and disk waits; not main-thread CPU time. */
  readonly persistMs: number
}

// The index/retention shapes keep their historical home on this module.
export type { ExecutionIndex, ExecutionRetentionOptions } from './execution-retention';
export type { NotificationRetentionOptions } from './notification-index';
export { CoreRecordNotFoundError, CoreStoreClosedError, RevisionConflictError } from './store-errors';
export { nextDueAt, validateScheduleRule } from './timezone';


interface InternalSubscription {
  readonly id: number
  readonly target: SubscriptionOptions
  readonly callback: SubscriptionCallback
  active: boolean
  inFlight: boolean
  scheduled: boolean
  readonly snapshotOnly: boolean
  dirty: boolean
  pending: RecordChange[]
}

/**
 * One indexed transactional store. Small metadata remain resident; canonical state
 * payloads use a bounded idle cache. Generic records and private note databases
 * are read on demand without a host cache. Per-key queues serialize updaters; SQLite enforces CAS and atomic batches.
 * Only durable commits publish snapshots and invalidate query dependencies.
 */
export class CoreStore {
  readonly dependencies = new QueryDependencies();
  readonly ready: Promise<void>

  private readonly unit: KvUnitLike
  private readonly now: () => number
  private readonly idFactory: () => string
  private readonly onSubscriberError?: (error: unknown) => void
  private readonly onSlowWrite?: (write: SlowWrite) => void
  private readonly activity = new Map<string, { writes: number[]; unchanged: number }>()
  private readonly startedAt = Date.now()
  private readonly slowWriteMs: number
  private readonly executionRetention?: Required<ExecutionRetentionOptions>
  private readonly notificationRetention?: NormalizedNotificationRetention
  private readonly executionStore: ExecutionStoreLike
  private unsubscribeExecutionStore?: () => void
  private readonly noteIndex = new NoteIndex()
  private readonly sessionCountIndex = new SessionCountIndex()
  private readonly sessionJournalEpoch = crypto.randomUUID()
  private sessionJournalReady = false
  private sessionJournalSequence = 0
  private sessionJournal: Array<{sequence:number;id:string;before?:{at:number;listed:boolean;recent:boolean;hasMessages:boolean;searchText:string[];desktopId?:string;noteId?:string}}> = []
  private readonly notes = new NoteStore(this, this.noteIndex, () => this.now(), () => this.idFactory())
  private readonly canvas = new CanvasStore(this, () => this.now(), () => this.idFactory())
  private readonly notificationIndex = new NotificationIndex()
  private notificationGeneration = 0
  private readonly stateMetadata = new Map<string, StateRecordMetadata>()
  private readonly stateReads = new Set<Promise<unknown>>()
  private readonly notificationReads = new Set<Promise<unknown>>()
  private readonly coldReads = new Set<Promise<unknown>>()
  private readonly statePublications = new Map<string, Promise<void>>()
  private readonly stateLoads = new Map<string, Promise<InternalCell | undefined>>()
  private readonly recordLoads = new Map<string, Promise<InternalCell | undefined>>()
  private readonly recordBatches = new Map<string, Array<{key: string; resolve: (value: InternalCell | undefined) => void; reject: (error: unknown) => void}>>()
  private stateBatch: Array<{key:string; resolve:(value:unknown)=>void; reject:(error:unknown)=>void}> | undefined
  private readonly stateCache: StatePayloadCache<InternalCell>
  private readonly stateSize = immutableJsonSizer()
  private stateGeneration = 0
  private readonly tables = new Map<string, Map<string, InternalCell>>()
  private readonly recordQueues = new Map<string, Promise<void>>()
  private commitTail: Promise<void> = Promise.resolve()
  private readonly commitBarriers = new Set<readonly RecordCommitScope[]>()
  private publication: Promise<void> | undefined
  private readonly pendingWrites = new Set<Promise<unknown>>()
  private readonly pendingSubscriberTasks = new Set<Promise<void>>()
  private readonly subscriptions = new Map<number, InternalSubscription>()
  private nextSubscriptionId = 1
  private idCounter = 0
  private closed = false
  private closing = false
  private closePromise: Promise<void> | undefined
  private executionPruneQueue: Promise<void> = Promise.resolve()
  private executionPruneTimer?: ReturnType<typeof setTimeout>
  private executionPruneScheduled = false
  private executionPrunePending = false
  private executionPruneActive = false
  private executionPruneCount = 0
  private notificationPruneQueue?: Promise<void>
  private notificationPrunePending = false
  private parkPaused = false
  private initialized = false
  private lastSequence = 0

  readonly quiescence: CloudProducer = {
    pause: () => this.pauseForPark(),
    inspect: () => this.parkSnapshot(),
    resume: () => this.resumeFromPark(),
  }

  constructor(unit: KvUnitLike, options: CoreStoreOptions = {}) {
    this.unit = unit
    this.stateCache = new StatePayloadCache({ maxEntries: options.stateCache?.maxEntries ?? 128, maxBytes: options.stateCache?.maxBytes ?? 32 * 1024 * 1024 })
    this.now = options.now ?? Date.now
    this.idFactory = options.idFactory ?? (() => this.makeId())
    this.onSubscriberError = options.onSubscriberError
    this.onSlowWrite = options.onSlowWrite
    this.slowWriteMs = options.slowWriteMs ?? 20
    this.executionRetention = normalizeExecutionRetention(options.executionRetention)
    this.notificationRetention = normalizeNotificationRetention(options.notificationRetention)
    this.executionStore = options.executionStore ?? memoryExecutionStoreFor(unit)
    this.ready = this.initialize()
  }

  static async open(unit: KvUnitLike, options: CoreStoreOptions = {}): Promise<CoreStore> {
    const store = new CoreStore(unit, options)
    await store.ready
    return store
  }

  /** Create a store immediately; await `ready` before using it. */
  static create(unit: KvUnitLike, options: CoreStoreOptions = {}): CoreStore {
    return new CoreStore(unit, options)
  }

  /** Read a record after the initial durable snapshot has been recovered. */
  async readRecord<T = unknown>(table: string, key: string): Promise<RecordSnapshot<T> | undefined> {
    await this.ready
    this.ensureOpen()
    this.dependencies.record(table, key)
    if (table === 'executions') {
      return await this.executionStore.getExecution(key) as RecordSnapshot<T> | undefined
    }
    await this.waitForPublication()
    return this.snapshotOf<T>(await this.readCell(table, key), table, key)
  }

  /**
   * Read a record only when its revision moved past the caller's copy.
   *
   * The revision check and the snapshot clone happen in the same turn while
   * the cached cell is still private to this store. This lets callers answer a
   * repeated state read with metadata alone instead of cloning and serialising
   * a large JSON value that has not changed.
   */
  async readRecordIfRevision<T = unknown>(
    table: string,
    key: string,
    knownRevision?: string,
  ): Promise<{
    readonly revision?: string
    readonly unchanged: boolean
    readonly snapshot?: RecordSnapshot<T>
  }> {
    await this.ready
    this.ensureOpen()
    if (table === 'executions') {
      throw new TypeError('Execution reads require getExecution or getExecutionMeta')
    }
    this.dependencies.record(table, key)
    await this.waitForPublication()
    if (table === 'states' && (this.publication || this.statePublications.has(key))) await this.waitForStatePublication(key)
    const metadata = table === 'states' ? this.stateMetadata.get(key) : undefined
    if (metadata && knownRevision !== undefined && metadata.revision === knownRevision) return { revision: metadata.revision, unchanged: true }
    const cell = await this.readCell(table, key)
    if (cell && knownRevision !== undefined && cell.revision === knownRevision) {
      return { revision: cell.revision, unchanged: true }
    }
    return {
      revision: cell?.revision,
      unchanged: false,
      snapshot: this.snapshotOf<T>(cell, table, key),
    }
  }

  /**
   * What recent writes did to one state: the version before the last write,
   * when the last writes happened and how many writes changed nothing. Kept
   * in memory since this process started; for size and write-rate feedback.
   */
  async stateActivity(ref: string): Promise<{ value?: JsonValue; previousValue?: JsonValue; writes: readonly number[]; unchanged: number; since: number }> {
    await this.ready
    this.ensureOpen()
    await this.waitForPublication()
    const cell = await this.readCell('states', ref, true)
    const activity = this.activity.get(ref)
    return { value: cell?.value, previousValue: cell?.previousValue, writes: [...(activity?.writes ?? [])], unchanged: activity?.unchanged ?? 0, since: this.startedAt }
  }

  private noteActivity(table: string, key: string, changed: boolean): void {
    if (table !== 'states') return
    let activity = this.activity.get(key)
    if (!activity) this.activity.set(key, activity = { writes: [], unchanged: 0 })
    if (!changed) { activity.unchanged++; return }
    activity.writes.push(this.now())
    if (activity.writes.length > ACTIVITY_KEPT) activity.writes.splice(0, activity.writes.length - ACTIVITY_KEPT)
  }

  /** Framework hot-table list, preserving historical locale key order. */
  async listRecords<T = unknown>(table: string, selection: {
    index?: { field: string; value: unknown }; indexes?: readonly { field: string; value: unknown }[];
    keys?: readonly string[]; prefix?: string; filters?: readonly RecordFilter[];
    where?: (value: Readonly<T>) => boolean;
  } = {}): Promise<readonly RecordSnapshot<T>[]> {
    await this.ready
    this.ensureOpen()
    await this.waitForPublication()
    if (table === 'executions') throw new TypeError('Execution reads require getExecution or getExecutionMeta')
    if (COLD_TABLES.has(table)) throw new TypeError('Cold collections require a bounded page or the internal maintenance iterator')
    const indexes = selection.indexes ?? (selection.index ? [selection.index] : undefined)
    const query: RecordQuery = { keys: selection.keys, prefix: selection.prefix, filters: selection.filters,
      ...(indexes ? { anyOf: indexes.map(index => [{ field: index.field, value: index.value }]) } : {}) }
    this.trackQuery(table, query)
    // Compile OR selectors once so unrelated rows check each field, not every
    // selected value. Keep the original selectors above for exact dependencies.
    const groupedIndexes = new Map<string, Set<unknown>>()
    indexes?.forEach(({ field, value }) => {
      let values = groupedIndexes.get(field)
      if (!values) groupedIndexes.set(field, values = new Set())
      values.add(value)
    })
    const indexGroups = [...groupedIndexes]
    const read = async () => {
      let records: RecordSnapshot<T>[]
      {
        const tableRows = table === 'states' ? this.stateMetadata : this.tables.get(table)
        let entries = selection.keys === undefined ? [...tableRows?.entries() ?? []]
          : selection.keys.flatMap(key => { const cell = tableRows?.get(key); return cell ? [[key, cell] as const] : [] })
        if (table === 'notifications' || table === 'states') {
          const hydrated: (readonly [string, InternalCell])[] = []
          for (const [key] of entries) {
            if (selection.prefix && !key.startsWith(selection.prefix)) continue
            const cell = await this.readCell(table, key)
            if (cell) hydrated.push([key, cell])
          }
          entries = hydrated
        }
        records = (entries as (readonly [string, InternalCell])[]).filter(([key, cell]) => (!selection.prefix || key.startsWith(selection.prefix))
          && (!indexes || indexGroups.some(([field, values]) => {
            const value = indexedValue(cell.value, field)
            // Set.has uses SameValueZero; strict equality never matches NaN.
            return value === value && values.has(value)
          }))
          && (!selection.filters || selection.filters.every(filter => matchesFilter(cell.value, filter)))
          && (!selection.where || selection.where(cell.value as Readonly<T>)))
          .map(([key, cell]) => this.snapshotOf<T>(cell, table, key)!)
      }
      return records.sort((a, b) => a.key.localeCompare(b.key))
    }
    return table === 'notifications' || table === 'states' ? this.hydratedSnapshot(table, read) : read()
  }

  /** Indexed keyset page; only selected payloads cross the worker boundary. */
  async queryRecords<T = unknown>(table: string, query: RecordQuery = {}): Promise<{ readonly rows: readonly RecordSnapshot<T>[]; readonly nextCursor?: string }> {
    await this.ready
    this.ensureOpen()
    await this.waitForPublication()
    if (table === 'executions') throw new TypeError('Execution lists require queryExecutionMeta')
    this.trackQuery(table, query)
    const page = await this.unit.queryRecords(table, query)
    return { rows: page.rows.map(row => this.snapshotOf<T>(this.fromStored(row.value), table, row.key)!),
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) }
  }

  /** Query completion validates all RPC reads in one SQLite snapshot. */
  async checkRecords(checks: readonly import('./record-storage').RecordStorageCheck[]): Promise<void> {
    await this.ready; this.ensureOpen(); await this.waitForPublication()
    await this.unit.checkRecords(checks)
  }

  /** Explicit streaming bulk operation for recovery, export and migrations. */
  async *scanRecords<T = unknown>(table: string, query: Omit<RecordQuery, 'cursor'> = {}): AsyncGenerator<RecordSnapshot<T>> {
    let cursor: string | undefined
    let remaining = query.limit
    do {
      const pageLimit = remaining !== undefined ? Math.min(remaining, 1000) : 1000
      const page = await this.queryRecords<T>(table, { ...query, limit: pageLimit, cursor })
      for (const row of page.rows) yield row
      if (remaining !== undefined) {
        remaining -= page.rows.length
        if (remaining <= 0) break
      }
      cursor = page.nextCursor
    } while (cursor)
  }

  async statRecords(table: string, query: RecordQuery = {}): Promise<RecordStorageStats> {
    await this.ready
    this.ensureOpen()
    await this.waitForPublication()
    this.trackQuery(table, query)
    return this.unit.stats(table, query)
  }

  /** Internal offline maintenance: read raw persisted JSON without decoding a large value.
   * Stop writers or open a verified SQLite backup before iterating. Not in the extension host.
   */
  async *exportRecordChunks(table: string, key: string): AsyncGenerator<Uint8Array> {
    await this.ready; this.ensureOpen(); await this.waitForPublication()
    if (!this.unit.readRecordChunk) throw new TypeError('Record storage does not support raw export')
    let offset = 0
    while (true) {
      const chunk = await this.unit.readRecordChunk(table, key, offset)
      if (!chunk) return
      if (!chunk.bytes && offset < chunk.total) throw new Error('Record export did not advance')
      if (chunk.bytes) yield Buffer.from(chunk.base64, 'base64')
      offset += chunk.bytes
      if (offset >= chunk.total) return
    }
  }

  private trackQuery(table: string, query: RecordQuery): void {
    if (query.keys) for (const key of query.keys) this.dependencies.record(table, key)
    if (query.prefix !== undefined) {
      // Every possible result is inside this key range, including future
      // members and rows moving across a page cursor. Separate owner/filter
      // index dependencies would OR in changes outside that range.
      this.dependencies.prefix(table, query.prefix)
      return
    }
    const equalities = [...(query.filters ?? []), ...(query.anyOf ?? []).flat()].filter(filter => !filter.op || filter.op === 'eq' || filter.op === 'in')
    for (const filter of equalities) for (const value of filter.op === 'in' ? filter.value as readonly unknown[] : [filter.value])
      this.dependencies.index(table, filter.field, value)
    if (!query.keys && query.prefix === undefined && !equalities.length) this.dependencies.collection(table)
  }

  /** Committed state update time without loading or cloning its payload. */
  async readStateUpdatedAt(key: string): Promise<number | undefined> {
    await this.ready
    this.ensureOpen()
    this.dependencies.record('states', key)
    await this.waitForStatePublication(key)
    return this.stateMetadata.get(key)?.updatedAt
  }

  /** Fixed desktop fields, fenced by the same committed state directory as full reads. */
  async readStateDisplay(key: string, fields: readonly ('summary' | 'preview')[] = ['summary', 'preview']): Promise<RecordSnapshot<StateDisplayFields> | undefined> {
    await this.ready
    this.ensureOpen()
    this.dependencies.existence('states', key)
    for (const field of fields) this.dependencies.read(dependencyKey('field', 'states', key, field))
    const read = (async () => {
      while (true) {
        await this.waitForStatePublication(key)
        const metadata = this.stateMetadata.get(key)
        if (!metadata) return undefined
        const result = await this.unit.getStateDisplay(key)
        await this.waitForStatePublication(key)
        if (this.stateMetadata.get(key) !== metadata) continue
        if (!result || result.revision !== metadata.revision) throw new Error(`State storage changed outside its owner: ${key}`)
        return this.dependencies.metadata('states', key, { table: 'states', key, value: result.value,
          revision: metadata.revision, createdAt: metadata.createdAt!, updatedAt: metadata.updatedAt! })
      }
    })()
    this.stateReads.add(read)
    void read.then(() => this.stateReads.delete(read), () => this.stateReads.delete(read))
    return read
  }

  /** Read one record through a projection without cloning its full value. */
  async readProjected<T = unknown, P = unknown>(
    table: string,
    key: string,
    project: (value: Readonly<T>) => P,
  ): Promise<RecordSnapshot<P> | undefined> {
    await this.ready
    this.ensureOpen()
    if (table === 'executions') {
      throw new TypeError('Execution reads require getExecution or getExecutionMeta')
    }
    this.dependencies.existence(table, key)
    await this.waitForPublication()
    const cell = await this.readCell(table, key)
    return cell === undefined
      ? undefined
      : this.dependencies.metadata(table, key, this.snapshotProjected(cell, table, key, value => project(this.dependencies.project(table, key, value as Readonly<T>))))
  }

  /**
   * Read a table through a small projection. The projector receives the
   * in-memory value for property reads, while only its returned value is cloned
   * into the public snapshot. This is the important distinction for large
   * execution rows: input/result are never copied when a caller only needs
   * status or timestamps.
   */
  async listProjected<T = unknown, P = unknown>(
    table: string,
    project: (value: Readonly<T>) => P,
  ): Promise<readonly RecordSnapshot<P>[]> {
    await this.ready
    this.ensureOpen()
    if (table === 'executions') {
      throw new TypeError('Execution lists require queryExecutionMeta and bounded detail reads')
    }
    await this.waitForPublication()
    if (COLD_TABLES.has(table)) throw new TypeError('Cold collections require a bounded page or the internal maintenance iterator')
    this.dependencies.members(table)
    if (table === 'notifications' || table === 'states') return this.hydratedSnapshot(table, async () => {
      const entries = [...(table === 'states' ? this.stateMetadata : this.tables.get(table) ?? new Map()).entries()].sort(([a], [b]) => a.localeCompare(b))
      const records: RecordSnapshot<P>[] = []
      for (const [key] of entries) {
        const cell = await this.readCell(table, key)
        if (cell) records.push(this.dependencies.metadata(table, key, this.snapshotProjected(cell, table, key, value => project(this.dependencies.project(table, key, value as Readonly<T>)))))
      }
      return records
    })
    const entries = [...(this.tables.get(table)?.entries() ?? [])].sort(([a], [b]) => a.localeCompare(b))
    const records = entries
      .map(([key, cell]) => this.dependencies.metadata(table, key, this.snapshotProjected(cell, table, key, value => project(this.dependencies.project(table, key, value as Readonly<T>))) as RecordSnapshot<P>))
    return records
  }

  /** Internal tooling only; normal consumers have pages and domain-specific lists. */
  async readAll(): Promise<Readonly<Record<string, readonly RecordSnapshot[]>>> {
    await this.ready
    this.ensureOpen()
    const result: Record<string, readonly RecordSnapshot[]> = Object.create(null) as Record<
      string,
      readonly RecordSnapshot[]
    >
    for (const table of new Set([...RECORD_STORAGE_TABLES, ...this.tables.keys()])) {
      if (COLD_TABLES.has(table)) {
        const rows: RecordSnapshot[] = []
        for await (const row of this.scanRecords(table)) rows.push(row)
        result[table] = rows
      } else result[table] = await this.listRecords(table)
    }
    return result
  }

  /**
   * Persist one arbitrary JSON record with an optional optimistic revision
   * check.  The check and the durable write occur in the record's serialized
   * chain, so racing callers cannot both commit the same base revision.
   */
  async writeRecord<T = unknown>(
    table: string,
    key: string,
    value: T,
    options: RecordWriteOptions = {},
  ): Promise<RecordSnapshot<T>> {
    const caller = currentRequestCaller()
    if (table === 'executions') {
      throw new TypeError('Use saveExecution for execution records')
    }
    const copyStarted = performance.now()
    if (COLD_TABLES.has(table)) admitRecordValue(table, key, value, originWithDevice(options.origin))
    const checkedValue = cloneJson(value)
    const copyMs = performance.now() - copyStarted
    this.dependencies.assertWritable()
    return this.enqueue(table, key, async () => {
      this.ensureOpen()
      const previous = await this.readCell(table, key)
      this.assertExpected(table, key, previous, options)
      const now = this.now()
      const adoptStarted = performance.now()
      const value = adoptJson(previous?.value, checkedValue as unknown as JsonValue)
      // Equal ordinary writes are no-ops; explicitly claiming provisional data consumes its creation marker.
      if (previous && value === previous.value && previous.provisionalFor === options.provisionalFor) { this.noteActivity(table, key, false); return this.snapshotOf<T>(previous, table, key)! }
      const next: InternalCell = {
        ...(options.provisionalFor ? { provisionalFor: options.provisionalFor } : {}),
        ...(table === 'states' && previous ? { previousValue: previous.value } : {}),
        ...(originWithDevice(options.origin) ? { origin: freezeJson(cloneJson(originWithDevice(options.origin))) } : {}),
        value,
        revision: nextRevision(previous?.revision, now, ++this.lastSequence),
        createdAt: previous?.createdAt ?? now,
        updatedAt: now,
      }
      return this.publishState(table, key, async () => {
        await this.persist(table, key, next, copyMs + performance.now() - adoptStarted, previous?.revision ?? null)
        this.setCell(table, key, next)
        this.noteActivity(table, key, true)
        const current = this.snapshotOf<T>(next, table, key)!
        this.emit({
          table,
          key,
          ...(caller ? { caller } : {}),
          revision: next.revision,
          previous: this.snapshotOf(previous, table, key),
          current: current as RecordSnapshot,
        }, { before: previous?.value, after: next.value })
        return current
      })
    })
  }

  /**
   * Run a synchronous or asynchronous updater inside the same per-record
   * chain.  The updater receives a private mutable copy of the current value;
   * every other read returns the frozen stored value.
   */
  async updateRecord<T = unknown>(
    table: string,
    key: string,
    updater: (
      value: T | undefined,
      current: RecordSnapshot<T> | undefined,
    ) => T | Promise<T>,
    options: RecordWriteOptions = {},
  ): Promise<RecordSnapshot<T>> {
    const caller = currentRequestCaller()
    if (table === 'executions') {
      throw new TypeError('Use updateExecution for execution records')
    }
    this.dependencies.assertWritable()
    return this.enqueue(table, key, async () => {
      this.ensureOpen()
      const previous = await this.readCell(table, key)
      this.assertExpected(table, key, previous, options)
      const draft = options.adopt ? this.snapshotOf<T>(previous, table, key) : this.draftOf<T>(previous, table, key)
      const nextValue = await updater(
        draft?.value,
        draft,
      )
      if (nextValue === undefined) {
        throw new TypeError('A durable record value cannot be undefined')
      }
      const prepareStarted = performance.now()
      if (COLD_TABLES.has(table)) admitRecordValue(table, key, nextValue, originWithDevice(options.origin))
      const checkedValue = (options.adopt ? nextValue : cloneJson(nextValue)) as unknown as JsonValue
      const now = this.now()
      const value = adoptJson(previous?.value, checkedValue)
      if (previous && value === previous.value && previous.provisionalFor === options.provisionalFor) { this.noteActivity(table, key, false); return this.snapshotOf<T>(previous, table, key)! }
      const next: InternalCell = {
        ...(options.provisionalFor ? { provisionalFor: options.provisionalFor } : {}),
        ...(table === 'states' && previous ? { previousValue: previous.value } : {}),
        ...(originWithDevice(options.origin) ? { origin: freezeJson(cloneJson(originWithDevice(options.origin))) } : {}),
        value,
        revision: nextRevision(previous?.revision, now, ++this.lastSequence),
        createdAt: previous?.createdAt ?? now,
        updatedAt: now,
      }
      return this.publishState(table, key, async () => {
        await this.persist(table, key, next, performance.now() - prepareStarted, previous?.revision ?? null)
        this.setCell(table, key, next)
        this.noteActivity(table, key, true)
        const current = this.snapshotOf<T>(next, table, key)!
        this.emit({
          table,
          key,
          ...(caller ? { caller } : {}),
          revision: next.revision,
          previous: this.snapshotOf(previous, table, key),
          current: current as RecordSnapshot,
        }, { before: previous?.value, after: next.value })
        return current
      })
    })
  }

  async deleteRecord(
    table: string,
    key: string,
    options: RecordWriteOptions = {},
  ): Promise<boolean> {
    const caller = currentRequestCaller()
    this.dependencies.assertWritable()
    if (table === 'executions') {
      return this.trackExecutionWrite(() => this.executionStore.deleteExecution(key, options.expectedRevision))
    }
    return this.enqueue(table, key, async () => {
      this.ensureOpen()
      const previous = await this.readCell(table, key)
      this.assertExpected(table, key, previous, options)
      if (!previous) return false
      return this.publishState(table, key, async () => {
        await this.unit.commit([{ table, key, delete: true, expectedRevision: previous.revision }])
        this.deleteCell(table, key)
        this.emit({
          table,
          key,
          ...(caller ? { caller } : {}),
          revision: previous.revision,
          previous: this.snapshotOf(previous, table, key),
          current: undefined,
        }, { before: previous.value, after: undefined })
        return true
      })
    })
  }

  /**
   * Publish mixed metadata/private data in one SQLite transaction. A short
   * scope barrier drains accepted writers, verifies revisions, and rejects
   * new conflicting writes. Readers wait only across durable publication;
   * no host cache or subscription can expose a partial committed generation.
   */
  async commitRecords(writes: readonly RecordCommitWrite[], options: RecordCommitOptions = {}): Promise<readonly (RecordSnapshot | undefined)[]> {
    const caller = currentRequestCaller()
    this.dependencies.assertWritable()
    await this.ready
    this.ensureOpen()
    const scopes: RecordCommitScope[] = [...(options.scopes ?? []), ...[...writes, ...(options.checks ?? [])].map(({ table, key }) => ({ table, key }))]
    if (scopes.some(scope => scope.key === undefined && scope.prefix === undefined)) throw new TypeError('Commit scopes need a key or prefix')
    const locators = writes.map(row => `${row.table}\u0000${row.key}`)
    if (new Set(locators).size !== locators.length || writes.some(row => row.table === 'executions' || row.table === 'records' && row.key.startsWith(COMMIT_PREFIX)))
      throw new TypeError('Invalid multi-record publication')
    const checked = writes.map(row => ({ ...row, ...(row.delete ? {} : { value: cloneJson(row.value) }) }))
    const previousCommit = this.commitTail
    const earlier = [...this.recordQueues].filter(([locator]) => {
      const [table, key] = locator.split('\u0000'); return scopes.some(scope => matchesCommitScope(scope, table!, key!))
    }).map(([, queue]) => queue)
    this.commitBarriers.add(scopes)
    const run = previousCommit.then(async () => {
      await Promise.all(earlier)
      this.ensureOpen()
      const beforeCells = new Map<string, InternalCell | undefined>()
      for (const row of [...writes, ...(options.checks ?? [])]) {
        const before = await this.readCell(row.table, row.key)
        this.assertExpected(row.table, row.key, before, row)
        beforeCells.set(`${row.table}\u0000${row.key}`, before)
      }
      await options.verify?.()
      const cells = checked.map(row => {
        const before = beforeCells.get(`${row.table}\u0000${row.key}`), now = this.now()
        const value = row.delete ? undefined : adoptJson(before?.value, row.value as JsonValue)
        const unchanged = !!row.skipUnchanged && !!before && !row.delete && value === before.value && before.provisionalFor === row.provisionalFor
        const after: InternalCell | undefined = unchanged ? before : row.delete ? undefined : {
          ...(row.provisionalFor ? { provisionalFor: row.provisionalFor } : {}),
          ...(row.table === 'states' && before ? { previousValue: before.value } : {}),
          ...(originWithDevice(row.origin) ? { origin: freezeJson(cloneJson(originWithDevice(row.origin))) } : {}),
          value: value!, revision: nextRevision(before?.revision, now, ++this.lastSequence),
          createdAt: before?.createdAt ?? now, updatedAt: now,
        }
        return { table: row.table, key: row.key, before, after, unchanged }
      })
      let release!: () => void
      this.publication = new Promise<void>(resolve => { release = resolve })
      try {
        await this.unit.commit(cells.filter(row => !row.unchanged).map(row => ({ table: row.table, key: row.key,
          expectedRevision: row.before?.revision ?? null,
          ...(row.after ? { value: this.toEnvelope(row.after) } : { delete: true as const }),
        })), [...(options.checks ?? []), ...cells.filter(row => row.unchanged).map(row => ({ table: row.table, key: row.key, expectedRevision: row.before!.revision }))].map(row => ({ table: row.table, key: row.key,
          expectedRevision: row.expectedRevision === null ? null : String(row.expectedRevision),
        })))
        // No await from final cache/index installation through invalidation.
        for (const row of cells.filter(row => !row.unchanged)) {
          if (row.after) this.setCell(row.table, row.key, row.after)
          else this.deleteCell(row.table, row.key)
        }
        this.commitBarriers.delete(scopes)
        for (const row of cells.filter(row => !row.unchanged)) {
          this.noteActivity(row.table, row.key, true)
          this.emit({ table: row.table, key: row.key, revision: row.after?.revision ?? row.before?.revision ?? '',
            ...(caller ? { caller } : {}),
            previous: this.snapshotOf(row.before, row.table, row.key), current: this.snapshotOf(row.after, row.table, row.key) },
            { before: row.before?.value, after: row.after?.value })
        }
        return cells.map(row => this.snapshotOf(row.after, row.table, row.key))
      } finally {
        this.publication = undefined
        release()
      }
    })
    this.commitTail = run.then(() => undefined, () => undefined)
    this.pendingWrites.add(run)
    try { return await run } finally { this.pendingWrites.delete(run); this.commitBarriers.delete(scopes) }
  }

  /**
   * Subscribe to one record, a table, or all records.  Notifications are
   * delivered on a microtask and a callback is never re-entered while its
   * previous Promise is pending.  Writes during a callback schedule a fresh
   * turn after it completes, causing the callback to re-read the latest value.
   *
   * Supported forms:
   *   subscribe(callback)
   *   subscribe({ table, key }, callback)
   *   subscribe(table, callback)
   *   subscribe(table, key, callback)
   */
  subscribe(callback: SubscriptionCallback): () => void
  subscribe(options: SubscriptionOptions, callback: SubscriptionCallback): () => void
  subscribe(table: string, callback: SubscriptionCallback): () => void
  subscribe(table: string, key: string, callback: SubscriptionCallback): () => void
  subscribe(
    first: SubscriptionOptions | string | SubscriptionCallback,
    second?: string | SubscriptionCallback,
    third?: SubscriptionCallback,
  ): () => void {
    let target: SubscriptionOptions
    let callback: SubscriptionCallback
    if (typeof first === 'function') {
      target = {}
      callback = first
    } else if (typeof first === 'string') {
      if (typeof second === 'function') {
        target = { table: first }
        callback = second
      } else {
        target = { table: first, key: second }
        if (!third) throw new TypeError('A subscription callback is required')
        callback = third
      }
    } else {
      target = first
      if (typeof second !== 'function') throw new TypeError('A subscription callback is required')
      callback = second
    }

    return this.addSubscription(target, callback)
  }

  /** Wait for accepted subscriber callbacks, including changes they publish. */
  async drainSubscriptions(): Promise<void> {
    while (this.pendingSubscriberTasks.size) await Promise.allSettled([...this.pendingSubscriberTasks])
  }

  /** Runtime state listeners consume the current snapshot, not a change history. */
  subscribeLatestState<T = unknown>(key: string, callback: (snapshot: RecordSnapshot<T> | undefined) => void | Promise<void>): () => void {
    return this.addSubscription({ table: 'states', key }, event => callback(event.snapshot as RecordSnapshot<T> | undefined), true)
  }

  private addSubscription(target: SubscriptionOptions, callback: SubscriptionCallback, snapshotOnly = false): () => void {
    const subscription: InternalSubscription = {
      id: this.nextSubscriptionId++,
      target: { table: target.table, key: target.key },
      callback,
      active: true,
      inFlight: false,
      scheduled: false,
      snapshotOnly,
      dirty: snapshotOnly,
      pending: [],
    }
    this.subscriptions.set(subscription.id, subscription)
    this.scheduleSubscription(subscription)
    return () => {
      subscription.active = false
      this.subscriptions.delete(subscription.id)
      subscription.pending = []
      subscription.dirty = false
    }
  }

  subscribeRecord<T = unknown>(
    table: string,
    key: string,
    callback: SubscriptionCallback<T>,
  ): () => void {
    return this.subscribe({ table, key }, callback as SubscriptionCallback)
  }

  subscribeState<T = unknown>(
    key: string,
    callback: (snapshot: RecordSnapshot<T> | undefined) => void | Promise<void>,
  ): () => void {
    return this.subscribeRecord('states', key, async (event: SubscriptionEvent<T>) => callback(event.snapshot))
  }

  subscribeTable(table: string, callback: SubscriptionCallback): () => void {
    return this.subscribe({ table }, callback)
  }

  async desktopRunnable(desktopId?: string): Promise<boolean> {
    if (!desktopId) return true;
    const desktop = await this.readRecord<import('./types').DesktopRecord>('desktops', desktopId);
    return !!desktop && !desktop.value.archived && !desktop.value.installing;
  }

  /* ------------------------------ Notes -------------------------------- */

  createNote(...args: Parameters<NoteStore['createNote']>): ReturnType<NoteStore['createNote']> { return this.notes.createNote(...args) }
  registerNote(...args: Parameters<NoteStore['registerNote']>): ReturnType<NoteStore['registerNote']> { return this.notes.registerNote(...args) }
  getNote(...args: Parameters<NoteStore['getNote']>): ReturnType<NoteStore['getNote']> { return this.notes.getNote(...args) }
  listNotes(...args: Parameters<NoteStore['listNotes']>): ReturnType<NoteStore['listNotes']> { return this.notes.listNotes(...args) }
  notesForState(...args: Parameters<NoteStore['notesForState']>): ReturnType<NoteStore['notesForState']> { return this.notes.notesForState(...args) }
  findNotes(...args: Parameters<NoteStore['findNotes']>): ReturnType<NoteStore['findNotes']> { return this.notes.findNotes(...args) }
  updateNote(...args: Parameters<NoteStore['updateNote']>): ReturnType<NoteStore['updateNote']> { return this.notes.updateNote(...args) }
  getNoteState<T = unknown>(noteId: string) { return this.notes.getNoteState<T>(noteId) }
  writeNoteState<T = unknown>(noteId: string, value: T, options: RecordWriteOptions = {}) { return this.notes.writeNoteState<T>(noteId, value, options) }
  updateNoteState<T = unknown>(noteId: string, updater: (value: T | undefined, current: RecordSnapshot<T> | undefined) => T | Promise<T>, options: RecordWriteOptions = {}) { return this.notes.updateNoteState<T>(noteId, updater, options) }
  patchNoteState<T extends Record<string, unknown>>(noteId: string, patch: Partial<T>, options: RecordWriteOptions = {}) { return this.notes.patchNoteState<T>(noteId, patch, options) }
  archiveNote(...args: Parameters<NoteStore['archiveNote']>): ReturnType<NoteStore['archiveNote']> { return this.notes.archiveNote(...args) }
  restoreNote(...args: Parameters<NoteStore['restoreNote']>): ReturnType<NoteStore['restoreNote']> { return this.notes.restoreNote(...args) }
  pauseFollowing(...args: Parameters<NoteStore['pauseFollowing']>): ReturnType<NoteStore['pauseFollowing']> { return this.notes.pauseFollowing(...args) }
  resumeFollowing(...args: Parameters<NoteStore['resumeFollowing']>): ReturnType<NoteStore['resumeFollowing']> { return this.notes.resumeFollowing(...args) }

  /* ------------------------------ Canvas ------------------------------- */

  getCanvas(...args: Parameters<CanvasStore['getCanvas']>): ReturnType<CanvasStore['getCanvas']> { return this.canvas.getCanvas(...args) }
  createGroup(...args: Parameters<CanvasStore['createGroup']>): ReturnType<CanvasStore['createGroup']> { return this.canvas.createGroup(...args) }
  updateGroup(...args: Parameters<CanvasStore['updateGroup']>): ReturnType<CanvasStore['updateGroup']> { return this.canvas.updateGroup(...args) }
  deleteGroup(...args: Parameters<CanvasStore['deleteGroup']>): ReturnType<CanvasStore['deleteGroup']> { return this.canvas.deleteGroup(...args) }
  getLayout(...args: Parameters<CanvasStore['getLayout']>): ReturnType<CanvasStore['getLayout']> { return this.canvas.getLayout(...args) }
  setLayout(...args: Parameters<CanvasStore['setLayout']>): ReturnType<CanvasStore['setLayout']> { return this.canvas.setLayout(...args) }
  updateLayout(...args: Parameters<CanvasStore['updateLayout']>): ReturnType<CanvasStore['updateLayout']> { return this.canvas.updateLayout(...args) }
  setPinned(...args: Parameters<CanvasStore['setPinned']>): ReturnType<CanvasStore['setPinned']> { return this.canvas.setPinned(...args) }

  /* ----------------------------- Schedules ----------------------------- */

  async getSchedule(scheduleId: string): Promise<RecordSnapshot<ScheduleRecord> | undefined> {
    return this.readRecord<ScheduleRecord>('schedules', scheduleId)
  }

  async listSchedules(): Promise<readonly RecordSnapshot<ScheduleRecord>[]> {
    return this.listRecords<ScheduleRecord>('schedules')
  }

  async upsertSchedule(
    scheduleId: string,
    input: ScheduleInput,
    options: RecordWriteOptions = {},
  ): Promise<RecordSnapshot<ScheduleRecord>> {
    const flatTargetProvided = input.noteId !== undefined || input.action !== undefined ||
      input.input !== undefined || input.prompt !== undefined || input.sessionId !== undefined
    return this.updateRecord<ScheduleRecord>('schedules', scheduleId, (current) => {
      const when = input.when ?? current?.when
      if (!when) throw new TypeError('A schedule rule is required')
      validateScheduleRule(when)
      const now = this.now()
      const target = input.target !== undefined
        ? input.target
        : flatTargetProvided
          ? {
              ...(input.noteId === undefined ? {} : { noteId: input.noteId }),
              ...(input.action === undefined ? {} : { action: input.action }),
              ...(input.input === undefined ? {} : { input: input.input }),
              ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
              ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
            }
          : current?.target ?? {}
      const actionOrigin = scheduleActionOrigin(target);
      const previousOrigin = current && scheduleActionOrigin(current.target);
      const recheckOrigin = options.reevaluateScheduleOrigin === true || actionOrigin !== previousOrigin;
      const userOriginTarget = actionOrigin && (recheckOrigin ? options.scheduleUserOrigin === true ? actionOrigin : undefined : current?.userOriginTarget);
      const ruleChanged = !current || !isDeepStrictEqual(when, current.when)
      const resetOccurrence = ruleChanged && (current?.when.every === 'once' || when.every === 'once')
      if (resetOccurrence && current && ['started', 'ambiguous'].includes(current.dispatch?.status ?? '')) throw new Error('计划正在运行或结果待核对，不能修改时间')
      const dueAt = input.dueAt ?? (current && (input.when === undefined || when.every === 'once' && !ruleChanged) ? current.dueAt : nextDueAt(when, now))
      if (!Number.isFinite(dueAt)) throw new TypeError('A schedule dueAt must be finite')
      const paused = input.paused ?? current?.paused ?? false
      const pauseReason = input.paused === undefined
        ? current?.pauseReason
        : paused ? 'manual' as const : undefined
      return {
        id: scheduleId,
        ...(userOriginTarget ? {userOriginTarget} : {}),
        ...(current?.trigger ? { trigger: current.trigger } : {}),
        when: cloneJson(when),
        target: cloneJson(target) as ScheduleRecord['target'],
        modelSelection: input.modelSelection === undefined ? current?.modelSelection ?? null : cloneJson(input.modelSelection),
        paused,
        ...(pauseReason === undefined ? {} : { pauseReason }),
        dueAt,
        createdAt: current?.createdAt ?? now,
        updatedAt: now,
        ...(current?.lastDueAt === undefined ? {} : { lastDueAt: current.lastDueAt }),
        ...(!ruleChanged && current?.consumedAt !== undefined ? { consumedAt: current.consumedAt } : {}),
        ...(input.notify === undefined
          ? current?.notify === undefined ? {} : { notify: current.notify }
          : { notify: [...input.notify] }),
        ...(resetOccurrence || current?.dispatch === undefined ? {} : { dispatch: ruleChanged || !isDeepStrictEqual(target, current.target) || input.modelSelection !== undefined && !isDeepStrictEqual(input.modelSelection, current.modelSelection)
          ? { ...current.dispatch, retryAt: undefined } : current.dispatch }),
        ...((input.draft ?? current?.draft) ? { draft: true } : {}),
      }
    }, options)
  }

  async updateSchedule(
    scheduleId: string,
    patch: Partial<ScheduleRecord>,
    options: RecordWriteOptions = {},
  ): Promise<RecordSnapshot<ScheduleRecord>> {
    const { id: _id, createdAt: _createdAt, ...safePatch } = patch
    if (safePatch.when) validateScheduleRule(safePatch.when)
    return this.updateRecord<ScheduleRecord>('schedules', scheduleId, (current) => {
      if (!current) throw new CoreRecordNotFoundError('schedules', scheduleId)
      return applyPatch(current, safePatch, { updatedAt: this.now() })
    }, options)
  }

  /** Acknowledge the matching dispatch and optionally schedule a bounded retry in the same write. */
  async finishScheduleDispatch(
    scheduleId: string,
    dispatch: NonNullable<ScheduleRecord['dispatch']>,
    retry?: { source: ScheduleRecord; admissionRejected?: boolean },
  ): Promise<void> {
    try {
      await this.updateRecord<ScheduleRecord>('schedules', scheduleId, current => {
        if (!current) throw new CoreRecordNotFoundError('schedules', scheduleId)
        if (current.dispatch?.executionId !== dispatch.executionId || current.dispatch.status !== 'started') return current
        const sameOperation = retry && isDeepStrictEqual(current.when, retry.source.when)
          && isDeepStrictEqual(current.target, retry.source.target) && isDeepStrictEqual(current.modelSelection, retry.source.modelSelection)
        // An event rejected before execution is still pending. Preserve it
        // behind the existing admission cooldown instead of discarding it.
        if (sameOperation && retry.admissionRejected && current.trigger && current.trigger.declaration.kind !== 'schedule') {
          const dueAt = Math.max(current.dueAt, dispatch.startedAt + 60_000)
          return { ...rearmScheduleOccurrence(current, dueAt), dispatch, updatedAt: this.now() }
        }
        const retryAt = sameOperation ? scheduleRetryAt(current, dispatch.finishedAt ?? this.now()) : undefined
        return { ...current, dispatch: { ...dispatch, ...(retryAt === undefined ? {} : { retryAt }) }, updatedAt: this.now() }
      })
    } catch (error) {
      if (!(error instanceof CoreRecordNotFoundError)) throw error
    }
  }

  async pauseSchedule(
    scheduleId: string,
    options: RecordWriteOptions = {},
  ): Promise<RecordSnapshot<ScheduleRecord>> {
    return this.updateSchedule(scheduleId, { paused: true, pauseReason: 'manual' }, options)
  }

  async resumeSchedule(
    scheduleId: string,
    options: RecordWriteOptions = {},
  ): Promise<RecordSnapshot<ScheduleRecord>> {
    return this.updateRecord<ScheduleRecord>('schedules', scheduleId, current => {
      if (!current) throw new CoreRecordNotFoundError('schedules', scheduleId)
      if (current.when.every === 'once' && current.consumedAt !== undefined && current.dispatch?.retryAt === undefined) throw new Error('一次性计划已运行；请修改时间以再次安排')
      return applyPatch(current, { paused: false, pauseReason: undefined, draft: undefined }, { updatedAt: this.now() })
    }, options)
  }

  async deleteSchedule(scheduleId: string, options: RecordWriteOptions = {}): Promise<boolean> {
    return this.deleteRecord('schedules', scheduleId, options)
  }

  /* --------------------------- Notifications --------------------------- */

  async getNotification(key: string): Promise<RecordSnapshot<NotificationRecord> | undefined> {
    return this.readRecord<NotificationRecord>('notifications', key)
  }

  async listNotifications(options: NotificationIndexQuery = {}): Promise<readonly RecordSnapshot<NotificationRecord>[]> {
    // Explicit full-history readers use this array API; page callers use the
    // bounded API below.
    const page = await this.listNotificationPage({ ...options, limit: options.limit ?? Number.MAX_SAFE_INTEGER })
    return page.items
  }

  /**
   * Return a bounded notification page. The old listNotifications method
   * remains an array API; this page form is used by history callers that need
   * a cursor and avoids copying rows outside the selected page.
   */
  async listNotificationPage(options: NotificationIndexQuery = {}): Promise<NotificationPage<NotificationRecord>> {
    await this.ready
    this.ensureOpen()
    this.dependencies.collection('notifications')
    return this.hydratedSnapshot('notifications', async () => {
      const page = this.notificationIndex.page(options)
      const items: RecordSnapshot<NotificationRecord>[] = []
      // Compatibility callers explicitly request full records. No hydrated body
      // enters the resident table, including after a restart or an archive write.
      for (const entry of page.entries) {
        const cell = await this.readCell('notifications', entry.key)
        if (cell) items.push(this.snapshotOf<NotificationRecord>(cell, 'notifications', entry.key)!)
      }
      return { items, ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }) }
    })
  }

  /** Body-free, row/byte-bounded history page. Exact detail reads keep the full text. */
  async listNotificationMetadataPage(options: NotificationIndexQuery = {},
    responseValue?: (value: Readonly<NotificationMetadata>) => unknown,
  ): Promise<NotificationPage<NotificationMetadata>> {
    await this.ready
    this.ensureOpen()
    await this.waitForPublication()
    this.dependencies.collection('notifications')
    const page = this.notificationIndex.page(options)
    const items: RecordSnapshot<NotificationMetadata>[] = []
    let used = 64
    let lastAccepted: { key: string; occurredAt: number } | undefined
    for (const entry of page.entries) {
      const cell = this.cellFor('notifications', entry.key)
      if (!cell) continue
      const row = this.snapshotOf<NotificationMetadata>(cell, 'notifications', entry.key)!
      // Bound the stored snapshot and any downstream view (which may duplicate
      // fields such as target/rawTarget). Include a row delimiter in either form.
      const bytes = Math.max(Buffer.byteLength(JSON.stringify(row), 'utf8'),
        responseValue ? Buffer.byteLength(JSON.stringify(responseValue(row.value)), 'utf8') : 0) + 1
      // Reserve the actual continuation cursor before admitting this row.
      const cursor = encodeNotificationCursor(entry)
      if (used + bytes + Buffer.byteLength(cursor, 'utf8') + 32 > RECORD_PAGE_BYTES) {
        if (!items.length) throw new RecordBudgetError('notifications', entry.key, used + bytes, RECORD_PAGE_BYTES)
        return { items, nextCursor: encodeNotificationCursor(lastAccepted!) }
      }
      items.push(row); used += bytes; lastAccepted = entry
    }
    return { items, ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }) }
  }

  /**
   * Project notification metadata without materializing the full body. This
   * is for component activity and other read-only summaries that need every
   * row but only a small projection from each one.
   */
  async listNotificationProjected<P>(project: (value: Readonly<NotificationMetadata>) => P): Promise<readonly RecordSnapshot<P>[]> {
    await this.ready
    this.ensureOpen()
    this.dependencies.collection('notifications')
    await this.waitForPublication()
    const page = this.notificationIndex.page({ includeResolved: true, limit: Number.MAX_SAFE_INTEGER })
    return page.entries.flatMap(entry => {
      const cell = this.cellFor('notifications', entry.key)
      return cell === undefined ? [] : [this.snapshotProjected(cell, 'notifications', entry.key, value => project(value as Readonly<NotificationMetadata>))]
    })
  }

  /** Active native questions, selected by their own index rather than notification history. */
  async listOpenInputNotifications(): Promise<readonly RecordSnapshot<NotificationMetadata>[]> {
    await this.ready
    this.ensureOpen()
    this.dependencies.collection('notifications')
    await this.waitForPublication()
    return this.notificationIndex.openInputs().flatMap(key => {
      const cell = this.cellFor('notifications', key)
      return cell ? [this.snapshotProjected(cell, 'notifications', key, value => value as unknown as NotificationMetadata)] : []
    })
  }

  async activeNotificationSessionIds(): Promise<readonly string[]> {
    await this.ready;this.ensureOpen();await this.waitForPublication()
    this.dependencies.collection('notifications')
    const ids=new Set<string>()
    for(const key of this.notificationIndex.activeSessions()){
      const value=this.cellFor('notifications',key)?.value as unknown as NotificationMetadata|undefined
      const target=value?.target as {type?:unknown;id?:unknown}|undefined
      if(target && typeof target==='object' && !Array.isArray(target) && target.type==='conversation' && typeof target.id==='string')ids.add(target.id)
      else if(value?.sourceSessionId)ids.add(value.sourceSessionId)
    }
    return [...ids]
  }

  /**
   * Delete only records whose producer explicitly wrote clearedAt. Archived
   * failures stay durable so a still-running fault remains visible and can
   * keep its occurrence identity for deduplication.
   */
  async pruneNotifications(options?: NotificationRetentionOptions | false): Promise<number> {
    await this.ready
    this.ensureOpen()
    const retention = options === undefined ? this.notificationRetention : normalizeNotificationRetention(options)
    if (!retention) return 0
    let removed = 0
    for (const entry of this.notificationIndex.clearedForRetention(this.now(), retention)) {
      try {
        const current = this.cellFor('notifications', entry.key)
        if (!current || current.revision !== entry.revision || !isClearedNotification(current.value as unknown as NotificationRecord)) continue
        if (await this.deleteRecord('notifications', entry.key, { expectedRevision: entry.revision })) removed += 1
      } catch (error) {
        // A row that changed or was reopened while pruning is deliberately
        // left alone. Other storage errors are reported by the background
        // scheduler and never escape the successful mutation that triggered it.
        if (!(error instanceof RevisionConflictError)) throw error
      }
    }
    return removed
  }

  /** Materialize occurrence state for an ordinary upsert or a source-checked record commit. */
  prepareNotification(input: NotificationInput, current?: NotificationRecord): NotificationRecord {
    if (isSessionInputNotificationKey(input.key) && input.resolved === true) throw new Error("请在会话中处理审批或问题");
    const now = this.now();
    const kind = notificationKind(input.kind ?? current?.kind);
    const fresh = !current || current.quietDelivery === true || (input.occurrenceId ? input.occurrenceId !== current.occurrenceId :
      !!current.clearedAt || kind === 'action' && current.kind !== 'action');
    const unread = input.unread ?? (fresh ? true : current?.unread ?? true);
    const archivedAt = input.resolved === true ? current?.archivedAt ?? now : input.resolved === false || fresh ? undefined : current?.archivedAt;
    return {
      ...current, ...Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)), key: input.key, body: input.body, kind,
      ...(current?.quietDelivery ? {quietDelivery:undefined,quietDeliveryHash:undefined} : {}),
      summary: input.summary ?? plainSummary(input.body),
      sourceExecutionId: input.sourceExecutionId ?? (fresh ? undefined : current?.sourceExecutionId),
      sourceSessionId: input.sourceSessionId ?? (fresh ? undefined : current?.sourceSessionId),
      sourceNoteId: input.sourceNoteId ?? (fresh ? undefined : current?.sourceNoteId),
      sourceConnectionId: input.sourceConnectionId ?? (fresh ? undefined : current?.sourceConnectionId),
      sourceScheduleId: input.sourceScheduleId ?? (fresh ? undefined : current?.sourceScheduleId),
      sourceTaskId: input.sourceTaskId ?? (fresh ? undefined : current?.sourceTaskId),
      nativeQuestionCallId: input.nativeQuestionCallId ?? (fresh ? undefined : current?.nativeQuestionCallId),
      notificationSessionId: input.notificationSessionId ?? (fresh ? undefined : current?.notificationSessionId),
      homeMessage: input.homeMessage ?? (fresh ? undefined : current?.homeMessage),
      occurrenceId: fresh ? input.occurrenceId ?? crypto.randomUUID() : current!.occurrenceId!,
      occurredAt: fresh ? now : current?.occurredAt ?? now,
      createdAt: current?.createdAt ?? now, updatedAt: now,
      unread, readAt: unread ? undefined : (fresh ? now : current?.readAt ?? now),
      archivedAt, clearedAt: fresh ? undefined : current?.clearedAt,
      resolved: !!archivedAt || (!fresh && !!current?.clearedAt),
      resolvedAt: archivedAt ?? (fresh ? undefined : current?.clearedAt),
    };
  }

  async upsertNotification(input: NotificationInput, options: RecordWriteOptions = {}): Promise<RecordSnapshot<NotificationRecord>> {
    const row = await this.updateRecord<NotificationRecord>('notifications', input.key,
      current => this.prepareNotification(input, current), options);
    this.scheduleNotificationPrune();
    return row;
  }

  /** Quiet author upserts keep their ordinary key and last-write-wins semantics,
   * but carry no user-facing occurrence. Existing cleared-notice retention owns cleanup. */
  async upsertQuietNotification(input: NotificationInput, requestHash?: string): Promise<RecordSnapshot<NotificationRecord>> {
    const row = await this.updateRecord<NotificationRecord>('notifications', input.key, current => {
      if (requestHash && current?.quietDeliveryHash && current.quietDeliveryHash !== requestHash)
        throw new Error('同一次通知调用的内容或地址已变化，请发起新的调用');
      const now = this.now();
      const fresh = !current || !!input.occurrenceId && input.occurrenceId !== current.occurrenceId;
      return {...current,...Object.fromEntries(Object.entries(input).filter(([,value]) => value !== undefined)),
        key:input.key,body:input.body,kind:notificationKind(input.kind ?? current?.kind),summary:input.summary ?? plainSummary(input.body),
        homeMessage:input.homeMessage ?? (fresh ? undefined : current?.homeMessage),
        quietDelivery:true,...(requestHash ? {quietDeliveryHash:requestHash} : {}),
        occurrenceId:input.occurrenceId ?? current?.occurrenceId ?? crypto.randomUUID(),
        createdAt:current?.createdAt ?? now,occurredAt:fresh ? now : current!.occurredAt ?? now,updatedAt:now,
        unread:false,resolved:true,readAt:now,clearedAt:now,resolvedAt:now};
    });
    this.scheduleNotificationPrune();
    return row;
  }

  async markNotificationRead(key: string, options: RecordWriteOptions & { occurrenceId?: string } = {}): Promise<RecordSnapshot<NotificationRecord>> {
    return this.mutateNotification(key, options, current => ({ ...current, unread: false, readAt: this.now() }));
  }
  async markNotificationUnread(key: string, options: RecordWriteOptions = {}): Promise<RecordSnapshot<NotificationRecord>> {
    return this.mutateNotification(key, options, current => ({ ...current, unread: true, readAt: undefined }));
  }
  async archiveNotification(key: string, options: RecordWriteOptions & { occurrenceId?: string } = {}): Promise<RecordSnapshot<NotificationRecord>> {
    if (isSessionInputNotificationKey(key)) throw new Error('请在会话中处理审批或问题');
    const row = await this.mutateNotification(key, options, current => ({ ...current, archivedAt: current.archivedAt ?? this.now(), resolved: true, resolvedAt: current.resolvedAt ?? this.now() }));
    this.scheduleNotificationPrune();
    return row;
  }
  async clearNotification(key: string, options: RecordWriteOptions & { occurrenceId?: string } = {}): Promise<RecordSnapshot<NotificationRecord>> {
    const row = await this.mutateNotification(key, options, current => ({ ...current, clearedAt: current.clearedAt ?? this.now(), resolved: true, resolvedAt: current.resolvedAt ?? this.now() }));
    this.scheduleNotificationPrune();
    return row;
  }
  async resolveNotification(key: string, options: RecordWriteOptions & { occurrenceId?: string } = {}): Promise<RecordSnapshot<NotificationRecord>> {
    return this.archiveNotification(key, options);
  }
  private async mutateNotification(key: string, options: RecordWriteOptions & { occurrenceId?: string }, change: (value: NotificationRecord) => NotificationRecord) {
    return this.updateRecord<NotificationRecord>('notifications', key, current => {
      if (!current) throw new CoreRecordNotFoundError('notifications', key);
      if (options.occurrenceId && options.occurrenceId !== current.occurrenceId) throw new HttpError(409, '通知已有新事件，请刷新后处理');
      return { ...change(current), updatedAt: this.now() };
    }, options);
  }

  async reopenNotification(
    key: string,
    options: RecordWriteOptions = {},
  ): Promise<RecordSnapshot<NotificationRecord>> {
    return this.updateRecord<NotificationRecord>('notifications', key, (current) => {
      if (!current) throw new CoreRecordNotFoundError('notifications', key)
      return { ...current, resolved: !!current.clearedAt, archivedAt: undefined, resolvedAt: current.clearedAt, updatedAt: this.now() }
    }, options)
  }

  /* ------------------------------ Run events ---------------------------- */

  /** Append narration to existing runs. Trigger/outcome normally ride with saveExecution/updateExecution. */
  appendRunEvents(events: readonly (RunEventDraft & { runId: string })[]): Promise<readonly RunEvent[]> {
    this.dependencies.assertWritable()
    const device = currentDevice()
    const stamped = device ? events.map(event => event.origin?.device ? event : { ...event, origin: { ...event.origin, device } }) : events
    return this.trackExecutionWrite(() => this.executionStore.appendEvents(stamped))
  }

  async listRunEvents(runId: string, options: { readonly afterSeq?: number; readonly limit?: number } = {}): Promise<readonly RunEvent[]> {
    await this.ready
    this.ensureOpen()
    this.dependencies.record('run_events', runId)
    return this.executionStore.listEvents(runId, options)
  }

  async latestRunEvents(runIds: readonly string[], stage?: RunEvent['stage']): Promise<readonly RunEvent[]> {
    await this.ready
    this.ensureOpen()
    for (const id of runIds) this.dependencies.record('run_events', id)
    return this.executionStore.latestEvents(runIds, stage)
  }

  registerOutcomeConsumer(consumer: string): Promise<void> {
    this.dependencies.assertWritable()
    return this.trackExecutionWrite(() => this.executionStore.registerOutcomeConsumer(consumer))
  }

  unregisterOutcomeConsumer(consumer: string): Promise<void> {
    this.dependencies.assertWritable()
    return this.trackExecutionWrite(() => this.executionStore.unregisterOutcomeConsumer(consumer))
  }

  async pendingOutcomes(consumer: string, limit: number, order: 'oldest' | 'newest' = 'oldest'): Promise<readonly RunEvent[]> {
    await this.ready
    this.ensureOpen()
    return this.executionStore.pendingOutcomes(consumer, limit, order)
  }

  acknowledgeOutcomes(consumer: string, events: readonly Pick<RunEvent, 'runId' | 'seq'>[]): Promise<void> {
    this.dependencies.assertWritable()
    return this.trackExecutionWrite(() => this.executionStore.acknowledgeOutcomes(consumer, events))
  }

  async recentRunEvents(query: RunEventQuery): Promise<readonly RecentRunEvent[]> {
    await this.ready
    this.ensureOpen()
    this.dependencies.collection('run_events')
    return this.executionStore.recentEvents(query)
  }

  async failureGroups(query: FailureGroupQuery): Promise<readonly FailureGroup[]> {
    await this.ready
    this.ensureOpen()
    this.dependencies.collection('executions')
    this.dependencies.collection('run_events')
    return this.executionStore.failureGroups(query)
  }

  async failureRecovered(runId: string, since: number): Promise<boolean> {
    await this.ready
    this.ensureOpen()
    this.dependencies.collection('executions')
    this.dependencies.collection('run_events')
    return this.executionStore.failureRecovered(runId, since)
  }

  /* ------------------------- Execution references --------------------- */

  async getExecution(executionId: string): Promise<RecordSnapshot<ExecutionRef> | undefined> {
    await this.ready
    this.ensureOpen()
    this.dependencies.record('executions', executionId)
    return this.executionStore.getExecution(executionId)
  }

  async listExecutions(): Promise<readonly RecordSnapshot<ExecutionRef>[]> {
    await this.ready
    this.ensureOpen()
    throw new TypeError('Execution lists require queryExecutionMeta and an explicit detail read')
  }


  async getExecutionMeta(executionId: string): Promise<RecordSnapshot<ExecutionMeta> | undefined> {
    await this.ready
    this.ensureOpen()
    this.dependencies.record('executions', executionId)
    return this.executionStore.getExecutionMeta(executionId)
  }

  executionIdentityHash(execution: ExecutionIdentity): string {
    this.ensureOpen()
    return this.executionStore.executionIdentityHash(execution)
  }

  async openExecutionHistory(from: number, cutoff: number, includeText = false) {
    await this.ready
    this.ensureOpen()
    return this.executionStore.openExecutionHistory(from, cutoff, includeText)
  }

  async queryExecutionMeta(query: Omit<ExecutionQuery, 'limit'> & { readonly limit?: number }): Promise<ExecutionMetaPage> {
    await this.ready
    this.ensureOpen()
    if (query.noteIds) for (const id of query.noteIds) this.dependencies.index('executions', 'noteId', id)
    else if (query.noteId) this.dependencies.index('executions', 'noteId', query.noteId)
    else if (query.connectionId) this.dependencies.index('executions', 'connectionId', query.connectionId)
    else this.dependencies.collection('executions')
    return this.executionStore.queryExecutionMeta({ ...query, limit: query.limit ?? 100 })
  }

  async readExecutionDetail(
    executionId: string,
    options: { readonly offset?: number; readonly limit?: number } = {},
  ) {
    await this.ready
    this.ensureOpen()
    this.dependencies.record('executions', executionId)
    return this.executionStore.readExecutionDetail(executionId, options)
  }

  async getExecutionReceipt(executionId: string) {
    await this.ready
    this.ensureOpen()
    this.dependencies.record('executions', executionId)
    return this.executionStore.getExecutionReceipt(executionId)
  }

  /**
   * Read only the index fields used by recovery, invalidation, and run lists.
   * Callers that need input/result must fetch one execution by id explicitly.
   */
  async listExecutionIndex(): Promise<readonly RecordSnapshot<ExecutionIndex>[]> {
    await this.ready
    this.ensureOpen()
    throw new TypeError('Execution index lists require queryExecutionMeta with an explicit limit and cursor')
  }

  saveExecution(
    execution: ExecutionRef,
    options: RecordWriteOptions = {},
  ): Promise<RecordSnapshot<ExecutionRef>> {
    this.dependencies.assertWritable()
    const stamped = narrationWithDevice(options)
    return this.trackExecutionWrite(async () => {
      const row = await this.executionStore.saveExecution(execution, stamped)
      this.maybePruneExecutions(row.value.status)
      return row
    })
  }

  updateExecution(
    executionId: string,
    patch: Partial<ExecutionRef>,
    options: RecordWriteOptions = {},
  ): Promise<RecordSnapshot<ExecutionRef>> {
    this.dependencies.assertWritable()
    const { id: _id, ...safePatch } = patch
    const stamped = narrationWithDevice(options)
    return this.trackExecutionWrite(async () => {
      const row = await this.executionStore.updateExecution(executionId, safePatch, stamped)
      this.maybePruneExecutions(row.value.status)
      return row
    })
  }

  /**
   * Converge execution history to the configured bounds. Every active row and
   * the newest per-note floor survives. References from schedules,
   * notifications, and other executions are also protected so history links do
   * not turn into dangling ids. Deletions use the snapshot revision as a CAS;
   * a row that changed while pruning is left in place for the next pass.
   */
  async pruneExecutions(options?: ExecutionRetentionOptions): Promise<number> {
    this.dependencies.assertWritable()
    this.executionPruneCount++
    this.executionPruneActive = true
    try {
      await this.ready
      this.ensureOpen()
      const retention = normalizeExecutionRetention(options ?? this.executionRetention)
      if (!retention) return 0
      const protectedIds = await this.executionProtectionIds()
      const removed = await this.executionStore.pruneExecutions({
        maxExecutions: retention.maxExecutions,
        perNote: retention.perNote,
        protectedIds,
      })
      return removed
    } finally {
      this.executionPruneCount--
      this.executionPruneActive = this.executionPruneCount > 0
    }
  }

  private async executionProtectionIds(): Promise<readonly string[]> {
    const keep = new Set<string>()
    const scheduleRefs = await this.listProjected<ScheduleRecord, string | null>(
      'schedules',
      value => value.dispatch?.executionId ?? null,
    )
    for (const row of scheduleRefs) if (row.value !== null) keep.add(row.value)
    const notificationRefs = await this.listNotificationProjected<string | null>(
      value => value.sourceExecutionId ?? null,
    )
    for (const row of notificationRefs) if (row.value !== null) keep.add(row.value)
    for (const reference of await this.unit.executionReferences()) keep.add(reference)
    return [...keep]
  }

  private maybePruneExecutions(status: ExecutionRef['status']): void {
    if (!this.executionRetention || activeExecutionStatus(status) || this.closing || this.closed) return
    this.executionPrunePending = true
    this.scheduleExecutionPrune()
  }

  /** One delayed pass for a burst; completions during GC schedule one later pass. */
  private scheduleExecutionPrune(): void {
    if (this.parkPaused || this.executionPruneScheduled || this.closing || this.closed) return
    this.executionPruneScheduled = true
    this.executionPruneTimer = setTimeout(() => {
      this.executionPruneTimer = undefined
      if (this.parkPaused || this.closing || this.closed) {
        this.executionPruneScheduled = false
        return
      }
      this.executionPrunePending = false
      this.executionPruneActive = true
      this.executionPruneQueue = this.pruneExecutions(this.executionRetention).then(() => undefined, error => {
        // Retention/reporting failures never reject a successful receipt or escape the timer.
        try { this.onSubscriberError?.(error) } catch {}
      }).finally(() => {
        this.executionPruneActive = this.executionPruneCount > 0
        this.executionPruneScheduled = false
        if (this.executionPrunePending && !this.parkPaused) this.scheduleExecutionPrune()
      })
    }, EXECUTION_PRUNE_INTERVAL_MS)
    this.executionPruneTimer.unref?.()
  }

  /** Coalesce writes, including requests that arrive after a pass selected its candidates. */
  private scheduleNotificationPrune(): void {
    const retention = this.notificationRetention
    if (!retention || this.closing || this.closed) return
    this.notificationPrunePending = true
    if (this.parkPaused || this.notificationPruneQueue) return
    this.notificationPruneQueue = Promise.resolve().then(async () => {
      while (this.notificationPrunePending && !this.closing && !this.parkPaused) {
        this.notificationPrunePending = false
        try {
          await this.pruneNotifications(retention)
        } catch (error) {
          if (this.closing) break
          try { this.onSubscriberError?.(error) } catch { /* error reporting is best effort */ }
        }
      }
      this.notificationPruneQueue = undefined
    })
  }

  pauseForPark(): void {
    this.parkPaused = true
    if (this.executionPruneTimer !== undefined) {
      clearTimeout(this.executionPruneTimer)
      this.executionPruneTimer = undefined
      this.executionPruneScheduled = false
    }
  }

  async parkSnapshot(): Promise<{ idle: boolean; nextWakeAt: number | null }> {
    await Promise.resolve()
    for (let i = 0; i < 4 && (this.pendingSubscriberTasks.size > 0 || this.notificationPruneQueue !== undefined); i++) {
      await Promise.resolve()
    }
    const subscribersIdle = [...this.subscriptions.values()].every(
      s => !s.active || (!s.inFlight && !s.scheduled && !s.dirty && s.pending.length === 0),
    )
    const idle = this.initialized
      && !this.closing
      && this.pendingWrites.size === 0
      && this.publication === undefined
      && this.statePublications.size === 0
      && !this.executionPruneActive
      && this.notificationPruneQueue === undefined
      && this.pendingSubscriberTasks.size === 0
      && subscribersIdle
    return { idle, nextWakeAt: null }
  }

  resumeFromPark(): void {
    if (!this.parkPaused) return
    this.parkPaused = false
    if (this.executionPrunePending) this.scheduleExecutionPrune()
    if (this.notificationPrunePending) this.scheduleNotificationPrune()
  }

  async getSession(sessionId: string): Promise<RecordSnapshot<SessionRef> | undefined> {
    return this.readRecord<SessionRef>('sessions', sessionId)
  }

  async listSessions(): Promise<readonly RecordSnapshot<SessionRef>[]> {
    return this.listRecords<SessionRef>('sessions')
  }

  async countSessionHistory(boundaries:{today:number;yesterday:number;week:number}, archived:readonly string[], waiting:readonly string[], running:readonly string[]) {
    await this.ready; this.ensureOpen(); await this.waitForPublication()
    if (![boundaries.today,boundaries.yesterday,boundaries.week].every(Number.isFinite)
      || boundaries.week>boundaries.yesterday || boundaries.yesterday>boundaries.today) throw new TypeError('Invalid session count boundaries')
    this.dependencies.collection('sessions')
    return this.sessionCountIndex.counts(boundaries,archived,waiting,running)
  }

  async selectSessionHistory(archived:readonly string[], after?:{key:string;value:number}, limit=100) {
    await this.ready; this.ensureOpen(); await this.waitForPublication()
    if (!Number.isSafeInteger(limit) || limit<1 || limit>1000) throw new TypeError('Invalid session page size')
    this.dependencies.collection('sessions')
    return this.sessionCountIndex.page(archived,after,limit)
  }

  async searchSessionHistory(query:string,noteIds:readonly string[],archived:readonly string[],boundaries:{today:number;yesterday:number;week:number},waiting:readonly string[],running:readonly string[],after?:{key:string;value:number},limit=100) {
    await this.ready;this.ensureOpen();await this.waitForPublication()
    if(!query || query.length>512 || !Number.isSafeInteger(limit) || limit<1 || limit>1000)throw new TypeError('Invalid session search')
    this.dependencies.collection('sessions')
    return this.sessionCountIndex.search(query,noteIds,archived,boundaries,waiting,running,after,limit)
  }

  async sessionHistoryContains(id:string,archived:readonly string[]) {
    await this.ready;this.ensureOpen();await this.waitForPublication()
    this.dependencies.record('sessions',id)
    return this.sessionCountIndex.contains(id,archived)
  }

  async countNoteSessionHistory(noteId:string) {
    await this.ready;this.ensureOpen();await this.waitForPublication()
    this.dependencies.index('sessions','noteId',noteId)
    return this.sessionCountIndex.noteCount(noteId)
  }

  async unreadSessionIds() {
    await this.ready;this.ensureOpen();await this.waitForPublication()
    this.dependencies.read(dependencyKey('source','unread-sessions'))
    return this.sessionCountIndex.unreadSessionIds()
  }

  /** Bounded change journal reconciles keyset pages when activity moves. */
  async sessionChanges(since?:{epoch:string;sequence:number}) {
    await this.ready;this.ensureOpen();await this.waitForPublication()
    const epoch=this.sessionJournalEpoch,sequence=this.sessionJournalSequence
    if(since && (since.epoch!==epoch || !Number.isSafeInteger(since.sequence) || since.sequence<0 || since.sequence>sequence
      || since.sequence<(this.sessionJournal[0]?.sequence ?? sequence+1)-1)) throw new TypeError('Session cursor expired; restart history')
    const changes=new Map<string,{id:string;before?:{at:number;listed:boolean;recent:boolean;hasMessages:boolean;searchText:string[];desktopId?:string;noteId?:string}}>()
    if(since)for(const row of this.sessionJournal)if(row.sequence>since.sequence&&!changes.has(row.id))changes.set(row.id,{id:row.id,before:row.before})
    return {epoch,sequence,changes:[...changes.values()]}
  }

  private pickSessionPalette(session: SessionRef): import('@dsh-workbench/runtime/internal').NotePaletteId {
    const isDesktopChat = (item: SessionRef) => Boolean(
      item.desktopId && item.desktopId === session.desktopId
      && item.scope !== 'workspace'
      && !item.noteId
      && !item.parentSessionId && typeof item.parentId !== 'string'
      && !item.delegationId
      && !item.skillConnectionId
      && !item.openContext?.connectionId
      && !item.purpose
      && item.contextMode !== 'task'
      && !item.archived
      && !item.continuedToSessionId,
    )
    if (!isDesktopChat(session)) return randomNotePalette()
    const peers: Array<{ at: number; paletteId: string }> = []
    for (const [key, cell] of this.tables.get('sessions') ?? []) {
      if (key === session.id) continue
      const value = cell.value as unknown as SessionRef
      if (isDesktopChat(value)) {
        peers.push({
          at: Number.isFinite(value.updatedAt) ? value.updatedAt! : cell.updatedAt,
          paletteId: value.paletteId ?? defaultNotePalette(value.id),
        })
      }
    }
    peers.sort((a, b) => b.at - a.at)
    return randomNotePalette(peers.slice(0, 16).map(peer => peer.paletteId))
  }

  async saveSession(
    session: SessionRef,
    options: RecordWriteOptions = {},
  ): Promise<RecordSnapshot<SessionRef>> {
    return this.updateRecord<SessionRef>('sessions', session.id, current => ({
      ...session,
      ...sessionTitleHistory(current, session),
      // Saving again must retain the same identity, across repeated saves.
      paletteId: session.paletteId ?? current?.paletteId ?? (current ? defaultNotePalette(session.id) : this.pickSessionPalette(session)),
    }), options)
  }

  /** Mirror native naming events in order without moving old conversations to the top of the list. */
  projectNativeSessionTitle(sessionId: string, title: string, source: NonNullable<SessionRef['nativeTitleSource']>) {
    if (source === 'fallback') title = provisionalConversationTitle(title) ?? title
    return this.updateRecord<SessionRef>('sessions', sessionId, current => {
      if (!current) throw new CoreRecordNotFoundError('sessions', sessionId)
      if (current.nativeTitleSource === 'user' && source !== 'user' || current.nativeTitleSource === 'provider' && source === 'fallback') return current
      return { ...current, ...sessionTitleHistory(current, { title }), title, nativeTitleSource: source }
    })
  }

  async updateSession(
    sessionId: string,
    patch: Partial<SessionRef>,
    options: RecordWriteOptions = {},
  ): Promise<RecordSnapshot<SessionRef>> {
    const { id: _id, ...providedPatch } = patch
    const safePatch = { ...providedPatch, updatedAt: patch.updatedAt ?? this.now() }
    return this.updateRecord<SessionRef>('sessions', sessionId, (current) => {
      if (!current) throw new CoreRecordNotFoundError('sessions', sessionId)
      return { ...current, ...safePatch, ...sessionTitleHistory(current, safePatch) }
    }, options)
  }

  /** Idempotent; waits for all in-flight per-record writes before closing the unit. */
  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.closing = true
    clearTimeout(this.executionPruneTimer)
    this.executionPruneTimer = undefined
    this.executionPrunePending = false
    for (const subscription of this.subscriptions.values()) {
      subscription.active = false
      subscription.pending = []
      subscription.dirty = false
    }
    this.closePromise = (async () => {
      try {
        await this.ready
      } catch {
        // The unit is still closed below when recovery failed.
      }
      while (this.pendingWrites.size > 0 || this.pendingSubscriberTasks.size > 0 || this.notificationPruneQueue) {
        await Promise.allSettled([
          ...this.pendingWrites,
          ...this.pendingSubscriberTasks,
          ...(this.notificationPruneQueue ? [this.notificationPruneQueue] : []),
        ])
      }
      await this.executionPruneQueue
      // A bulk read may still be dispatching subsequent chunks. Keep the
      // worker open until every already-admitted read has settled.
      while (this.coldReads.size) await Promise.allSettled([...this.coldReads])
      this.closed = true
      this.subscriptions.clear()
      this.unsubscribeExecutionStore?.()
      this.unsubscribeExecutionStore = undefined
      try {
        await this.executionStore.close()
      } catch (error) {
        this.onSubscriberError?.(error)
      }
      while (this.stateReads.size || this.notificationReads.size) await Promise.allSettled([...this.stateReads,...this.notificationReads])
      this.stateCache.clear()
      this.stateMetadata.clear()
      await this.unit.close()
    })()
    return this.closePromise
  }

  private async initialize(): Promise<void> {
    await this.executionStore.ready
    this.unsubscribeExecutionStore = this.executionStore.subscribe(change => this.handleExecutionChange(change))
    await this.unit.ready
    const loaded = await this.unit.loadTables(RECORD_STORAGE_TABLES.filter(table => !COLD_TABLES.has(table)
      && table !== 'notifications' && table !== 'states'))
    for (const [key, meta] of Object.entries(await this.unit.loadStateMetadata())) {
      this.stateMetadata.set(key, meta)
    }
    loaded.tables.notifications = await this.unit.loadNotificationMetadata()
    for (const [table, records] of Object.entries(loaded.tables)) {
      for (const [key, raw] of Object.entries(records ?? {})) this.setCell(table, key, this.fromStored(raw), table === 'notifications')
    }
    this.sessionJournalReady=true
    this.initialized=true
    // Retention begins after ready resolves so the startup pass can use the
    // normal write queue without making initialize recursively await ready.
    void this.ready.then(() => this.scheduleNotificationPrune(), () => undefined)
  }

  private trackExecutionWrite<T>(operation: () => Promise<T>): Promise<T> {
    const task = (async () => {
      await this.ready
      this.ensureOpen()
      return operation()
    })()
    this.pendingWrites.add(task)
    void task.then(() => this.pendingWrites.delete(task), () => this.pendingWrites.delete(task))
    return task
  }

  private handleExecutionChange(change: ExecutionStoreChange): void {
    if (change.table === 'run_events') {
      const events = change.events ?? []
      const last = events[events.length - 1]
      this.emit({
        table: 'run_events',
        key: change.key,
        revision: String(last?.seq ?? 0),
        previous: undefined,
        current: { table: 'run_events', key: change.key, value: events, revision: String(last?.seq ?? 0), createdAt: last?.at ?? this.now(), updatedAt: last?.at ?? this.now() } as RecordSnapshot,
      })
      return
    }
    const previous = change.previous === undefined ? undefined : executionIndexSnapshot(change.previous)
    const current = change.current === undefined ? undefined : executionIndexSnapshot(change.current)
    this.emit({
      table: 'executions',
      key: change.key,
      revision: current?.revision ?? previous?.revision ?? '0',
      previous: previous as RecordSnapshot | undefined,
      current: current as RecordSnapshot | undefined,
    })
  }

  private async enqueue<T>(table: string, key: string, operation: () => Promise<T>): Promise<T> {
    if ([...this.commitBarriers].some(scopes => scopes.some(scope => matchesCommitScope(scope,table,key))))
      throw new Error('便笺正在切换版本，请重试保存')
    const locator = `${table}\u0000${key}`
    const previous = this.recordQueues.get(locator) ?? Promise.resolve()
    const run = previous.catch(() => undefined).then(async () => {
      await this.ready
      if (this.closing || this.closed) throw new CoreStoreClosedError()
        return operation()
    })
    const tail = run.then(() => undefined, () => undefined)
    this.recordQueues.set(locator, tail)
    this.pendingWrites.add(run)
    void run.then(() => {
      this.pendingWrites.delete(run)
      if (this.recordQueues.get(locator) === tail) this.recordQueues.delete(locator)
    }, () => {
      this.pendingWrites.delete(run)
      if (this.recordQueues.get(locator) === tail) this.recordQueues.delete(locator)
    })
    return run
  }

  private ensureOpen(): void {
    if (this.closing || this.closed) throw new CoreStoreClosedError()
  }

  private async waitForPublication(): Promise<void> {
    while (this.publication) await this.publication
  }

  /** Hydration may cross a publication; retry the whole selection rather than mix versions. */
  private async hydratedSnapshot<T>(table: string, read: () => Promise<T>): Promise<T> {
    while (true) {
      await this.waitForPublication()
      this.ensureOpen()
      const generation = table === 'states' ? this.stateGeneration : this.notificationGeneration
      const result = await read()
      await this.waitForPublication()
      if (generation === (table === 'states' ? this.stateGeneration : this.notificationGeneration)) return result
    }
  }

  /** Fence only durable publication, not the updater that reads its own old state. */
  private async publishState<T>(table: string, key: string, publish: () => Promise<T>): Promise<T> {
    if (table !== 'states') return publish()
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    this.statePublications.set(key, pending)
    try { return await publish() }
    finally { if (this.statePublications.get(key) === pending) this.statePublications.delete(key); release() }
  }

  private async waitForStatePublication(key: string): Promise<void> {
    while (this.publication || this.statePublications.has(key))
      await Promise.all([this.publication, this.statePublications.get(key)])
  }

  /** Durable reads are shared only while pending; committed metadata fences late loads. */
  private async readStateCell(key: string, history = false): Promise<InternalCell | undefined> {
    while (true) {
      if (this.publication || this.statePublications.has(key)) await this.waitForStatePublication(key)
      const metadata = this.stateMetadata.get(key)
      if (!metadata) return undefined
      const cached = this.stateCache.get(key)
      if (!history && cached?.revision === metadata.revision) return cached
      const loadKey = JSON.stringify([key, history, isTurnStorageRead()])
      let loading = this.stateLoads.get(loadKey)
      if (!loading) {
        loading = (history ? this.unit.getRecord('states', key) : this.loadStateRecord(key)).then(raw => {
          if (raw === undefined) return undefined
          if (!isEnvelope(raw)) throw new Error('Invalid canonical state envelope')
          const { previousValue: _previous, ...current } = raw
          return this.fromStored(history ? raw : current, history ? cached : undefined)
        })
        this.stateLoads.set(loadKey, loading)
        const release = () => { if (this.stateLoads.get(loadKey) === loading) this.stateLoads.delete(loadKey) }
        void loading.then(release, release)
      }
      const cell = await loading
      if (this.publication || this.statePublications.has(key)) await this.waitForStatePublication(key)
      // An update/deletion/recreation supersedes this observation. Retry against
      // the same committed directory rather than resurrecting an older payload.
      if (this.stateMetadata.get(key) !== metadata) continue
      if (!cell || cell.revision !== metadata.revision) throw new Error(`State storage changed outside its owner: ${key}`)
      if (!history && !this.closing && !this.closed) this.stateCache.set(key, cell, metadata.currentBytes)
      return cell
    }
  }

  private async readCell(table: string, key: string, history = false): Promise<InternalCell | undefined> {
    if (table === 'states') {
      const read = this.readStateCell(key, history)
      this.stateReads.add(read)
      void read.then(() => this.stateReads.delete(read), () => this.stateReads.delete(read))
      return read
    }
    if (!COLD_TABLES.has(table) && table !== 'notifications') return this.cellFor(table, key)
    if (table === 'notifications') {
      const read=this.loadRecordCell(table, key)
      this.notificationReads.add(read)
      void read.then(() => this.notificationReads.delete(read), () => this.notificationReads.delete(read))
      return read
    }
    // A turn must not inherit an ordinary batch that is already waiting on a
    // saturated queue. Its own read uses the reserved worker lane.
    if (isTurnStorageRead()) {
      const read=this.loadRecordCell(table,key)
      this.coldReads.add(read)
      void read.then(() => this.coldReads.delete(read), () => this.coldReads.delete(read))
      return read
    }
    const locator = JSON.stringify([table, key])
    const pending = this.recordLoads.get(locator)
    if (pending) return pending
    const loading = this.loadRecordCell(table, key)
    this.coldReads.add(loading)
    void loading.then(() => this.coldReads.delete(loading), () => this.coldReads.delete(loading))
    this.recordLoads.set(locator, loading)
    const release = () => { if (this.recordLoads.get(locator) === loading) this.recordLoads.delete(locator) }
    void loading.then(release, release)
    return loading
  }

  /** Share only overlapping reads; a committed mutation retires the old observation. */
  private async loadRecordCell(table: string, key: string): Promise<InternalCell | undefined> {
    if ((COLD_TABLES.has(table) || table === 'notifications') && !isTurnStorageRead() && this.unit.getRecords) return new Promise((resolve, reject) => {
      let batch = this.recordBatches.get(table)
      if (!batch) {
        this.recordBatches.set(table, batch = [])
        queueMicrotask(() => { void this.flushRecordBatch(table) })
      }
      batch.push({key, resolve, reject})
    })
    const raw = await this.unit.getRecord(table, key)
    if (raw === undefined) return undefined
    return this.fromStored(raw)
  }

  private async flushRecordBatch(table: string): Promise<void> {
    const batch = this.recordBatches.get(table)
    if (!batch) return
    this.recordBatches.delete(table)
    // Bound key count here; the worker defers extra payloads above its byte
    // target and leaves an individually large notification readable alone.
    for (let offset = 0; offset < batch.length; offset += 16) {
      let chunk = batch.slice(offset, offset + 16)
      while (chunk.length) {
      try {
        const results = await this.unit.getRecords!(table, chunk.map(item => item.key))
        if (results.length !== chunk.length) throw new Error('Invalid bulk record response')
        const deferred: typeof chunk = []
        for (let i = 0; i < chunk.length; i++) {
          const result = results[i]!, item = chunk[i]!
          if (result.status === 'deferred') deferred.push(item)
          else if (result.status === 'rejected') item.reject(result.reason)
          else {
            try { item.resolve(result.value === undefined ? undefined : this.fromStored(result.value)) }
            catch (error) { item.reject(error) }
          }
        }
        if (deferred.length === chunk.length) throw new Error('Bulk record read did not advance')
        chunk = deferred
      } catch (error) { for (const item of chunk) item.reject(error); break }
      }
    }
  }

  private loadStateRecord(key: string): Promise<unknown | undefined> {
    if (!this.unit.getStateRecords || isTurnStorageRead()) return this.unit.getStateRecord(key)
    return new Promise((resolve,reject) => {
      if (!this.stateBatch) {
        this.stateBatch=[]
        queueMicrotask(() => { void this.flushStateBatch() })
      }
      this.stateBatch.push({key,resolve,reject})
    })
  }

  private async flushStateBatch(): Promise<void> {
    const batch=this.stateBatch
    this.stateBatch=undefined
    if (!batch) return
    for (let offset=0;offset<batch.length;offset+=16) {
      let chunk=batch.slice(offset,offset+16)
      while (chunk.length) {
        try {
          const rows=await this.unit.getStateRecords!(chunk.map(item=>item.key))
          if (rows.length!==chunk.length) throw new Error('Invalid bulk state response')
          const deferred:typeof chunk=[]
          for (let i=0;i<chunk.length;i++) {
            const row=rows[i]!,item=chunk[i]!
            if (row.status==='deferred') deferred.push(item)
            else if (row.status==='rejected') item.reject(row.reason)
            else item.resolve(row.value)
          }
          if (deferred.length===chunk.length) throw new Error('Bulk state read did not advance')
          chunk=deferred
        } catch(error) {for(const item of chunk)item.reject(error);break}
      }
    }
  }

  private cellFor(table: string, key: string): InternalCell | undefined {
    return this.tables.get(table)?.get(key)
  }

  private setCell(table: string, key: string, value: InternalCell, metadataOnly = false): void {
    this.recordLoads.delete(JSON.stringify([table, key]))
    if (COLD_TABLES.has(table)) return
    if (table === 'states') {
      const bytes = this.stateSize(this.toEnvelope(value))
      const { previousValue: _previous, ...current } = value
      const currentBytes = this.stateSize(this.toEnvelope(current))
      this.stateMetadata.set(key, { revision: value.revision, createdAt: value.createdAt, updatedAt: value.updatedAt, bytes, currentBytes })
      this.stateGeneration++
      this.stateCache.set(key, current, currentBytes)
      return
    }
    let records = this.tables.get(table)
    if (!records) {
      records = new Map()
      this.tables.set(table, records)
    }
    if (table === 'notes') this.noteIndex.replace(key, records.get(key)?.value as unknown as NoteRecord | undefined, value.value as unknown as NoteRecord)
    if (table === 'sessions') {
      const was=this.sessionCountIndex.hasUnread(key)
      this.sessionCountIndex.replace(key, value.value as unknown as SessionRef)
      if(was!==this.sessionCountIndex.hasUnread(key))this.dependencies.source('unread-sessions')
      this.recordSessionChange(key,records.get(key)?.value as unknown as SessionRef|undefined)
    }
    if (table === 'notifications') {
      this.notificationGeneration++
      this.notificationIndex.replace(key, value.value as unknown as NotificationMetadata, value.revision)
      const { previousValue: _previous, ...metadata } = value
      records.set(key, { ...metadata, value: metadataOnly ? value.value : notificationMetadata(value.value) })
    } else records.set(key, value)
  }

  private deleteCell(table: string, key: string): void {
    this.recordLoads.delete(JSON.stringify([table, key]))
    if (table === 'states') { this.stateMetadata.delete(key); this.stateCache.delete(key); this.stateGeneration++; return }
    const records = this.tables.get(table)
    if (!records) return
    if (table === 'notes') this.noteIndex.replace(key, records.get(key)?.value as unknown as NoteRecord | undefined)
    if (table === 'sessions') {
      const was=this.sessionCountIndex.hasUnread(key)
      this.sessionCountIndex.replace(key)
      if(was)this.dependencies.source('unread-sessions')
      this.recordSessionChange(key,records.get(key)?.value as unknown as SessionRef|undefined)
    }
    if (table === 'notifications') { this.notificationGeneration++; this.notificationIndex.remove(key) }
    records.delete(key)
    if (records.size === 0) this.tables.delete(table)
  }

  private recordSessionChange(id:string,value?:SessionRef):void {
    if(!this.sessionJournalReady)return
    const listed=value ? isListedSession(value) : false
    const before=value ? {at:Number.isFinite(value.updatedAt)?value.updatedAt:0,listed,recent:listed&&value.hasMessages===true&&!value.skillConnectionId,hasMessages:value.hasMessages===true,
      searchText:[value.title,value.lastReplyPreview,...(value.previousTitles??[])].filter((text):text is string=>typeof text==='string').map(text=>text.toLowerCase()),
      ...(value.desktopId?{desktopId:value.desktopId}:{}),...(value.noteId?{noteId:value.noteId}:{})} : undefined
    this.sessionJournal.push({sequence:++this.sessionJournalSequence,id,...(before?{before}:{})})
    if(this.sessionJournal.length>20_000)this.sessionJournal.splice(0,10_000)
  }

  private snapshotOf<T = unknown>(
    cell: InternalCell | undefined,
    table: string,
    key: string,
  ): RecordSnapshot<T> | undefined {
    if (!cell) return undefined
    // Stored values are deeply frozen and never change, so every reader shares
    // them: a read costs nothing however large the record is.
    return {
      table,
      key,
      value: cell.value as T,
      ...(cell.origin ? { origin: cell.origin } : {}),
      ...(cell.provisionalFor ? { provisionalFor: cell.provisionalFor } : {}),
      revision: cell.revision,
      createdAt: cell.createdAt,
      updatedAt: cell.updatedAt,
    }
  }

  /** An updater's view of the current version: its value is copied on first access so the updater may edit it. */
  private draftOf<T = unknown>(
    cell: InternalCell | undefined,
    table: string,
    key: string,
  ): RecordSnapshot<T> | undefined {
    const snapshot = this.snapshotOf<T>(cell, table, key)
    if (!snapshot) return undefined
    const stored = snapshot.value
    let materialized = false
    let value: T
    return Object.defineProperty({ ...snapshot }, 'value', {
      enumerable: true,
      get() {
        if (!materialized) { value = cloneJson(stored); materialized = true }
        return value
      },
    }) as RecordSnapshot<T>
  }

  private snapshotProjected<T, P>(
    cell: InternalCell,
    table: string,
    key: string,
    project: (value: Readonly<T>) => P,
  ): RecordSnapshot<P> {
    const value = project(cell.value as T)
    return {
      table,
      key,
      value,
      ...(cell.origin ? { origin: cell.origin } : {}),
      ...(cell.provisionalFor ? { provisionalFor: cell.provisionalFor } : {}),
      revision: cell.revision,
      createdAt: cell.createdAt,
      updatedAt: cell.updatedAt,
    }
  }

  private assertExpected(
    table: string,
    key: string,
    current: InternalCell | undefined,
    options: RecordWriteOptions,
  ): void {
    if (options.expectedRevision === undefined) return
    const expected = options.expectedRevision
    const matches = expected === null
      ? current === undefined
      : current !== undefined && current.revision === String(expected)
    if (matches) return
    throw new RevisionConflictError(
      table,
      key,
      expected,
      this.snapshotOf(current, table, key),
    )
  }

  /** Write one row and report preparation plus end-to-end persistence latency. */
  private async persist(table: string, key: string, cell: InternalCell, prepareMs: number, expectedRevision: string | null): Promise<void> {
    const started = performance.now()
    await this.unit.commit([{ table, key, value: this.toEnvelope(cell), expectedRevision }])
    const persistMs = performance.now() - started
    if (this.onSlowWrite && prepareMs + persistMs >= this.slowWriteMs) {
      let value: JsonValue | undefined = cell.value
      let valueBytes: number | undefined
      try {
        this.onSlowWrite({
          table, key, revision: cell.revision, prepareMs, persistMs,
          get valueBytes() {
            if (valueBytes === undefined) {
              valueBytes = Buffer.byteLength(JSON.stringify(value), 'utf8')
              value = undefined // Retained diagnostic metadata need not retain an already measured state.
            }
            return valueBytes
          },
        })
      } catch { /* reporting never fails a write */ }
    }
  }

  /** Cells are never mutated after creation and the unit serializes on write, so the envelope shares their values. */
  private toEnvelope(cell: InternalCell): PersistedEnvelope {
    return {
      [ENVELOPE_MARKER]: ENVELOPE_VERSION,
      ...(cell.previousValue !== undefined ? { previousValue: cell.previousValue } : {}),
      ...(cell.origin ? { origin: cell.origin } : {}),
      ...(cell.provisionalFor ? { provisionalFor: cell.provisionalFor } : {}),
      value: cell.value,
      revision: cell.revision,
      createdAt: cell.createdAt,
      updatedAt: cell.updatedAt,
    }
  }

  private fromStored(raw: unknown, current?: InternalCell): InternalCell {
    if (isEnvelope(raw)) {
      const currentValue = current?.revision === String(raw.revision) ? current.value : undefined
      const previousValue = raw.previousValue === undefined ? undefined : adoptJson(currentValue, cloneJson(raw.previousValue))
      return {
        value: currentValue === undefined ? adoptJson(previousValue, cloneJson(raw.value)) : currentValue,
        ...(previousValue !== undefined ? { previousValue } : {}),
        ...(raw.origin ? { origin: freezeJson(cloneJson(raw.origin)) } : {}),
        ...(typeof raw.provisionalFor === 'string' ? { provisionalFor: raw.provisionalFor } : {}),
        revision: String(raw.revision),
        createdAt: raw.createdAt,
        updatedAt: raw.updatedAt,
      }
    }
    throw new Error('Invalid canonical record envelope; use a fresh data directory')
  }

  private emit(change: RecordChange, values?: { readonly before: unknown; readonly after: unknown }): void {
    this.dependencies.change(change, values)
    for (const subscription of this.subscriptions.values()) {
      if (!matches(subscription.target, change.table, change.key)) continue
      if (subscription.snapshotOnly) subscription.dirty = true
      else subscription.pending.push(change)
      this.scheduleSubscription(subscription)
    }
  }

  private scheduleSubscription(subscription: InternalSubscription): void {
    if (!subscription.active || subscription.inFlight || subscription.scheduled || !subscription.dirty && subscription.pending.length === 0) return
    subscription.scheduled = true
    const task = Promise.resolve().then(() => this.drainSubscription(subscription))
    this.pendingSubscriberTasks.add(task)
    void task.then(
      () => this.pendingSubscriberTasks.delete(task),
      () => this.pendingSubscriberTasks.delete(task),
    )
  }

  private async drainSubscription(subscription: InternalSubscription): Promise<void> {
    if (subscription.snapshotOnly) await this.ready
    if (!subscription.active) return
    subscription.scheduled = false
    if (subscription.inFlight || !subscription.dirty && subscription.pending.length === 0) return
    subscription.dirty = false
    subscription.inFlight = true
    const changes = subscription.pending.splice(0)
    try {
      const exact = subscription.target.table !== undefined && subscription.target.key !== undefined
      let latest: RecordSnapshot | undefined
      if (exact) {
        if (subscription.target.table === 'executions') {
          const meta = await this.executionStore.getExecutionMeta(subscription.target.key!)
          latest = meta === undefined ? undefined : executionIndexSnapshot(meta) as RecordSnapshot
        } else {
          latest = this.snapshotOf(
            await this.readCell(subscription.target.table!, subscription.target.key!),
            subscription.target.table!,
            subscription.target.key!,
          )
        }
      }
      const event: SubscriptionEvent = {
        changes,
        snapshot: latest,
        table: subscription.target.table,
        key: subscription.target.key,
      }
      await subscription.callback(event)
    } catch (error) {
      if (this.onSubscriberError) {
        try {
          this.onSubscriberError(error)
        } catch {
          // An error reporter must not break notification delivery.
        }
      }
    } finally {
      subscription.inFlight = false
      this.scheduleSubscription(subscription)
    }
  }

  private makeId(): string {
    this.idCounter += 1
    const cryptoObject = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
    return cryptoObject?.randomUUID?.() ?? `record-${this.now().toString(36)}-${this.idCounter.toString(36)}`
  }
}

function isEnvelope(value: unknown): value is PersistedEnvelope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const object = value as Record<string, unknown>
  return object[ENVELOPE_MARKER] === ENVELOPE_VERSION &&
    typeof object.revision === 'string' && Number.isFinite(object.createdAt) && Number.isFinite(object.updatedAt) &&
    Object.prototype.hasOwnProperty.call(object, 'value')
}

function cloneJson<T>(value: T): T {
  let encoded: string | undefined
  try {
    encoded = JSON.stringify(value)
  } catch (error) {
    throw new TypeError(`Value must be JSON-serializable: ${String(error)}`)
  }
  if (encoded === undefined) throw new TypeError('Value must be JSON-serializable')
  return JSON.parse(encoded) as T
}

/** Deeply freeze a JSON value in place. Frozen subtrees are already immutable, so they stop the walk. */
export function freezeJson<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const child of Object.values(value as object)) freezeJson(child)
  return value
}

/**
 * A mutable view of a result that may hold frozen store values, for callers
 * outside the host (plugins, component backends) that keep the old contract of
 * owning what they read. Frozen plain objects and arrays are copied; unfrozen
 * containers are rebuilt only when something inside them was copied; class
 * instances, functions and other objects pass through untouched.
 */
export function thawJson<T>(value: T, seen = new Map<object, unknown>()): T {
  if (value === null || typeof value !== 'object') return value
  const object = value as object
  // A finished object maps to its result; one still being walked (a cycle) keeps its reference.
  if (seen.has(object)) return (seen.get(object) ?? object) as T
  const array = Array.isArray(object)
  const prototype = Object.getPrototypeOf(object)
  if (!array && prototype !== Object.prototype && prototype !== null) return value
  seen.set(object, undefined)
  let changed = Object.isFrozen(object)
  const entries = Object.entries(object).map(([key, child]) => {
    const next = thawJson(child, seen)
    if (next !== child) changed = true
    return [key, next] as const
  })
  let result: unknown = object
  if (changed) {
    const copy: Record<string, unknown> = array ? [] as unknown as Record<string, unknown> : prototype === null ? Object.create(null) : {}
    for (const [key, next] of entries) copy[key] = next
    result = copy
  }
  seen.set(object, result)
  return result as T
}

/**
 * Turn a private, freshly checked value into the next stored version. Subtrees
 * equal to the previous version (same keys in the same order, equal leaves)
 * are replaced by the previous frozen objects, so versions share memory and
 * later work can recognize unchanged parts by identity. Only new parts are frozen.
 */
export function adoptJson<T>(previous: unknown, next: T): T {
  return freezeJson(share(previous, next) as T)
}

function share(previous: unknown, next: unknown): unknown {
  if (previous === next) return previous
  if (previous === null || next === null || typeof previous !== 'object' || typeof next !== 'object') return next
  if (Array.isArray(previous) !== Array.isArray(next)) return next
  const before = previous as Record<string, unknown>, after = next as Record<string, unknown>
  let same = true
  if (Array.isArray(after)) {
    const list = before as unknown as unknown[]
    if (list.length !== after.length) same = false
    for (let index = 0; index < after.length; index++) {
      const child = index < list.length ? share(list[index], after[index]) : after[index]
      if (child !== list[index]) same = false
      after[index] = child
    }
  } else {
    const keys = Object.keys(before), nextKeys = Object.keys(after)
    if (keys.length !== nextKeys.length) same = false
    for (let index = 0; index < nextKeys.length; index++) {
      const key = nextKeys[index]!
      if (keys[index] !== key) same = false
      const child = Object.hasOwn(before, key) ? share(before[key], after[key]) : after[key]
      if (child !== before[key]) same = false
      after[key] = child
    }
  }
  return same ? previous : next
}

function matches(target: SubscriptionOptions, table: string, key: string): boolean {
  return (target.table === undefined || target.table === table) &&
    (target.key === undefined || target.key === key)
}

/** Stamp the current device on the trigger/outcome sentences written with an execution row. */
function narrationWithDevice(options: RecordWriteOptions): RecordWriteOptions {
  const device = currentDevice()
  if (!device) return options
  const stamp = (draft: RunEventDraft | undefined): RunEventDraft => ({ ...(draft ?? { stage: 'trigger', actor: 'engine', text: '' }), origin: { ...draft?.origin, device: draft?.origin?.device ?? device } })
  // Only annotate sentences the caller supplied; derived sentences get the device via the fallback below.
  return { ...options, narration: { ...(options.narration?.trigger ? { trigger: stamp(options.narration.trigger) } : {}), ...(options.narration?.outcome ? { outcome: stamp(options.narration.outcome) } : {}), device } as RecordWriteOptions['narration'] }
}

/** Matches structured selectors on resident metadata; durable storage uses equivalent SQL. */
function matchesFilter(value: unknown, filter: RecordFilter): boolean {
  const actual = indexedValue(value, filter.field)
  switch (filter.op ?? 'eq') {
    case 'contains': return typeof actual === 'string' && typeof filter.value === 'string' && actual.includes(filter.value)
    case 'eq': return actual === filter.value || actual == null && filter.value == null
    case 'ne': return !(actual === filter.value || actual == null && filter.value == null)
    case 'in': return Array.isArray(filter.value) && filter.value.some(item => actual === item || actual == null && item == null)
    case 'gt': return actual != null && (actual as number) > (filter.value as number)
    case 'gte': return actual != null && (actual as number) >= (filter.value as number)
    case 'lt': return actual != null && (actual as number) < (filter.value as number)
    case 'lte': return actual != null && (actual as number) <= (filter.value as number)
  }
}

/** Bounded display preview is derived data; canonical reports are never shortened. */
function notificationMetadata(value: JsonValue): JsonValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const { body, ...metadata } = value as Record<string, JsonValue>
  if (typeof body === 'string') {
    let preview = '', count = 0
    for (const character of body) { if (count++ === 240) break; preview += character }
    metadata.bodyPreview = preview
  } else delete metadata.bodyPreview
  return freezeJson(metadata)
}
