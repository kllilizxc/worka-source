/** Bounded history reads; observation never constructs a prepared Session or Agent. */
import type { Context } from '@deepseek-ai/cordis'
import { SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SessionHeader, SessionId, SessionSeqCursor } from '@deepseek-ai/dsh-session'
import { SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence'
import type { ProjectionCheckpoint, ProjectionSnapshot } from '@deepseek-ai/dsh-session-projection'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'

export const HISTORY_READ_CHUNK = 256
const SUFFIX_ROWS = 1024
const SUFFIX_BYTES = 512 * 1024

interface HistoryMetadata {
  header: SessionHeader
  inheritedEventCount: SessionLogOffset
  eventCount: number
  maxEventTime?: number
  revision: string
  recoveryEvents?: readonly SessionEvent[]
  physicalEventCount?: number
}
interface PagedPersistence {
  historyMetadata(id: SessionId, options: { signal: AbortSignal }): Promise<HistoryMetadata>
  readHistorySuffix(id: SessionId, options: { offset: number; length: number; maxSuffixBytes: number; revision: string; signal: AbortSignal }): Promise<{ events: readonly SessionEvent[] }>
  readHistoryRange(id: SessionId, options: { offset: number; length: number; revision: string; signal: AbortSignal }): Promise<{ events: readonly SessionEvent[] }>
}
interface WireRegistry {
  filterWireCheckpoint(rows: ProjectionCheckpoint): ProjectionCheckpoint
  restoreWireFloor(rows: ProjectionCheckpoint): SessionLogOffset | undefined
  restoreWire(rows: ProjectionCheckpoint, events: readonly SessionEvent[], baseSeq: SessionLogOffset,
    header: SessionHeader, inheritedEventCount: SessionLogOffset, throughSeq: SessionSeqCursor): {
      snapshot: ProjectionSnapshot; checkpoint: ProjectionCheckpoint
    }
}
interface CheckpointReader {
  readWireCheckpoint(header: SessionHeader, inheritedEventCount: SessionLogOffset): ProjectionCheckpoint | undefined
  writeWireCheckpoint(header: SessionHeader, inheritedEventCount: SessionLogOffset, rows: ProjectionCheckpoint): Promise<void>
}

export interface HistorySource extends Disposable {
  readonly header: SessionHeader
  readonly inheritedEventCount: SessionLogOffset
  readonly cursor: SessionSeqCursor
  /** Cold views may append synthetic recovery markers after this physical event count. */
  readonly physicalEventCount?: number
  /** Reliable upper bound of this disk cut's physical event times; live cuts stay unbounded. */
  readonly maxEventTime?: number
  readonly projections?: ProjectionSnapshot
  read(offset: number, length: number): Promise<readonly SessionEvent[]>
  /** Physical rows only, ascending inside one bounded suffix of [first,end). */
  readRecordedBackward(first: number, end: number): Promise<readonly SessionEvent[]>
}

/** Frozen live events are already resident. Conservatively bound their encoded size without making a JSON copy.
 * Strings require at most six bytes per code unit after JSON escaping. Deep values go alone.
 */
function liveJsonBound(value: unknown, budget: number, depth = 0): number {
  if (typeof value === 'string') return 2 + 6 * value.length
  if (value === null || typeof value !== 'object') return typeof value === 'number' ? 32 : 5
  if (depth > 64) return Infinity
  let bytes = 2
  if (Array.isArray(value)) {
    for (const item of value) {
      bytes += 1 + liveJsonBound(item, budget - bytes, depth + 1)
      if (bytes > budget) break
    }
  } else {
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue
      bytes += 4 + 6 * key.length + liveJsonBound((value as Record<string, unknown>)[key], budget - bytes, depth + 1)
      if (bytes > budget) break
    }
  }
  return bytes
}

function suffixStart(first: number, end: number, count: number): number {
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(end) || first < 0 || first >= end || end > count) {
    throw new RangeError('invalid recorded history suffix')
  }
  return Math.max(first, end - SUFFIX_ROWS)
}

