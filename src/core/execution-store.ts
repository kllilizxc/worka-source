/**
 * Host-side contract for the durable execution store.
 *
 * The implementation owns no SQLite handle. Every operation is a bounded RPC
 * to `execution-worker.js`; this keeps DatabaseSync, JSON parsing, and
 * retention work away from the HTTP event loop. The wire protocol and its
 * admission queue live in worker-rpc.ts; the byte budgets and wire-argument
 * preparation live in execution-budget.ts. This module keeps the public
 * client, the response validation, and the process-local test backend.
 */

import { isExecutionEfficiency } from '../execution-efficiency';
import { isTurnStorageRead } from './turn-storage';
import type {
  ExecutionRef,
  RecordSnapshot,
  RecordWriteOptions,
} from './types'
import {
  ExecutionCapacityError,
  ExecutionIdReuseError,
  ExecutionRevisionConflictError,
  ExecutionStoreError,
} from './execution-errors'
import {
  boundedCursor,
  boundedIdentifier,
  boundedLimit,
  boundedNonNegative,
  boundedOffset,
  boundedOrigin,
  boundedText,
  executionIdentityHash,
  normalizeBudgets,
  positiveInteger,
  prepareSave,
  prepareUpdate,
  safeMultiply,
  settledReceiptStatus,
  truncateUtf8,
  utf8Bytes,
  DEFAULT_EXECUTION_CRITICAL_QUEUE,
  DEFAULT_EXECUTION_CRITICAL_QUEUE_BYTES,
  DEFAULT_EXECUTION_QUEUE,
  DEFAULT_EXECUTION_QUEUE_BYTES,
  type ExecutionIdentity,
  type ExecutionStoreBudgets,
} from './execution-budget'
import { type ExecutionHistoryRow, type ExecutionHistorySnapshot, readHistoryPage } from './execution-history'
import { WorkerRpcClient } from './worker-rpc'
import { executionFailureClass, failureStamp, isFailureStatus, normalizeDraft, parseEventDraft, previewTarget, transitionEvents } from './run-event-rules'
import { sanitizeUsageErrorText } from '../failure-classification'
import type { FailureGroup, RunEvent, RunEventDraft } from '@dsh-workbench/runtime/internal'

export const EXECUTION_STORE_SCHEMA_VERSION = 2
export const DEFAULT_EXECUTION_PATH = 'executions.sqlite'

// The budget constants, budget shape, identity hash, and error classes keep
// their historical home on this module.
export {
  DEFAULT_EXECUTION_ACTIVE_ROWS,
  DEFAULT_EXECUTION_CRITICAL_QUEUE,
  DEFAULT_EXECUTION_CRITICAL_QUEUE_BYTES,
  DEFAULT_EXECUTION_DETAIL_BYTES,
  DEFAULT_EXECUTION_INPUT_BYTES,
  DEFAULT_EXECUTION_METADATA_BYTES,
  DEFAULT_EXECUTION_METADATA_ROWS,
  DEFAULT_EXECUTION_PAYLOAD_BYTES,
  DEFAULT_EXECUTION_PAYLOAD_TTL_MS,
  DEFAULT_EXECUTION_QUERY_LIMIT,
  DEFAULT_EXECUTION_QUEUE,
  DEFAULT_EXECUTION_QUEUE_BYTES,
  DEFAULT_EXECUTION_RECEIPTS,
  DEFAULT_EXECUTION_RESULT_BYTES,
  executionIdentityHash,
  executionRequestHash,
  type ExecutionIdentity,
  type ExecutionStoreBudgets,
} from './execution-budget'
export {
  ExecutionBudgetError,
  ExecutionCapacityError,
  ExecutionIdReuseError,
  ExecutionRevisionConflictError,
  ExecutionStoreError,
} from './execution-errors'

export interface ExecutionMeta {
  readonly workOrigin?: import('../external-actions').WorkOrigin;
  readonly prerequisiteParent?: import('./types').PrerequisiteParent;
  readonly humanInput?: boolean;
  readonly sessionMessage?: Readonly<import('../session-communication').SessionMessage>;
  readonly locale?: string;
  readonly efficiency?: import('../execution-efficiency').ExecutionEfficiency;
  readonly hostInterrupted?: boolean;
  readonly modelSelection?: import('./types').ScheduleModel
  readonly id: string
  readonly kind: ExecutionRef['kind']
  readonly status: ExecutionRef['status']
  readonly componentId?: string
  readonly noteId?: string
  readonly scheduleId?: string
  readonly scheduleTargetIdentity?: string
  readonly sessionId?: string
  readonly parentExecutionId?: string
  readonly externalId?: string
  readonly connectionId?: string
  readonly messageId?: string
  readonly recoveredFromTurn?: number
  readonly nativeRecoveryAfterSeq?: number
  readonly shutdownResumeUsed?: boolean
  readonly activeContinuationId?: string
  readonly fallbackSuggestion?: string
  readonly replyProjectionPending?: boolean
  readonly silentReply?: boolean
  readonly suggestedNext?: string
  readonly startedAt: number
  readonly finishedAt?: number
  readonly error?: string
  readonly summary?: string
  readonly detailTruncated?: boolean
  readonly detailExpired?: boolean
  readonly inputBytes?: number
  readonly resultBytes?: number
  readonly payloadDropped?: boolean
  /** Trial run: never advances cursors, notifies or counts toward health. */
  readonly dryRun?: boolean
  /** Preview launch identity and verified readiness survive payload expiry. */
  readonly previewInputHash?: string
  readonly previewReady?: boolean
  readonly fingerprint?: string
  readonly repairable?: 'retryable' | 'diagnose' | 'manual'
  readonly retryOf?: string
  readonly interruptedAtStage?: string
  readonly resolvedAt?: number
  /** Housekeeping runs (capture, desk agent, author notices) never derive notifications. */
  readonly silent?: boolean
  /** Who started the run: user, schedule, action or agent. */
  readonly callerKind?: string
  readonly replyOrigin?: 'user' | 'background'
  /** A scheduled run whose target state changed. */
  readonly changed?: boolean
}

/** A run event joined with the few run columns consumers filter on. */
/** See RunEventQuery.notable; the SQLite worker applies the same rule in SQL. */
export function notableRun(meta: Pick<ExecutionMeta, 'kind' | 'silent' | 'callerKind' | 'changed'>): boolean {
  return meta.silent !== true && !((meta.kind === 'schedule' || meta.callerKind === 'schedule') && meta.changed !== true)
}

export interface RecentRunEvent extends RunEvent {
  readonly run: { readonly kind: string; readonly status: string; readonly noteId?: string; readonly connectionId?: string }
}

export interface RunEventQuery {
  readonly since: number
  readonly stages?: readonly RunEvent['stage'][]
  readonly noteIds?: readonly string[]
  readonly limit?: number
  readonly includeDryRun?: boolean
  /**
   * Only runs worth telling someone about: no silent runs, and no scheduled
   * run (or the action it started) that changed nothing. Routine ticks stay
   * on their own timelines.
   */
  readonly notable?: boolean
}

export interface FailureGroupQuery {
  readonly since: number
  readonly noteIds?: readonly string[]
  readonly fingerprints?: readonly string[]
  readonly limit?: number
  readonly includeResolved?: boolean
}

export interface ExecutionMetaPage {
  readonly rows: readonly RecordSnapshot<ExecutionMeta>[]
  readonly nextCursor?: string
}

export interface ExecutionQuery {
  readonly noteIds?: readonly string[]
  readonly noteId?: string
  readonly connectionId?: string
  readonly externalId?: string
  readonly sessionId?: string
  readonly kind?: ExecutionRef['kind']
  readonly status?: ExecutionRef['status']
  readonly activeOnly?: boolean
  readonly latestPerNote?: boolean
  readonly limit: number
  readonly cursor?: string
}

export interface ExecutionDetail {
  readonly text: string
  readonly nextOffset?: number
  readonly done: boolean
  readonly expired: boolean
}

export interface ExecutionReceipt {
  readonly requestId: string
  readonly executionId: string
  /** Stable admission fingerprint. */
  readonly requestHash: string
  readonly status: ExecutionRef['status']
  readonly sessionId?: string
  readonly componentId?: string
  readonly noteId?: string
}

export interface ExecutionStoreStats {
  readonly metadataRows: number
  readonly activeRows: number
  readonly receiptRows: number
  readonly payloadRows: number
  readonly payloadBytes: number
  readonly schemaVersion: number
}

export interface ExecutionStoreOptions extends Partial<ExecutionStoreBudgets> {
  /** Durable file owned by the execution worker. `:memory:` is test-only. */
  readonly path: string
  /** Compiled worker entry; defaults to the sibling `execution-worker.js`. */
  readonly workerPath?: string | URL
  readonly maxQueue?: number
  readonly maxQueueBytes?: number
  readonly maxCriticalQueue?: number
  readonly maxCriticalQueueBytes?: number
  readonly now?: () => number
}

export interface ExecutionStoreChange {
  readonly table: 'executions' | 'run_events'
  readonly key: string
  readonly previous?: RecordSnapshot<ExecutionMeta>
  readonly current?: RecordSnapshot<ExecutionMeta>
  /** run_events changes only: the events appended to run `key`. */
  readonly events?: readonly RunEvent[]
}

