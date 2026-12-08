/** Disposable, snapshot-scoped history index. The session artifact remains authoritative.
 * Cold construction streams rows and reuses released validators over disk-backed events.
 * Warm range reads touch only metadata, two offsets and the requested event bytes.
 */
import { createReadStream, openSync, closeSync, readSync } from 'node:fs'
import { open, readFile, writeFile, mkdir, rename, rm, stat } from 'node:fs/promises'
import { createHash, randomBytes } from 'node:crypto'
import { join, dirname, basename } from 'node:path'
import { createZstdDecompress, constants } from 'node:zlib'
import { Worker } from 'node:worker_threads'
import { KNOWN_SESSION_EVENT_TYPES, SessionLogOffset, interruptedTurnClosers, decodeSeqRanges, type SessionHeader, type SessionEvent } from '@deepseek-ai/dsh-session'
import { SessionFormatUnsupportedError, SessionPersistenceCorruptionError, SessionPersistenceRevision, validateStoredEvents } from '@deepseek-ai/dsh-session-persistence'
import { releasedV4SessionFormatCodec, assertV4RowAdmission, restoreReleasedV4Artifact } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import { SessionFormatUnsupportedMigrationError, type SessionFormatEvent } from '@deepseek-ai/dsh-session-format'
import { LegacySummarylessCompactionNormalizer, type JsonlCompression } from './format.ts'
import { SharedHistoryBuildQueue } from './history-build-queue.ts'

