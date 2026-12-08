/**
 * Pure retention and index helpers for the execution history.
 *
 * `CoreStore` owns the retention state (the configured limits and the prune
 * queue); this module carries the calculations: how an execution row reduces
 * to its index form, which statuses still count as active, how the configured
 * bounds normalize, and how durable references to execution ids are found in
 * other tables without cloning their payloads.
 */
import type { ExecutionRef, RecordSnapshot } from './types'
import type { ExecutionMeta } from './execution-store'

const DEFAULT_EXECUTION_MAX = 1000
const DEFAULT_EXECUTION_PER_NOTE = 20
const EXECUTION_ERROR_LIMIT = 320
export const PENDING_HOST_RESUME_MAX_AGE_MS = 7 * 86_400_000
const EXECUTION_REFERENCE_KEYS = new Set(['executionId', 'agentRunId', 'deliveryId', 'requestId', 'runId', 'parentExecutionId', 'externalId', 'sourceExecutionId', 'workerRequestId', 'activeContinuationId'])
const EXECUTION_REFERENCE_LIMIT = 1024

/** Retention limits for completed execution history. Active executions are always kept. */
export interface ExecutionRetentionOptions {
  /** Maximum number of execution rows after the per-note floor is applied. */
  readonly maxExecutions?: number
  /** Number of newest rows retained for each note, regardless of global age. */
  readonly perNote?: number
}

/** Small execution metadata row used for indexing and bounded lists. */
export interface ExecutionIndex {
  readonly hostInterrupted?: boolean;
  readonly id: string
  readonly kind: ExecutionRef['kind']
  readonly status: ExecutionRef['status']
  readonly componentId?: string
  readonly noteId?: string
  readonly scheduleId?: string
  readonly sessionId?: string
  readonly parentExecutionId?: string
  readonly externalId?: string
  readonly connectionId?: string
  readonly startedAt: number
  readonly finishedAt?: number
  readonly error?: string
}

export function executionIndexFromMeta(value: Readonly<ExecutionMeta>): ExecutionIndex {
  return {
    ...(value.hostInterrupted === true ? {hostInterrupted:true} : {}),
    id: value.id,
    kind: value.kind,
    status: value.status,
    ...(value.componentId === undefined ? {} : { componentId: value.componentId }),
    ...(value.noteId === undefined ? {} : { noteId: value.noteId }),
    ...(value.scheduleId === undefined ? {} : { scheduleId: value.scheduleId }),
    ...(value.sessionId === undefined ? {} : { sessionId: value.sessionId }),
    ...(value.parentExecutionId === undefined ? {} : { parentExecutionId: value.parentExecutionId }),
    ...(value.externalId === undefined ? {} : { externalId: value.externalId }),
    ...(value.connectionId === undefined ? {} : { connectionId: value.connectionId }),
    startedAt: value.startedAt,
    ...(value.finishedAt === undefined ? {} : { finishedAt: value.finishedAt }),
    ...(value.error === undefined ? {} : { error: shortExecutionText(value.error) }),
  }
}

export function executionIndexSnapshot(snapshot: RecordSnapshot<ExecutionMeta>): RecordSnapshot<ExecutionIndex> {
  return {
    table: 'executions',
    key: snapshot.key,
    value: executionIndexFromMeta(snapshot.value),
    revision: snapshot.revision,
    createdAt: snapshot.createdAt,
    updatedAt: snapshot.updatedAt,
  }
}

function shortExecutionText(value: string): string {
  if (value.length <= EXECUTION_ERROR_LIMIT) return value
  const cut = value.slice(0, EXECUTION_ERROR_LIMIT)
  const last = cut.charCodeAt(cut.length - 1)
  return (last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut) + '…'
}

/** Find durable execution ids without cloning the surrounding state payload. */
export function executionReferences(value: unknown): readonly string[] {
  const references: string[] = []
  const seen = new WeakSet<object>()
  const visit = (current: unknown): void => {
    if (current === null || typeof current !== 'object' || seen.has(current)) return
    seen.add(current)
    for (const key in current) {
      if (!Object.prototype.hasOwnProperty.call(current, key)) continue
      const child = (current as Record<string, unknown>)[key]
      if (EXECUTION_REFERENCE_KEYS.has(key) && typeof child === 'string' && child.length <= EXECUTION_REFERENCE_LIMIT) references.push(child)
      if (child !== null && typeof child === 'object') visit(child)
    }
  }
  visit(value)
  return references
}

export function normalizeExecutionRetention(
  options: ExecutionRetentionOptions | undefined,
): Required<ExecutionRetentionOptions> | undefined {
  if (!options) return undefined
  const maxExecutions = options.maxExecutions ?? DEFAULT_EXECUTION_MAX
  const perNote = options.perNote ?? DEFAULT_EXECUTION_PER_NOTE
  if (!Number.isSafeInteger(maxExecutions) || maxExecutions <= 0) {
    throw new TypeError('maxExecutions must be a positive integer')
  }
  if (!Number.isSafeInteger(perNote) || perNote < 0) {
    throw new TypeError('execution perNote must be a non-negative integer')
  }
  return { maxExecutions, perNote }
}

export function activeExecutionStatus(status: ExecutionRef['status']): boolean {
  return status === 'queued' || status === 'started' || status === 'accepted' || status === 'running' || status === 'cancel-requested'
}