export interface ExecutionStoreLike {
  readonly ready: Promise<void>
  /** Hash an admission identity using this store's configured input budget. */
  executionIdentityHash(execution: ExecutionIdentity): string
  getExecution(id: string, options?: { readonly maxBytes?: number }): Promise<RecordSnapshot<ExecutionRef> | undefined>
  getExecutionMeta(id: string): Promise<RecordSnapshot<ExecutionMeta> | undefined>
  queryExecutionMeta(query: ExecutionQuery): Promise<ExecutionMetaPage>
  openExecutionHistory(from: number, cutoff: number, includeText?: boolean): Promise<ExecutionHistorySnapshot>
  readExecutionDetail(id: string, options?: { readonly offset?: number; readonly limit?: number }): Promise<ExecutionDetail>
  getExecutionReceipt(id: string): Promise<ExecutionReceipt | undefined>
  saveExecution(execution: ExecutionRef, options?: RecordWriteOptions): Promise<RecordSnapshot<ExecutionRef>>
  updateExecution(id: string, patch: Partial<ExecutionRef>, options?: RecordWriteOptions): Promise<RecordSnapshot<ExecutionRef>>
  deleteExecution(id: string, expectedRevision?: string | number | null): Promise<boolean>
  pruneExecutions(options?: { readonly maxExecutions?: number; readonly perNote?: number; readonly protectedIds?: readonly string[] }): Promise<number>
  stats(): Promise<ExecutionStoreStats>
  subscribe(listener: (change: ExecutionStoreChange) => void): () => void
  close(): Promise<void>
  /** Append narration; seq is assigned by the store. */
  appendEvents(events: readonly (RunEventDraft & { runId: string })[]): Promise<readonly RunEvent[]>
  listEvents(runId: string, options?: { readonly afterSeq?: number; readonly limit?: number }): Promise<readonly RunEvent[]>
  /** The latest event of each run, optionally restricted to one stage. */
  latestEvents(runIds: readonly string[], stage?: RunEvent['stage']): Promise<readonly RunEvent[]>
  /** Persistent consumers receive future outcomes atomically with the execution transition. */
  registerOutcomeConsumer(consumer: string): Promise<void>
  unregisterOutcomeConsumer(consumer: string): Promise<void>
  pendingOutcomes(consumer: string, limit: number, order?: 'oldest' | 'newest'): Promise<readonly RunEvent[]>
  acknowledgeOutcomes(consumer: string, events: readonly Pick<RunEvent, 'runId' | 'seq'>[]): Promise<void>
  recentEvents(query: RunEventQuery): Promise<readonly RecentRunEvent[]>
  failureGroups(query: FailureGroupQuery): Promise<readonly FailureGroup[]>
  /** Whether the work behind a failed run succeeded at or after `since` (see recoveredSince in the worker). */
  failureRecovered(runId: string, since: number): Promise<boolean>
}

interface MutationWire {
  readonly snapshot: unknown
  readonly previous?: unknown
  readonly current?: unknown
  readonly events?: readonly RunEvent[]
}

interface DeleteWire {
  readonly deleted: boolean
  readonly previous?: RecordSnapshot<ExecutionMeta>
}

/**
 * Public client for the execution worker. Constructing it starts the worker;
 * callers should await `ready` before serving requests.
 */
export class ExecutionStore implements ExecutionStoreLike {
  readonly ready: Promise<void>
  readonly budgets: ExecutionStoreBudgets

  private readonly rpc: WorkerRpcClient
  private readonly now: () => number
  private readonly listeners = new Set<(change: ExecutionStoreChange) => void>()
  private closed = false

  constructor(options: ExecutionStoreOptions) {
    if (!options.path) throw new TypeError('ExecutionStore path is required')
    this.budgets = normalizeBudgets(options)
    this.now = options.now ?? Date.now
    const maxQueue = positiveInteger(options.maxQueue ?? DEFAULT_EXECUTION_QUEUE, 'maxQueue')
    const maxQueueBytes = positiveInteger(options.maxQueueBytes ?? DEFAULT_EXECUTION_QUEUE_BYTES, 'maxQueueBytes')
    // There can be one terminal update for every admitted active execution.
    // Keep at least that many critical slots and enough bytes for the largest
    // bounded save/update in each slot; otherwise a full result burst could
    // still strand an accepted execution behind an apparently finite queue.
    const maxCriticalQueue = Math.max(
      positiveInteger(options.maxCriticalQueue ?? DEFAULT_EXECUTION_CRITICAL_QUEUE, 'maxCriticalQueue'),
      this.budgets.maxActiveRows,
    )
    const minimumCriticalBytes = safeMultiply(
      maxCriticalQueue,
      this.budgets.maxMetadataBytes + this.budgets.maxInputBytes + this.budgets.maxResultBytes + 4_096,
    )
    const maxCriticalQueueBytes = positiveInteger(
      Math.max(options.maxCriticalQueueBytes ?? DEFAULT_EXECUTION_CRITICAL_QUEUE_BYTES, minimumCriticalBytes),
      'maxCriticalQueueBytes',
    )
    this.rpc = new WorkerRpcClient({
      workerPath: options.workerPath ?? new URL('./execution-worker.js', import.meta.url),
      initArgs: {
        path: options.path,
        schemaVersion: EXECUTION_STORE_SCHEMA_VERSION,
        budgets: this.budgets,
      },
      maxQueue,
      maxQueueBytes,
      ordinaryByteBackpressure: true,
      maxCriticalQueue,
      maxCriticalQueueBytes,
      closedError: () => new ExecutionStoreError('ExecutionStore is closed', 'closed'),
      capacityError: reason => new ExecutionCapacityError(reason),
      decodeError: rehydrateRpcError,
    })
    this.ready = this.rpc.ready
  }

  async getExecutionMeta(id: string): Promise<RecordSnapshot<ExecutionMeta> | undefined> {
    this.ensureOpen()
    const result = await this.rpc.request<unknown>('getMeta', { id: boundedIdentifier(id, 'id') }, { protectedRead: isTurnStorageRead(), waitForCapacity: true })
    return result === undefined ? undefined : sanitizeMetaSnapshot(result)
  }

  executionIdentityHash(execution: ExecutionIdentity): string {
    this.ensureOpen()
    return executionIdentityHash(execution, this.budgets.maxInputBytes)
  }

  async openExecutionHistory(from: number, cutoff: number, includeText = false): Promise<ExecutionHistorySnapshot> {
    this.ensureOpen()
    const { id, oldestRetainedRun, missingJournal } = await this.rpc.request<{ id: number; oldestRetainedRun: number | null; missingJournal: boolean }>('openHistory', { from, cutoff, ...(includeText ? { includeText: true } : {}) }, { waitForCapacity: true })
    return {
      oldestRetainedRun, missingJournal,
      read: () => this.rpc.request<ExecutionHistoryRow[]>('readHistory', { id }, { waitForCapacity: true }),
      close: async () => { await this.rpc.request('closeHistory', { id }, { waitForCapacity: true }) },
    }
  }

  async queryExecutionMeta(query: ExecutionQuery): Promise<ExecutionMetaPage> {
    this.ensureOpen()
    const limit = boundedLimit(query.limit, this.budgets.maxQueryLimit)
    const args: Record<string, unknown> = { limit }
    if (query.noteIds !== undefined) {
      if (query.noteIds.length > this.budgets.maxQueryLimit) throw new ExecutionStoreError('Too many note ids', 'execution-budget')
      args.noteIds = [...new Set(query.noteIds.map(id => boundedIdentifier(id, 'noteId')))]
    }
    if (query.noteId !== undefined) args.noteId = boundedIdentifier(query.noteId, 'noteId')
    if (query.connectionId !== undefined) args.connectionId = boundedIdentifier(query.connectionId, 'connectionId')
    if (query.externalId !== undefined) args.externalId = boundedIdentifier(query.externalId, 'externalId')
    if (query.sessionId !== undefined) args.sessionId = boundedIdentifier(query.sessionId, 'sessionId')
    if (query.kind !== undefined) args.kind = query.kind
    if (query.status !== undefined) args.status = query.status
    if (query.activeOnly === true) args.activeOnly = true
    if (query.latestPerNote === true) args.latestPerNote = true
    if (query.cursor !== undefined) args.cursor = boundedCursor(query.cursor)
    const result = await this.rpc.request<unknown>('queryMeta', args, { protectedRead: isTurnStorageRead(), waitForCapacity: true })
    return sanitizeMetaPage(result, limit)
  }

  async readExecutionDetail(
    id: string,
    options: { readonly offset?: number; readonly limit?: number } = {},
  ): Promise<ExecutionDetail> {
    this.ensureOpen()
    const boundedId = boundedIdentifier(id, 'id')
    const offset = boundedOffset(options.offset ?? 0)
    const limit = boundedLimit(options.limit ?? this.budgets.maxDetailBytes, this.budgets.maxDetailBytes)
    const result = await this.rpc.request<unknown>('readDetail', { id: boundedId, offset, limit }, { protectedRead: isTurnStorageRead(), waitForCapacity: true })
    return sanitizeDetail(result, limit)
  }

  async getExecutionReceipt(id: string): Promise<ExecutionReceipt | undefined> {
    this.ensureOpen()
    const result = await this.rpc.request<unknown>('getReceipt', { id: boundedIdentifier(id, 'id') }, { protectedRead: isTurnStorageRead(), waitForCapacity: true })
    return result === undefined ? undefined : sanitizeReceipt(result)
  }

  /** Full single-row bounded detail read. The worker parses at most one bounded payload. */
  async getExecution(
    id: string,
    options: { readonly maxBytes?: number } = {},
  ): Promise<RecordSnapshot<ExecutionRef> | undefined> {
    this.ensureOpen()
    const maxBytes = boundedLimit(options.maxBytes ?? Math.max(this.budgets.maxInputBytes, this.budgets.maxResultBytes), Math.max(this.budgets.maxInputBytes, this.budgets.maxResultBytes))
    return this.rpc.request<RecordSnapshot<ExecutionRef> | undefined>('getMeta', { id: boundedIdentifier(id, 'id'), includePayload: true, maxBytes }, { protectedRead: isTurnStorageRead(), waitForCapacity: true })
  }

  async saveExecution(
    execution: ExecutionRef,
    options: RecordWriteOptions = {},
  ): Promise<RecordSnapshot<ExecutionRef>> {
    this.ensureOpen()
    const prepared = prepareSave(execution, options, this.budgets, this.now())
    const result = await this.rpc.request<MutationWire>('save', prepared.args, {
      critical: true,
      bytes: prepared.bytes,
    })
    this.emitMutation(result)
    return sanitizeExecutionSnapshot(result.snapshot)
  }

  async updateExecution(
    id: string,
    patch: Partial<ExecutionRef>,
    options: RecordWriteOptions = {},
  ): Promise<RecordSnapshot<ExecutionRef>> {
    this.ensureOpen()
    const prepared = prepareUpdate(id, patch, options, this.budgets, this.now())
    const result = await this.rpc.request<MutationWire>('update', prepared.args, {
      // An accepted execution must always have a finite reserved path to its
      // terminal receipt, even while ordinary list requests are queued.
      critical: true,
      bytes: prepared.bytes,
    })
    this.emitMutation(result)
    return sanitizeExecutionSnapshot(result.snapshot)
  }

