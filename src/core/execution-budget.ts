/**
 * Capacity and budget arithmetic for the execution store.
 *
 * Everything here is a pure calculation over its arguments: byte limits,
 * bounded JSON encoding, wire-argument preparation, and the admission hashes.
 * Neither the worker client nor the in-memory backend owns this module, so
 * both share exactly one enforcement of the configured limits.
 */
import { createHash } from 'node:crypto'
import type {
  ExecutionRef,
  RecordSnapshot,
  RecordWriteOptions,
} from './types'
import {
  ExecutionBudgetError,
  ExecutionIdReuseError,
} from './execution-errors'

export const DEFAULT_EXECUTION_INPUT_BYTES = 1 * 1024 * 1024
export const DEFAULT_EXECUTION_RESULT_BYTES = 1 * 1024 * 1024
export const DEFAULT_EXECUTION_METADATA_BYTES = 128 * 1024
export const DEFAULT_EXECUTION_PAYLOAD_BYTES = 256 * 1024 * 1024
export const DEFAULT_EXECUTION_PAYLOAD_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const DEFAULT_EXECUTION_METADATA_ROWS = 5_000
export const DEFAULT_EXECUTION_ACTIVE_ROWS = 32
export const DEFAULT_EXECUTION_RECEIPTS = 10_000
export const DEFAULT_EXECUTION_QUERY_LIMIT = 100
export const DEFAULT_EXECUTION_DETAIL_BYTES = 64 * 1024
export const DEFAULT_EXECUTION_QUEUE = 64
export const DEFAULT_EXECUTION_QUEUE_BYTES = 16 * 1024 * 1024
export const DEFAULT_EXECUTION_CRITICAL_QUEUE = 32
/** Critical writes keep a separate byte budget for their terminal receipt path. */
export const DEFAULT_EXECUTION_CRITICAL_QUEUE_BYTES = DEFAULT_EXECUTION_QUEUE_BYTES

/** Only explicit final outcomes release admission capacity; their deduplication facts remain. */
export function settledReceiptStatus(status: string): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

export interface ExecutionStoreBudgets {
  readonly maxInputBytes: number
  readonly maxResultBytes: number
  readonly maxMetadataBytes: number
  readonly maxPayloadBytes: number
  readonly payloadTtlMs: number
  readonly maxMetadataRows: number
  readonly maxActiveRows: number
  /** Maximum unresolved request receipts. Settled history remains queryable outside this budget. */
  readonly maxReceipts: number
  readonly maxQueryLimit: number
  readonly maxDetailBytes: number
  readonly gcBatchSize: number
}

export interface EncodedJson {
  readonly json?: string
  readonly bytes: number
  readonly tooLarge: boolean
}

export function normalizeBudgets(options: Partial<ExecutionStoreBudgets>): ExecutionStoreBudgets {
  const value = {
    maxInputBytes: options.maxInputBytes ?? DEFAULT_EXECUTION_INPUT_BYTES,
    maxResultBytes: options.maxResultBytes ?? DEFAULT_EXECUTION_RESULT_BYTES,
    maxMetadataBytes: options.maxMetadataBytes ?? DEFAULT_EXECUTION_METADATA_BYTES,
    maxPayloadBytes: options.maxPayloadBytes ?? DEFAULT_EXECUTION_PAYLOAD_BYTES,
    payloadTtlMs: options.payloadTtlMs ?? DEFAULT_EXECUTION_PAYLOAD_TTL_MS,
    maxMetadataRows: options.maxMetadataRows ?? DEFAULT_EXECUTION_METADATA_ROWS,
    maxActiveRows: options.maxActiveRows ?? DEFAULT_EXECUTION_ACTIVE_ROWS,
    maxReceipts: options.maxReceipts ?? DEFAULT_EXECUTION_RECEIPTS,
    maxQueryLimit: options.maxQueryLimit ?? DEFAULT_EXECUTION_QUERY_LIMIT,
    maxDetailBytes: options.maxDetailBytes ?? DEFAULT_EXECUTION_DETAIL_BYTES,
    gcBatchSize: options.gcBatchSize ?? 32,
  } satisfies ExecutionStoreBudgets
  for (const [name, numberValue] of Object.entries(value)) {
    if (!Number.isSafeInteger(numberValue) || numberValue < 0 || (name !== 'payloadTtlMs' && numberValue === 0)) {
      throw new TypeError(`${name} must be a positive safe integer`)
    }
  }
  return value
}

