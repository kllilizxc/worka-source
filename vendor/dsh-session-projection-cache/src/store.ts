import { readFileSync, statSync, renameSync } from 'node:fs'
import { mkdir, readFile, readdir } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { checkpointRecord, projectionCacheDomainSpec } from './spec.ts'
import type { CheckpointRecord } from './spec.ts'
import { writeAtomic } from './atomic.ts'

const SAFE_KEY = /^[a-zA-Z0-9_-]+$/
const VERSIONS = [projectionCacheDomainSpec.version, ...projectionCacheDomainSpec.compatibleVersions ?? []]
type Stamp = { size: number; mtimeMs: number; ino: number }
type Entry = { record: CheckpointRecord; stamp: Stamp | undefined; wireVersion?: string }
type Summary = { format: 1; source: Stamp | null; wireVersion: string; record: CheckpointRecord }

/** Retention bounds apply to decoded records; in-flight I/O and one caller-owned record are transient. */
export interface CacheBudget { maxEntries: number; maxBytes: number }
export interface CheckpointStoreOptions {
  root: string
  checkpoints: CacheBudget
  summaries: CacheBudget
  summarize: (record: CheckpointRecord) => CheckpointRecord
  wireVersion: () => string
  warn: (message: string) => void
  /** Fault injection for the focused durability tests. Production uses upstream's unchanged atomic writer. */
  publish?: (path: string, text: string) => Promise<void>
}

/** This adapter owns only the derived session cache, not the general DSH storage API. */
export class CheckpointStore {
  private readonly checkpoints: BudgetLru<Entry>
  private readonly summaries: BudgetLru<Entry>
  private readonly directory: string
  private queue: Promise<void> = Promise.resolve()
  private closed = false
  private writing?: { id: string; previous: CheckpointRecord | undefined; previousSummary: CheckpointRecord | undefined }
  private writingSummary?: { id: string; previous: CheckpointRecord | undefined }
  private closePromise?: Promise<void>
  private readonly publish: (path: string, text: string) => Promise<void>
  private counts = { checkpointReads: 0, summaryReads: 0 }

  constructor(private readonly options: CheckpointStoreOptions) {
    this.directory = join(options.root, 'session_projcache')
    this.checkpoints = new BudgetLru(options.checkpoints)
    this.summaries = new BudgetLru(options.summaries)
    this.publish = options.publish ?? writeAtomic
  }

  /** Existing per-record layouts are never decoded here. Legacy monolith migration is one-time. */
  async open(): Promise<void> {
    this.assertOpen()
    const legacyPath = join(this.options.root, 'session_projcache.json')
    // The common per-record installation does not even enumerate its session directory.
    if (!fileStamp(legacyPath)) return
    let files: string[] = []
    try { files = await readdir(join(this.directory, 'sessions')) }
    catch (error) { if (!isMissing(error)) throw error }
    // Upstream's rule: any current document path, even corrupt/foreign, suppresses bootstrap.
    if (files.some(file => file.endsWith('.json'))) return
    let text: string
    try { text = await readFile(legacyPath, 'utf8') }
    catch (error) { if (isMissing(error)) return; throw error }
    let legacy: { unit?: { name?: unknown; version?: unknown }; tables?: { sessions?: unknown } }
    try { legacy = JSON.parse(text) } catch { return }
    if (legacy?.unit?.name !== 'session_projcache' || !VERSIONS.includes(legacy.unit.version as number)) return
    const records = legacy.tables?.sessions
    if (!records || typeof records !== 'object' || Array.isArray(records)) return
    // Preserve the original bytes and official document shape. Never retain the migrated population.
    for (const [id, value] of Object.entries(records)) {
      if (!SAFE_KEY.test(id)) continue
      await this.writeDocument(this.path(id), { version: projectionCacheDomainSpec.version, record: value })
    }
  }

  get(id: string): CheckpointRecord | undefined {
    this.assertOpen()
    this.validateId(id)
    // Do not expose the rename/fsync interval of an in-flight replacement.
    if (this.writing?.id === id) return this.writing.previous
    const path = this.path(id)
    const stamp = fileStamp(path)
    if (!stamp) { this.checkpoints.delete(id); return undefined }
    const cached = this.checkpoints.get(id)
    if (cached && sameStamp(cached.stamp, stamp)) return cached.record
    this.checkpoints.delete(id)
    this.counts.checkpointReads++
    const record = this.readRecord(path)
    if (record) this.checkpoints.set(id, { record, stamp }, recordBytes(record))
    return record
  }