const SCHEMA = 8
const TOKEN_PREFIX = 'worka-history-v8:'
const CHUNK_BYTES = 64 * 1024
const ANCHOR_BYTES = 4096
export interface HistoryMetadata {
  header: SessionHeader
  inheritedEventCount: ReturnType<typeof SessionLogOffset>
  eventCount: number
  /** Upper bound for every physical event in this exact cut; absent if any time is unreliable. */
  maxEventTime?: number
  recoveryEvents?: readonly SessionEvent[]
  /** Exact read-only opening summary, folded while validating the physical log. */
  conversation: { hasMessages: boolean; title?: string }
  revision: ReturnType<typeof SessionPersistenceRevision>
}
export interface HistoryIndexMetadata extends HistoryMetadata {
  schema: number
  sourcePath: string
  sourceRevision: string
  cacheKey: string
  compatibilityRevision?: string
  directSource: boolean
  sourceDevice: string
  sourceInode: string
  sourceBytes: number
  sourceAnchor: string
  dataBytes: number
  compression: JsonlCompression
  indexDirectory: string
  /** Diagnostic accounting, never used to decide correctness. */
  build: { sourceBytesRead: number; eventsDecoded: number; maxBufferedEvents: number; validationRowsRead?: number }
}
export interface HistoryRangeOptions {
  /** Select a byte-bounded suffix of the requested rows. One oversized final row makes progress. */
  maxSuffixBytes?: number
  offset: number
  length: number
  revision?: string
  signal?: AbortSignal
}
export interface HistoryIO {
  /** Optional test/diagnostic observer, called with actual bytes read by the page path. */
  onRead?: (kind: 'metadata' | 'source' | 'offsets' | 'events', bytes: number) => void
}
export function historySourceRevision(s: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }): string {
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':')
}
function foldConversation(state: HistoryMetadata['conversation'], event: SessionEvent): void {
  // Plugin event declarations (including title) are not part of this backend's
  // standalone type environment; released row admission already validated them.
  const row = event as { type: string; data?: { source?: { kind?: string }; title?: unknown } }
  if (row.type === 'assistant/message' || row.type === 'user/message' && row.data?.source?.kind === 'user') state.hasMessages = true
  if (row.type === 'session/title' && typeof row.data?.title === 'string') state.title = row.data.title
}
function foldEventTime(maximum: number | undefined, event: SessionEvent): number | undefined {
  return maximum !== undefined && reliableEventTime(event.time)
    ? Math.max(maximum, event.time) : undefined
}
function reliableEventTime(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 }
function hash(data: Buffer | string): string { return createHash('sha256').update(data).digest('hex') }
function cacheRoot(path: string): string { return join(dirname(path), '.worka-history-v1') }
function cacheDirectory(path: string, sourceRevision: string): string { return join(cacheRoot(path), hash(`${SCHEMA}:${sourceRevision}`)) }
function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException)?.code === 'ENOENT' }
function corruption(path: string, error: unknown): Error {
  if (error instanceof SessionFormatUnsupportedError) return error
  if (error instanceof SessionFormatUnsupportedMigrationError) return new SessionFormatUnsupportedError(`${error.message} (raw log: ${path})`, { kind: 'jsonl', path })
  if (error instanceof Error && 'syscall' in error && 'code' in error && typeof error.code === 'string') return error
  return new SessionPersistenceCorruptionError(`history index for ${path}: ${String(error)}`, { cause: error })
}
async function readAt(path: string, start: number, length: number, signal?: AbortSignal): Promise<Buffer> {
  signal?.throwIfAborted()
  const fd = await open(path, 'r')
  try {
    const out = Buffer.alloc(length)
    let done = 0
    while (done < length) {
      signal?.throwIfAborted()
      const { bytesRead } = await fd.read(out, done, length - done, start + done)
      if (!bytesRead) throw new Error('history source or index was truncated during read')
      done += bytesRead
    }
    return out
  } finally { await fd.close() }
}
async function anchor(path: string, size: number, signal?: AbortSignal): Promise<string> {
  return hash(await readAt(path, Math.max(0, size - ANCHOR_BYTES), Math.min(size, ANCHOR_BYTES), signal))
}
async function latestIndex(path: string, io?: HistoryIO, allowOtherSource = false): Promise<HistoryIndexMetadata | undefined> {
  try {
    const data = await readFile(join(cacheRoot(path), 'latest.json')); io?.onRead?.('metadata', data.length)
    const meta = JSON.parse(data.toString()) as HistoryIndexMetadata
    if (meta.sourcePath !== path && !allowOtherSource) return undefined
    if (typeof meta.indexDirectory !== 'string' || dirname(meta.indexDirectory) !== cacheRoot(path) || !/^[0-9a-f]{64}$/.test(basename(meta.indexDirectory))) throw new Error('invalid history cache location')
    return meta
  } catch (error) { if (missing(error)) return; throw error }
}
function snapshotToken(meta: HistoryIndexMetadata): ReturnType<typeof SessionPersistenceRevision> {
  const { sourceRevision, sourceDevice, sourceInode, sourceBytes, sourceAnchor, eventCount, dataBytes, compatibilityRevision, maxEventTime } = meta
  return SessionPersistenceRevision(TOKEN_PREFIX + Buffer.from(JSON.stringify({ sourceRevision, sourceDevice, sourceInode, sourceBytes, sourceAnchor, eventCount, dataBytes, compatibilityRevision, maxEventTime })).toString('base64url'))
}
function withSnapshot(meta: HistoryIndexMetadata, token: string): HistoryIndexMetadata {
  const value = JSON.parse(Buffer.from(token.slice(TOKEN_PREFIX.length), 'base64url').toString()) as Partial<HistoryIndexMetadata>
  if (typeof value.sourceRevision !== 'string' || typeof value.sourceDevice !== 'string' || typeof value.sourceInode !== 'string' || typeof value.sourceAnchor !== 'string' || !/^[0-9a-f]{64}$/.test(value.sourceAnchor) || ![value.sourceBytes, value.eventCount, value.dataBytes].every(n => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)) throw new TypeError('invalid history snapshot token')
  if (value.compatibilityRevision !== meta.compatibilityRevision) throw new Error('historical generation snapshot changed')
  if (value.sourceDevice !== meta.sourceDevice || value.sourceInode !== meta.sourceInode || value.eventCount! > meta.eventCount || value.dataBytes! > meta.dataBytes) throw new Error('history snapshot is no longer available')
  // A legacy token has no bound. Never borrow the current payload's bound for an older cut.
  return { ...meta, sourceRevision: value.sourceRevision, sourceDevice: value.sourceDevice, sourceInode: value.sourceInode, sourceAnchor: value.sourceAnchor, sourceBytes: value.sourceBytes!, eventCount: value.eventCount!, dataBytes: value.dataBytes!, maxEventTime: reliableEventTime(value.maxEventTime) ? value.maxEventTime : undefined, revision: SessionPersistenceRevision(token) }
}
async function payloadIndex(meta: HistoryIndexMetadata, signal?: AbortSignal, io?: HistoryIO): Promise<HistoryIndexMetadata> {
  let latest = await latestIndex(meta.sourcePath, io)
  if (latest === undefined) throw new Error('history index was discarded; reload history metadata')
  const revision = historySourceRevision(await stat(meta.sourcePath, { bigint: true }))
  if (latest.sourceRevision !== revision) {
    if (latest.compatibilityRevision !== undefined) throw new Error('historical generation snapshot changed; reload history metadata')
    latest = await buildHistoryIndexInWorker(meta.sourcePath, meta.compression, meta.header.id, signal)
  }
  withSnapshot(latest, meta.revision)
  return latest
}
function decodePhysicalEvent(value: SessionEvent): SessionEvent {
  return value.sourceEventSeqs === undefined ? value : { ...value, sourceEventSeqs: decodeSeqRanges(value.sourceEventSeqs, value.seq) } as SessionEvent
}
/** Validate append-only continuity before serving an older immutable snapshot. */
export async function assertHistorySnapshot(meta: HistoryIndexMetadata, signal?: AbortSignal, io?: HistoryIO): Promise<void> {
  signal?.throwIfAborted()
  const s = await stat(meta.sourcePath, { bigint: true })
  if (String(s.dev) !== meta.sourceDevice || String(s.ino) !== meta.sourceInode || Number(s.size) < meta.sourceBytes) throw new Error('history snapshot source was replaced or truncated')
  if (historySourceRevision(s) === meta.sourceRevision) return
  if (Number(s.size) === meta.sourceBytes) throw new Error('history snapshot source changed in place')
  // Existing artifacts are append-only. An endpoint anchor additionally rejects truncate-and-regrow
  // and tail repair that changes the snapshot boundary, without rescanning its whole prefix.
  const actual = await anchor(meta.sourcePath, meta.sourceBytes, signal)
  io?.onRead?.('source', Math.min(meta.sourceBytes, ANCHOR_BYTES))
  if (actual !== meta.sourceAnchor) throw new Error('history snapshot prefix changed')
}
export async function readIndexMetadata(path: string, revision: string, signal?: AbortSignal, io?: HistoryIO): Promise<HistoryIndexMetadata | undefined> {
  signal?.throwIfAborted()
  const meta = await latestIndex(path, io)
  if (meta === undefined) return
  if (meta.schema !== SCHEMA) return
  if (!reliableEventTime(meta.maxEventTime)) meta.maxEventTime = undefined
  if (!meta.conversation || typeof meta.conversation.hasMessages !== 'boolean' || meta.conversation.title !== undefined && typeof meta.conversation.title !== 'string') throw new Error('invalid history conversation metadata')
  if (meta.sourcePath !== path || meta.indexDirectory !== cacheDirectory(path, meta.cacheKey) || !Number.isSafeInteger(meta.eventCount) || meta.eventCount < 0 || !Number.isSafeInteger(meta.dataBytes) || meta.dataBytes < 0 || !['none', 'zstd'].includes(meta.compression)) throw new Error('invalid history index metadata')
  if (!revision.startsWith(TOKEN_PREFIX) && meta.cacheKey !== revision) return
  const snapshot = revision.startsWith(TOKEN_PREFIX) ? withSnapshot(meta, revision) : meta
  const [events, offsets, hashes] = await Promise.all([stat(meta.directSource ? path : join(meta.indexDirectory, 'events.jsonl')), stat(join(meta.indexDirectory, 'offsets.bin')), stat(join(meta.indexDirectory, 'hashes.bin'))])
  if ((meta.directSource ? events.size < meta.dataBytes : events.size !== meta.dataBytes) || offsets.size !== (meta.eventCount + 1) * 8 || hashes.size !== meta.eventCount * 32) throw new Error('incomplete history index')
  return snapshot
}
/** Only requested rows are parsed and returned; no artifact-wide arrays or decoded caches. */
export async function readIndexedHistoryRange(meta: HistoryIndexMetadata, options: HistoryRangeOptions, io?: HistoryIO): Promise<{ eventState: 'detached'; events: SessionEvent[] }> {
  const { length, signal, maxSuffixBytes } = options
  let { offset } = options
  if (maxSuffixBytes !== undefined && (!Number.isSafeInteger(maxSuffixBytes) || maxSuffixBytes < 1)) throw new RangeError('invalid history page byte budget')
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) throw new TypeError('history offset and length must be non-negative safe integers')
  await assertHistorySnapshot(meta, signal, io)
  let count = Math.min(length, Math.max(0, meta.eventCount - offset))
  if (count === 0) return { eventState: 'detached', events: [] }
  // Keep descriptors open while reading. Compaction can unlink old payload names without
  // invalidating an in-flight page on POSIX; Windows simply retains them until a later cleanup.
  let offsetsFile: Awaited<ReturnType<typeof open>> | undefined
  let eventsFile: Awaited<ReturnType<typeof open>> | undefined
  let hashesFile: Awaited<ReturnType<typeof open>> | undefined
  for (let attempt = 0; ; attempt++) {
    const payload = await payloadIndex(meta, signal, io)
    try {
      offsetsFile = await open(join(payload.indexDirectory, 'offsets.bin'), 'r')
      eventsFile = await open(payload.directSource ? payload.sourcePath : join(payload.indexDirectory, 'events.jsonl'), 'r')
      hashesFile = await open(join(payload.indexDirectory, 'hashes.bin'), 'r')
      break
    } catch (error) {
      await Promise.all([offsetsFile?.close(), eventsFile?.close()]); offsetsFile = undefined; eventsFile = undefined
      if (!missing(error) || attempt >= 2) throw error
    }
  }
  const events: SessionEvent[] = []
  try {
    const pair = Buffer.alloc(16)
    if ((await offsetsFile!.read(pair, 0, 8, offset * 8)).bytesRead !== 8 || (await offsetsFile!.read(pair, 8, 8, (offset + count) * 8)).bytesRead !== 8) throw new Error('incomplete history index offsets')
    io?.onRead?.('offsets', 16)
    let start = Number(pair.readBigUInt64LE())
    const end = Number(pair.readBigUInt64LE(8))
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > meta.dataBytes) throw new Error('invalid history index offsets')
    if (maxSuffixBytes !== undefined && count > 1 && end - start > maxSuffixBytes) {
      // Find the earliest fitting offset before allocating or decoding any event body.
      // Keep the final row even when it alone is larger than the budget.
      const stop = offset + count
      const position = async (seq: number) => {
        signal?.throwIfAborted()
        if ((await offsetsFile!.read(pair, 0, 8, seq * 8)).bytesRead !== 8) throw new Error('incomplete history index offsets')
        io?.onRead?.('offsets', 8)
        const value = Number(pair.readBigUInt64LE())
        if (!Number.isSafeInteger(value) || value < start || value >= end) throw new Error('invalid history index offsets')
        return value
      }
      let left = offset + 1, right = stop - 1
      while (left < right) {
        const mid = left + Math.floor((right - left) / 2)
        if (end - await position(mid) > maxSuffixBytes) left = mid + 1
        else right = mid
      }
      start = await position(left)
      offset = left
      count = stop - offset
    }
    const data = Buffer.alloc(end - start)
    let done = 0
    while (done < data.length) {
      signal?.throwIfAborted()
      const { bytesRead } = await eventsFile!.read(data, done, data.length - done, start + done)
      if (!bytesRead) throw new Error('incomplete history index row')
      done += bytesRead; io?.onRead?.('events', bytesRead)
      if (meta.directSource) io?.onRead?.('source', bytesRead)
    }
    const digests = Buffer.alloc(count * 32)
    if ((await hashesFile!.read(digests, 0, digests.length, offset * 32)).bytesRead !== digests.length) throw new Error('incomplete history index digests')
    io?.onRead?.('offsets', digests.length)
    let from = 0
    for (let index = 0; index < count; index++) {
      const next = data.indexOf(10, from)
      if (next < 0) throw new Error('incomplete history index row')
      const digest = createHash('sha256').update(data.subarray(from, next + 1)).digest()
      if (!digest.equals(digests.subarray(index * 32, (index + 1) * 32))) throw new Error('history index event digest mismatch; discard and rebuild the index')
      const row = JSON.parse(data.subarray(from, next).toString('utf8')) as SessionEvent
      const event = meta.directSource ? decodePhysicalEvent(row) : row
      if (event.seq !== offset + index) throw new Error('history index event sequence mismatch')
      events.push(event); from = next + 1
    }
    if (from !== data.length) throw new Error('history index range has extra rows')
  } finally { await Promise.all([offsetsFile!.close(), eventsFile!.close(), hashesFile!.close()]) }
  validateStoredEvents(meta.header, events, { kind: 'jsonl', path: meta.sourcePath })
  await assertHistorySnapshot(meta, signal, io)
  return { eventState: 'detached', events }
}