  async deleteExecution(id: string, expectedRevision?: string | number | null): Promise<boolean> {
    this.ensureOpen()
    const result = await this.rpc.request<DeleteWire>('delete', { id: boundedIdentifier(id, 'id'), expectedRevision }, { critical: true })
    if (result.previous) this.emit({ table: 'executions', key: id, previous: sanitizeMetaSnapshot(result.previous) })
    return result.deleted
  }

  async pruneExecutions(options: { readonly maxExecutions?: number; readonly perNote?: number; readonly protectedIds?: readonly string[] } = {}): Promise<number> {
    this.ensureOpen()
    const protectedIds = options.protectedIds === undefined
      ? undefined
      : options.protectedIds.slice(0, 100_000).map(id => boundedIdentifier(id, 'protectedId'))
    return this.rpc.request<number>('prune', {
      ...(options.maxExecutions === undefined ? {} : { maxExecutions: positiveInteger(options.maxExecutions, 'maxExecutions') }),
      ...(options.perNote === undefined ? {} : { perNote: boundedNonNegative(options.perNote, Number.MAX_SAFE_INTEGER, 'perNote') }),
      protectedIds,
      batchSize: this.budgets.gcBatchSize,
    }, { critical: true })
  }

  async stats(): Promise<ExecutionStoreStats> {
    this.ensureOpen()
    return this.rpc.request<ExecutionStoreStats>('stats', {})
  }


  async appendEvents(events: readonly (RunEventDraft & { runId: string })[]): Promise<readonly RunEvent[]> {
    this.ensureOpen()
    if (!events.length) return []
    const payload = events.map(event => ({ ...parseEventDraft(event), runId: boundedIdentifier(event.runId, 'runId') }))
    const result = await this.rpc.request<{ events: RunEvent[] }>('appendEvents', { events: payload, now: this.now() }, { critical: true, bytes: utf8Bytes(JSON.stringify(payload)) })
    this.emitEvents(result.events)
    return result.events
  }

  async listEvents(runId: string, options: { readonly afterSeq?: number; readonly limit?: number } = {}): Promise<readonly RunEvent[]> {
    this.ensureOpen()
    const result = await this.rpc.request<{ events: RunEvent[] }>('listEvents', { runId: boundedIdentifier(runId, 'runId'), ...(options.afterSeq === undefined ? {} : { afterSeq: options.afterSeq }), ...(options.limit === undefined ? {} : { limit: options.limit }) })
    return result.events
  }

  async latestEvents(runIds: readonly string[], stage?: RunEvent['stage']): Promise<readonly RunEvent[]> {
    this.ensureOpen()
    if (!runIds.length) return []
    const result = await this.rpc.request<{ events: RunEvent[] }>('latestEvents', { runIds: runIds.map(id => boundedIdentifier(id, 'runId')), ...(stage === undefined ? {} : { stage }) })
    return result.events
  }

  async registerOutcomeConsumer(consumer: string): Promise<void> {
    this.ensureOpen()
    await this.rpc.request('registerOutcomeConsumer', { consumer: boundedIdentifier(consumer, 'consumer') })
  }

  async unregisterOutcomeConsumer(consumer: string): Promise<void> {
    this.ensureOpen()
    await this.rpc.request('unregisterOutcomeConsumer', { consumer: boundedIdentifier(consumer, 'consumer') })
  }

  async pendingOutcomes(consumer: string, limit: number, order: 'oldest' | 'newest' = 'oldest'): Promise<readonly RunEvent[]> {
    this.ensureOpen()
    return (await this.rpc.request<{events: RunEvent[]}>('pendingOutcomes', { consumer: boundedIdentifier(consumer, 'consumer'), limit, order })).events
  }

  async acknowledgeOutcomes(consumer: string, events: readonly Pick<RunEvent, 'runId' | 'seq'>[]): Promise<void> {
    this.ensureOpen()
    await this.rpc.request('acknowledgeOutcomes', { consumer: boundedIdentifier(consumer, 'consumer'), events })
  }

  async recentEvents(query: RunEventQuery): Promise<readonly RecentRunEvent[]> {
    this.ensureOpen()
    const result = await this.rpc.request<{ events: RecentRunEvent[] }>('recentEvents', { since: query.since, ...(query.stages ? { stages: query.stages } : {}), ...(query.noteIds ? { noteIds: query.noteIds } : {}), limit: query.limit ?? 20, excludeDryRun: !query.includeDryRun, ...(query.notable ? { notable: true } : {}) })
    return result.events
  }

  async failureGroups(query: FailureGroupQuery): Promise<readonly FailureGroup[]> {
    this.ensureOpen()
    const result = await this.rpc.request<{ groups: FailureGroup[] }>('failureGroups', query)
    return result.groups
  }

  async failureRecovered(runId: string, since: number): Promise<boolean> {
    this.ensureOpen()
    return (await this.rpc.request<{ recovered: boolean }>('failureRecovered', { runId, since })).recovered
  }

  private emitEvents(events: readonly RunEvent[] | undefined): void {
    if (!events?.length) return
    const byRun = new Map<string, RunEvent[]>()
    for (const event of events) byRun.set(event.runId, [...(byRun.get(event.runId) ?? []), event])
    for (const [runId, list] of byRun) this.emit({ table: 'run_events', key: runId, events: list })
  }

  subscribe(listener: (change: ExecutionStoreChange) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    await this.rpc.close()
  }

  private emitMutation(result: MutationWire): void {
    if (result.previous || result.current) {
      const previous = result.previous === undefined ? undefined : sanitizeMetaSnapshot(result.previous)
      const current = result.current === undefined ? undefined : sanitizeMetaSnapshot(result.current)
      this.emit({
        table: 'executions',
        key: current?.key ?? previous?.key ?? sanitizeMetaSnapshot(result.snapshot).key,
        previous,
        current,
      })
    }
    this.emitEvents(result.events)
  }

  private emit(change: ExecutionStoreChange): void {
    for (const listener of this.listeners) {
      try {
        listener(change)
      } catch {
        // Subscribers are observers; a broken observer cannot undo a commit.
      }
    }
  }

  private ensureOpen(): void {
    if (this.closed) throw new ExecutionStoreError('ExecutionStore is closed', 'closed')
  }
}

/** Async factory for a ready execution store. */
export async function openExecutionStore(options: ExecutionStoreOptions): Promise<ExecutionStore> {
  const store = new ExecutionStore(options)
  await store.ready
  return store
}

function rehydrateRpcError(error: { readonly name?: string; readonly message: string; readonly code?: string }): Error {
  const result = new ExecutionStoreError(error.message, error.code ?? 'execution-worker-error')
  result.name = error.name ?? 'ExecutionWorkerError'
  return result
}

/**
 * Keep the query boundary a metadata boundary even if a worker sends
 * its stored metadata JSON back verbatim.  Reading known fields by name is
 * intentional: enumerating an arbitrary metadata object would recreate the
 * very large-object work this store is designed to remove.
 */
function sanitizeMetaPage(value: unknown, limit: number): ExecutionMetaPage {
  const object = responseObject(value, 'queryMeta response')
  if (!Array.isArray(object.rows)) throw new ExecutionStoreError('Invalid queryMeta response', 'protocol')
  if (object.rows.length > limit) throw new ExecutionStoreError('queryMeta returned more rows than requested', 'protocol')
  const rows = object.rows.slice(0, limit).map(row => sanitizeMetaSnapshot(row))
  const nextCursor = responseCursor(object.nextCursor)
  return { rows, ...(nextCursor === undefined ? {} : { nextCursor }) }
}

