import { isMainThread, parentPort, type MessagePort } from 'node:worker_threads'
import type { WorkerRpcRequest } from './worker-rpc'

if (!isMainThread && parentPort) void start(parentPort)

async function start(port: MessagePort): Promise<void> {
  const { SqliteRecordRuntime } = await import('./record-worker-runtime.js')
  let runtime: InstanceType<typeof SqliteRecordRuntime> | undefined
  let serial = Promise.resolve()
  let receiptPruneAfter = 0
  port.on('message', (message: WorkerRpcRequest) => {
    serial = serial.then(async () => {
      if (!message || !Number.isSafeInteger(message.id) || typeof message.op !== 'string') return
      try {
        const args = message.args as Record<string, any>
        let result: unknown
        if (message.op === 'init') {
          if (runtime) throw new Error('Record storage is already open')
          runtime = new SqliteRecordRuntime(args.path)
        } else if (message.op === 'close') {
          runtime?.close(); runtime=undefined; port.postMessage({ id: message.id, result: null }); port.close(); return
        } else {
          if (!runtime) throw new Error('Record storage is not open')
          switch (message.op) {
            case 'getRecord': result = runtime.getRecord(args.table, args.key); break
            case 'getRecords': case 'getStateRecords':
              if (!Array.isArray(args.keys) || args.keys.length < 1 || args.keys.length > 16) throw new RangeError('Bulk record reads require 1..16 keys')
              let batchBytes = 0, admitted = 0
              result = args.keys.map((key: string) => {
                try {
                  const state = message.op === 'getStateRecords', table = state ? 'states' : args.table
                  const bytes = runtime!.bulkRecordBytes(table, key, state)
                  if (admitted && batchBytes + bytes > 32 * 1024 * 1024) return {status:'deferred'}
                  batchBytes += bytes; admitted++
                  return {status: 'fulfilled', value: state ? runtime!.getStateRecord(key) : runtime!.getRecord(table, key)}
                }
                catch (error) {
                  const e = error as Error & {code?: string; table?: string; key?: string; bytes?: number; limit?: number; sizeIsLowerBound?: boolean}
                  return {status: 'rejected', reason: {name: e.name, message: e.message, code: e.code, table: e.table, key: e.key, bytes: e.bytes, limit: e.limit, sizeIsLowerBound: e.sizeIsLowerBound}}
                }
              }); break
            case 'getStateRecord': result = runtime.getStateRecord(args.key); break
            case 'getStateDisplay': result = runtime.getStateDisplay(args.key); break
            case 'loadTables': result = runtime.loadTables(args.tables); break
            case 'loadStateMetadata': result = runtime.loadStateMetadata(); break
            case 'loadNotificationMetadata': result = runtime.loadNotificationMetadata(); break
            case 'queryRecords': result = runtime.queryRecords(args.table, args.query); break
            case 'checkRecords': result = runtime.checkRecords(args.checks); break
            case 'commit':
              result = runtime.commit(args.writes, args.checks);
              if(Date.now()>=receiptPruneAfter&&args.writes.some((write:any)=>write.table==='records'&&!write.delete&&write.key.startsWith('note-mutation/'))){
                receiptPruneAfter=Date.now()+10*60_000;
                setImmediate(()=>{serial=serial.then(()=>{try{runtime?.pruneMutationReceipts();}catch(error){console.warn('Mutation receipt sweep deferred:',(error as Error).name);}});});
              }
              break
            case 'executionReferences': result = runtime.executionReferences(); break
            case 'stats': result = runtime.stats(args.table, args.query); break
            case 'readRecordChunk': result = runtime.readRecordChunk(args.table, args.key, args.offset); break
            default: throw new TypeError(`Unknown record storage operation: ${message.op}`)
          }
        }
        port.postMessage({ id: message.id, result })
      } catch (error) {
        const e = error as Error & { code?: string; table?: string; key?: string; bytes?: number; limit?: number; sizeIsLowerBound?: boolean; expectedRevision?: string | null; current?: unknown }
        port.postMessage({ id: message.id, error: { name: e.name, message: e.message ?? String(error), code: e.code,
          table: e.table, key: e.key, bytes: e.bytes, limit: e.limit, sizeIsLowerBound: e.sizeIsLowerBound, expectedRevision: e.expectedRevision, current: e.current } })
      }
    })
  })
}
