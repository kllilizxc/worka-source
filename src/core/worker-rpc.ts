/**
 * Host-side client for the execution worker protocol.
 *
 * The wire contract is deliberately tiny and stable: `{ id, op, args }` and
 * either `{ id, result }` or `{ id, error }` over a worker_threads message
 * port. This client owns the admission queue: one in-flight request keeps
 * ownership and backpressure obvious, and critical mutations get a separate
 * count and byte budget so an accepted execution always has a finite reserved
 * path to its terminal receipt.
 *
 * This is not the same protocol as `src/runtime/rpc.ts`: that peer is a
 * bidirectional line-delimited stdio protocol with notifications and string
 * ids and intentionally no queueing, so the two do not share an
 * implementation. The worker entry (execution-worker.ts) re-uses only the
 * wire types declared here.
 */
import { Worker } from 'node:worker_threads'
import { estimateBytes } from './execution-budget'

/** Local SQLite workers have no external I/O; bound only shutdown drain. */
const DEFAULT_CLOSE_TIMEOUT_MS = 5_000

export interface WorkerRpcRequest {
  readonly id: number
  readonly op: string
  readonly args: unknown
}

export interface WorkerRpcError {
  readonly name?: string
  readonly message: string
  readonly code?: string
}

export interface WorkerRpcResponse {
  readonly id: number
  readonly result?: unknown
  readonly error?: WorkerRpcError
}

interface QueueItem<T> {
  readonly op: string
  readonly args: unknown
  readonly resolve: (value: T | PromiseLike<T>) => void
  readonly reject: (reason?: unknown) => void
  readonly critical: boolean
  readonly bytes: number
}

export interface WorkerRpcClientOptions {
  /** Compiled worker entry. */
  readonly workerPath: string | URL
  /** Arguments of the `init` request sent before the queue drains. */
  readonly initArgs: unknown
  readonly maxQueue: number
  readonly maxQueueBytes: number
  /** Admit ordinary work by its byte budget even when the count limit is reached. */
  readonly ordinaryByteBackpressure?: boolean
  readonly maxCriticalQueue: number
  readonly maxCriticalQueueBytes: number
  /** Bound shutdown drain when closing an unresponsive worker. */
  readonly closeTimeoutMs?: number
  /** Error rejected by requests made after close(). */
  readonly closedError: () => Error
  /** Error rejected when a queue count or byte budget is exceeded. */
  readonly capacityError: (reason: string) => Error
  /** Rebuild a host-side error from the wire shape. */
  readonly decodeError: (error: WorkerRpcError) => Error
}

export class WorkerRpcClient {
  readonly ready: Promise<void>

  private worker: Worker | undefined
  private workerReady!: Promise<void>
  private readonly options: WorkerRpcClientOptions
  private readonly queue: QueueItem<unknown>[] = []
  private readonly protectedWaiters: QueueItem<unknown>[] = []
  private readonly readWaiters: QueueItem<unknown>[] = []
  private readonly pending = new Map<number, QueueItem<unknown>>()
  private ordinaryQueuedBytes = 0
  private criticalQueuedBytes = 0
  private criticalQueued = 0
  private nextId = 1
  private closed = false
  private closePromise: Promise<void> | undefined
  private terminating: Promise<void> | undefined
  private readyResolve!: () => void
  private readyReject!: (reason?: unknown) => void

  constructor(options: WorkerRpcClientOptions) {
    this.options = options
    this.spawn()
    this.ready = this.workerReady
  }