  /** Read only the listing sidecar. Older installations are upgraded one requested session at a time. */
  getSummary(id: string): CheckpointRecord | undefined {
    this.assertOpen()
    this.validateId(id)
    return this.readSummary(id, true)
  }

  private readSummary(id: string, repair: boolean): CheckpointRecord | undefined {
    if (this.writingSummary?.id === id) return this.writingSummary.previous
    if (this.writing?.id === id) return this.writing.previousSummary
    const stamp = fileStamp(this.path(id))
    const wireVersion = this.options.wireVersion()
    const cached = this.summaries.get(id)
    if (cached && cached.wireVersion === wireVersion && sameSource(cached.stamp, stamp)) return cached.record
    this.summaries.delete(id)
    this.counts.summaryReads++
    const summaryStamp = fileStamp(this.summaryPath(id))
    let summary: Summary | undefined
    try {
      const value: Summary = JSON.parse(readFileSync(this.summaryPath(id), 'utf8'))
      if (value?.format === 1 && value.wireVersion === wireVersion && sameSource(value.source ?? undefined, stamp)) {
        const parsed = checkpointRecord.safeParse(value.record)
        if (parsed.success) summary = { ...value, record: parsed.data }
      }
    } catch { /* A missing/stale/corrupt derived sidecar is rebuilt from just this checkpoint. */ }
    if (summary) {
      this.summaries.set(id, { record: summary.record, stamp, wireVersion }, recordBytes(summary.record))
      return summary.record
    }
    const record = repair ? this.get(id) : this.getWhileClosing(id)
    if (!record) return undefined
    const listing = this.options.summarize(record)
    this.summaries.set(id, { record: listing, stamp, wireVersion }, recordBytes(listing))
    // Queue the repair with writes and verify its source again, so an old repair cannot replace a newer cut.
    if (repair) void this.enqueue(async () => {
      if (!sameSource(fileStamp(this.path(id)), stamp)
        || !sameSource(fileStamp(this.summaryPath(id)), summaryStamp)
        || this.options.wireVersion() !== wireVersion) return
      await this.writeDocument(this.summaryPath(id), { format: 1, source: stamp ?? null, wireVersion, record: listing })
    }).catch(error => this.options.warn(`session projection cache: summary repair for "${id}" failed: ${String(error)}`))
    return listing
  }

  put(id: string, record: CheckpointRecord): Promise<void> {
    this.assertOpen()
    this.validateId(id)
    record = checkpointRecord.parse(record)
    return this.enqueue(async () => {
      const previous = this.getWhileClosing(id)
      const previousSummary = this.readSummary(id, false)
      this.writing = { id, previous, previousSummary }
      try {
        await this.writeDocument(this.path(id), { version: projectionCacheDomainSpec.version, record })
        const stamp = fileStamp(this.path(id))!
        this.checkpoints.set(id, { record, stamp }, recordBytes(record))
        const listing = this.options.summarize(record)
        const wireVersion = this.options.wireVersion()
        // Checkpoint writes publish their full cut first. Explicit wire-only replay cuts may independently be newer.
        this.summaries.set(id, { record: listing, stamp, wireVersion }, recordBytes(listing))
        await this.writeDocument(this.summaryPath(id), { format: 1, source: stamp ?? null, wireVersion, record: listing })
      } finally {
        this.writing = undefined
      }
    })
  }

  /** An exact wire-only replay cut is independently durable, including sessions without a full checkpoint. */
  putSummary(id: string, record: CheckpointRecord): Promise<void> {
    this.assertOpen()
    this.validateId(id)
    record = checkpointRecord.parse(record)
    return this.enqueue(async () => {
      const stamp = fileStamp(this.path(id))
      const wireVersion = this.options.wireVersion()
      const listing = this.options.summarize(record)
      const previous = this.readSummary(id, false)
      this.writingSummary = { id, previous }
      try {
        await this.writeDocument(this.summaryPath(id), { format: 1, source: stamp ?? null, wireVersion, record: listing })
        this.summaries.set(id, { record: listing, stamp, wireVersion }, recordBytes(listing))
      } finally {
        this.writingSummary = undefined
      }
    })
  }

