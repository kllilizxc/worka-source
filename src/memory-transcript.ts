import { workaMarker } from './message-source';
import type { TranscriptMessage } from './harness';
import { assistantEventText, privateHomeNotebookContext } from './home-notebook-user-projection';
import { filterCodexAnswerContent, type HomeFinalMessages } from './home-notebook-final';
import { attentionMessageText } from './home-attention-message';
export type HomeTextContext = { home: boolean; final: HomeFinalMessages };

type Event = { type: string; seq: number; time?: number; data: any };
export interface MemoryInputOptions {
  captureAfter?: string;
  /** Last observed raw event, including hidden lifecycle/context events. */
  captureAfterSeq?: number;
  /** Inclusive raw turn/end sequence for a queued capture and its retries. */
  captureThroughSeq?: number;
  /** An older capture may have stopped inside this message. */
  captureOffset?: number;
}
/** Kept in historical source records; offsets address the original message text. */
export interface MemoryFragment { messageId: string; start: number; end: number; complete: boolean }
export interface MemoryMessageRange {
  firstMessageId: string;
  lastMessageId: string;
  count: number;
  startOffset?: number;
}
export interface MemoryInput { source?: MemoryMessageRange; hasHumanMessage?: boolean; afterSeq?: number; throughSeq: number }

/** Parse an original event identity, never a rank in a filtered transcript. */
export function messageSequence(sessionId: string, id: string): number {
  const prefix = `message:${sessionId}:`, suffix = id.slice(prefix.length);
  if (!id.startsWith(prefix) || !/^(0|[1-9]\d*)$/.test(suffix) || !Number.isSafeInteger(Number(suffix)))
    throw new Error('原始消息游标不是本会话的原始消息');
  return Number(suffix);
}

/** Small per-read coordinate accumulator; no transcript copy or ordinal index. */
export function memoryRange(sessionId: string, options: MemoryInputOptions, context: HomeTextContext) {
  let first: number | undefined, last: number | undefined, count = 0, hasHumanMessage = false;
  return {
    accept(event: Event) {
      const role = historicalMessage(sessionId, event, context)?.role;
      if (!role) return;
      first ??= event.seq; last = event.seq; count++; hasHumanMessage ||= role === 'user';
    },
    result(): Omit<MemoryInput, 'throughSeq'> {
      return first === undefined || last === undefined ? {} : { hasHumanMessage, source: {
        firstMessageId: `message:${sessionId}:${first}`, lastMessageId: `message:${sessionId}:${last}`, count,
        ...(`message:${sessionId}:${first}` === options.captureAfter && options.captureOffset !== undefined ? { startOffset: options.captureOffset } : {}),
      } };
    },
  };
}

/** The original-log projection shared by historical reads and capture. Never use the compacted model surface as evidence. */
export function historicalMessage(sessionId: string, event: Event, context?: HomeTextContext): TranscriptMessage | undefined {
  const base = { id: `message:${sessionId}:${event.seq}`, time: event.time ?? 0 };
  let message: TranscriptMessage | undefined;
  if (event.type === 'user/message') {
    const source = event.data.source;
    if (privateHomeNotebookContext(source)) return;
    const attention = attentionMessageText(source,event.data.content);
    if (attention !== undefined) return { ...base, role:'assistant', text:attention };
    const human = source.kind === 'user' || source.kind === 'user-question-reply';
    if (!(source.kind === 'worka' && source.modelSwitch) &&
      (human || source.kind === 'agent-message' || workaMarker(source)?.startsWith('workbench/'))) {
      const attachments = Array.isArray(event.data.content)
        ? event.data.content.flatMap((part: any) => part && typeof part === 'object' && (part.type === 'image' || part.type === 'file') && part.attachment
          ? [{ type: part.type, ...part.attachment }] : [])
        : [];
      message = {
        ...base,
        role: human ? 'user' : 'system',
        text: transcriptText(event.data.content),
        metadata: {
          sourceKind: source.kind,
          ...(attachments.length ? { attachments } : {}),
        },
      };
    }
  }
  if (event.type === 'assistant/message') {
    const content = context?.home
      ? filterCodexAnswerContent(event.data.message.content, event.data.message.source)
      : event.data.message.content;
    message = { ...base, role: 'assistant', text: assistantEventText(transcriptText(content), context ?? { final: { turns: {} } }, event.data.turn, event.seq) };
  }
  if (event.type === 'tool/call') message = { ...base, role: 'tool', text: `${event.data.name}\n${event.data.arguments}` };
  if (event.type === 'tool/result') message = { ...base, role: 'tool', text: transcriptText(event.data.message.content),
    ...(event.data.error || event.data.message.isError ? { status: 'failed' as const } : {}),
    ...(event.data.error || event.data.meta !== undefined ? { metadata: {
      ...(event.data.error ? { error: event.data.error } : {}), ...(event.data.meta !== undefined ? { meta: event.data.meta } : {}),
    } } : {}),
  };
  return message && (message.text.trim() || message.status === 'failed') ? message : undefined;
}
export function transcriptText(content: readonly unknown[]): string {
  const output: string[] = [];
  let images = 0;
  const flushImages = () => {
    if (images) output.push(images === 1 ? '[image]' : `[${images} images]`);
    images = 0;
  };
  for (const part of content) {
    if (part && typeof part === 'object' && 'type' in part && part.type === 'image') { images++; continue; }
    let text = '';
    if (part && typeof part === 'object') {
      if ('type' in part && part.type === 'text' && 'text' in part && typeof part.text === 'string') text = part.text;
      if ('type' in part && part.type === 'tool-result' && 'content' in part && Array.isArray(part.content)) text = transcriptText(part.content);
    }
    if (!text) continue;
    flushImages(); output.push(text);
  }
  flushImages();
  return output.join('\n');
}