/** Stream current physical rows, retaining at most one incomplete JSON line. */
async function* chunks(path: string, start: number, end: number, compressed: boolean, recover: boolean, onRead: (n: number) => void): AsyncGenerator<Buffer> {
  if (end <= start) return
  const input = createReadStream(path, { start, end: end - 1, highWaterMark: CHUNK_BYTES })
  input.on('data', (chunk: Buffer) => onRead(chunk.length))
  if (!compressed) { for await (const chunk of input) yield chunk as Buffer; return }
  const decoder = createZstdDecompress(recover ? { finishFlush: constants.ZSTD_e_flush } : {})
  input.on('error', error => decoder.destroy(error))
  input.pipe(decoder)
  try { for await (const chunk of decoder) yield chunk as Buffer } finally { input.destroy(); decoder.destroy() }
}
/** Find zstd frame boundaries through positional header reads, without buffering frame payloads. */
async function zstdBoundaries(path: string, size: number, onRead: (n: number) => void, onFrame: (start: number, end: number) => Promise<void>): Promise<{ headerEnd: number; completeEnd: number }> {
  const fd = await open(path, 'r')
  const small = Buffer.alloc(18)
  let position = 0, headerEnd = 0, completeEnd = 0
  const read = async (at: number, n: number): Promise<Buffer | undefined> => {
    if (at + n > size) return undefined
    const { bytesRead } = await fd.read(small, 0, n, at)
    onRead(bytesRead)
    return bytesRead === n ? small.subarray(0, n) : undefined
  }
  try {
    while (position < size) {
      const start = position
      const magic = await read(position, 4)
      if (!magic) break
      if (magic.readUInt32LE() !== 0xFD2FB528) throw new Error('corrupt Zstandard session log: invalid frame magic')
      const descriptorByte = await read(position + 4, 1)
      if (!descriptorByte) break
      const descriptor = descriptorByte[0]!
      if (descriptor & 0x18) throw new Error('corrupt Zstandard session log: reserved frame-header bit')
      const flag = descriptor >>> 6, single = Boolean(descriptor & 0x20), dictionary = descriptor & 3
      position += 5 + (single ? 0 : 1) + (dictionary === 3 ? 4 : dictionary) + (flag === 0 ? (single ? 1 : 0) : 1 << flag)
      if (position > size) break
      let complete = false
      for (;;) {
        const block = await read(position, 3)
        if (!block) break
        const value = block.readUIntLE(0, 3), kind = (value >>> 1) & 3
        if (kind === 3) throw new Error('corrupt Zstandard session log: reserved block type')
        position += 3 + (kind === 1 ? 1 : value >>> 3)
        if (position > size) break
        if (value & 1) { position += descriptor & 4 ? 4 : 0; complete = position <= size; break }
      }
      if (!complete) break
      if (headerEnd === 0) headerEnd = position
      completeEnd = position
      await onFrame(start, position)
    }
    if (headerEnd === 0) throw new Error('empty or header-less Zstandard session log')
    return { headerEnd, completeEnd }
  } finally { await fd.close() }
}
/** The released validators use iteration, entries and numeric lookup only. Each access
 * reads one row from disk; unsupported array methods fail loudly instead of materializing. */