export function prepareSave(
  execution: ExecutionRef,
  options: RecordWriteOptions,
  budgets: ExecutionStoreBudgets,
  now: number,
): { args: Record<string, unknown>; bytes: number } {
  const input = encodeJsonWithin(execution.input, budgets.maxInputBytes, 'input')
  if (input.tooLarge) throw new ExecutionBudgetError('input', budgets.maxInputBytes)
  const result = encodeJsonWithin(execution.result, budgets.maxResultBytes, 'result')
  const metadataValue = {
    ...(options.origin === undefined ? execution : { ...execution, origin: boundedOrigin(options.origin) }),
    ...(result.tooLarge ? { payloadDropped: true, detailExpired: true } : {}),
  }
  const metadataJson = encodeMetadata(metadataValue, budgets.maxMetadataBytes)
  const metadata = executionColumns(execution)
  const requestHash = options.executionIdentity ? executionIdentityHash(options.executionIdentity, budgets.maxInputBytes) : executionRequestHash(requestIdentityJson(execution), input.json)
  return {
    args: {
      ...metadata,
      metadataJson,
      inputJson: input.json,
      inputBytes: input.bytes,
      resultJson: result.json,
      resultBytes: result.bytes,
      resultTooLarge: result.tooLarge,
      requestHash,
      expectedRevision: options.expectedRevision,
      ...narrationArgs(options),
      now,
    },
    bytes: utf8Bytes(metadataJson) + input.bytes + result.bytes,
  }
}

/** Fields that define an admission request and remain stable across status updates. */
export type ExecutionIdentity = Pick<ExecutionRef, 'id' | 'kind'> & Partial<Pick<ExecutionRef, 'noteId' | 'componentId' | 'scheduleId' | 'sessionId' | 'parentExecutionId' | 'connectionId' | 'input' | 'retainReceipt'>>

function requestIdentityJson(execution: ExecutionIdentity): string {
  return JSON.stringify({
    id: execution.id,
    kind: execution.kind,
    ...(execution.retainReceipt === false ? { retainReceipt: false } : {}),
    ...(execution.componentId === undefined ? {} : { componentId: boundedIdentifier(execution.componentId, 'componentId') }),
    ...(execution.noteId === undefined ? {} : { noteId: execution.noteId }),
    ...(execution.scheduleId === undefined ? {} : { scheduleId: execution.scheduleId }),
    ...(execution.sessionId === undefined ? {} : { sessionId: execution.sessionId }),
    ...(execution.parentExecutionId === undefined ? {} : { parentExecutionId: execution.parentExecutionId }),
    ...(execution.connectionId === undefined ? {} : { connectionId: execution.connectionId }),
  })
}

