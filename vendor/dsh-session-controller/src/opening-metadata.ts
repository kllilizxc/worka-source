/** Host-only conversation opening metadata. Does not create a Session or Agent. */
import type { Context } from '@deepseek-ai/cordis'
import { SessionLogOffset, type SessionId } from '@deepseek-ai/dsh-session'
import { ApiSessionNotFound } from './agent.ts'
import { isHistoryNotFound } from './history-source.ts'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'

export async function readOpeningMetadata(ctx: Context, id: SessionId, signal: AbortSignal): Promise<{ cwd: string; hasMessages: boolean; parentSessionId?: string; title?: string }> {
  signal.throwIfAborted()
  const live = ctx.sessions.get(id)
  let header = live?.header
  let summary: { hasMessages: boolean; title?: string } = { hasMessages: false }
  if (live) {
    // A bounded live slice avoids copying its complete event array. Walk newest
    // first, stopping once both facts are known; title-less logs may need all cuts.
    const cut = Number(live.seq)
    for (let end = cut; end > 0;) {
      signal.throwIfAborted()
      const start = Math.max(0, end - 256)
      const events = live.snapshotEvents(SessionLogOffset(start), SessionLogOffset(end))
      for (let index = events.length - 1; index >= 0; index--) {
        const event = events[index]!
        if (event.type === 'assistant/message' || event.type === 'user/message' && event.data.source.kind === 'user') summary.hasMessages = true
        if (summary.title === undefined && event.type === 'session/title') summary.title = event.data.title
      }
      if (summary.hasMessages && summary.title !== undefined) break
      end = start
      await new Promise<void>(resolve => setImmediate(resolve))
    }
  } else {
    const persistence = ctx.get('sessionPersistence') as unknown as { historyMetadata?: (id: SessionId, options: { signal: AbortSignal }) => Promise<{ header: NonNullable<typeof header>; eventCount: number; conversation: typeof summary }> } | undefined
    if (typeof persistence?.historyMetadata !== 'function') throw new RemoteError('gateway/internal', 'bounded history persistence is not installed', { reason: 'history-persistence-missing' })
    try {
      const stored = await persistence.historyMetadata(id, { signal })
      signal.throwIfAborted()
      if (ctx.sessions.get(id)) return readOpeningMetadata(ctx, id, signal)
      header = stored.header; summary = stored.conversation
      if (!summary || typeof summary.hasMessages !== 'boolean') throw new RemoteError('gateway/internal', 'bounded opening metadata is not installed', { reason: 'history-persistence-missing' })
    } catch (error) {
      if (isHistoryNotFound(error)) throw new ApiSessionNotFound(`session "${id}" not found`)
      throw error
    }
  }
  signal.throwIfAborted()
  if (header?.cwd === undefined) throw new ApiSessionNotFound(`session "${id}" not found`)
  return { cwd: header.cwd, ...summary, ...(header.parentSession === undefined ? {} : { parentSessionId: String(header.parentSession) }) }
}
