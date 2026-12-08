import { WorkerRpcClient, type WorkerRpcError } from './worker-rpc'
import { CoreStoreClosedError, RevisionConflictError } from './store-errors'
import { RecordBudgetError } from './record-budget'
import { isTurnStorageRead } from './turn-storage'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { RecordSnapshot } from './types'
import type { RecordBatchResult, RecordQuery, RecordStorage, RecordStorageCheck, RecordStoragePage, RecordStorageStats, RecordStorageWrite, RecordStorageTransferWrite, StateRecordMetadata } from './record-storage'

export interface SqliteRecordStorageOptions {
  readonly path: string
  readonly workerPath?: string | URL
}

/** The single owner of Worka's canonical record tables; SQLite and parsing stay in its worker. */
export class SqliteRecordStorage implements RecordStorage {
  readonly ready: Promise<void>
  private readonly rpc: WorkerRpcClient

  constructor(options: SqliteRecordStorageOptions) {
    if (!options.path) throw new TypeError('Record storage path is required')
    this.rpc = new WorkerRpcClient({
      workerPath: options.workerPath ?? new URL('./record-worker.js', import.meta.url),
      initArgs: { path: options.path },
      maxQueue: 256, maxQueueBytes: 128 * 1024 * 1024,
      ordinaryByteBackpressure: true,
      maxCriticalQueue: 1, maxCriticalQueueBytes: 128 * 1024 * 1024,
      closedError: () => new CoreStoreClosedError(),
      capacityError: reason => new LlmError(`Record storage capacity exceeded: ${reason}`, 'LOCAL_STORAGE_BUSY'),
      decodeError: decodeRecordStorageError,
    })
    this.ready = this.rpc.ready
  }

  getRecord(table: string, key: string): Promise<unknown | undefined> { return this.rpc.request('getRecord', { table, key }, {protectedRead:isTurnStorageRead(),waitForCapacity:true}) }
  async getRecords(table: string, keys: readonly string[]): Promise<readonly RecordBatchResult[]> {
    return this.bulkRecords('getRecords', {table, keys}, keys)
  }
  async getStateRecords(keys: readonly string[]): Promise<readonly RecordBatchResult[]> {
    return this.bulkRecords('getStateRecords', {keys}, keys)
  }
  private async bulkRecords(op: string, args: unknown, keys: readonly string[]): Promise<readonly RecordBatchResult[]> {
    if (keys.length < 1 || keys.length > 16) throw new RangeError('Bulk record reads require 1..16 keys')
    const rows = await this.rpc.request<readonly ({status: 'fulfilled'; value: unknown} | {status: 'rejected'; reason: WorkerRpcError} | {status:'deferred'})[]>(op, args, {waitForCapacity:true})
    return rows.map(row => row.status !== 'rejected' ? row : {status: 'rejected', reason: decodeRecordStorageError(row.reason)})
  }
  getStateRecord(key: string): Promise<unknown | undefined> { return this.rpc.request('getStateRecord', { key }, {protectedRead:isTurnStorageRead(),waitForCapacity:true}) }
  getStateDisplay(key: string): ReturnType<NonNullable<RecordStorage['getStateDisplay']>> { return this.rpc.request('getStateDisplay', { key }, {protectedRead:isTurnStorageRead(),waitForCapacity:true}) }
  loadTables(tables: readonly string[]): ReturnType<RecordStorage['loadTables']> { return this.rpc.request('loadTables', { tables }) }
  loadStateMetadata(): Promise<Record<string, StateRecordMetadata>> { return this.rpc.request('loadStateMetadata', {}) }
  loadNotificationMetadata(): Promise<Record<string, unknown>> { return this.rpc.request('loadNotificationMetadata', {}) }
  queryRecords(table: string, query: RecordQuery = {}): Promise<RecordStoragePage> { return this.rpc.request('queryRecords', { table, query }, {protectedRead:isTurnStorageRead(),waitForCapacity:true}) }
  checkRecords(checks: readonly RecordStorageCheck[]): Promise<void> { return this.rpc.request('checkRecords', { checks }, {protectedRead:isTurnStorageRead(),waitForCapacity:true}) }
  commit(writes: readonly RecordStorageWrite[], checks: readonly RecordStorageCheck[] = []): Promise<void> {
    // The SQLite owner already has the prior state. Sending it again doubles a
    // tiny edit's queue charge and can reject a state its first save accepted.
    const transfer: RecordStorageTransferWrite[] = writes.map(write => {
      const raw = write.value as Record<string, unknown> | undefined
      if (write.table !== 'states' || write.delete || typeof write.expectedRevision !== 'string'
        || !raw || typeof raw !== 'object' || Array.isArray(raw) || raw.__dshWorkbenchRecord !== 1
        || (typeof raw.revision !== 'string' && typeof raw.revision !== 'number')
        || !Object.hasOwn(raw, 'value') || !Object.hasOwn(raw, 'previousValue') || raw.previousValue === undefined) return write
      const { previousValue: _previous, ...value } = raw
      return { ...write, value, capturePreviousState: true }
    })
    return this.rpc.request('commit', { writes: transfer, checks }, {protectedRead:isTurnStorageRead(),waitForCapacity:true})
  }
  executionReferences(): Promise<readonly string[]> { return this.rpc.request('executionReferences', {}, {waitForCapacity:true}) }
  stats(table: string, query: RecordQuery = {}): Promise<RecordStorageStats> { return this.rpc.request('stats', { table, query }, {waitForCapacity:true}) }
  readRecordChunk(table: string, key: string, offset: number) { return this.rpc.request<NonNullable<Awaited<ReturnType<NonNullable<RecordStorage['readRecordChunk']>>>> | undefined>('readRecordChunk', { table, key, offset }, {waitForCapacity:true}) }
  close(): Promise<void> { return this.rpc.close() }
}

function decodeRecordStorageError(error: WorkerRpcError): Error {
  const detail = error as WorkerRpcError & { table?: string; key?: string; bytes?: number; limit?: number; sizeIsLowerBound?: boolean; expectedRevision?: string | null; current?: RecordSnapshot }
  if (error.code === 'record-budget' && detail.table && typeof detail.key === 'string' && typeof detail.bytes === 'number' && typeof detail.limit === 'number')
    return new RecordBudgetError(detail.table, detail.key, detail.bytes, detail.limit, detail.sizeIsLowerBound)
  if (error.code === 'revision-conflict' && detail.table && typeof detail.key === 'string')
    return new RevisionConflictError(detail.table, detail.key, detail.expectedRevision, detail.current)
  return Object.assign(new Error(error.message), { name: error.name ?? 'RecordStorageError', ...(error.code ? { code: error.code } : {}) })
}