function diskEvents(eventsFd: number, offsetsFd: number, count: number, physical = false, onRead?: (bytes: number) => void, normalizedBySeq?: ReadonlyMap<number, SessionFormatEvent>): readonly SessionFormatEvent[] {
  // Validators may revisit a large row several times. Parsed strings and objects own
  // their data, so synchronous reads can reuse the bytes after JSON.parse returns.
  const offsets = Buffer.alloc(16)
  let scratch = Buffer.alloc(0)
  const at = (index: number): SessionFormatEvent | undefined => {
    if (index < 0 || index >= count) return undefined
    if (normalizedBySeq?.has(index)) return normalizedBySeq.get(index)
    if (readSync(offsetsFd, offsets, 0, 16, index * 8) !== 16) throw new Error('truncated history offsets')
    const start = Number(offsets.readBigUInt64LE()), end = Number(offsets.readBigUInt64LE(8))
    const length = end - start
    if (!Number.isSafeInteger(length) || length < 0) throw new Error('invalid history offsets')
    if (scratch.length < length) scratch = Buffer.allocUnsafe(length)
    const data = scratch.subarray(0, length)
    let read = 0
    while (read < data.length) { const n = readSync(eventsFd, data, read, data.length - read, start + read); if (!n) throw new Error('truncated history row'); read += n }
    onRead?.(data.length)
    const row = JSON.parse(data.toString()) as SessionFormatEvent
    return physical ? decodePhysicalEvent(row as unknown as SessionEvent) as unknown as SessionFormatEvent : row
  }
  const iterable = { length: count, at(index: number) { return at(index < 0 ? count + index : index) }, *[Symbol.iterator]() { for (let i = 0; i < count; i++) yield at(i)! }, *entries() { for (let i = 0; i < count; i++) yield [i, at(i)!] as const } }
  return new Proxy(iterable, { get(target, key) {
    if (typeof key === 'string' && /^(0|[1-9]\d*)$/.test(key)) return at(Number(key))
    if (key in target) return Reflect.get(target, key)
    throw new Error(`released history validator requested unsupported array operation ${String(key)}`)
  } }) as unknown as readonly SessionFormatEvent[]
}