/** Capture a live or disk-indexed immutable read cut without restoring execution state. */
export async function openHistorySource(ctx: Context, id: SessionId, signal: AbortSignal, withProjections: boolean, from?: number | null): Promise<HistorySource> {
  signal.throwIfAborted()
  let live: Session | undefined = ctx.sessions.get(id)
  if (live !== undefined) {
    const header = live.header
    const inheritedEventCount = live.inheritedEventCount
    const cursor = cursorFor(live.seq)
    const projections = withProjections ? ctx.get('sessionProjections')?.snapshot(live) : undefined
    return {
      header, inheritedEventCount, cursor, projections,
      async read(offset, length) {
        signal.throwIfAborted()
        if (live === undefined) throw new Error('history source has been released')
        const events = live.snapshotEvents(SessionLogOffset(offset), SessionLogOffset(Math.min(offset + length, cursor + 1)))
        return events
      },
      async readRecordedBackward(first, end) {
        signal.throwIfAborted()
        if (live === undefined) throw new Error('history source has been released')
        const start = suffixStart(first, end, cursor + 1)
        const events = live.snapshotEvents(SessionLogOffset(start), SessionLogOffset(end))
        let index = events.length, remaining = SUFFIX_BYTES
        while (index) {
          const bytes = 1 + liveJsonBound(events[index - 1], remaining)
          if (index < events.length && bytes > remaining) break
          index--
          remaining -= bytes
          if (remaining <= 0) break
        }
        return events.slice(index)
      },
      [Symbol.dispose]() { live = undefined },
    }
  }
  const persistence = ctx.get('sessionPersistence') as unknown as PagedPersistence | undefined
  if (typeof persistence?.historyMetadata !== 'function' || typeof persistence.readHistoryRange !== 'function') {
    throw new RemoteError('gateway/internal', 'bounded history persistence is not installed', { reason: 'history-persistence-missing' })
  }
  const stored = await persistence.historyMetadata(id, { signal })
  signal.throwIfAborted()
  // A concurrent explicit activation owns live state, including unflushed
  // events. Never synthesize crash recovery for an already attached Session.
  if (ctx.sessions.get(id) !== undefined) return openHistorySource(ctx, id, signal, withProjections, from)
  const recovery = stored.recoveryEvents ?? []
  const metadata = { ...stored, eventCount: stored.eventCount + recovery.length, physicalEventCount: stored.eventCount }
  const cursor = cursorFor(metadata.eventCount)
  let released = false
  const read = async (offset: number, length: number): Promise<readonly SessionEvent[]> => {
    signal.throwIfAborted()
    if (released) throw new Error('history source has been released')
    const end = Math.min(offset + length, metadata.eventCount)
    if (offset >= end) return []
    const physicalEnd = Math.min(end, stored.eventCount)
    const physical = offset < physicalEnd
      ? (await persistence.readHistoryRange(id, { offset, length: physicalEnd - offset, revision: metadata.revision, signal })).events
      : []
    const events = end > stored.eventCount
      ? [...physical, ...recovery.slice(Math.max(0, offset - stored.eventCount), end - stored.eventCount)]
      : physical
    signal.throwIfAborted()
    if (events.length !== end - offset || events.some((event, index) => event.seq !== offset + index)) {
      throw new RemoteError('gateway/internal', 'bounded history read returned a non-contiguous prefix', { reason: 'history-invalid' })
    }
    return events
  }
  const readRecordedBackward = async (first: number, end: number) => {
    signal.throwIfAborted()
    if (released) throw new Error('history source has been released')
    const offset = suffixStart(first, end, stored.eventCount)
    if (typeof persistence.readHistorySuffix !== 'function') {
      throw new RemoteError('gateway/internal', 'byte-bounded history suffix reads are not installed', { reason: 'history-persistence-missing' })
    }
    const { events } = await persistence.readHistorySuffix(id, {
      offset, length: end - offset, maxSuffixBytes: SUFFIX_BYTES, revision: metadata.revision, signal,
    })
    signal.throwIfAborted()
    const start = end - events.length
    if (!events.length || start < offset || events.some((event, i) => event.seq !== start + i)) {
      throw new RemoteError('gateway/internal', 'invalid recorded history suffix', { reason: 'history-invalid' })
    }
    return events
  }
  const maxEventTime = typeof stored.maxEventTime === 'number' && Number.isSafeInteger(stored.maxEventTime) && stored.maxEventTime >= 0
    ? stored.maxEventTime : undefined
  const beforeWindow = typeof from === 'number' && Number.isSafeInteger(from) && maxEventTime !== undefined && maxEventTime < from
  if (beforeWindow) {
    // Preserve snapshot/source validation even when no body page is needed.
    await persistence.readHistoryRange(id, { offset: 0, length: 0, revision: stored.revision, signal })
    signal.throwIfAborted()
  }
  const projections = withProjections && !beforeWindow ? await restoreWireSnapshot(ctx, metadata, read, signal) : undefined
  return { header: metadata.header, inheritedEventCount: metadata.inheritedEventCount, physicalEventCount: stored.eventCount, maxEventTime, cursor, projections, read, readRecordedBackward,
    [Symbol.dispose]() { released = true },
  }
}