function sanitizeMetaSnapshot(value: unknown): RecordSnapshot<ExecutionMeta> {
  const object = responseObject(value, 'execution metadata response')
  const source = responseObject(object.value, 'execution metadata value')
  const id = responseIdentifier(source.id ?? object.key, 'id')
  const key = responseIdentifier(object.key ?? id, 'key')
  const kind = responseKind(source.kind)
  const status = responseStatus(source.status)
  const metadata: ExecutionMeta = {
    id,
    ...(typeof source.locale === 'string' && source.locale.length <= 100 ? { locale: source.locale } : {}),
    kind,
    status,
    ...(responseIdentifierOptional(source.componentId, 'componentId') === undefined ? {} : { componentId: responseIdentifierOptional(source.componentId, 'componentId') }),
    ...(responseIdentifierOptional(source.noteId, 'noteId') === undefined ? {} : { noteId: responseIdentifierOptional(source.noteId, 'noteId') }),
    ...(responseIdentifierOptional(source.scheduleId, 'scheduleId') === undefined ? {} : { scheduleId: responseIdentifierOptional(source.scheduleId, 'scheduleId') }),
    ...(typeof source.scheduleTargetIdentity === 'string' && /^[0-9a-f]{64}$/.test(source.scheduleTargetIdentity) ? { scheduleTargetIdentity: source.scheduleTargetIdentity } : {}),
    ...(responseIdentifierOptional(source.sessionId, 'sessionId') === undefined ? {} : { sessionId: responseIdentifierOptional(source.sessionId, 'sessionId') }),
    ...(responseIdentifierOptional(source.parentExecutionId, 'parentExecutionId') === undefined ? {} : { parentExecutionId: responseIdentifierOptional(source.parentExecutionId, 'parentExecutionId') }),
    ...(responseIdentifierOptional(source.externalId, 'externalId') === undefined ? {} : { externalId: responseIdentifierOptional(source.externalId, 'externalId') }),
    ...(responseIdentifierOptional(source.connectionId, 'connectionId') === undefined ? {} : { connectionId: responseIdentifierOptional(source.connectionId, 'connectionId') }),
    ...(responseIdentifierOptional(source.messageId, 'messageId') === undefined ? {} : { messageId: responseIdentifierOptional(source.messageId, 'messageId') }),
    ...(typeof source.recoveredFromTurn === 'number' && Number.isSafeInteger(source.recoveredFromTurn) && source.recoveredFromTurn > 0 ? { recoveredFromTurn: source.recoveredFromTurn } : {}),
    ...(typeof source.nativeRecoveryAfterSeq === 'number' && Number.isSafeInteger(source.nativeRecoveryAfterSeq) && source.nativeRecoveryAfterSeq >= 0 ? { nativeRecoveryAfterSeq: source.nativeRecoveryAfterSeq } : {}),
    ...(source.shutdownResumeUsed === true ? { shutdownResumeUsed: true } : {}),
    ...(responseIdentifierOptional(source.activeContinuationId, 'activeContinuationId') === undefined ? {} : { activeContinuationId: responseIdentifierOptional(source.activeContinuationId, 'activeContinuationId') }),
    ...(responseBoundedText(source.fallbackSuggestion, 240) === undefined ? {} : { fallbackSuggestion: responseBoundedText(source.fallbackSuggestion, 240) }),
    ...(source.replyProjectionPending === true ? { replyProjectionPending: true } : {}),
    ...(source.silentReply === true ? { silentReply: true } : {}),
    ...(responseBoundedText(source.suggestedNext, 240) === undefined ? {} : { suggestedNext: responseBoundedText(source.suggestedNext, 240) }),
    ...(source.modelSelection === undefined ? {} : { modelSelection: responseModel(source.modelSelection) }),
    ...(isExecutionEfficiency(source.efficiency) ? { efficiency: source.efficiency } : {}),
    startedAt: responseFinite(source.startedAt, 'startedAt'),
    ...(source.finishedAt === undefined || source.finishedAt === null ? {} : { finishedAt: responseFinite(source.finishedAt, 'finishedAt') }),
    ...(responseBoundedText(source.error, 320) === undefined ? {} : { error: responseBoundedText(source.error, 320) }),
    ...(responseBoundedText(source.summary, 1_024) === undefined ? {} : { summary: responseBoundedText(source.summary, 1_024) }),
    ...(responseByteCount(source.inputBytes, 'inputBytes') === undefined ? {} : { inputBytes: responseByteCount(source.inputBytes, 'inputBytes') }),
    ...(responseByteCount(source.resultBytes, 'resultBytes') === undefined ? {} : { resultBytes: responseByteCount(source.resultBytes, 'resultBytes') }),
    ...(source.hostInterrupted === true ? { hostInterrupted: true } : {}),
    ...(source.detailTruncated === true ? { detailTruncated: true } : {}),
    ...(source.detailExpired === true ? { detailExpired: true } : {}),
    ...(source.payloadDropped === true ? { payloadDropped: true } : {}),
    ...(source.dryRun === true ? { dryRun: true } : {}),
    ...(typeof source.previewInputHash === 'string' && /^[0-9a-f]{64}$/.test(source.previewInputHash) ? { previewInputHash: source.previewInputHash } : {}),
    ...(source.previewReady === true ? { previewReady: true } : {}),
    ...(typeof source.fingerprint === 'string' && source.fingerprint.length <= 128 ? { fingerprint: source.fingerprint } : {}),
    ...(source.repairable === 'retryable' || source.repairable === 'diagnose' || source.repairable === 'manual' ? { repairable: source.repairable } : {}),
    ...(responseIdentifierOptional(source.retryOf, 'retryOf') === undefined ? {} : { retryOf: responseIdentifierOptional(source.retryOf, 'retryOf') }),
    ...(typeof source.interruptedAtStage === 'string' ? { interruptedAtStage: responseBoundedText(source.interruptedAtStage, 32) } : {}),
    ...(typeof source.resolvedAt === 'number' && Number.isFinite(source.resolvedAt) ? { resolvedAt: source.resolvedAt } : {}),
    ...(source.silent === true ? { silent: true } : {}),
    ...(typeof source.callerKind === 'string' && source.callerKind.length <= 16 ? { callerKind: source.callerKind } : {}),
    ...(source.workOrigin === 'default-follow-up' ? {workOrigin:source.workOrigin} : {}),
    ...(typeof source.humanInput === 'boolean' ? {humanInput:source.humanInput} : {}),
    ...(parseSessionMessage(source.sessionMessage) ? {sessionMessage:parseSessionMessage(source.sessionMessage)!} : {}),
    ...(parsePrerequisiteParent(source.prerequisiteParent) ? {prerequisiteParent:parsePrerequisiteParent(source.prerequisiteParent)!} : {}),
    ...(source.replyOrigin === 'user' || source.replyOrigin === 'background' ? { replyOrigin: source.replyOrigin } : {}),
    ...(source.changed === true ? { changed: true } : {}),
  }
  const origin = responseOrigin(object.origin)
  return {
    ...(origin === undefined ? {} : { origin }),
    table: 'executions',
    key,
    value: metadata,
    revision: responseRevision(object.revision),
    createdAt: responseFinite(object.createdAt, 'createdAt'),
    updatedAt: responseFinite(object.updatedAt, 'updatedAt'),
  }
}

/** Mutation acknowledgements intentionally carry metadata only. */
function sanitizeExecutionSnapshot(value: unknown): RecordSnapshot<ExecutionRef> {
  const metadata = sanitizeMetaSnapshot(value)
  return { ...metadata, value: metadata.value as ExecutionRef }
}

function sanitizeDetail(value: unknown, limit: number): ExecutionDetail {
  const object = responseObject(value, 'readDetail response')
  const text = responseText(object.text, limit) ?? ''
  const done = object.done === true
  const expired = object.expired === true
  const nextOffset = object.nextOffset === undefined ? undefined : boundedOffset(object.nextOffset as number)
  return { text, ...(nextOffset === undefined ? {} : { nextOffset }), done, expired }
}

function sanitizeReceipt(value: unknown): ExecutionReceipt {
  const object = responseObject(value, 'execution receipt response')
  const requestId = responseIdentifier(object.requestId, 'requestId')
  const executionId = responseIdentifier(object.executionId, 'executionId')
  const requestHash = typeof object.requestHash === 'string' ? object.requestHash : ''
  if (utf8Bytes(requestHash) > 256) throw new ExecutionStoreError('Invalid requestHash in execution worker response', 'protocol')
  const receipt: ExecutionReceipt = {
    requestId,
    executionId,
    requestHash,
    status: responseStatus(object.status),
    ...(responseIdentifierOptional(object.sessionId, 'sessionId') === undefined ? {} : { sessionId: responseIdentifierOptional(object.sessionId, 'sessionId') }),
    ...(responseIdentifierOptional(object.componentId, 'componentId') === undefined ? {} : { componentId: responseIdentifierOptional(object.componentId, 'componentId') }),
    ...(responseIdentifierOptional(object.noteId, 'noteId') === undefined ? {} : { noteId: responseIdentifierOptional(object.noteId, 'noteId') }),
  }
  return receipt
}

function responseObject(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ExecutionStoreError(`Invalid ${field}`, 'protocol')
  return value as Record<string, unknown>
}

function responseOrigin(value: unknown): RecordSnapshot['origin'] | undefined {
  if (value === undefined || value === null) return undefined
  const object = responseObject(value, 'execution origin')
  if (!Array.isArray(object.chain) || object.chain.length > 128) throw new ExecutionStoreError('Invalid execution origin chain', 'protocol')
  const chain = object.chain.map(item => boundedIdentifier(responseIdentifier(item, 'origin.chain'), 'origin.chain'))
  const deliveryId = object.deliveryId === undefined || object.deliveryId === null
    ? undefined
    : boundedIdentifier(responseIdentifier(object.deliveryId, 'origin.deliveryId'), 'origin.deliveryId')
  const device = typeof object.device === 'string' && object.device.length > 0 && object.device.length <= 128 ? object.device : undefined
  return { chain, ...(deliveryId === undefined ? {} : { deliveryId }), ...(device === undefined ? {} : { device }) }
}

function responseText(value: unknown, maxBytes: number): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new ExecutionStoreError('Invalid text in execution worker response', 'protocol')
  return truncateUtf8(value, maxBytes)
}

function responseCursor(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || value.length === 0 || utf8Bytes(value) > 4_096) {
    throw new ExecutionStoreError('Invalid execution cursor in worker response', 'protocol')
  }
  return value
}

function responseBoundedText(value: unknown, maxBytes: number): string | undefined {
  return responseText(value, maxBytes)
}

function responseIdentifier(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new ExecutionStoreError(`Invalid ${field} in execution worker response`, 'protocol')
  if (utf8Bytes(value) > 4_096) throw new ExecutionStoreError(`${field} exceeds the response limit`, 'execution-budget')
  return value
}

function responseIdentifierOptional(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  return responseIdentifier(value, field)
}

function responseKind(value: unknown): ExecutionMeta['kind'] {
  if (value === 'schedule' || value === 'action' || value === 'agent' || value === 'subagent' || value === 'other') return value
  throw new ExecutionStoreError('Invalid execution kind in worker response', 'protocol')
}

function responseStatus(value: unknown): ExecutionMeta['status'] {
  if (value === 'queued' || value === 'started' || value === 'accepted' || value === 'running' || value === 'completed' || value === 'failed' || value === 'needs-input' || value === 'cancel-requested' || value === 'cancelled' || value === 'ambiguous' || value === 'unknown') return value
  throw new ExecutionStoreError('Invalid execution status in worker response', 'protocol')
}

function responseFinite(value: unknown, field: string): number {
  const numberValue = typeof value === 'bigint' ? Number(value) : value
  if (typeof numberValue !== 'number' || !Number.isFinite(numberValue)) throw new ExecutionStoreError(`Invalid ${field} in execution worker response`, 'protocol')
  return numberValue
}

function responseByteCount(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined
  const numberValue = responseFinite(value, field)
  if (!Number.isSafeInteger(numberValue) || numberValue < 0) throw new ExecutionStoreError(`Invalid ${field} in execution worker response`, 'protocol')
  return numberValue
}

function responseRevision(value: unknown): string {
  if (typeof value !== 'string' && typeof value !== 'number') throw new ExecutionStoreError('Invalid execution revision in worker response', 'protocol')
  return String(value)
}

/*
 * A process-local backend is used only by lightweight embedders and Bun unit
 * tests, where node:sqlite is unavailable. It deliberately has the same
 * bounded public contract and never falls back to the workbench KV table.
 * Production bootstrap passes an ExecutionStore pointed at dataRoot.
 */
interface MemoryExecutionRow {
  snapshot: RecordSnapshot<ExecutionRef>
  metadata: RecordSnapshot<ExecutionMeta>
  origin?: RecordSnapshot['origin']
  requestHash: string
  inputJson?: string
  resultJson?: string
  inputBytes: number
  resultBytes: number
}

