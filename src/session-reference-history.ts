import type { Context } from '@deepseek-ai/cordis';
import type { SessionId } from '@deepseek-ai/dsh-session';
import { openHistorySource } from '../vendor/dsh-session-controller/src/history-source';

/** Capture a history cut, then durably flush that exact live session before exposing it. */
export async function openDurableSessionHistory(ctx: Context, sessionId: string, signal: AbortSignal) {
  const id = sessionId as SessionId;
  const live = ctx.sessions.get(id);
  const source = await openHistorySource(ctx, id, signal, false);
  try {
    if (source.physicalEventCount === undefined) {
      // openHistorySource snapshots the live cursor before its first await. If
      // ownership changed during capture, do not claim any durable boundary.
      if (!live || ctx.sessions.get(id) !== live) throw new Error('Native session changed during history capture');
      if (!await ctx.sessions.flush(live)) throw new Error('Native session events are not durably saved');
      // A flush listener can exist without a writer. Confirm that the physical
      // history actually covers the captured cut before publishing index rows.
      const persistence = ctx.get('sessionPersistence') as unknown as {
        historyMetadata?: (id: SessionId, options: { signal: AbortSignal }) => Promise<{ eventCount: number }>
      } | undefined;
      if (!persistence?.historyMetadata) throw new Error('Native session history metadata is unavailable');
      const metadata = await persistence.historyMetadata(id, { signal });
      if (metadata.eventCount <= Number(source.cursor)) throw new Error('Native session events are not durably saved');
    }
    signal.throwIfAborted();
    return source;
  } catch (error) { source[Symbol.dispose](); throw error; }
}