/** Missing/stale checkpoints stream through bounded blocks, never a complete event array. */
async function restoreWireSnapshot(ctx: Context, metadata: HistoryMetadata,
  read: (offset: number, length: number) => Promise<readonly SessionEvent[]>, signal: AbortSignal): Promise<ProjectionSnapshot | undefined> {
  const registry = ctx.get('sessionProjections') as unknown as WireRegistry | undefined
  if (registry === undefined) return undefined
  if (typeof registry.restoreWire !== 'function') throw new RemoteError('gateway/internal', 'bounded history projection registry is not installed', { reason: 'history-projections-missing' })
  const cache = ctx.get('sessionProjectionCache') as unknown as CheckpointReader | undefined
  let rows = registry.filterWireCheckpoint(cache?.readWireCheckpoint(metadata.header, metadata.inheritedEventCount) ?? {})
  const cursor = cursorFor(metadata.eventCount)
  let start = registry.restoreWireFloor(rows)
  if (start === undefined) return { asOfSeq: cursor, values: {} }
  // Cache rows are never authoritative. A damaged/version-changed/out-of-range
  // checkpoint can only cost a full bounded replay, never poison history.
  if (Object.values(rows).some(row => row.seq > cursorFor(metadata.physicalEventCount ?? metadata.eventCount))) { rows = {}; start = SessionLogOffset(0) }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      let snapshot: ProjectionSnapshot = { asOfSeq: -1, values: {} }
      for (let offset = Number(start); offset < metadata.eventCount || offset === 0 && metadata.eventCount === 0;) {
        signal.throwIfAborted()
        const events = await read(offset, HISTORY_READ_CHUNK)
        const result = registry.restoreWire(rows, events, SessionLogOffset(offset), metadata.header, metadata.inheritedEventCount, cursor)
        rows = result.checkpoint
        snapshot = result.snapshot
        if (events.length === 0) break
        offset += events.length
      }
      // The cache remains a shortcut: a failed persistence write cannot make a
      // valid page unavailable, and never writes browser rows over host state.
      if (cache && (metadata.recoveryEvents?.length ?? 0) === 0) {
        // This derived cache owns and drains its write queue on shutdown. Its
        // fsync (or an earlier queued write) must never gate a valid first page.
        try { void cache.writeWireCheckpoint(metadata.header, metadata.inheritedEventCount, rows).catch(() => {}) }
        catch { /* A failed cache write must not block the page. */ }
      }
      return snapshot
    } catch (error) {
      signal.throwIfAborted()
      if (attempt > 0) throw error
      rows = {}; start = SessionLogOffset(0)
    }
  }
  throw new Error('unreachable history projection replay')
}

export function isHistoryNotFound(error: unknown): boolean { return error instanceof SessionPersistenceNotFoundError }
function cursorFor(eventCount: number): SessionSeqCursor { return eventCount === 0 ? -1 : SessionSeq(eventCount - 1) }
