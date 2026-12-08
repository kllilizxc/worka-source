/**
 * The execution database worker entry point.
 *
 * The host owns no SQLite handle and sends only this protocol:
 * `{ id, op, args }` -> `{ id, result }` or `{ id, error }`.
 * `DatabaseSync`, JSON parsing and garbage collection all live in
 * execution-worker-runtime.ts and therefore run off the HTTP event loop.
 */

import { isMainThread, parentPort, type MessagePort } from 'node:worker_threads'
import type { WorkerRpcRequest, WorkerRpcResponse } from './worker-rpc'

export type ExecutionWorkerRequest = WorkerRpcRequest
export type ExecutionWorkerResponse = WorkerRpcResponse

if (!isMainThread && parentPort) void startWorker(parentPort)

async function startWorker(port: MessagePort): Promise<void> {
  // Keep the SQL implementation out of the host module graph. The build emits
  // this sibling as execution-worker-runtime.js next to this entry.
  const runtime = await import('./execution-worker-runtime.js')
  // DatabaseSync is synchronous and has one owner. A serial promise chain also
  // protects direct Worker clients that enqueue requests concurrently.
  let serial = Promise.resolve()
  port.on('message', (message: unknown) => {
    serial = serial.then(() => handleMessage(port, runtime, message))
  })
}

async function handleMessage(
  port: MessagePort,
  runtime: typeof import('./execution-worker-runtime.js'),
  message: unknown,
): Promise<void> {
  if (!isExecutionWorkerRequest(message)) return
  try {
    if (message.op === 'init') {
      const args = objectArgs(message.args)
      // The durable client sends its validated limits in `budgets`.
      const configured = objectArgs(args.budgets ?? {})
      runtime.openExecutionWorkerRuntime(requiredString(args.path, 'path'), {
        ...configured,
      })
      port.postMessage({ id: message.id, result: { schemaVersion: 1 } } satisfies ExecutionWorkerResponse)
      return
    }
    if (message.op === 'close') {
      runtime.closeExecutionWorkerRuntime()
      port.postMessage({ id: message.id, result: null } satisfies ExecutionWorkerResponse)
      port.close()
      return
    }
    const result = runtime.handleExecutionWorkerRequest(message.op, message.args)
    port.postMessage({ id: message.id, result } satisfies ExecutionWorkerResponse)
  } catch (error) {
    port.postMessage({ id: message.id, error: serializeError(error) } satisfies ExecutionWorkerResponse)
  }
}

function isExecutionWorkerRequest(value: unknown): value is ExecutionWorkerRequest {
  return Boolean(
    value && typeof value === 'object' &&
    Number.isSafeInteger((value as { id?: unknown }).id) &&
    typeof (value as { op?: unknown }).op === 'string' &&
    'args' in value,
  )
}

function objectArgs(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('worker arguments must be an object')
  return value as Record<string, unknown>
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${field} is required`)
  return value
}

function serializeError(error: unknown): { name?: string; message: string; code?: string } {
  const candidate = error as { name?: unknown; message?: unknown; code?: unknown }
  return {
    name: typeof candidate?.name === 'string' ? candidate.name : undefined,
    message: typeof candidate?.message === 'string' ? candidate.message : String(candidate?.message ?? error),
    code: typeof candidate?.code === 'string' ? candidate.code : undefined,
  }
}