interface MemoryExecutionState {
  rows: Map<string, MemoryExecutionRow>
  receipts: Map<string, MemoryExecutionReceipt>
  sequence: number
  events: Map<string, RunEvent[]>
  inboxes: Map<string, Map<string, RunEvent>>
}

interface MemoryExecutionReceipt extends ExecutionReceipt {
  readonly requestHash: string
}

const memoryStates = new WeakMap<object, MemoryExecutionState>()

/** Internal fallback factory; callers should inject the durable store in production. */
export function memoryExecutionStoreFor(owner: object, options: Partial<ExecutionStoreOptions> = {}): ExecutionStoreLike {
  let state = memoryStates.get(owner)
  if (!state) {
    state = { rows: new Map(), receipts: new Map(), sequence: 0, events: new Map(), inboxes: new Map() }
    memoryStates.set(owner, state)
  }
  return new MemoryExecutionStore(state, normalizeBudgets({ path: ':memory:', ...options }))
}

class MemoryExecutionStore implements ExecutionStoreLike {
  readonly ready = Promise.resolve()
  private readonly listeners = new Set<(change: ExecutionStoreChange) => void>()
  private closed = false

  constructor(
    private readonly state: MemoryExecutionState,
    private readonly budgets: ExecutionStoreBudgets,
  ) {}

  executionIdentityHash(execution: ExecutionIdentity): string {
    this.ensureOpen()
    return executionIdentityHash(execution, this.budgets.maxInputBytes)
  }

  async getExecutionMeta(id: string): Promise<RecordSnapshot<ExecutionMeta> | undefined> {
    this.ensureOpen()
    const metadata = this.state.rows.get(id)?.metadata
    return metadata === undefined ? undefined : cloneMetaSnapshot(metadata)
  }

  async openExecutionHistory(from: number, cutoff: number, includeText = false): Promise<ExecutionHistorySnapshot> {
    this.ensureOpen()
    const records: ExecutionHistoryRow[] = []
    let oldestRetainedRun: number | null = null
    let missingJournal = false
    for (const row of this.state.rows.values()) {
      const meta = row.metadata.value
      oldestRetainedRun = Math.min(oldestRetainedRun ?? meta.startedAt, meta.startedAt)
      const links = { runId: meta.id, runKind: meta.kind, noteId: meta.noteId, sessionId: meta.sessionId,
        connectionId: meta.connectionId, scheduleId: meta.scheduleId, parentExecutionId: meta.parentExecutionId, dryRun: meta.dryRun ? 1 : 0 }
      const events = this.state.events.get(meta.id)
      if (!events?.length) {
        if (meta.startedAt < cutoff && (meta.finishedAt === undefined || meta.finishedAt >= from)) missingJournal = true
        continue
      }
      const latestOutcome = [...events].reverse().find(event => event.stage === 'outcome')
      for (const event of events) {
        if (event.at < from || event.at >= cutoff) continue
        const evidence = event.evidence
        const latest = event === latestOutcome && typeof meta.finishedAt === 'number' && meta.finishedAt < cutoff
        const failure = event.stage === 'outcome' && (evidence?.error || latest && isFailureStatus(meta.status))
        const rawError = evidence?.error?.message ?? (latest ? meta.error : undefined)
        const errorText = includeText && failure ? sanitizeUsageErrorText(rawError) : undefined
        const resultObj = latest && event.stage === 'outcome' && row.snapshot.value.result && typeof row.snapshot.value.result === 'object' && !Array.isArray(row.snapshot.value.result)
          ? row.snapshot.value.result as Record<string, unknown> : undefined
        records.push({ ...links, at: event.at, seq: event.seq, stage: event.stage, actor: event.actor,
          evidenceExecution: evidence?.execution?.id, evidenceSession: evidence?.session?.id,
          evidenceConnection: evidence?.connection?.id, evidenceNote: evidence?.state?.noteId,
          evidenceState: evidence?.state?.stateRef, evidenceRevision: evidence?.state?.revision,
          repairable: evidence?.error?.repairable ?? (latest ? meta.repairable : undefined),
          ...(failure ? { failureClass: executionFailureClass(evidence?.error?.name, rawError, latest && meta.hostInterrupted === true, latest ? meta.status : undefined, evidence?.error?.code, evidence?.error?.status) } : {}),
          ...(errorText ? { errorText } : {}),
          ...(typeof resultObj?.sourcesProcessed === 'number' && Number.isSafeInteger(resultObj.sourcesProcessed) ? { sourcesProcessed: resultObj.sourcesProcessed } : {}),
          ...(typeof resultObj?.memoryWrites === 'number' && Number.isSafeInteger(resultObj.memoryWrites) ? { memoryWrites: resultObj.memoryWrites } : {}),
          ...(typeof resultObj?.todosChanged === 'boolean' ? { todosChanged: resultObj.todosChanged } : {}),
          backfilled: evidence?.backfilled ? 1 : 0 })
      }
    }
    records.sort((a, b) => a.at - b.at || compareIds(a.runId, b.runId) || (a.seq ?? 0) - (b.seq ?? 0))
    const iterator = records.values()
    return { oldestRetainedRun, missingJournal, read: async () => readHistoryPage(iterator), close: async () => { records.length = 0 } }
  }

  async queryExecutionMeta(query: ExecutionQuery): Promise<ExecutionMetaPage> {
    this.ensureOpen()
    const limit = boundedLimit(query.limit, this.budgets.maxQueryLimit)
    const noteIds = query.noteIds === undefined ? undefined : new Set(query.noteIds)
    let rows = [...this.state.rows.values()]
      .map(row => row.metadata)
      .filter(row => noteIds === undefined || !!row.value.noteId && noteIds.has(row.value.noteId))
      .filter(row => query.noteId === undefined || row.value.noteId === query.noteId)
      .filter(row => query.connectionId === undefined || row.value.connectionId === query.connectionId)
      .filter(row => query.externalId === undefined || row.value.externalId === query.externalId)
      .filter(row => query.sessionId === undefined || row.value.sessionId === query.sessionId)
      .filter(row => query.kind === undefined || row.value.kind === query.kind)
      .filter(row => query.status === undefined || row.value.status === query.status)
      .filter(row => !query.activeOnly || activeStatus(row.value.status))
      .sort(compareMeta)
    if (query.latestPerNote) {
      const seen = new Set<string>()
      rows = rows.filter(row => {
        if (!row.value.noteId) return true
        if (seen.has(row.value.noteId)) return false
        seen.add(row.value.noteId)
        return true
      })
    }
    if (query.cursor) rows = rows.filter(row => afterCursor(row, query.cursor!))
    const page = rows.slice(0, limit + 1)
    const next = page.length > limit ? page[limit - 1] : undefined
    return { rows: page.slice(0, limit).map(cloneMetaSnapshot), ...(next ? { nextCursor: encodeCursor(next) } : {}) }
  }

  async readExecutionDetail(id: string, options: { readonly offset?: number; readonly limit?: number } = {}): Promise<ExecutionDetail> {
    this.ensureOpen()
    const row = this.state.rows.get(id)
    if (!row || row.resultJson === undefined) return { text: '', done: true, expired: Boolean(row?.metadata.value.detailExpired) }
    const offset = boundedOffset(options.offset ?? 0)
    const limit = boundedLimit(options.limit ?? this.budgets.maxDetailBytes, this.budgets.maxDetailBytes)
    return readUtf8Detail(row.resultJson, offset, limit)
  }

  async getExecutionReceipt(id: string): Promise<ExecutionReceipt | undefined> {
    this.ensureOpen()
    const receipt = this.state.receipts.get(id)
    if (!receipt) return undefined
    return { ...receipt }
  }

  async getExecution(id: string): Promise<RecordSnapshot<ExecutionRef> | undefined> {
    this.ensureOpen()
    const snapshot = this.state.rows.get(id)?.snapshot
    return snapshot === undefined ? undefined : cloneExecutionSnapshot(snapshot)
  }

  async saveExecution(execution: ExecutionRef, options: RecordWriteOptions = {}): Promise<RecordSnapshot<ExecutionRef>> {
    this.ensureOpen()
    const prepared = prepareSave(execution, options, this.budgets, Date.now())
    const existing = this.state.rows.get(execution.id)
    const requestHash = String(prepared.args.requestHash)
    if (existing) {
      if (existing.requestHash !== requestHash) throw new ExecutionIdReuseError(execution.id)
      // `expectedRevision: null` is the normal admission form.  A retry of
      // the same request must remain idempotent even though the row now
      // exists; only an explicit non-null revision asks for a CAS check.
      if (options.expectedRevision !== undefined && options.expectedRevision !== null) {
        assertMemoryRevision(existing.metadata, options.expectedRevision)
      }
      return cloneExecutionSnapshot(existing.snapshot)
    }
    const receipt = this.state.receipts.get(execution.id)
    if (receipt) {
      if (requestHash !== receipt.requestHash) throw new ExecutionIdReuseError(execution.id)
      // A deleted row still leaves its receipt as the idempotency fence.  It
      // cannot safely manufacture a successful save result: doing so would
      // let a caller continue to an external side effect after the original
      // request has already been accepted.
      throw new ExecutionStoreError(`Request id '${execution.id}' already has a durable receipt; replay is denied`, 'execution-replay-denied')
    }
    if (execution.retainReceipt !== false && !settledReceiptStatus(execution.status)
      && [...this.state.receipts.values()].filter(receipt => !settledReceiptStatus(receipt.status)).length >= this.budgets.maxReceipts) throw new ExecutionCapacityError('unresolved receipt rows')
    if (activeStatus(execution.status) && this.activeCount() >= this.budgets.maxActiveRows) throw new ExecutionCapacityError('active executions')
    const input = prepared.args.inputJson as string | undefined
    const result = prepared.args.resultTooLarge ? undefined : prepared.args.resultJson as string | undefined
    const inputBytes = Number(prepared.args.inputBytes ?? 0)
    const resultBytes = result === undefined ? 0 : Number(prepared.args.resultBytes ?? 0)
    if (inputBytes > this.payloadBytesAvailable()) throw new ExecutionCapacityError('payload history')
    const keepResult = result !== undefined && resultBytes <= this.payloadBytesAvailable() - inputBytes
    const value = stampFailure(cloneExecution(execution, input, keepResult ? result : undefined, !keepResult && result !== undefined), undefined)
    const row = this.makeRow(value, requestHash, input, keepResult ? result : undefined, inputBytes, keepResult ? resultBytes : 0, prepared.args.now as number, undefined, options.origin === undefined ? undefined : boundedOrigin(options.origin))
    this.state.rows.set(execution.id, row)
    const events = this.insertEvents(execution.id, transitionEvents(undefined, row.metadata.value, options.narration, Number(prepared.args.now)), Number(prepared.args.now))
    if (execution.retainReceipt !== false) this.state.receipts.set(execution.id, { requestId: execution.id, executionId: execution.id, status: value.status, ...(value.sessionId ? { sessionId: value.sessionId } : {}), ...(value.noteId ? { noteId: value.noteId } : {}), ...(value.componentId ? {componentId:value.componentId} : {}), requestHash })
    this.emit({ table: 'executions', key: execution.id, current: row.metadata })
    this.emitEvents(events)
    return cloneExecutionSnapshot(row.snapshot)
  }