  async flush(): Promise<void> { await this.queue }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.closed = true
    this.closePromise = this.queue.finally(() => {
      this.checkpoints.clear()
      this.summaries.clear()
    })
    return this.closePromise
  }

  get stats() {
    return { ...this.counts, checkpoints: this.checkpoints.stats, summaries: this.summaries.stats }
  }

  private getWhileClosing(id: string): CheckpointRecord | undefined {
    // Accepted writes drain after admission closes; their prior committed state is still readable internally.
    const cached = this.checkpoints.get(id)
    const stamp = fileStamp(this.path(id))
    if (cached && stamp && sameStamp(cached.stamp, stamp)) return cached.record
    if (!stamp) return undefined
    this.counts.checkpointReads++
    return this.readRecord(this.path(id))
  }

  private readRecord(path: string): CheckpointRecord | undefined {
    let document: { version?: unknown; record?: unknown }
    try { document = JSON.parse(readFileSync(path, 'utf8')) }
    catch (error) {
      if (!isMissing(error)) this.backup(path, error)
      return undefined
    }
    // Foreign/newer versions stay untouched for downgrade/upgrade compatibility.
    if (!document || !VERSIONS.includes(document.version as number)) return undefined
    const parsed = checkpointRecord.safeParse(document.record)
    if (parsed.success) return parsed.data
    this.backup(path, parsed.error)
    return undefined
  }

  private backup(path: string, error: unknown): void {
    const moved = `${path}.bak.${Date.now()}.${randomUUID()}`
    try { renameSync(path, moved) }
    catch (moveError) { this.options.warn(`session projection cache: cannot preserve invalid record ${path}: ${String(moveError)}`); return }
    this.options.warn(`session projection cache: preserved invalid record as ${moved}: ${String(error)}`)
  }

  private enqueue(action: () => Promise<void>): Promise<void> {
    const task = this.queue.then(action)
    this.queue = task.catch(() => {})
    return task
  }

  private async writeDocument(path: string, document: unknown): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    await this.publish(path, `${JSON.stringify(document, null, 2)}\n`)
  }

  private path(id: string) { return join(this.directory, 'sessions', `${id}.json`) }
  private summaryPath(id: string) { return join(this.directory, 'listing', `${id}.json`) }
  private validateId(id: string) { if (!SAFE_KEY.test(id)) throw new Error('Invalid checkpoint session key') }
  private assertOpen() { if (this.closed) throw new Error('Session checkpoint store is closed') }
}

class BudgetLru<T> {
  private readonly values = new Map<string, { value: T; bytes: number }>()
  private bytes = 0
  constructor(private readonly budget: CacheBudget) {
    if (!Number.isSafeInteger(budget.maxEntries) || budget.maxEntries < 0 || !Number.isSafeInteger(budget.maxBytes) || budget.maxBytes < 0) {
      throw new Error('Cache budgets must be nonnegative safe integers')
    }
  }
  get(key: string): T | undefined {
    const entry = this.values.get(key)
    if (!entry) return undefined
    this.values.delete(key)
    this.values.set(key, entry)
    return entry.value
  }
  set(key: string, value: T, bytes: number) {
    this.delete(key)
    if (bytes > this.budget.maxBytes || this.budget.maxEntries === 0) return
    this.values.set(key, { value, bytes })
    this.bytes += bytes
    while (this.values.size > this.budget.maxEntries || this.bytes > this.budget.maxBytes) {
      this.delete(this.values.keys().next().value!)
    }
  }
  delete(key: string) {
    const entry = this.values.get(key)
    if (!entry) return
    this.bytes -= entry.bytes
    this.values.delete(key)
  }
  clear() { this.values.clear(); this.bytes = 0 }
  get stats() { return { entries: this.values.size, bytes: this.bytes } }
}

function recordBytes(value: unknown) { return Buffer.byteLength(JSON.stringify(value), 'utf8') }
function fileStamp(path: string): Stamp | undefined {
  try { const value = statSync(path); return { size: value.size, mtimeMs: value.mtimeMs, ino: value.ino } }
  catch (error) { if (isMissing(error)) return undefined; throw error }
}
function sameStamp(left: Stamp | undefined, right: Stamp | undefined) {
  return left !== undefined && right !== undefined && left.size === right.size && left.mtimeMs === right.mtimeMs && left.ino === right.ino
}
function sameSource(left: Stamp | undefined, right: Stamp | undefined) {
  return left === undefined && right === undefined || sameStamp(left, right)
}
function isMissing(error: unknown) { return (error as NodeJS.ErrnoException).code === 'ENOENT' }