/** Worker-only cold path. Decoding and relationship validation never build an event array. */
export async function buildHistoryIndex(path: string, compression: JsonlCompression, expectedId: string, onTemporaryDirectory?: (path: string) => void): Promise<HistoryIndexMetadata> {
  const before = await stat(path, { bigint: true })
  const sourceRevision = historySourceRevision(before)
  const sourceAnchor = await anchor(path, Number(before.size))
  const previous = await latestIndex(path, undefined, true)
  const directory = cacheDirectory(path, sourceRevision)
  await mkdir(cacheRoot(path), { recursive: true, mode: 0o700 })
  const temp = `${directory}.${randomBytes(6).toString('hex')}.tmp`
  await mkdir(temp, { mode: 0o700 })
  onTemporaryDirectory?.(temp)
  const eventsFile = compression === 'zstd' ? await open(join(temp, 'events.jsonl'), 'wx', 0o600) : undefined
  const offsetsFile = await open(join(temp, 'offsets.bin'), 'wx', 0o600)
  const hashesFile = await open(join(temp, 'hashes.bin'), 'wx', 0o600)
  let physicalPosition = 0
  let turnOpen = false
  const conversation: HistoryMetadata['conversation'] = { hasMessages: false }
  let dataBytes = 0, eventCount = 0, sourceBytesRead = Math.min(Number(before.size), ANCHOR_BYTES)
  let maxEventTime: number | undefined = 0
  const track = (n: number): void => { sourceBytesRead += n }
  let header: SessionHeader | undefined
  let decoder: ReturnType<typeof releasedV4SessionFormatCodec.createDecoder> | undefined
  let issue: unknown
  let pending: Buffer[] = [], pendingBytes = 0
  let emitted: SessionFormatEvent | undefined
  const legacyCompaction = new LegacySummarylessCompactionNormalizer()
  const normalizedBySeq = new Map<number, SessionFormatEvent>()
  const context = { emitEvent(event: SessionFormatEvent) { if (emitted) throw new Error('current row emitted multiple events'); emitted = event }, emitRun() { throw new Error('current format unexpectedly emitted a compact run') } }
  const append = async (event: SessionFormatEvent, physicalStart: number, physicalEnd: number, line: Buffer): Promise<void> => {
    const offset = Buffer.alloc(8)
    const bytes = eventsFile ? Buffer.from(JSON.stringify(event) + '\n') : undefined
    const digest = createHash('sha256')
    if (bytes) digest.update(bytes)
    else digest.update(line).update('\n')
    await hashesFile.writeFile(digest.digest())
    if (!bytes) {
      offset.writeBigUInt64LE(BigInt(physicalStart)); dataBytes = physicalEnd
    } else {
      offset.writeBigUInt64LE(BigInt(dataBytes)); await eventsFile!.writeFile(bytes); dataBytes += bytes.length
    }
    await offsetsFile.writeFile(offset); eventCount++
    foldConversation(conversation, event as unknown as SessionEvent)
    maxEventTime = foldEventTime(maxEventTime, event as unknown as SessionEvent)
    if (event.type === 'turn/start' || event.type === 'turn/end') turnOpen = event.type === 'turn/start'
  }
  const accept = async (line: Buffer): Promise<void> => {
    const physicalStart = physicalPosition; physicalPosition += line.length + 1
    if (!decoder) {
      const value = JSON.parse(line.toString('utf8')) as { version?: number }
      if (value.version !== releasedV4SessionFormatCodec.version) throw new SessionFormatUnsupportedError('history index requires the installed current generation', { kind: 'jsonl', path })
      decoder = releasedV4SessionFormatCodec.createDecoder(value, 'strict')
      header = decoder.header as unknown as SessionHeader
      if (header.id !== expectedId) throw new Error('history source identity mismatch')
      if (compression === 'none') dataBytes = physicalPosition
      return
    }
    let value: unknown
    try { value = JSON.parse(line.toString('utf8')) } catch (error) { issue ??= error; return }
    const normalized = legacyCompaction.normalize(value)
    value = normalized.row
    assertV4RowAdmission(value, KNOWN_SESSION_EVENT_TYPES)
    if (issue) { if ((value as { type?: string })?.type === 'turn/end') throw issue; return }
    try { decoder.decodeRow(value, context) } catch (error) { issue = error; if ((value as { type?: string })?.type === 'turn/end') throw error; return }
    if (!emitted) throw new Error('current row emitted no event')
    if (normalized.normalized && compression === 'none') normalizedBySeq.set(emitted.seq, emitted)
    validateStoredEvents(header!, [emitted as unknown as SessionEvent], { kind: 'jsonl', path })
    await append(emitted, physicalStart, physicalPosition, line)
    emitted = undefined
  }
  const consume = async (input: AsyncIterable<Buffer>): Promise<void> => {
    for await (const chunk of input) {
      let start = 0
      for (let next = chunk.indexOf(10); next >= 0; next = chunk.indexOf(10, start)) {
        const piece = chunk.subarray(start, next)
        const line = pendingBytes ? Buffer.concat([...pending, piece], pendingBytes + piece.length) : piece
        pending = []; pendingBytes = 0; start = next + 1
        await accept(line)
      }
      if (start < chunk.length) {
        const piece = start === 0 ? chunk : Buffer.from(chunk.subarray(start))
        pending.push(piece); pendingBytes += piece.length
      }
    }
  }
  let closed = false
  try {
    const size = Number(before.size)
    if (compression === 'none') await consume(chunks(path, 0, size, false, false, track))
    else {
      let frameIndex = 0
      const { completeEnd } = await zstdBoundaries(path, size, track, async (start, end) => {
        // Node 24 and Bun 1.3 stop a ZstdDecompress stream after its first frame.
        // Decode each independently framed append with a fresh streaming decoder.
        // Even an unusually large single frame stays chunked, never buffered whole.
        await consume(chunks(path, start, end, true, false, track))
        if (frameIndex++ === 0 && (!header || eventCount || pendingBytes)) throw new Error('first zstd frame is not exactly one header line')
      })
      if (pendingBytes || issue) throw new Error('complete zstd frames contain an invalid or torn JSONL record')
      if (completeEnd < size) {
        maxEventTime = undefined
        // Buffer the recoverable plaintext on disk first: upstream discards all torn-frame
        // plaintext if decoding throws, even if the stream emitted an earlier chunk.
        const recoveryPath = join(temp, 'recovery.tmp')
        const recovery = await open(recoveryPath, 'wx', 0o600)
        let usable = true
        try { for await (const piece of chunks(path, completeEnd, size, true, true, track)) await recovery.writeFile(piece) } catch { usable = false } finally { await recovery.close() }
        if (usable) await consume(chunks(recoveryPath, 0, (await stat(recoveryPath)).size, false, false, () => {}))
        await rm(recoveryPath)
      }
    }
    if (!decoder || !header) throw new Error('empty or header-less session log')
    // A recoverable tail may contain an undecodable time outside the indexed prefix.
    if (issue || pendingBytes) maxEventTime = undefined
    const inheritedEventCount = SessionLogOffset(decoder.finish(context))
    const sentinel = Buffer.alloc(8); sentinel.writeBigUInt64LE(BigInt(dataBytes)); await offsetsFile.writeFile(sentinel)
    await eventsFile?.sync(); await offsetsFile.sync(); await hashesFile.sync()
    await eventsFile?.close(); await offsetsFile.close(); await hashesFile.close(); closed = true
    const eventsFd = openSync(compression === 'none' ? path : join(temp, 'events.jsonl'), 'r'), offsetsFd = openSync(join(temp, 'offsets.bin'), 'r')
    let recoveryEvents: readonly SessionEvent[]
    let validationRowsRead = 0
    try {
      const events = diskEvents(eventsFd, offsetsFd, eventCount, compression === 'none', bytes => { validationRowsRead++; if (compression === 'none') track(bytes) }, normalizedBySeq)
      restoreReleasedV4Artifact({ header: header as never, inheritedEventCount, events }, KNOWN_SESSION_EVENT_TYPES)
      // The full released validators have run. A closed or empty tail has no synthetic closers.
      recoveryEvents = turnOpen ? interruptedTurnClosers(events as unknown as readonly SessionEvent[]) : []
    } finally { closeSync(eventsFd); closeSync(offsetsFd) }
    const after = await stat(path, { bigint: true })
    if (historySourceRevision(after) !== sourceRevision) {
      if (after.dev !== before.dev || after.ino !== before.ino || after.size <= before.size || await anchor(path, size) !== sourceAnchor) throw new Error('history source changed during index construction')
      sourceBytesRead += Math.min(size, ANCHOR_BYTES)
    }
    const meta: HistoryIndexMetadata = { schema: SCHEMA, header, inheritedEventCount, eventCount, maxEventTime, recoveryEvents, conversation, revision: SessionPersistenceRevision(sourceRevision), sourcePath: path, sourceRevision, cacheKey: sourceRevision, directSource: compression === 'none', sourceDevice: String(before.dev), sourceInode: String(before.ino), sourceBytes: size, sourceAnchor, dataBytes, compression, indexDirectory: directory, build: { sourceBytesRead, eventsDecoded: eventCount, maxBufferedEvents: eventCount ? 1 : 0, validationRowsRead } }
    meta.revision = snapshotToken(meta)
    try { await rename(temp, directory) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' && (error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error
      const existing = await readIndexMetadata(path, sourceRevision)
      if (!existing) throw error
      return existing
    }
    const pointer = join(cacheRoot(path), `latest.${randomBytes(6).toString('hex')}.tmp`)
    await writeFile(pointer, JSON.stringify(meta), { mode: 0o600 })
    await rename(pointer, join(cacheRoot(path), 'latest.json'))
    // Self-contained snapshot tokens use this one current payload. No old generation
    // directories or metadata files survive a successful replacement.
    if (previous !== undefined && previous.indexDirectory !== directory) {
      await rm(previous.indexDirectory, { recursive: true, force: true })
    }
    return meta
  } catch (error) { throw corruption(path, error) } finally {
    if (!closed) await Promise.allSettled([eventsFile?.close(), offsetsFile.close(), hashesFile.close()])
    await rm(temp, { recursive: true, force: true })
  }
}