  private spawn(): void {
    const worker = new Worker(this.options.workerPath)
    let readyResolve!: () => void
    let readyReject!: (reason?: unknown) => void
    const workerReady = new Promise<void>((resolve, reject) => {
      readyResolve = resolve
      readyReject = reject
    })
    workerReady.catch(() => undefined)
    this.worker = worker
    this.workerReady = workerReady
    this.readyResolve = readyResolve
    this.readyReject = readyReject
    worker.on('message', (message: WorkerRpcResponse) => {
      if (this.worker === worker) this.onMessage(message)
    })
    worker.once('error', error => {
      if (this.worker === worker) this.fail(error)
    })
    worker.once('exit', code => {
      if (this.worker === worker && (!this.closed || code !== 0)) {
        this.fail(new Error(`Execution worker exited with code ${code}`))
      }
    })
    this.sendInit(this.options.initArgs, worker)
  }

  request<T>(op: string, args: unknown, options: { readonly critical?: boolean; readonly protectedRead?: boolean; readonly waitForCapacity?: boolean; readonly bytes?: number } = {}): Promise<T> {
    if (this.closed) return Promise.reject(this.options.closedError())
    if (!this.worker) this.spawn()
    const critical = options.critical === true || options.protectedRead === true
    // Account for the queue item and promise even for empty requests.
    const estimatedBytes = options.bytes ?? estimateBytes(args)
    const byteLimit = critical ? this.options.maxCriticalQueueBytes : this.options.maxQueueBytes
    if (!Number.isSafeInteger(estimatedBytes) || estimatedBytes < 0 || estimatedBytes > byteLimit) return Promise.reject(this.options.capacityError('RPC queue bytes'))
    const bytes = !critical && this.options.ordinaryByteBackpressure ? Math.max(128, estimatedBytes) : estimatedBytes
    if (bytes > byteLimit) return Promise.reject(this.options.capacityError('RPC queue bytes'))
    const ordinary = this.queue.length - this.criticalQueued
    const overCount = critical ? this.criticalQueued >= this.options.maxCriticalQueue : ordinary >= this.options.maxQueue
    const overBytes = critical
      ? this.criticalQueuedBytes + bytes > this.options.maxCriticalQueueBytes
      : this.ordinaryQueuedBytes + bytes > this.options.maxQueueBytes
    if ((overCount && (critical || !this.options.ordinaryByteBackpressure)) || overBytes) {
      if (options.protectedRead) return new Promise<T>((resolve, reject) => {
        this.protectedWaiters.push({op,args,resolve:resolve as (value:unknown)=>void,reject,critical:true,bytes})
        this.drain()
      })
      if (options.waitForCapacity && !critical) return new Promise<T>((resolve, reject) => {
        this.readWaiters.push({op,args,resolve:resolve as (value:unknown)=>void,reject,critical:false,bytes})
        this.drain()
      })
      return Promise.reject(this.options.capacityError('RPC queue'))
    }
    return new Promise<T>((resolve, reject) => {
      this.queue.push({ op, args, resolve: resolve as (value: unknown) => void, reject, critical, bytes })
      if (critical) this.criticalQueuedBytes += bytes
      else this.ordinaryQueuedBytes += bytes
      if (critical) this.criticalQueued += 1
      this.drain()
    })
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.closed = true
    this.closePromise = (async () => {
      const deadline = Date.now() + (this.options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS)
      await this.waitForDrain(deadline)
      const worker = this.worker
      if (worker) {
        await new Promise<void>(resolve => {
          const id = this.nextId++
          const timer = setTimeout(resolve, Math.max(0, deadline - Date.now()))
          timer.unref()
          const done = () => { clearTimeout(timer); resolve() }
          this.pending.set(id, { op: 'close', args: {}, resolve: done, reject: done, critical: true, bytes: 0 })
          worker.postMessage({ id, op: 'close', args: {} } satisfies WorkerRpcRequest)
        })
        this.worker = undefined
        await worker.terminate().catch(() => undefined)
      }
      await this.terminating
    })()
    return this.closePromise
  }

  private sendInit(initArgs: unknown, worker: Worker): void {
    const id = this.nextId++
    this.pending.set(id, {
      op: 'init',
      args: initArgs,
      resolve: () => this.readyResolve(),
      reject: error => this.readyReject(error),
      critical: true,
      bytes: 0,
    })
    worker.postMessage({ id, op: 'init', args: initArgs } satisfies WorkerRpcRequest)
  }