export function prepareUpdate(
  id: string,
  patch: Partial<ExecutionRef>,
  options: RecordWriteOptions,
  budgets: ExecutionStoreBudgets,
  now: number,
): { args: Record<string, unknown>; bytes: number } {
  if (Object.hasOwn(patch, 'retainReceipt') || Object.hasOwn(patch, 'componentId')) throw new ExecutionIdReuseError(id)
  if (patch.id !== undefined && patch.id !== id) throw new ExecutionIdReuseError(id)
  const metadataPatch = { ...patch }
  delete metadataPatch.id
  if (options.origin !== undefined) metadataPatch.origin = boundedOrigin(options.origin)
  const hasInput = Object.prototype.hasOwnProperty.call(patch, 'input')
  const hasResult = Object.prototype.hasOwnProperty.call(patch, 'result')
  const input = hasInput ? encodeJsonWithin(patch.input, budgets.maxInputBytes, 'input') : undefined
  if (input?.tooLarge) throw new ExecutionBudgetError('input', budgets.maxInputBytes)
  const result = hasResult ? encodeJsonWithin(patch.result, budgets.maxResultBytes, 'result') : undefined
  if (result?.tooLarge) {
    metadataPatch.payloadDropped = true
    metadataPatch.detailExpired = true
  }
  const metadataJson = encodeMetadata(metadataPatch, budgets.maxMetadataBytes)
  const clearMetadataKeys = Object.keys(metadataPatch).filter(key => key !== 'input' && key !== 'result' && metadataPatch[key] === undefined)
  return {
    args: {
      id,
      patchJson: metadataJson,
      ...(clearMetadataKeys.length === 0 ? {} : { clearMetadataKeys }),
      ...(hasInput ? { inputJson: input?.json, inputBytes: input?.bytes ?? 0, clearInput: patch.input === undefined } : {}),
      ...(hasResult ? { resultJson: result?.json, resultBytes: result?.bytes ?? 0, clearResult: patch.result === undefined, resultTooLarge: result?.tooLarge ?? false } : {}),
      expectedRevision: options.expectedRevision,
      ...narrationArgs(options),
      now,
    },
    bytes: utf8Bytes(metadataJson) + (input?.bytes ?? 0) + (result?.bytes ?? 0),
  }
}

function executionColumns(execution: ExecutionRef): Record<string, unknown> {
  return {
    id: boundedIdentifier(execution.id, 'id'),
    kind: execution.kind,
    status: execution.status,
    ...(execution.componentId === undefined ? {} : { componentId: boundedIdentifier(execution.componentId, 'componentId') }),
    ...(execution.noteId === undefined ? {} : { noteId: boundedIdentifier(execution.noteId, 'noteId') }),
    ...(execution.scheduleId === undefined ? {} : { scheduleId: boundedIdentifier(execution.scheduleId, 'scheduleId') }),
    ...(execution.sessionId === undefined ? {} : { sessionId: boundedIdentifier(execution.sessionId, 'sessionId') }),
    ...(execution.parentExecutionId === undefined ? {} : { parentExecutionId: boundedIdentifier(execution.parentExecutionId, 'parentExecutionId') }),
    ...(execution.externalId === undefined ? {} : { externalId: boundedIdentifier(execution.externalId, 'externalId') }),
    ...(execution.connectionId === undefined ? {} : { connectionId: boundedIdentifier(execution.connectionId, 'connectionId') }),
    startedAt: finiteTime(execution.startedAt),
    ...(execution.finishedAt === undefined ? {} : { finishedAt: finiteTime(execution.finishedAt) }),
  }
}

function encodeMetadata(value: Record<string, unknown>, limit: number): string {
  const metadata: Record<string, unknown> = {}
  for (const key in value) {
    if (!Object.prototype.hasOwnProperty.call(value, key) || key === 'input' || key === 'result') continue
    const child = value[key]
    if (child === undefined) continue
    if (key === 'error' && typeof child === 'string') metadata[key] = boundedText(child, 320)
    else if (key === 'summary' && typeof child === 'string') metadata[key] = boundedText(child, 1_024)
    else metadata[key] = child
  }
  const encoded = encodeJsonWithin(metadata, limit, 'metadata')
  if (encoded.tooLarge || encoded.json === undefined) throw new ExecutionBudgetError('metadata', limit)
  return encoded.json
}

