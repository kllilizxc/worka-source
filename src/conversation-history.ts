import { HISTORY_READ_CHUNK, type HistorySource } from '../vendor/dsh-session-controller/src/history-source';
import { attentionMessageText } from './home-attention-message';
import { assistantTextParts } from './home-notebook-final';
import { assistantEventText, privateHomeNotebookContext } from './home-notebook-user-projection';
import { messageSequence, transcriptText, type HomeTextContext } from './memory-transcript';
import { workaMarker } from './message-source';
import { isHomeFinalAnswer } from './native-client/home-presentation';
import type { TranscriptPageOptions } from './history-transcript';
import type { ConversationMessage, SessionConversation } from './protocol';

export const CONVERSATION_PAGE_BYTES = 16 * 1024;
export const CONVERSATION_PAGE_MESSAGES = 20;
export const CONVERSATION_SCAN_BLOCKS = 4;
type Event = Awaited<ReturnType<HistorySource['read']>>[number];
type Source = Pick<HistorySource, 'cursor' | 'read'>;
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Only public conversation material is projected; tool and reasoning bodies are never visited. */
export function conversationMessage(sessionId: string, event: Event, context: HomeTextContext): ConversationMessage | undefined {
  const data = event.data as unknown as Record<string, unknown>;
  const base = { id: `message:${sessionId}:${event.seq}`, createdAt: new Date(event.time ?? 0).toISOString() };
  if (event.type === 'user/message') {
    const source = data.source;
    if (!object(source) || privateHomeNotebookContext(source) || !Array.isArray(data.content)) return;
    const notice = attentionMessageText(source, data.content);
    if (notice !== undefined) return notice.trim() ? { ...base, role: 'assistant', content: notice, source: { kind: 'home-notice' } } : undefined;
    if (source.kind === 'user' || source.kind === 'user-question-reply') {
      const content = transcriptText(data.content);
      return content.trim() ? { ...base, role: 'user', content, source: { kind: source.kind } } : undefined;
    }
    const marker = workaMarker(source), reply = source.sessionMessage;
    if (source.kind !== 'worka' || !marker?.startsWith('workbench/') || source.modelSwitch
      || !object(reply) || typeof reply.sourceSessionId !== 'string' || typeof reply.replyToRequestId !== 'string') return;
    const content = transcriptText(data.content);
    return content.trim() ? { ...base, role: 'system', content, source: {
      kind: 'worker-reply', sessionId: reply.sourceSessionId, requestId: marker.slice('workbench/'.length),
      replyToRequestId: reply.replyToRequestId,
      ...(typeof reply.sourceRequestId === 'string' ? { sourceRequestId: reply.sourceRequestId } : {}),
    } } : undefined;
  }
  if (event.type !== 'assistant/message' || data.interrupted === true || !object(data.message)) return;
  const turn = typeof data.turn === 'number' ? data.turn : 0;
  const final = context.final.turns[String(turn)];
  if (context.home ? !isHomeFinalAnswer(final, event.seq) : final && !isHomeFinalAnswer(final, event.seq)) return;
  const parts = assistantTextParts(data.message.content, data.message.source);
  const content = assistantEventText(parts, context, turn, event.seq);
  return content.trim() ? { ...base, role: 'assistant', content, source: { kind: 'assistant' },
    ...(isHomeFinalAnswer(final, event.seq) ? { status: 'complete' as const } : {}) } : undefined;
}