  private onMessage(message: WorkerRpcResponse): void {
    const task = this.pending.get(message.id)
    if (!task) return
    this.pending.delete(message.id)
    const error = message.error === undefined ? undefined : this.options.decodeError(message.error)
    if (error !== undefined) task.reject(error)
    else task.resolve(message.result)
    if (task.op === 'init') {
      if (error !== undefined) {
        // A rejected init must fail queued callers as well. Otherwise their
        // drain promises wait forever on the already-rejected ready promise.
        this.fail(error)
        return
      }
      this.readyResolve()
    }
    this.drain()
  }

  private drain(): void {
    const worker = this.worker
    if (!worker || this.queue.length === 0) return
    void this.workerReady.then(() => {
      if (this.worker !== worker || this.queue.length === 0) return
      // One in-flight request keeps ownership and backpressure obvious. The
      // worker itself may still serialize, but this also bounds transferred
      // objects at the host boundary.
      if ([...this.pending.values()].some(task => task.op !== 'init' && task.op !== 'close')) return
      // Critical mutations jump ahead of ordinary reads.  The separate count
      // and byte budget makes them admissible; priority makes that reservation
      // useful when a long list backlog is already present.
      const criticalIndex = this.queue.findIndex(task => task.critical)
      const task = this.queue.splice(criticalIndex < 0 ? 0 : criticalIndex, 1)[0]!
      if (task.critical) this.criticalQueuedBytes -= task.bytes
      else this.ordinaryQueuedBytes -= task.bytes
      if (task.critical) this.criticalQueued -= 1
      this.admitProtectedWaiters()
      this.admitReadWaiters()
      const id = this.nextId++
      this.pending.set(id, task)
      worker.postMessage({ id, op: task.op, args: task.args } satisfies WorkerRpcRequest)
    }, () => undefined)
  }

  private admitProtectedWaiters(): void {
    while (this.protectedWaiters.length && this.criticalQueued < this.options.maxCriticalQueue) {
      const item = this.protectedWaiters[0]!
      if (this.criticalQueuedBytes + item.bytes > this.options.maxCriticalQueueBytes) break
      this.protectedWaiters.shift()
      this.queue.push(item)
      this.criticalQueued++
      this.criticalQueuedBytes += item.bytes
    }
  }

  private admitReadWaiters(): void {
    while (this.readWaiters.length) {
      const item = this.readWaiters[0]!
      if (this.ordinaryQueuedBytes + item.bytes > this.options.maxQueueBytes) break
      if (!this.options.ordinaryByteBackpressure && this.queue.length - this.criticalQueued >= this.options.maxQueue) break
      this.readWaiters.shift()
      this.queue.push(item)
      this.ordinaryQueuedBytes += item.bytes
    }
  }

  private async waitForDrain(deadline: number): Promise<void> {
    while (this.queue.length > 0 || this.pending.size > 0 || this.protectedWaiters.length > 0 || this.readWaiters.length > 0) {
      if (!this.worker) return
      if (Date.now() >= deadline) {
        this.fail(new Error('Execution worker drain timed out'))
        return
      }
      await new Promise(resolve => setTimeout(resolve, 0))
    }
  }

  private fail(error: unknown): void {
    const worker = this.worker
    if (!worker) return
    this.worker = undefined
    this.readyReject(error)
    for (const task of this.queue.splice(0)) task.reject(error)
    for (const task of this.protectedWaiters.splice(0)) task.reject(error)
    for (const task of this.readWaiters.splice(0)) task.reject(error)
    for (const task of this.pending.values()) task.reject(error)
    this.pending.clear()
    this.ordinaryQueuedBytes = 0
    this.criticalQueuedBytes = 0
    this.criticalQueued = 0
    this.terminating = worker.terminate().then(() => undefined, () => undefined)
  }
}