/** One build at a time per process, so cold page opens cannot multiply scan memory. */
const buildQueue = new SharedHistoryBuildQueue<HistoryIndexMetadata>()
export async function buildHistoryIndexInWorker(path: string, compression: JsonlCompression, expectedId: string, signal?: AbortSignal): Promise<HistoryIndexMetadata> {
  signal?.throwIfAborted()
  const revision = historySourceRevision(await stat(path, { bigint: true }))
  signal?.throwIfAborted()
  const key = JSON.stringify([path, compression, expectedId, revision])
  const result = await buildQueue.run(key, async signal => {
    signal.throwIfAborted()
    const cached = await readIndexMetadata(path, historySourceRevision(await stat(path, { bigint: true })), signal)
    if (cached !== undefined) return cached
    // Node 24 type stripping supports source workers; bundled installations use the adjacent CJS entry.
    const entry = new URL(import.meta.url.endsWith('.ts') ? './history-worker.ts' : './history-worker.cjs', import.meta.url)
    return new Promise<HistoryIndexMetadata>((resolve, reject) => {
      const worker = new Worker(entry, { workerData: { path, compression, expectedId,
        knownEventTypes: [...KNOWN_SESSION_EVENT_TYPES] }, execArgv: [] })
      let settled = false
      let temporaryDirectory: string | undefined
      const finish = (error?: unknown, result?: HistoryIndexMetadata): void => {
        if (settled) return
        settled = true; signal?.removeEventListener('abort', abort)
        void (async () => {
          try {
            await worker.terminate()
            if (temporaryDirectory) await rm(temporaryDirectory, { recursive: true, force: true })
            error ? reject(error) : resolve(result!)
          } catch (cleanup) { reject(error ? new AggregateError([error, cleanup], 'history worker cleanup failed') : cleanup) }
        })()
      }
      const abort = (): void => finish(signal?.reason ?? new Error('history index build aborted'))
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) { abort(); return }
      worker.on('message', (message: { temporaryDirectory?: string; ok?: boolean; result?: HistoryIndexMetadata; message?: string; unsupported?: boolean; corrupt?: boolean }) => {
        if (message.temporaryDirectory) { temporaryDirectory = message.temporaryDirectory; return }
        if (message.ok) finish(undefined, message.result)
        else finish(message.unsupported ? new SessionFormatUnsupportedError(message.message ?? 'unsupported history format', { kind: 'jsonl', path })
          : message.corrupt ? new SessionPersistenceCorruptionError(message.message ?? 'history index construction failed', {})
            : new Error(message.message ?? 'history index construction failed'))
      })
      worker.once('error', finish)
      worker.once('exit', code => { if (!settled) finish(new Error(`history index worker exited before returning (${code})`)) })
    })
  }, signal)
  // Each observer owns detached metadata, including the mutable header and recovery rows.
  return structuredClone(result)
}

