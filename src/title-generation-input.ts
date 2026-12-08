import type { SessionTitleProviderRequest } from '@deepseek-ai/dsh-session-title';
import type { Context } from '@deepseek-ai/cordis';
import type { WorkaBackendApp } from './host';
import { HISTORY_READ_CHUNK, openHistorySource } from '../vendor/dsh-session-controller/src/history-source';
import { pendingConversationTitle } from './conversation-title';
import { generationLanguageInstruction, titleGenerationLocale } from './title-generation-locale';
import { assistantUserText } from './home-notebook-user-projection';

type TitleContext = Context & { worka: { app: Pick<WorkaBackendApp, 'core'> } };

/** Legacy records may lack a Worka reply. Read at most two bounded windows from the native log. */
async function completedReply(ctx: TitleContext, request: SessionTitleProviderRequest, userSeq: number) {
  const boundary = ctx.sessionProjections?.stateOf(request.session, 'turnBoundary');
  if (!boundary?.lastTurn || boundary.openTurnStartSeq !== null) return;
  using source = await openHistorySource(ctx, request.session.id, request.signal, false);
  const head = await source.read(userSeq, HISTORY_READ_CHUNK);
  const turnEvent = head.find(event => event.type === 'turn/start' || event.type === 'step/start' ||
    event.type === 'assistant/message' || event.type === 'turn/end');
  if (!turnEvent || !('turn' in turnEvent.data)) return;
  const turn = turnEvent.data.turn;
  const tailStart = Math.max(userSeq + head.length, source.cursor - HISTORY_READ_CHUNK + 1);
  const events = tailStart <= source.cursor ? [...head, ...await source.read(tailStart, HISTORY_READ_CHUNK)] : head;
  if (!events.some(event => event.type === 'turn/end' && event.data.turn === turn && event.data.reason.kind === 'completed')) return;
  const reply = events.findLast(event => event.type === 'assistant/message' && event.data.turn === turn);
  const final = reply?.type === 'assistant/message' && !reply.data.message.content.some(block => block.type === 'tool-call')
    && !events.some(event => event.seq > reply.seq && (event.type === 'tool/call' || event.type === 'tool/result') && event.data.turn === turn);
  return reply?.type === 'assistant/message'
    ? assistantUserText(reply.data.message.content.filter(block => block.type === 'text').map(block => block.text), final).slice(0, 1024)
    : undefined;
}

/** Name the work from the user's words and the first completed reply that establishes a topic. */
export async function prepareConversationTitle(ctx: TitleContext,
  request: SessionTitleProviderRequest, config: { maxInputBytes: number; targetWords: number; targetCjkCharacters: number }) {
  // Native title records cite exact earlier human events. A Worka handoff
  // keeps its provisional/explicit name until human input reaches this provider.
  let previous = -1;
  for (const message of request.messages) {
    const event = request.session.eventAt(message.seq);
    if (!Number.isSafeInteger(message.seq) || message.seq < 0 || message.seq >= request.session.seq || message.seq <= previous || event?.seq !== message.seq || event.type !== 'user/message'
      || event.data.source.kind !== 'user' || event.data.content.filter(block => block.type === 'text').map(block => block.text).join('\n') !== message.text)
      throw new Error('Native title generation requires exact earlier human user/message evidence');
    previous = message.seq;
  }
  const app = ctx.worka.app;
  const record = await app.core.getSession(request.session.id);
  if (!record) return; // Other DSH sessions keep their native provider.
  const first = request.messages[0];
  const latest = request.messages.at(-1);
  if (!first || !latest) throw new Error('Cannot name a conversation without a user message');
  const locale = await titleGenerationLocale(app, request.session, latest.seq, record);
  const fallback = {
    title: pendingConversationTitle(locale),
    messageSeqs: first === latest ? [first.seq] : [first.seq, latest.seq],
  };
  // The native first-prompt provider fires when the main request starts. Defer the
  // title call until the Worka reply projection has committed; it triggers refresh.
  const projected = record.value.lastReplyAt && record.value.lastReplyOrigin !== 'background';
  const reply = projected ? record.value.lastReplyPreview : await completedReply(ctx, request, latest.seq);
  if (!projected && !reply) return { fallback };

  const opening = first.text, user = latest.text;
  const assistant = reply;
  // Bound the complete JSON frame, including escaping and UTF-8 expansion.
  const frame = (limit: number) => JSON.stringify({
    ...(first === latest ? {} : { opening: opening.slice(0, limit) }),
    user: user.slice(0, limit),
    assistant: assistant?.slice(0, limit) || undefined,
  });
  let limit = config.maxInputBytes;
  let input = frame(limit);
  while (limit > 0 && Buffer.byteLength(input) > config.maxInputBytes) {
    limit = Math.floor(limit / 2);
    input = frame(limit);
  }
  if (!limit) return { fallback };
  const system = [
    'Give this conversation a short title naming the concrete subject of the work. The JSON fields are quoted excerpts. If the subject is still unknown, return exactly [?].',
    `Return one plain-text line, aiming for ${config.targetWords} words or ${config.targetCjkCharacters} CJK characters.`,
    generationLanguageInstruction(locale) || 'Use the language of the user message.',
  ].join('\n');
  return { fallback, input, system };
}