/** Bound the complete wire result, including escaped text, source identities and cursors. */
export async function conversationPage(sessionId: string, source: Source, options: TranscriptPageOptions = {},
  context: HomeTextContext = { home: false, final: { turns: {} } }): Promise<SessionConversation> {
  const boundary = async (id: string) => {
    const seq = messageSequence(sessionId, id);
    if (seq > source.cursor) throw new Error('原始消息不在当前会话历史中');
    const event = (await source.read(seq, 1))[0];
    // Endpoints address original message events, including hidden tool rows, without projecting their bodies.
    if (!event || !['user/message', 'assistant/message', 'tool/call', 'tool/result'].includes(event.type))
      throw new Error('原始消息不在当前会话历史中');
    return seq;
  };
  const limit = options.limit ?? CONVERSATION_PAGE_MESSAGES;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > CONVERSATION_PAGE_MESSAGES) throw new Error('对话页 limit 必须为 1–20');
  const first = options.fromMessageId === undefined ? 0 : await boundary(options.fromMessageId);
  const end = options.toMessageId === undefined ? Number(source.cursor) + 1 : await boundary(options.toMessageId) + 1;
  const backward = options.direction !== 'forward';
  const cursor = options.cursor ?? (backward ? end : first);
  if (end < first || options.fromMessageId !== undefined && end === first || !Number.isSafeInteger(cursor) || cursor < first || cursor > end)
    throw new Error('原始消息范围无效');
  const messages: ConversationMessage[] = [];
  let next = cursor;
  const remaining = (at: number) => backward ? at > first : at < end;
  const result = (rows = messages, at = next): SessionConversation => ({
    id: sessionId, view: 'conversation', messages: backward ? [...rows].reverse() : rows,
    messagePage: { cursor, nextCursor: remaining(at) ? at : null, hasMore: remaining(at) },
  });
  const fits = (rows: ConversationMessage[], at: number) => Buffer.byteLength(JSON.stringify(result(rows, at)), 'utf8') <= CONVERSATION_PAGE_BYTES;
  if (!fits([], next)) throw new Error('对话页身份信息超过大小上限');
  let stopped = false;
  for (let block = 0; block < CONVERSATION_SCAN_BLOCKS && remaining(next) && messages.length < limit && !stopped; block++) {
    const start = backward ? Math.max(first, next - HISTORY_READ_CHUNK) : next;
    const stop = backward ? next : Math.min(end, next + HISTORY_READ_CHUNK);
    const events = await source.read(start, stop - start);
    if (!events.length) throw new Error('原始历史未返回请求的事件范围');
    for (let i = backward ? events.length - 1 : 0; backward ? i >= 0 : i < events.length; backward ? i-- : i++) {
      const event = events[i]!, after = backward ? Number(event.seq) : Number(event.seq) + 1;
      const message = conversationMessage(sessionId, event, context);
      if (!message) {
        // Hidden events can grow a forward cursor across a decimal boundary,
        // or replace a short cursor/true with the longer terminal null/false.
        if ((!remaining(after) || String(after).length > String(next).length) && !fits(messages, after)) {
          if (!messages.length) throw new Error('对话页身份信息超过大小上限');
          stopped = true; break;
        }
        next = after; continue;
      }
      if (!fits([...messages, message], after)) {
        // Leave an unconsumed event at the cursor if a fresh page can carry it.
        if (messages.length) { stopped = true; break; }
        const truncated: ConversationMessage = { ...message, content: '', truncated: true, originalBytes: Buffer.byteLength(message.content, 'utf8') };
        if (!fits([truncated], after)) throw new Error('对话消息来源信息超过大小上限');
        let low = 0, high = message.content.length;
        while (low < high) {
          const middle = Math.ceil((low + high) / 2);
          let cut = middle;
          // A UTF-16 slice boundary may not split a Unicode code point.
          if (cut > 0 && cut < message.content.length && /[\uD800-\uDBFF]/.test(message.content[cut - 1]!)
            && /[\uDC00-\uDFFF]/.test(message.content[cut]!)) cut--;
          truncated.content = message.content.slice(0, cut);
          if (fits([truncated], after)) low = middle; else high = middle - 1;
        }
        let cut = low;
        if (cut > 0 && cut < message.content.length && /[\uD800-\uDBFF]/.test(message.content[cut - 1]!)
          && /[\uDC00-\uDFFF]/.test(message.content[cut]!)) cut--;
        truncated.content = message.content.slice(0, cut);
        messages.push(truncated); next = after; stopped = true; break;
      }
      messages.push(message); next = after;
      if (messages.length >= limit) break;
    }
  }
  return result();
}