  async updateExecution(id: string, patch: Partial<ExecutionRef>, options: RecordWriteOptions = {}): Promise<RecordSnapshot<ExecutionRef>> {
    this.ensureOpen()
    const previous = this.state.rows.get(id)
    if (!previous) throw new ExecutionStoreError(`No execution exists for ${id}`, 'not-found')
    const prepared = prepareUpdate(id, patch, options, this.budgets, Date.now())
    assertMemoryRevision(previous.metadata, options.expectedRevision)
    const inputProvided = Object.prototype.hasOwnProperty.call(patch, 'input')
    const resultProvided = Object.prototype.hasOwnProperty.call(patch, 'result')
    const input = inputProvided
      ? { json: prepared.args.inputJson as string | undefined, bytes: Number(prepared.args.inputBytes ?? 0) }
      : undefined
    const result = resultProvided
      ? { json: prepared.args.resultJson as string | undefined, bytes: Number(prepared.args.resultBytes ?? 0), tooLarge: prepared.args.resultTooLarge === true }
      : undefined
    const metadataPatch = JSON.parse(String(prepared.args.patchJson)) as Partial<ExecutionRef>
    const nextValue = { ...previous.snapshot.value, ...metadataPatch,
      ...(inputProvided ? patch.input === undefined ? {} : { input: JSON.parse(input?.json ?? 'null') } : {}),
      ...(resultProvided ? patch.result === undefined ? {} : result?.tooLarge ? {} : { result: JSON.parse(result?.json ?? 'null') } : {}) } as ExecutionRef
    const previousReceipt = this.state.receipts.get(id)
    if (previousReceipt && settledReceiptStatus(previousReceipt.status) && !settledReceiptStatus(nextValue.status)
      && [...this.state.receipts.values()].filter(receipt => !settledReceiptStatus(receipt.status)).length >= this.budgets.maxReceipts) throw new ExecutionCapacityError('unresolved receipt rows')
    if (!activeStatus(previous.snapshot.value.status) && activeStatus(nextValue.status) && this.activeCount() >= this.budgets.maxActiveRows) {
      throw new ExecutionCapacityError('active executions')
    }
    if (inputProvided && patch.input === undefined) delete (nextValue as Record<string, unknown>).input
    if (resultProvided && patch.result === undefined) delete (nextValue as Record<string, unknown>).result
    for (const key of (prepared.args.clearMetadataKeys as string[] | undefined) ?? []) delete (nextValue as Record<string, unknown>)[key]
    if (result?.tooLarge) {
      (nextValue as Record<string, unknown>).payloadDropped = true
      ;(nextValue as Record<string, unknown>).detailExpired = true
    }
    const now = Date.now()
    const inputJson = inputProvided ? input?.json : previous.inputJson
    const inputBytes = inputProvided ? input?.bytes ?? 0 : previous.inputBytes
    const requestedResultJson = resultProvided ? result?.tooLarge ? undefined : result?.json : previous.resultJson
    const requestedResultBytes = resultProvided ? result?.bytes ?? 0 : previous.resultBytes
    const available = this.payloadBytesAvailable() + previous.inputBytes + previous.resultBytes
    const keepResult = requestedResultJson !== undefined && requestedResultBytes <= available - inputBytes
    const resultJson = keepResult ? requestedResultJson : undefined
    const resultBytes = keepResult
      ? requestedResultBytes
      : requestedResultJson === undefined
        ? result?.tooLarge ? requestedResultBytes : 0
        : requestedResultBytes
    if (requestedResultJson !== undefined && !keepResult) {
      (nextValue as Record<string, unknown>).payloadDropped = true
      ;(nextValue as Record<string, unknown>).detailExpired = true
    }
    const next = this.makeRow(stampFailure(nextValue, previous.snapshot.value.status), previous.requestHash, inputJson, resultJson, inputBytes, resultBytes, now, previous.metadata.revision, options.origin === undefined ? previous.snapshot.origin : boundedOrigin(options.origin))
    this.state.rows.set(id, next)
    const events = this.insertEvents(id, transitionEvents(previous.snapshot.value.status, next.metadata.value, options.narration, now), now)
    const receipt = this.state.receipts.get(id)
    if (receipt) this.state.receipts.set(id, { ...receipt, status: nextValue.status, ...(nextValue.sessionId ? { sessionId: nextValue.sessionId } : {}), ...(nextValue.noteId ? { noteId: nextValue.noteId } : {}) })
    this.emit({ table: 'executions', key: id, previous: previous.metadata, current: next.metadata })
    this.emitEvents(events)
    return cloneExecutionSnapshot(next.snapshot)
  }

  async deleteExecution(id: string, expectedRevision?: string | number | null): Promise<boolean> {
    this.ensureOpen()
    const previous = this.state.rows.get(id)
    if (!previous) return false
    assertMemoryRevision(previous.metadata, expectedRevision)
    this.state.rows.delete(id)
    this.state.events.delete(id)
    this.emit({ table: 'executions', key: id, previous: previous.metadata })
    return true
  }

  async pruneExecutions(options: { readonly maxExecutions?: number; readonly perNote?: number; readonly protectedIds?: readonly string[] } = {}): Promise<number> {
    this.ensureOpen()
    const max = options.maxExecutions ?? this.budgets.maxMetadataRows
    const perNote = options.perNote ?? 20
    const pendingResumeCutoff = Date.now() - 7 * 86_400_000
    const rows = [...this.state.rows.values()].sort((a, b) => compareMeta(a.metadata, b.metadata))
    const byId = new Map(rows.map(row => [row.metadata.key, row]))
    const retained = new Set<string>()
    const byNote = new Map<string, number>()
    for (const row of rows) {
      if (activeStatus(row.metadata.value.status)) continue
      if (row.metadata.value.noteId && (byNote.get(row.metadata.value.noteId) ?? 0) < perNote) {
        byNote.set(row.metadata.value.noteId, (byNote.get(row.metadata.value.noteId) ?? 0) + 1)
        retained.add(row.metadata.key)
      }
    }
    for (const row of rows) {
      if (retained.size >= max) break
      if (activeStatus(row.metadata.value.status)) continue
      retained.add(row.metadata.key)
    }
    const keep = new Set<string>(retained)
    for (const id of options.protectedIds ?? []) if (byId.has(id)) keep.add(id)
    for (const row of rows) {
      const meta = row.metadata.value
      if (activeStatus(meta.status)
        || (meta.kind === 'agent' && meta.hostInterrupted === true && !meta.shutdownResumeUsed && meta.startedAt >= pendingResumeCutoff)) {
        keep.add(row.metadata.key)
      }
    }
    // A retained child keeps its execution parent, but an old child that is
    // itself outside the retention set must not turn the whole history into a
    // permanent graph root.  Follow only the retained set's parent closure.
    const pending = [...keep]
    for (const id of pending) {
      const parent = byId.get(id)?.metadata.value.parentExecutionId
      if (parent !== undefined && byId.has(parent) && !keep.has(parent)) {
        keep.add(parent)
        pending.push(parent)
      }
    }
    let removed = 0
    for (const row of rows.slice().reverse()) {
      if (keep.has(row.metadata.key) || activeStatus(row.metadata.value.status)) continue
      this.state.rows.delete(row.metadata.key)
      this.state.events.delete(row.metadata.key)
      this.emit({ table: 'executions', key: row.metadata.key, previous: row.metadata })
      removed += 1
    }
    return removed
  }

  async stats(): Promise<ExecutionStoreStats> {
    this.ensureOpen()
    let payloadBytes = 0
    let payloadRows = 0
    for (const row of this.state.rows.values()) {
      const bytes = row.inputBytes + row.resultBytes
      if (bytes > 0) { payloadRows += 1; payloadBytes += bytes }
    }
    return { metadataRows: this.state.rows.size, activeRows: this.activeCount(), receiptRows: this.state.receipts.size, payloadRows, payloadBytes, schemaVersion: EXECUTION_STORE_SCHEMA_VERSION }
  }


  async appendEvents(events: readonly (RunEventDraft & { runId: string })[]): Promise<readonly RunEvent[]> {
    this.ensureOpen()
    const now = Date.now()
    for (const event of events) if (!this.state.rows.has(event.runId)) throw new ExecutionStoreError(`Execution ${event.runId} was not found`, 'not-found')
    const written: RunEvent[] = []
    for (const event of events) written.push(...this.insertEvents(event.runId, [normalizeDraft(parseEventDraft(event), parseEventDraft(event).stage, now)], now))
    this.emitEvents(written)
    return written
  }

  async listEvents(runId: string, options: { readonly afterSeq?: number; readonly limit?: number } = {}): Promise<readonly RunEvent[]> {
    this.ensureOpen()
    return (this.state.events.get(runId) ?? []).filter(event => event.seq > (options.afterSeq ?? -1)).slice(0, options.limit ?? 500).map(event => structuredClone(event))
  }

  async latestEvents(runIds: readonly string[], stage?: RunEvent['stage']): Promise<readonly RunEvent[]> {
    this.ensureOpen()
    return runIds.flatMap(id => { const event = this.state.events.get(id)?.findLast(event => stage === undefined || event.stage === stage); return event ? [structuredClone(event)] : [] })
  }

  async registerOutcomeConsumer(consumer: string): Promise<void> {
    this.ensureOpen()
    if (!this.state.inboxes.has(consumer)) this.state.inboxes.set(consumer, new Map())
  }