export function encodeJsonWithin(value: unknown, limit: number, field: string, plainJson = false): EncodedJson {
  if (value === undefined) return { bytes: 0, tooLarge: false }
  const chunks: string[] = []
  let bytes = 0
  const seen = new WeakSet<object>()
  const append = (part: string): boolean => {
    const size = utf8Bytes(part)
    if (bytes + size > limit) return false
    chunks.push(part)
    bytes += size
    return true
  }
  const visit = (current: unknown, arrayItem = false): boolean => {
    if (current === undefined) return arrayItem ? append('null') : true
    if (current === null) return append('null')
    if (typeof current === 'string') {
      // Do this check before JSON.stringify: a multi-gigabyte string must be
      // rejected without allocating its escaped copy.
      if (utf8Bytes(current) > limit - bytes) return false
      const quoted = JSON.stringify(current)
      return quoted !== undefined && append(quoted)
    }
    if (typeof current === 'number') {
      return append(Number.isFinite(current) ? String(current) : 'null')
    }
    if (typeof current === 'boolean') return append(current ? 'true' : 'false')
    if (typeof current !== 'object') return arrayItem ? append('null') : true
    if (plainJson) {
      const prototype = Object.getPrototypeOf(current)
      if ((prototype !== (Array.isArray(current) ? Array.prototype : Object.prototype) && prototype !== null) || Object.hasOwn(current, 'toJSON'))
        throw new TypeError(`${field} must contain plain JSON values without toJSON`)
    }
    if (seen.has(current)) throw new TypeError(`${field} must not contain a cycle`)
    seen.add(current)
    let ok = true
    if (Array.isArray(current)) {
      ok = append('[')
      for (let index = 0; ok && index < current.length; index += 1) {
        const descriptor = plainJson ? Object.getOwnPropertyDescriptor(current, index) : undefined
        if (descriptor && !Object.hasOwn(descriptor, 'value')) throw new TypeError(`${field} must not contain accessors`)
        if (index > 0) ok = append(',')
        if (ok) ok = visit(current[index], true)
      }
      if (ok) ok = append(']')
    } else {
      ok = append('{')
      let first = true
      for (const key in current as Record<string, unknown>) {
        if (!Object.prototype.hasOwnProperty.call(current, key)) continue
        if (plainJson && !Object.hasOwn(Object.getOwnPropertyDescriptor(current, key)!, 'value'))
          throw new TypeError(`${field} must not contain accessors`)
        const child = (current as Record<string, unknown>)[key]
        if (child === undefined || typeof child === 'function' || typeof child === 'symbol') continue
        if (!ok) break
        if (!first) ok = append(',')
        if (!ok) break
        first = false
        if (utf8Bytes(key) > limit - bytes) return false
        const quoted = JSON.stringify(key)
        ok = quoted !== undefined && append(quoted) && append(':') && visit(child)
      }
      if (ok) ok = append('}')
    }
    seen.delete(current)
    return ok
  }
  try {
    if (!visit(value)) return { bytes, tooLarge: true }
  } catch (error) {
    if (error instanceof ExecutionBudgetError) throw error
    throw new TypeError(`Value must be JSON-serializable: ${String(error)}`)
  }
  return { json: chunks.join(''), bytes, tooLarge: false }
}

/**
 * Hash the immutable request identity and bounded input used at admission.
 * Callers can compare a retry with its durable receipt without retaining the
 * original prompt/result in memory.
 */
export function executionIdentityHash(
  execution: ExecutionIdentity,
  maxInputBytes = DEFAULT_EXECUTION_INPUT_BYTES,
): string {
  if (!Number.isSafeInteger(maxInputBytes) || maxInputBytes <= 0) throw new TypeError('maxInputBytes must be a positive integer')
  boundedIdentifier(execution.id, 'id')
  if (execution.noteId !== undefined) boundedIdentifier(execution.noteId, 'noteId')
  if (execution.scheduleId !== undefined) boundedIdentifier(execution.scheduleId, 'scheduleId')
  if (execution.sessionId !== undefined) boundedIdentifier(execution.sessionId, 'sessionId')
  if (execution.parentExecutionId !== undefined) boundedIdentifier(execution.parentExecutionId, 'parentExecutionId')
  if (execution.connectionId !== undefined) boundedIdentifier(execution.connectionId, 'connectionId')
  const input = encodeJsonWithin(execution.input, maxInputBytes, 'input')
  if (input.tooLarge) throw new ExecutionBudgetError('input', maxInputBytes)
  return executionRequestHash(requestIdentityJson(execution), input.json)
}

