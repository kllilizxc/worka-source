/** Cold Session history pagination and live-event source. */

import type { Context } from '@deepseek-ai/cordis'
import { Deque } from '@deepseek-ai/dsh-deque'
import type { Agent, AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import {
  isAppendSurfaceEvent,
  SessionLogOffset,
  SessionSeq,
} from '@deepseek-ai/dsh-session'
import type {
  SessionEvent,
  SessionHeader,
  SessionId,
  SessionLogOffset as SessionLogOffsetType,
  SessionSeqCursor,
} from '@deepseek-ai/dsh-session'
import { SessionQueryError, type SessionObservation } from '@deepseek-ai/dsh-session-query'
import { isAnySessionQueryError, isSessionQueryError } from './session-query-error.ts'
import type {} from '@deepseek-ai/dsh-subagent'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type {
  SessionAddress,
  SessionAssistantStreamFrame,
  SessionEventEntry,
  SessionFollowRequest,
  SessionFollowFrame,
  SessionHistoryRecord,
  SessionPage,
  SessionPageRequest,
  SessionProjectionBaseline,
  SessionProjectionValues,
  SessionWireHeader,
  SessionWireEvent,
} from './types.ts'
import { SessionAssistantStreamAccumulator, type LiveImageReference } from './assistant-stream.ts'
import { HISTORY_READ_CHUNK, isHistoryNotFound, openHistorySource, type HistorySource } from './history-source.ts'

const DEFAULT_MAX_MESSAGES = 50
const MESSAGE_TYPES = new Set(['user/message', 'assistant/message'])

/** Implements cold-safe history operations delegated by the Session Controller. */
export class SessionHistoryController {
  private readonly closeFollowers = new Set<() => void>()
  private readonly lifetime = new AbortController()
  private readonly assistantStreams = new Map<SessionId, { readonly agent: Agent; readonly stream: SessionAssistantStreamAccumulator }>()

  /**
   * @param ctx - Host context carrying Session query and projection services.
   * @param promote - starts ordinary Session activation after snapshot delivery.
   * @param activateOnRead - whether cold history observation admits that activation.
   */
  constructor(
    private readonly ctx: Context,
    private readonly promote: (observation: SessionObservation) => void,
    private readonly activateOnRead = true,
  ) {
    ctx.on('agent/assistant-stream', ({ agent, frame }) => {
      if (ctx.agents.get(agent.id) !== agent || ctx.sessions.get(agent.id) !== agent.session) return
      let entry = this.assistantStreams.get(agent.session.id)
      if (entry?.agent !== agent) {
        entry = { agent, stream: new SessionAssistantStreamAccumulator() }
        this.assistantStreams.set(agent.session.id, entry)
      }
      entry.stream.accept(frame, cursorBeforeNext(agent.session.seq))
    }, { global: true })
    ctx.on('agent/disposed', ({ agent }) => {
      if (this.assistantStreams.get(agent.session.id)?.agent === agent) this.assistantStreams.delete(agent.session.id)
    }, { global: true })
    ctx.on('session/disposed', (session) => {
      if (this.assistantStreams.get(session.id)?.agent.session === session) this.assistantStreams.delete(session.id)
    }, { global: true })
    ctx.effect(() => () => {
      for (const close of this.closeFollowers) close()
      this.closeFollowers.clear()
      this.assistantStreams.clear()
      this.lifetime.abort(new Error('session history controller closed'))
    }, 'session-controller.history')
  }

  /** Session-local image authority shared with attachment reads before durable settlement. */
  referencedLiveImage(sessionId: SessionId, attachmentId: string): LiveImageReference | undefined {
    const entry = this.assistantStreams.get(sessionId)
    if (this.lifetime.signal.aborted || entry === undefined
      || this.ctx.agents.get(sessionId) !== entry.agent
      || this.ctx.sessions.get(sessionId) !== entry.agent.session) return undefined
    const image = entry.stream.referencedImage(attachmentId)
    if (image === undefined) return undefined
    return {
      attachment: image.attachment,
      isCurrent: () => !this.lifetime.signal.aborted
        && this.assistantStreams.get(sessionId) === entry
        && this.ctx.agents.get(sessionId) === entry.agent
        && this.ctx.sessions.get(sessionId) === entry.agent.session
        && image.isCurrent(),
    }
  }

  /**
   * Read one message-aligned history page without activating an Agent.
   * @param request - durable address and backwards-page cursor.
   * @param signal - caller cancellation for persistence reads.
   * @returns a contiguous event page.
   */
  async page(request: SessionPageRequest, signal: AbortSignal): Promise<SessionPage> {
    signal = AbortSignal.any([signal, this.lifetime.signal])
    validatePageRequest(request)
    const throughSeq: SessionSeqCursor = request.throughSeq === -1
      ? -1
      : SessionSeq(request.throughSeq)
    const beforeSeq = request.beforeSeq === undefined
      ? undefined
      : SessionLogOffset(request.beforeSeq)
    if (!this.activateOnRead) {
      using source = await this.boundedSourceFor(request.address, signal, false)
      if (throughSeq > source.cursor) {
        throw new RemoteError('gateway/bad-request', `session page through seq ${String(throughSeq)} is past cursor ${String(source.cursor)}`, {})
      }
      const page = await paginateBounded(source, beforeSeq, request.maxMessages ?? DEFAULT_MAX_MESSAGES, throughSeq, request.turnWindow)
      return { records: pageRecords(page.events), hasMore: page.hasMore }
    }
    using source = await this.sourceFor(request.address, signal, false)
    signal.throwIfAborted()
    const sourceLog = source.events
    const sourceCursor: SessionSeqCursor = sourceLog.at(-1)?.seq ?? -1
    if (throughSeq > sourceCursor) {
      throw new RemoteError(
        'gateway/bad-request',
        `session page through seq ${String(throughSeq)} is past cursor ${String(sourceCursor)}`,
        {},
      )
    }
    /* v8 ignore next -- Session and persistence validation guarantee a dense zero-based event prefix. */
    if (throughSeq >= 0 && sourceLog[throughSeq]?.seq !== throughSeq) {
      throw new RemoteError('gateway/internal', `session log does not contain through seq ${String(throughSeq)}`, {})
    }
    const page = paginate(
      sourceLog,
      beforeSeq,
      request.maxMessages ?? DEFAULT_MAX_MESSAGES,
      throughSeq,
      request.turnWindow,
    )
    const records = pageRecords(page.events)
    return {
      records,
      hasMore: page.hasMore,
    }
  }

  /**
   * Follow events appended after an initial cursor on one durable address.
   * @param request - durable address and last committed sequence already held by the caller.
   * @param signal - stream cancellation owned by the Remote carrier.
   * @returns a complete opening snapshot followed by gap-free durable events and opted-in assistant frames.
   */
  async *follow(request: SessionFollowRequest, signal: AbortSignal): AsyncIterable<SessionFollowFrame> {
    signal = AbortSignal.any([signal, this.lifetime.signal])
    validateHistoryWindow(request)
    const { address } = request
    const target = addressId(address)
    const buffered = new Deque<
      | { readonly type: 'event'; readonly event: SessionEvent }
      | {
        readonly type: 'assistant-stream'
        readonly frame: SessionAssistantStreamFrame
        readonly ordinal: number
      }
    >()
    let snapshotCursor: SessionSeqCursor | undefined
    let assistantStreamOrdinal = 0
    let wake: (() => void) | undefined
    const notify = (): void => {
      const resume = wake
      wake = undefined
      resume?.()
    }
    const follower = { closed: false }
    const close = (): void => {
      follower.closed = true
      notify()
    }
    this.closeFollowers.add(close)
    const disposeEvent = this.ctx.on('session/event', (session, event) => {
      if (session.id !== target) return
      buffered.pushBack({ type: 'event', event })
      notify()
    }, { global: true })
    const disposeCreated = this.ctx.on('session/created', (session) => {
      if (session.id !== target) return
      // Constructor seed events have no session/event notification. Normally
      // only the end-seed suffix is new; if persistence advanced after the
      // opening observation, replay everything beyond that snapshot cursor.
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      const suffix = session.snapshotEvents(snapshotCursor === undefined
        ? session.firstLiveSeq
        : SessionLogOffset(snapshotCursor + 1))
      for (let index = suffix.length - 1; index >= 0; index -= 1) {
        buffered.pushFront({ type: 'event', event: suffix[index] as SessionEvent })
      }
      notify()
    }, { global: true })
    const disposeAssistantStream = request.assistantStream !== true
      ? undefined
      : this.ctx.on('agent/assistant-stream', ({ agent, frame }) => {
        if (agent.session.id !== target) return
        buffered.pushBack({
          type: 'assistant-stream',
          frame: wireAssistantStreamFrame(frame, cursorBeforeNext(agent.session.seq)),
          ordinal: ++assistantStreamOrdinal,
        })
        notify()
      }, { global: true })
    const onAbort = (): void => { notify() }
    signal.addEventListener('abort', onAbort, { once: true })
    let source: SessionObservation | undefined
    let boundedSource: HistorySource | undefined
    try {
      if (this.activateOnRead) source = await this.sourceFor(address, signal, true)
      else boundedSource = await this.boundedSourceFor(address, signal, true)
      signal.throwIfAborted()
      const current = boundedSource ?? source!
      const cursor = current.cursor
      snapshotCursor = cursor
      const page = boundedSource === undefined
        ? paginate(source!.events, undefined, request.maxMessages ?? DEFAULT_MAX_MESSAGES, cursor, request.turnWindow)
        : await paginateBounded(boundedSource, undefined, request.maxMessages ?? DEFAULT_MAX_MESSAGES, cursor, request.turnWindow)
      const assistantStream = request.assistantStream === true
        ? this.assistantStreams.get(target)?.stream.snapshot() ?? { revision: 0 }
        : undefined
      // The accumulator snapshot and this watermark are synchronous. Frames
      // through the cut are represented or superseded by that baseline,
      // including larger revisions from a retired Agent; later revision
      // resets reach Client continuity validation.
      const assistantStreamOrdinalCut = assistantStreamOrdinal
      const snapshot: SessionFollowFrame = {
        type: 'snapshot',
        header: wireHeader(current.header),
        cursor,
        records: pageRecords(page.events),
        hasMore: page.hasMore,
        projections: current.projections === undefined
          ? { asOfSeq: cursor, values: {} }
          : projectionBlock(current.projections),
        ...assistantStream === undefined ? {} : { assistantStream },
      }
      // A viewer needs the immutable page and cursor, not a lease over all
      // history. Release before yielding so even a paused consumer cannot pin
      // the prepared cache. Keep activation's original promotion lease order.
      if (!this.activateOnRead) {
        boundedSource?.[Symbol.dispose]()
        boundedSource = undefined
        source?.[Symbol.dispose]()
        source = undefined
      }
      yield snapshot
      if (this.activateOnRead && address.kind === 'session' && source?.source === 'prepared') {
        const promotion = source.retain()
        try {
          this.promote(promotion)
        } catch (error: unknown) {
          promotion[Symbol.dispose]()
          throw error
        }
      }
      let nextOffset = SessionLogOffset(cursor + 1)
      while (!follower.closed && !signal.aborted) {
        const item = buffered.popFront()
        if (item === undefined) {
          await new Promise<void>((resolve) => { wake = resolve })
          continue
        }
        if (item.type === 'assistant-stream') {
          if (item.ordinal > assistantStreamOrdinalCut) {
            yield { type: 'assistant-stream', frame: item.frame }
          }
          continue
        }
        const expectedSeq = SessionSeq(nextOffset)
        if (item.event.seq < expectedSeq) continue
        if (item.event.seq !== expectedSeq) {
          throw new RemoteError('gateway/internal', `session event stream skipped seq ${String(expectedSeq)}`, {})
        }
        nextOffset = SessionLogOffset(nextOffset + 1)
        yield entryFor(item.event)
      }
    } finally {
      try {
        source?.[Symbol.dispose]()
        boundedSource?.[Symbol.dispose]()
      } finally {
        this.closeFollowers.delete(close)
        signal.removeEventListener('abort', onAbort)
        disposeCreated()
        disposeEvent()
        disposeAssistantStream?.()
      }
    }
  }

  private async boundedSourceFor(address: SessionAddress, signal: AbortSignal, withProjections: boolean): Promise<HistorySource> {
    try {
      const source = await openHistorySource(this.ctx, addressId(address), signal, withProjections || address.kind === 'subagent')
      try {
        if (source.header.cwd === undefined) rejectNotFound(address)
        validateAddress(address, source.header, source.inheritedEventCount, source.projections)
        return source
      } catch (error) { source[Symbol.dispose](); throw error }
    } catch (error) {
      if (isHistoryNotFound(error)) rejectNotFound(address)
      signal.throwIfAborted()
      if (error instanceof RemoteError || isAnySessionQueryError(error)) throw error
      const corrupt = error instanceof Error && (error.name === 'SessionPersistenceCorruptionError' || error.name === 'ZodError')
      throw new SessionQueryError(
        `session ${JSON.stringify(addressId(address))} history read failed: ${error instanceof Error ? error.message : String(error)}`,
        corrupt ? 'SESSION_QUERY_CORRUPT_SESSION' : 'SESSION_QUERY_PERSISTENCE_FAILED', { cause: error },
      )
    }
  }

  private async sourceFor(
    address: SessionAddress,
    signal: AbortSignal,
    withProjections: boolean,
  ): Promise<SessionObservation> {
    const sessionId = addressId(address)
    try {
      const observation = await this.ctx.sessionQuery.observeSession(sessionId, {
        signal,
        projectionMode: withProjections || address.kind === 'subagent' ? 'all' : 'none',
      })
      if (observation.header.cwd === undefined) {
        observation[Symbol.dispose]()
        rejectNotFound(address)
      }
      try {
        validateAddress(
          address,
          observation.header,
          observation.inheritedEventCount,
          observation.projections,
        )
      } catch (error: unknown) {
        observation[Symbol.dispose]()
        throw error
      }
      return observation
    } catch (error: unknown) {
      if (isSessionQueryError(error, 'SESSION_QUERY_SESSION_NOT_FOUND')) rejectNotFound(address)
      throw error
    }
  }

}

function cursorBeforeNext(nextSeq: SessionLogOffsetType): SessionSeqCursor {
  return nextSeq === 0 ? -1 : SessionSeq(nextSeq - 1)
}

function wireAssistantStreamFrame(
  frame: AssistantStreamFrame,
  durableCursor: SessionSeqCursor,
): SessionAssistantStreamFrame {
  if (frame.type === 'start') return { ...frame, startedAfterSeq: durableCursor }
  if (frame.type === 'end') return frame
  return {
    ...frame,
    chunk: frame.chunk as JsonValue,
  }
}

function projectionBlock(
  snapshot: NonNullable<SessionObservation['projections']>,
): SessionProjectionBaseline {
  return {
    asOfSeq: snapshot.asOfSeq,
    // Projection definitions validate whole JSON values before snapshot publication.
    values: snapshot.values as SessionProjectionValues,
  }
}

function validatePageRequest(request: SessionPageRequest): void {
  if (!Number.isSafeInteger(request.throughSeq)
    || request.throughSeq < -1
    || Object.is(request.throughSeq, -0)) {
    throw new RemoteError('gateway/bad-request', 'throughSeq must be an integer greater than or equal to -1', {})
  }
  if (request.beforeSeq !== undefined
    && (!Number.isSafeInteger(request.beforeSeq)
      || request.beforeSeq < 0
      || Object.is(request.beforeSeq, -0))) {
    throw new RemoteError('gateway/bad-request', 'beforeSeq must be a non-negative safe integer', {})
  }
  validateHistoryWindow(request)
}

function validateHistoryWindow(request: Pick<SessionPageRequest, 'maxMessages' | 'turnWindow'>): void {
  if (request.maxMessages !== undefined
    && (!Number.isSafeInteger(request.maxMessages) || request.maxMessages <= 0)) {
    throw new RemoteError('gateway/bad-request', 'maxMessages must be a positive safe integer', {})
  }
  const window = request.turnWindow
  if (window !== undefined) {
    if (!Number.isSafeInteger(window.minMessages) || window.minMessages <= 0
      || window.minMessages > (request.maxMessages ?? DEFAULT_MAX_MESSAGES)) {
      throw new RemoteError('gateway/bad-request', 'turnWindow.minMessages must be a positive safe integer no greater than maxMessages', {})
    }
    if (!Number.isSafeInteger(window.minTurns) || window.minTurns <= 0) {
      throw new RemoteError('gateway/bad-request', 'turnWindow.minTurns must be a positive safe integer', {})
    }
  }
}

function addressId(address: SessionAddress): SessionId {
  return address.kind === 'session' ? address.sessionId : address.childSessionId
}

function validateAddress(
  address: SessionAddress,
  header: SessionHeader,
  inheritedEventCount: SessionLogOffsetType,
  projections: SessionObservation['projections'],
): void {
  if (address.kind === 'session') {
    if (header.origin === 'subagent') {
      throw new RemoteError('session/agent-busy', 'subagent Sessions require their durable parent address', {
        reason: 'use subagent delivery for this child session',
      })
    }
    return
  }
  if (header.origin !== 'subagent' || header.parentSession !== address.parentSessionId) {
    throw new RemoteError('subagent/unauthorized', 'subagent does not belong to the supplied parent', {
      childSessionId: address.childSessionId,
    })
  }
  const identity = projections?.values.subagent
  if (identity === null) {
    throw new RemoteError('subagent/catalog-diagnostic', 'subagent descriptor is corrupt', {
      parentSessionId: address.parentSessionId,
      childSessionId: address.childSessionId,
      reason: 'corrupt',
    })
  }
  if (identity === undefined || identity.seq < inheritedEventCount) {
    throw new RemoteError('subagent/catalog-diagnostic', 'subagent descriptor is unavailable', {
      parentSessionId: address.parentSessionId,
      childSessionId: address.childSessionId,
      reason: 'unsupported',
    })
  }
  if (address.mode !== 'unknown' && identity.mode !== address.mode) {
    throw new RemoteError('subagent/unauthorized', 'subagent mode does not match the supplied address', {
      childSessionId: address.childSessionId,
    })
  }
}

function rejectNotFound(address: SessionAddress): never {
  if (address.kind === 'session') {
    throw new RemoteError('session/not-found', `session "${address.sessionId}" not found`, { sessionId: address.sessionId })
  }
  throw new RemoteError('subagent/not-found', 'subagent is unavailable', {
    parentSessionId: address.parentSessionId,
    childSessionId: address.childSessionId,
  })
}

function paginate(
  events: readonly SessionEvent[],
  beforeSeq: SessionLogOffsetType | undefined,
  maxMessages: number,
  throughSeq: SessionSeqCursor,
  turnWindow?: SessionPageRequest['turnWindow'],
): { readonly events: SessionEvent[]; readonly hasMore: boolean } {
  const end = SessionLogOffset(Math.min(throughSeq + 1, beforeSeq ?? throughSeq + 1))
  let count = 0
  let turns = 0
  let cut = SessionLogOffset(0)
  for (let index = end - 1; index >= 0; index--) {
    const event = events[index] as SessionEvent
    if (turnWindow !== undefined && event.type === 'turn/start') {
      turns++
      if (count >= turnWindow.minMessages && turns >= turnWindow.minTurns) {
        cut = SessionLogOffset(index)
        break
      }
    }
    if (!MESSAGE_TYPES.has(event.type) || !isAppendSurfaceEvent(event)) continue
    count++
    const sources = event.sourceEventSeqs
    let groupStart = event.seq
    if (sources !== undefined) {
      for (const source of sources) {
        if (source < groupStart) groupStart = source
      }
    }
    if (count >= maxMessages) {
      cut = SessionLogOffset(groupStart)
      break
    }
  }
  return { events: events.slice(cut, end), hasMore: cut > 0 }
}

/**
 * Walk backwards in bounded physical ranges and keep only the selected page.
 * Message/source groups and turn-window cuts are identical to the upstream
 * in-memory algorithm. A single large group remains indivisible by design.
 */
export async function paginateBounded(
  source: Pick<HistorySource, 'read'>,
  beforeSeq: SessionLogOffsetType | undefined,
  maxMessages: number,
  throughSeq: SessionSeqCursor,
  turnWindow?: SessionPageRequest['turnWindow'],
): Promise<{ events: SessionEvent[]; hasMore: boolean }> {
  const end = Math.min(throughSeq + 1, beforeSeq ?? throughSeq + 1)
  const chunks: (readonly SessionEvent[])[] = []
  let cursor = end
  let count = 0
  let turns = 0
  let cut = 0
  let found = false
  while (cursor > 0 && !found) {
    const start = Math.max(0, cursor - HISTORY_READ_CHUNK)
    const events = await source.read(start, cursor - start)
    chunks.push(events)
    for (let index = events.length - 1; index >= 0; index--) {
      const event = events[index]!
      if (turnWindow !== undefined && event.type === 'turn/start') {
        turns++
        if (count >= turnWindow.minMessages && turns >= turnWindow.minTurns) { cut = event.seq; found = true; break }
      }
      if (!MESSAGE_TYPES.has(event.type) || !isAppendSurfaceEvent(event)) continue
      count++
      if (count >= maxMessages) {
        cut = event.seq
        for (const sourceSeq of event.sourceEventSeqs ?? []) cut = Math.min(cut, sourceSeq)
        found = true
        break
      }
    }
    cursor = start
  }
  // The oldest selected message can cite a source before the block we scanned.
  // Fetch that exact prefix in bounded reads without changing the chosen cut.
  while (cursor > cut) {
    const start = Math.max(cut, cursor - HISTORY_READ_CHUNK)
    chunks.push(await source.read(start, cursor - start))
    cursor = start
  }
  const events: SessionEvent[] = []
  for (let index = chunks.length - 1; index >= 0; index--) {
    for (const event of chunks[index]!) if (event.seq >= cut && event.seq < end) events.push(event)
  }
  return { events, hasMore: cut > 0 }
}

/** Translate current logical Session metadata to the browser wire. */
function wireHeader(header: SessionHeader): SessionWireHeader {
  return { ...header }
}

function entryFor(event: SessionEvent): SessionEventEntry {
  return {
    type: 'event',
    // Session.append validates and freezes event data as JSON before publication.
    event: event as unknown as SessionWireEvent,
  }
}

/** Encode one bounded logical page without changing its pagination cut. */
function pageRecords(events: readonly SessionEvent[]): SessionHistoryRecord[] {
  return events.map(entryFor)
}