/** Persist the one unavoidable official historical migration result without another full clone.
 * Callers release upstream's cold-log memo after this method settles. No source generation is written.
 */
export async function writeMigratedHistoryIndex(path: string, compression: JsonlCompression, header: SessionHeader, events: readonly SessionEvent[], inheritedEventCount: ReturnType<typeof SessionLogOffset>, cacheKey: string, compatibilityRevision: string, expectedSourceRevision: string, signal?: AbortSignal): Promise<HistoryIndexMetadata> {
  signal?.throwIfAborted()
  const key = JSON.stringify([path, compression, header.id, cacheKey])
  const result = await buildQueue.run(key, async signal => {
  signal.throwIfAborted()
  const cached = await readIndexMetadata(path, cacheKey, signal)
  if (cached !== undefined) return cached
  const before = await stat(path, { bigint: true })
  const sourceRevision = historySourceRevision(before)
  if (sourceRevision !== expectedSourceRevision) throw new Error('historical generation changed during migration')
  const previous = await latestIndex(path, undefined, true)
  const directory = cacheDirectory(path, cacheKey)
  await mkdir(cacheRoot(path), { recursive: true, mode: 0o700 })
  const temp = `${directory}.${randomBytes(6).toString('hex')}.tmp`
  await mkdir(temp, { mode: 0o700 })
  const data = await open(join(temp, 'events.jsonl'), 'wx', 0o600)
  const offsets = await open(join(temp, 'offsets.bin'), 'wx', 0o600)
  const hashes = await open(join(temp, 'hashes.bin'), 'wx', 0o600)
  const conversation: HistoryMetadata['conversation'] = { hasMessages: false }
  let dataBytes = 0, count = 0, closed = false
  let maxEventTime: number | undefined = 0
  try {
    for (const event of events) {
      signal?.throwIfAborted()
      if (event.seq !== count) throw new Error('migrated history is not contiguous')
      const row = Buffer.from(JSON.stringify(event) + '\n')
      const offset = Buffer.alloc(8); offset.writeBigUInt64LE(BigInt(dataBytes))
      await offsets.writeFile(offset); await hashes.writeFile(createHash('sha256').update(row).digest()); await data.writeFile(row)
      count++; dataBytes += row.length
      foldConversation(conversation, event)
      maxEventTime = foldEventTime(maxEventTime, event)
    }
    const sentinel = Buffer.alloc(8); sentinel.writeBigUInt64LE(BigInt(dataBytes)); await offsets.writeFile(sentinel)
    await Promise.all([data.sync(), offsets.sync(), hashes.sync()])
    await Promise.all([data.close(), offsets.close(), hashes.close()]); closed = true
    if (historySourceRevision(await stat(path, { bigint: true })) !== sourceRevision) throw new Error('historical generation changed during indexing')
    const meta: HistoryIndexMetadata = { schema: SCHEMA, sourcePath: path, sourceRevision, cacheKey, compatibilityRevision, directSource: false, header, inheritedEventCount, eventCount: count, maxEventTime, recoveryEvents: interruptedTurnClosers(events), conversation, revision: SessionPersistenceRevision(''), sourceDevice: String(before.dev), sourceInode: String(before.ino), sourceBytes: Number(before.size), sourceAnchor: await anchor(path, Number(before.size), signal), dataBytes, compression, indexDirectory: directory, build: { sourceBytesRead: Math.min(Number(before.size), ANCHOR_BYTES), eventsDecoded: count, maxBufferedEvents: events.length } }
    meta.revision = snapshotToken(meta)
    try { await rename(temp, directory) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' && (error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error
      const existing = await readIndexMetadata(path, cacheKey, signal)
      if (!existing) throw error
      return existing
    }
    const pointer = join(cacheRoot(path), `latest.${randomBytes(6).toString('hex')}.tmp`)
    await writeFile(pointer, JSON.stringify(meta), { mode: 0o600 }); await rename(pointer, join(cacheRoot(path), 'latest.json'))
    if (previous !== undefined && previous.indexDirectory !== directory) await rm(previous.indexDirectory, { recursive: true, force: true })
    return meta
  } finally {
    if (!closed) await Promise.allSettled([data.close(), offsets.close(), hashes.close()])
    await rm(temp, { recursive: true, force: true })
  }
  }, signal)
  return structuredClone(result)
}