/** Hash the admission input for durable request deduplication. */
export function executionRequestHash(metadataJson: string, inputJson?: string): string {
  return createHash('sha256').update(metadataJson).update(' ').update(inputJson ?? '').digest('hex')
}

export function boundedLimit(value: number, max: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError('limit must be a positive integer')
  return Math.min(value, max)
}

export function boundedOffset(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError('offset must be a non-negative integer')
  return value
}

export function boundedNonNegative(value: number, max: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${field} must be a non-negative integer`)
  return Math.min(value, max)
}

export function boundedCursor(value: string): string {
  if (utf8Bytes(value) > 4_096) throw new ExecutionBudgetError('cursor', 4_096)
  return value
}

export function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError(`${name} must be a positive integer`)
  return value
}

export function safeMultiply(left: number, right: number): number {
  if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right) || left < 0 || right < 0) return Number.MAX_SAFE_INTEGER
  return left !== 0 && right > Math.floor(Number.MAX_SAFE_INTEGER / left)
    ? Number.MAX_SAFE_INTEGER
    : left * right
}

export function finiteTime(value: number): number {
  if (!Number.isFinite(value)) throw new TypeError('execution timestamps must be finite')
  return value
}

export function boundedText(value: string, limit: number): string {
  return truncateUtf8(value, limit)
}

export function boundedIdentifier(value: string, field: string, limit = 512): string {
  if (typeof value !== 'string' || utf8Bytes(value) > limit) throw new ExecutionBudgetError(field, limit)
  return value
}

export function boundedOrigin(origin: NonNullable<RecordSnapshot['origin']>): NonNullable<RecordSnapshot['origin']> {
  if (!Array.isArray(origin.chain) || origin.chain.length > 128) throw new ExecutionBudgetError('origin.chain', 128)
  const chain = origin.chain.map(value => boundedIdentifier(value, 'origin.chain'))
  const deliveryId = origin.deliveryId === undefined ? undefined : boundedIdentifier(origin.deliveryId, 'origin.deliveryId')
  const device = origin.device === undefined ? undefined : boundedIdentifier(origin.device, 'origin.device')
  return { chain, ...(deliveryId === undefined ? {} : { deliveryId }), ...(device === undefined ? {} : { device }) }
}

/** Narration rides with the row write so trigger/outcome land in the same transaction. */
function narrationArgs(options: RecordWriteOptions): Record<string, unknown> {
  if (!options.narration || (!options.narration.trigger && !options.narration.outcome && !options.narration.device)) return {}
  const json = JSON.stringify(options.narration)
  if (utf8Bytes(json) > 32 * 1024) throw new ExecutionBudgetError('narration', 32 * 1024)
  return { narrationJson: json }
}

export function estimateBytes(value: unknown): number {
  try {
    const json = JSON.stringify(value)
    return json === undefined ? 0 : utf8Bytes(json)
  } catch {
    return Number.MAX_SAFE_INTEGER
  }
}

export function utf8Bytes(value: string): number {
  const buffer = (globalThis as { Buffer?: { byteLength(value: string, encoding?: string): number } }).Buffer
  return buffer ? buffer.byteLength(value, 'utf8') : new TextEncoder().encode(value).byteLength
}

export function truncateUtf8(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  let bytes = 0
  let end = 0
  for (const scalar of value) {
    const scalarBytes = utf8Bytes(scalar)
    if (bytes + scalarBytes > maxBytes) return value.slice(0, end)
    bytes += scalarBytes
    end += scalar.length
  }
  return value
}