  async unregisterOutcomeConsumer(consumer: string): Promise<void> {
    this.ensureOpen()
    this.state.inboxes.delete(consumer)
  }

  async pendingOutcomes(consumer: string, limit: number, order: 'oldest' | 'newest' = 'oldest'): Promise<readonly RunEvent[]> {
    this.ensureOpen()
    const inbox = this.state.inboxes.get(consumer)
    if (!inbox) return []
    for (const [key, event] of inbox) if (!this.state.events.get(event.runId)?.some(item => item.seq === event.seq)) inbox.delete(key)
    return [...inbox.values()].sort((a,b) => (order === 'newest' ? -1 : 1) * (a.at-b.at || (a.runId === b.runId ? a.seq-b.seq : a.runId < b.runId ? -1 : 1))).slice(0, Math.min(limit,500)).map(event => structuredClone(event))
  }

  async acknowledgeOutcomes(consumer: string, events: readonly Pick<RunEvent, 'runId' | 'seq'>[]): Promise<void> {
    this.ensureOpen()
    for (const event of events) this.state.inboxes.get(consumer)?.delete(JSON.stringify([event.runId,event.seq]))
  }

  async recentEvents(query: RunEventQuery): Promise<readonly RecentRunEvent[]> {
    this.ensureOpen()
    const noteIds = query.noteIds ? new Set(query.noteIds) : undefined
    const out: RecentRunEvent[] = []
    for (const [runId, list] of this.state.events) {
      const meta = this.state.rows.get(runId)?.metadata.value
      if (!meta) continue
      if (!query.includeDryRun && (meta as ExecutionMeta).dryRun) continue
      if (noteIds && (!meta.noteId || !noteIds.has(meta.noteId))) continue
      if (query.notable && !notableRun(meta)) continue
      for (const event of list) {
        if (event.at < query.since) continue
        if (query.stages && !query.stages.includes(event.stage)) continue
        out.push({ ...structuredClone(event), run: { kind: meta.kind, status: meta.status, ...(meta.noteId ? { noteId: meta.noteId } : {}), ...(meta.connectionId ? { connectionId: meta.connectionId } : {}) } })
      }
    }
    return out.sort((a, b) => b.at - a.at || b.runId.localeCompare(a.runId) || b.seq - a.seq).slice(0, query.limit ?? 20)
  }

  async failureGroups(query: FailureGroupQuery): Promise<readonly FailureGroup[]> {
    this.ensureOpen()
    const rows = [...this.state.rows.values()].map(row => row.metadata.value)
    const noteIds = query.noteIds ? new Set(query.noteIds) : undefined
    const groups = new Map<string, ExecutionMeta[]>()
    const fingerprints = query.fingerprints && new Set(query.fingerprints)
    // A child whose failure its parent already reports (parent.externalId) is one problem, not two.
    const represented = new Set(rows.filter(row => row.externalId && isFailureStatus(row.status)).map(row => row.externalId!))
    for (const meta of rows) {
      if (!isFailureStatus(meta.status) || !meta.fingerprint || meta.dryRun || (meta.resolvedAt && !query.includeResolved) || represented.has(meta.id)) continue
      if ((meta.finishedAt ?? meta.startedAt) < query.since) continue
      if (fingerprints && !fingerprints.has(meta.fingerprint)) continue
      if (noteIds && meta.noteId && !noteIds.has(meta.noteId)) continue
      groups.set(meta.fingerprint, [...(groups.get(meta.fingerprint) ?? []), meta])
    }
    const result: FailureGroup[] = []
    for (const [fingerprint, list] of groups) {
      list.sort((a, b) => (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt) || b.id.localeCompare(a.id))
      const latest = list[0]!
      const lastAt = latest.finishedAt ?? latest.startedAt
      const resolved = this.recoveredSince(latest, lastAt, rows)
      if (resolved && !query.includeResolved) continue
      const events = this.state.events.get(latest.id) ?? []
      const outcome = [...events].reverse().find(event => event.stage === 'outcome')
      result.push({
        fingerprint, count: list.length, firstAt: Math.min(...list.map(item => item.startedAt)), lastAt, latestRunId: latest.id,
        repairable: latest.repairable ?? 'diagnose', text: outcome?.text ?? latest.error ?? '运行失败', status: latest.status,
        ...(latest.noteId ? { noteId: latest.noteId } : {}), ...(latest.connectionId ? { connectionId: latest.connectionId } : {}),
        ...(resolved || latest.resolvedAt ? { resolved: true } : {}),
        ...(resolved ? { recovered: true } : {}),
      })
    }
    return result.sort((a, b) => b.lastAt - a.lastAt).slice(0, query.limit ?? 100)
  }

  async failureRecovered(runId: string, since: number): Promise<boolean> {
    this.ensureOpen()
    const latest = this.state.rows.get(runId)?.metadata.value
    return !latest || this.recoveredSince(latest, since, [...this.state.rows.values()].map(row => row.metadata.value))
  }

  /** Same rule as recoveredSince in the SQLite worker. */
  private recoveredSince(latest: ExecutionMeta, since: number, rows: readonly ExecutionMeta[]): boolean {
    // Shared containers and narration do not identify the failed operation.
    // Preview identity and verified readiness are small durable technical facts.
    const target = previewTarget(latest.id)
    if (!target || !latest.previewInputHash) return false
    return rows.some(other => !other.dryRun && (other.finishedAt ?? other.startedAt) >= since &&
      other.id.startsWith(target) && other.previewInputHash === latest.previewInputHash && other.previewReady === true &&
      (other.status === 'running' || other.status === 'completed'))
  }

  private insertEvents(runId: string, drafts: readonly RunEventDraft[], now: number): RunEvent[] {
    if (!drafts.length) return []
    const list = this.state.events.get(runId) ?? []
    const written = drafts.map((draft, index) => ({
      runId, seq: (list.length ? list[list.length - 1]!.seq + 1 : 0) + index, stage: draft.stage, actor: draft.actor, text: draft.text,
      at: typeof draft.at === 'number' ? draft.at : now, ...(draft.evidence ? { evidence: structuredClone(draft.evidence) } : {}), ...(draft.origin ? { origin: { ...draft.origin } } : {}),
    }) as RunEvent)
    this.state.events.set(runId, [...list, ...written])
    for (const event of written) if (event.stage === 'outcome') for (const inbox of this.state.inboxes.values())
      inbox.set(JSON.stringify([event.runId,event.seq]), structuredClone(event))
    return written.map(event => structuredClone(event))
  }

  private emitEvents(events: readonly RunEvent[]): void {
    const byRun = new Map<string, RunEvent[]>()
    for (const event of events) byRun.set(event.runId, [...(byRun.get(event.runId) ?? []), event])
    for (const [runId, list] of byRun) this.emit({ table: 'run_events', key: runId, events: list })
  }

