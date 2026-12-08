/** Bounded execution wire and metadata helpers shared by the SQLite worker. */
import { createHash } from 'node:crypto'
import { utf8Bytes } from './execution-budget'
type SqlRow = Record<string, unknown>

export interface ParsedExecution {
  readonly id: string
  readonly metadata: Record<string, unknown>
  readonly inputJson?: string
  readonly resultJson?: string
  readonly inputBytes: number
  readonly resultBytes: number
  readonly payloadDropped: boolean
  readonly requestHash: string
  readonly revision: string
  readonly createdAt: number
  readonly updatedAt: number
}

export function requestHashForMetadata(metadata: Record<string, unknown>, inputJson?: string): string {
  const identity = {
    id: typeof metadata.id === 'string' ? metadata.id : '',
    kind: typeof metadata.kind === 'string' ? metadata.kind : 'other',
    ...(metadata.retainReceipt === false ? { retainReceipt: false } : {}),
    ...(typeof metadata.noteId === 'string' ? { noteId: metadata.noteId } : {}),
    ...(typeof metadata.scheduleId === 'string' ? { scheduleId: metadata.scheduleId } : {}),
    ...(typeof metadata.sessionId === 'string' ? { sessionId: metadata.sessionId } : {}),
    ...(typeof metadata.parentExecutionId === 'string' ? { parentExecutionId: metadata.parentExecutionId } : {}),
    ...(typeof metadata.connectionId === 'string' ? { connectionId: metadata.connectionId } : {}),
  }
  return createHash('sha256').update(JSON.stringify(identity)).update('\0').update(inputJson ?? '').digest('hex')
}

export function boundedMetadata(value: Record<string, unknown>, limit: number): Record<string, unknown> {
  const metadata: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value)) {
    if (key === 'input' || key === 'result' || child === undefined || typeof child === 'function' || typeof child === 'symbol') continue
    metadata[key] = child
  }
  try {
    if (utf8Bytes(JSON.stringify(metadata)) <= limit) return metadata
  } catch {
    // Fall through to the canonical compact fields.
  }
  const compact: Record<string, unknown> = {}
  for (const key of ['id', 'kind', 'status', 'noteId', 'scheduleId', 'sessionId', 'parentExecutionId', 'externalId', 'connectionId', 'startedAt', 'finishedAt', 'createdAt', 'updatedAt', 'unread', 'resolved', 'hostInterrupted', 'shutdownResumeUsed', 'activeContinuationId', 'fallbackSuggestion', 'replyProjectionPending', 'silentReply', 'suggestedNext', 'recoveredFromTurn', 'nativeRecoveryAfterSeq', 'workOrigin', 'humanInput', 'sessionMessage', 'prerequisiteParent', 'replyOrigin', 'callerKind']) {
    if (metadata[key] !== undefined) compact[key] = metadata[key]
  }
  if (typeof metadata.error === 'string') compact.error = truncateText(metadata.error, 320)
  if (typeof metadata.summary === 'string') compact.summary = truncateText(metadata.summary, 1_024)
  compact.metadataTruncated = true
  if (utf8Bytes(JSON.stringify(compact)) > limit) throw executionError('Execution metadata exceeds its configured byte limit', 'execution-budget')
  return compact
}

export function objectArgs(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw executionError('Worker arguments must be an object', 'invalid-arguments')
  return value as Record<string, unknown>
}

export function requiredText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0 || utf8Bytes(value) > 4_096) throw executionError(`${field} is required`, 'invalid-arguments')
  return value
}

export function positiveOr(value: unknown, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw executionError('Expected a positive integer', 'invalid-arguments')
  return value
}

export function nonNegative(value: unknown, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw executionError('Expected a non-negative integer', 'invalid-arguments')
  return value
}

export function finiteTime(value: unknown, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value)) throw executionError('Execution timestamps must be finite', 'invalid-execution')
  return value
}

export function numberValue(row: SqlRow | undefined, field: string): number {
  const value = row?.[field]
  if (typeof value === 'number') return value
  if (typeof value === 'bigint') return Number(value)
  return Number(value ?? 0)
}

export function truncateText(value: string, maxBytes: number): string {
  if (utf8Bytes(value) <= maxBytes) return value
  let result = value.slice(0, Math.max(0, maxBytes - 1))
  while (utf8Bytes(result) > maxBytes - 1) result = result.slice(0, -1)
  return `${result}…`
}

export function executionError(message: string, code: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string }
  error.name = 'ExecutionStoreError'
  error.code = code
  return error
}
