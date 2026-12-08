import { HISTORY_READ_CHUNK, type HistorySource } from '../vendor/dsh-session-controller/src/history-source';
import { historicalMessage, messageSequence } from './memory-transcript';
import type { TranscriptMessage } from './harness';
import type { HomeTextContext } from './memory-transcript';

export interface TranscriptPageOptions {
  /** An original event boundary, not a rank in the visible message list. */
  cursor?: number;
  direction?: 'forward' | 'backward';
  fromMessageId?: string;
  toMessageId?: string;
  limit?: number;
}
type Source = Pick<HistorySource, 'cursor' | 'read'>;

/** Select the original event interval before projecting any message bodies. */
export async function transcriptPage(sessionId: string, source: Source, options: TranscriptPageOptions = {}, context?: HomeTextContext) {
  const boundary = async (id: string) => {
    const seq = messageSequence(sessionId, id);
    if (seq > source.cursor || !historicalMessage(sessionId, (await source.read(seq, 1))[0]!, context)) throw new Error('原始消息不在当前会话历史中');
    return seq;
  };
  const first = options.fromMessageId === undefined ? 0 : await boundary(options.fromMessageId);
  const end = options.toMessageId === undefined ? Number(source.cursor) + 1 : await boundary(options.toMessageId) + 1;
  const backward = options.direction === 'backward';
  const cursor = options.cursor ?? (backward ? end : first), limit = options.limit ?? 20;
  if (end < first || options.fromMessageId !== undefined && end === first || !Number.isSafeInteger(cursor) || cursor < first || cursor > end || !Number.isSafeInteger(limit) || limit < 1)
    throw new Error('原始消息范围无效');
  const messages: TranscriptMessage[] = [];
  let next = cursor;
  while ((backward ? next > first : next < end) && messages.length < limit) {
    const start = backward ? Math.max(first, next - HISTORY_READ_CHUNK) : next;
    const stop = backward ? next : Math.min(end, next + HISTORY_READ_CHUNK);
    const events = await source.read(start, stop - start);
    for (let i = backward ? events.length - 1 : 0; backward ? i >= 0 : i < events.length; backward ? i-- : i++) {
      const event = events[i]!;
      next = backward ? Number(event.seq) : Number(event.seq) + 1;
      const message = historicalMessage(sessionId, event, context);
      if (message) messages.push(message);
      if (messages.length >= limit) break;
    }
  }
  if (backward) messages.reverse();
  const hasMore = backward ? next > first : next < end;
  return { messages, messagePage: { cursor, nextCursor: hasMore ? next : null, hasMore } };
}

/** Latest original messages, including tools hidden by model-surface compaction. */
export async function recentTranscript(sessionId: string, source: Source, limit: number, context?: HomeTextContext): Promise<TranscriptMessage[]> {
  return (await transcriptPage(sessionId, source, { direction: 'backward', limit }, context)).messages;
}