  subscribe(listener: (change: ExecutionStoreChange) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async close(): Promise<void> {
    this.closed = true
  }

  private makeRow(value: ExecutionRef, requestHash: string, inputJson: string | undefined, resultJson: string | undefined, inputBytes: number, resultBytes: number, now: number, previousRevision?: string, origin?: RecordSnapshot['origin']): MemoryExecutionRow {
    const revision = previousRevision === undefined ? `${Math.max(0, Math.trunc(now))}-${++this.state.sequence}` : `${nextNumericRevision(previousRevision, now, ++this.state.sequence)}`
    const snapshot: RecordSnapshot<ExecutionRef> = { ...(origin === undefined ? {} : { origin: cloneOrigin(origin) }), table: 'executions', key: value.id, value: cloneExecution(value, inputJson, resultJson, value.payloadDropped === true), revision, createdAt: previousRevision === undefined ? now : this.state.rows.get(value.id)?.snapshot.createdAt ?? now, updatedAt: now }
    const metadata: RecordSnapshot<ExecutionMeta> = { ...(origin === undefined ? {} : { origin: cloneOrigin(origin) }), table: 'executions', key: value.id, value: memoryMeta(snapshot.value, inputBytes, resultBytes, resultJson), revision, createdAt: snapshot.createdAt, updatedAt: now }
    return { snapshot, metadata, ...(origin === undefined ? {} : { origin: cloneOrigin(origin) }), requestHash, inputJson, resultJson, inputBytes, resultBytes }
  }

  private activeCount(): number {
    let count = 0
    for (const row of this.state.rows.values()) if (activeStatus(row.snapshot.value.status)) count += 1
    return count
  }

  private payloadBytesAvailable(): number {
    let used = 0
    for (const row of this.state.rows.values()) used += row.inputBytes + row.resultBytes
    return this.budgets.maxPayloadBytes - used
  }

  private emit(change: ExecutionStoreChange): void {
    for (const listener of this.listeners) {
      try { listener(change) } catch { /* observers cannot undo a commit */ }
    }
  }

  private ensureOpen(): void {
    if (this.closed) throw new ExecutionStoreError('ExecutionStore is closed', 'closed')
  }
}

function activeStatus(status: ExecutionRef['status']): boolean {
  return status === 'queued' || status === 'started' || status === 'accepted' || status === 'running' || status === 'cancel-requested'
}

function cloneMetadataPatch(patch: Partial<ExecutionRef>): Partial<ExecutionRef> {
  const result: Record<string, unknown> = {}
  for (const key in patch) {
    if (!Object.prototype.hasOwnProperty.call(patch, key) || key === 'input' || key === 'result' || key === 'origin') continue
    const value = patch[key]
    if (value !== undefined) result[key] = value
  }
  return result as Partial<ExecutionRef>
}

function cloneExecution(value: ExecutionRef, inputJson?: string, resultJson?: string, payloadDropped = false): ExecutionRef {
  const metadata = cloneMetadataPatch(value) as Record<string, unknown>
  const result: Record<string, unknown> = { ...metadata }
  if (inputJson !== undefined) result.input = JSON.parse(inputJson)
  if (resultJson !== undefined) result.result = JSON.parse(resultJson)
  if (payloadDropped) result.payloadDropped = true
  return result as ExecutionRef
}

/** Match the durable worker's scalar cursor and UTF-8 byte page contract. */
function readUtf8Detail(value: string, offset: number, limit: number): ExecutionDetail {
  let scalarIndex = 0
  let bytes = 0
  let text = ''
  for (const scalar of value) {
    if (scalarIndex < offset) {
      scalarIndex += 1
      continue
    }
    const scalarBytes = utf8Bytes(scalar)
    if (bytes > 0 && bytes + scalarBytes > limit) {
      return { text, nextOffset: scalarIndex, done: false, expired: false }
    }
    if (bytes === 0 && scalarBytes > limit) {
      const nextOffset = scalarIndex + 1
      return { text: '', ...(nextOffset < scalarCount(value) ? { nextOffset } : {}), done: nextOffset >= scalarCount(value), expired: false }
    }
    text += scalar
    bytes += scalarBytes
    scalarIndex += 1
  }
  return { text, done: true, expired: false }
}

function scalarCount(value: string): number {
  let count = 0
  for (const _scalar of value) count += 1
  return count
}

function memoryMeta(value: ExecutionRef, inputBytes: number, resultBytes: number, resultJson?: string): ExecutionMeta {
  const summary = typeof value.summary === 'string'
    ? boundedText(value.summary, 1_024)
    : resultJson === undefined ? undefined : boundedText(resultJson, 1_024)
  return {
    id: value.id, kind: value.kind, status: value.status,
    ...(value.locale === undefined ? {} : { locale: value.locale }),
    ...(value.componentId === undefined ? {} : { componentId: value.componentId }),
    ...(value.noteId === undefined ? {} : { noteId: value.noteId }),
    ...(value.scheduleId === undefined ? {} : { scheduleId: value.scheduleId }),
    ...(typeof value.scheduleTargetIdentity === 'string' && /^[0-9a-f]{64}$/.test(value.scheduleTargetIdentity) ? { scheduleTargetIdentity: value.scheduleTargetIdentity } : {}),
    ...(value.sessionId === undefined ? {} : { sessionId: value.sessionId }),
    ...(value.parentExecutionId === undefined ? {} : { parentExecutionId: value.parentExecutionId }),
    ...(value.externalId === undefined ? {} : { externalId: value.externalId }),
    ...(value.connectionId === undefined ? {} : { connectionId: value.connectionId }),
    ...(value.messageId === undefined ? {} : { messageId: boundedText(value.messageId, 512) }),
    ...(value.recoveredFromTurn === undefined ? {} : { recoveredFromTurn: value.recoveredFromTurn }),
    ...(value.nativeRecoveryAfterSeq === undefined ? {} : { nativeRecoveryAfterSeq: value.nativeRecoveryAfterSeq }),
    ...(value.shutdownResumeUsed === true ? { shutdownResumeUsed: true } : {}),
    ...(typeof value.activeContinuationId === 'string' && value.activeContinuationId ? { activeContinuationId: boundedText(value.activeContinuationId, 512) } : {}),
    ...(typeof value.fallbackSuggestion === 'string' && value.fallbackSuggestion ? { fallbackSuggestion: boundedText(value.fallbackSuggestion, 240) } : {}),
    ...(value.replyProjectionPending === true ? { replyProjectionPending: true } : {}),
    ...(value.silentReply === true ? { silentReply: true } : {}),
    ...(typeof value.suggestedNext === 'string' && value.suggestedNext ? { suggestedNext: boundedText(value.suggestedNext, 240) } : {}),
    ...(value.modelSelection === undefined ? {} : { modelSelection: responseModel(value.modelSelection) }),
    ...(value.efficiency === undefined ? {} : { efficiency: value.efficiency }),
    startedAt: value.startedAt, ...(value.finishedAt === undefined ? {} : { finishedAt: value.finishedAt }),
    ...(value.error === undefined ? {} : { error: boundedText(value.error, 320) }),
    ...(summary === undefined ? {} : { summary }),
    ...(inputBytes > 0 ? { inputBytes } : {}), ...(resultBytes > 0 ? { resultBytes } : {}),
    ...(value.hostInterrupted === true ? { hostInterrupted: true } : {}),
    ...(value.payloadDropped ? { payloadDropped: true } : {}),
    ...(value.detailTruncated ? { detailTruncated: true } : {}), ...(value.detailExpired ? { detailExpired: true } : {}),
    ...(value.dryRun === true ? { dryRun: true } : {}),
    ...(typeof value.previewInputHash === 'string' && /^[0-9a-f]{64}$/.test(value.previewInputHash) ? { previewInputHash: value.previewInputHash } : {}),
    ...(value.previewReady === true ? { previewReady: true } : {}),
    ...(typeof value.fingerprint === 'string' ? { fingerprint: value.fingerprint } : {}),
    ...(value.repairable === 'retryable' || value.repairable === 'diagnose' || value.repairable === 'manual' ? { repairable: value.repairable } : {}),
    ...(typeof value.retryOf === 'string' ? { retryOf: value.retryOf } : {}),
    ...(typeof value.interruptedAtStage === 'string' ? { interruptedAtStage: value.interruptedAtStage } : {}),
    ...(typeof value.resolvedAt === 'number' ? { resolvedAt: value.resolvedAt } : {}),
    ...(value.silent === true ? { silent: true } : {}),
    ...(typeof value.callerKind === 'string' ? { callerKind: value.callerKind } : {}),
    ...(value.workOrigin === 'default-follow-up' ? {workOrigin:value.workOrigin} : {}),
    ...(typeof value.humanInput === 'boolean' ? {humanInput:value.humanInput} : {}),
    ...(parseSessionMessage(value.sessionMessage) ? {sessionMessage:parseSessionMessage(value.sessionMessage)!} : {}),
    ...(parsePrerequisiteParent(value.prerequisiteParent) ? {prerequisiteParent:parsePrerequisiteParent(value.prerequisiteParent)!} : {}),
    ...(value.replyOrigin === 'user' || value.replyOrigin === 'background' ? { replyOrigin: value.replyOrigin } : {}),
    ...(value.changed === true ? { changed: true } : {}),
  }
}

/** Same rule as the worker: a row entering a failure status carries its group fingerprint. */
function stampFailure(value: ExecutionRef, previousStatus: string | undefined): ExecutionRef {
  if (previousStatus === value.status || !isFailureStatus(value.status)) return value
  const stamp = failureStamp(value)
  return stamp ? { ...value, fingerprint: stamp.fingerprint, repairable: stamp.repairable } as ExecutionRef : value
}

// SQLite uses BINARY collation for the execution id in both ORDER BY and the cursor predicate.
function compareIds(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b))
}

function compareMeta(a: RecordSnapshot<ExecutionMeta>, b: RecordSnapshot<ExecutionMeta>): number {
  if (a.value.startedAt !== b.value.startedAt) return b.value.startedAt - a.value.startedAt
  return compareIds(b.key, a.key)
}

function encodeCursor(row: RecordSnapshot<ExecutionMeta>): string {
  return Buffer.from(JSON.stringify({ startedAt: row.value.startedAt, id: row.key }), 'utf8').toString('base64url')
}

function afterCursor(row: RecordSnapshot<ExecutionMeta>, encoded: string): boolean {
  try {
    const cursor = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as { startedAt: number; id: string }
    return row.value.startedAt < cursor.startedAt || (row.value.startedAt === cursor.startedAt && compareIds(row.key, cursor.id) < 0)
  } catch {
    throw new TypeError('Invalid execution cursor')
  }
}

function assertMemoryRevision(current: RecordSnapshot<ExecutionMeta>, expected: string | number | null | undefined): void {
  if (expected === undefined) return
  if (expected === null || current.revision !== String(expected)) throw new ExecutionRevisionConflictError(current.key, current)
}

function nextNumericRevision(previous: string, now: number, sequence: number): string {
  const value = Number(previous)
  return Number.isSafeInteger(value) ? String(value + 1) : `${Math.max(0, Math.trunc(now))}-${sequence}`
}

function cloneMetaSnapshot(snapshot: RecordSnapshot<ExecutionMeta>): RecordSnapshot<ExecutionMeta> {
  return {
    ...(snapshot.origin === undefined ? {} : { origin: cloneOrigin(snapshot.origin) }),
    table: snapshot.table,
    key: snapshot.key,
    value: { ...snapshot.value },
    revision: snapshot.revision,
    createdAt: snapshot.createdAt,
    updatedAt: snapshot.updatedAt,
  }
}

function cloneOrigin(origin: NonNullable<RecordSnapshot['origin']>): NonNullable<RecordSnapshot['origin']> {
  return { chain: [...origin.chain], ...(origin.deliveryId === undefined ? {} : { deliveryId: origin.deliveryId }), ...(origin.device === undefined ? {} : { device: origin.device }) }
}

function cloneExecutionSnapshot(snapshot: RecordSnapshot<ExecutionRef>): RecordSnapshot<ExecutionRef> {
  const encoded = JSON.stringify(snapshot)
  return JSON.parse(encoded) as RecordSnapshot<ExecutionRef>
}

function responseModel(value: unknown): import('./types').ScheduleModel {
  const model = responseObject(value, 'execution model');
  return { provider: responseIdentifier(model.provider, 'provider'), model: responseIdentifier(model.model, 'model'), ...(model.reasoningEffort === undefined ? {} : { reasoningEffort: responseIdentifier(model.reasoningEffort, 'reasoningEffort') }) };
}

function parseSessionMessage(value: unknown): import('../session-communication').SessionMessage | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const data = value as Record<string,unknown>;
  if (typeof data.sourceSessionId !== 'string' || !data.sourceSessionId || data.sourceSessionId.length > 4096) return;
  for (const key of ['sourceRequestId','replyToRequestId']) if (data[key] !== undefined && (typeof data[key] !== 'string' || !(data[key] as string).length || (data[key] as string).length > 4096)) return;
  return {sourceSessionId:data.sourceSessionId, ...(data.newSession === true ? {newSession:true} : {}),
    ...(data.homeReplyExpected === true ? {homeReplyExpected:true} : {}),
    ...(typeof data.sourceRequestId === 'string' ? {sourceRequestId:data.sourceRequestId} : {}),
    ...(typeof data.replyToRequestId === 'string' ? {replyToRequestId:data.replyToRequestId} : {})};
}

function parsePrerequisiteParent(value: unknown): import('./types').PrerequisiteParent | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const parent = value as Record<string,unknown>;
  if (['sessionId','requestId'].some(key => typeof parent[key] !== 'string' || !parent[key] || (parent[key] as string).length > 4096)) return;
  return {sessionId:parent.sessionId as string,requestId:parent.requestId as string};
}
