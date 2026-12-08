import type { CoreStore } from './core/store';
import type { ConversationReferenceOwner, HomeReplyReference } from './conversation-reference-contract';
import type { HistorySource } from '../vendor/dsh-session-controller/src/history-source';
import { HISTORY_READ_CHUNK } from '../vendor/dsh-session-controller/src/history-source';
import { conversationMessage } from './conversation-history';
import { isHomeFinalAnswer } from './native-client/home-presentation';
import { messageSequence } from './memory-transcript';
import { workaMarker } from './message-source';
import { currentNotificationSession } from './notification-owner';
import { activeHomeDesktop } from './home-settings';
import { readReferenceSubmission } from './application/conversation-references';
import { agentToolDenial } from './agent-runtime';

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
type Core = Pick<CoreStore, 'getSession' | 'getExecutionMeta' | 'getExecutionReceipt' | 'readRecord'>;
class ReplyReferenceUnavailableError extends Error {}
type ReplyMessage = { content: string; truncated?: true };
type Evidence = {
  message?: ReplyMessage;
  requestIds: string[];
  candidates: { runId: string; sessionId: string; reply: boolean }[];
  complete: boolean;
};
export type HomeReplyContext = {
  reference: HomeReplyReference;
  /** Host-resolved public text, retained even when this reply has no worker handoff. */
  message?: ReplyMessage;
  sourceRequestIds: string[];
  handoffs: { runId: string; sessionId: string; activeSessionId: string; status: string }[];
  complete: boolean;
};

function replyMessage(content: string): ReplyMessage {
  const limit = 16_384;
  if (content.length <= limit) return { content };
  // A quote can outlive the model's current history window. Bound its text
  // without splitting a Unicode character or exposing the private raw message.
  const end = /[\uD800-\uDBFF]/.test(content[limit - 1]!) && /[\uDC00-\uDFFF]/.test(content[limit]!) ? limit - 1 : limit;
  return { content: content.slice(0, end), truncated: true };
}

/** Inspect only the referenced original turn. Newer background arrivals are outside this cut. */
export async function homeReplyEvidence(reference: HomeReplyReference, source: Pick<HistorySource, 'read' | 'cursor' | 'projections'>): Promise<Evidence> {
  const seq = messageSequence(reference.sessionId, reference.messageId);
  const unavailable: Evidence = { requestIds: [], candidates: [], complete: false };
  if (seq > source.cursor) return unavailable;
  const anchor = (await source.read(seq, 1))[0];
  if (!anchor) return unavailable;
  const context = { home: true, final: source.projections?.values.workaHomeFinal ?? { turns: {} } };
  const visible = conversationMessage(reference.sessionId, anchor, context);
  if (visible?.role !== 'assistant') {
    // An old rendered answer may no longer have a retained final projection.
    // Keep the new user input usable, without deriving any stale destination.
    if (anchor.type === 'assistant/message') return unavailable;
    throw new ReplyReferenceUnavailableError('回复引用不是已展示的最终回复');
  }
  const evidence: Evidence = { message: replyMessage(visible.content), requestIds: [], candidates: [], complete: true };
  // A notice without a producer association remains a visible reference, never
  // a destination inferred from prose, links or arrival order.
  if (anchor.type !== 'assistant/message') return { ...evidence, complete: false };
  const turn = (anchor.data as { turn?: number }).turn;
  if (turn === undefined) throw new Error('回复缺少原始轮次');
  const addCandidate = (value: Evidence['candidates'][number]) => {
    if (evidence.candidates.some(item => item.runId === value.runId && item.sessionId === value.sessionId)) return;
    if (evidence.candidates.length >= 32) { evidence.complete = false; return; }
    evidence.candidates.push(value);
  };
  let next = seq, beforeTurn = false, boundary = false;
  for (let block = 0; block < 16 && next > 0 && !boundary; block++) {
    const start = Math.max(0, next - HISTORY_READ_CHUNK);
    const events = await source.read(start, next - start);
    if (!events.length) throw new Error('无法读取回复来源事件');
    for (let index = events.length - 1; index >= 0; index--) {
      const event = events[index]!, data = event.data as unknown as Record<string, unknown>;
      next = Number(event.seq);
      if (event.type === 'turn/end' || event.type === 'session/end-seed'
        || event.type === 'assistant/message' && isHomeFinalAnswer(context.final.turns[String(turn)], Number(event.seq))) {
        boundary = true;
        break;
      }
      if (event.type === 'turn/start') {
        if (data.turn !== turn) { boundary = true; break; }
        beforeTurn = true;
        continue;
      }
      if (event.type === 'user/message' && object(data.source)) {
        const input = data.source, marker = workaMarker(input);
        const requestId = input.kind === 'user' && typeof input.rpcId === 'string' ? input.rpcId
          : marker?.startsWith('workbench/') && !marker.startsWith('workbench/context/') ? marker.slice('workbench/'.length) : undefined;
        if (requestId && !evidence.requestIds.includes(requestId)) {
          if (evidence.requestIds.length < 32) evidence.requestIds.push(requestId); else evidence.complete = false;
        }
        const reply = input.sessionMessage;
        if (input.kind === 'worka' && marker?.startsWith('workbench/') && object(reply)
          && typeof reply.replyToRequestId === 'string' && typeof reply.sourceSessionId === 'string') {
          addCandidate({ runId: reply.replyToRequestId, sessionId: reply.sourceSessionId, reply: true });
        }
      }
      if (!beforeTurn && event.type === 'tool/result' && object(data.message) && Array.isArray(data.message.content)) {
        // Parse the tool's structured acceptance envelope, never mine arbitrary
        // prose for IDs. Every candidate is verified against its real receipt below.
        for (const part of data.message.content) {
          if (!object(part) || part.type !== 'text' || typeof part.text !== 'string') continue;
          if (part.text.length > 32_768) { evidence.complete = false; continue; }
          try {
            const outer: unknown = JSON.parse(part.text);
            const result = object(outer) && outer.ok === true ? outer.data : outer;
            if (object(result) && result.accepted === true && typeof result.runId === 'string' && typeof result.sessionId === 'string')
              addCandidate({ runId: result.runId, sessionId: result.sessionId, reply: false });
          } catch { /* Non-JSON tool output does not establish a handoff. */ }
        }
      }
    }
  }
  if (next > 0 && !boundary) evidence.complete = false;
  return evidence;
}

/** Authority is re-read before history; a captured identity is not an access grant. */
export async function resolveHomeReplyContext(core: Core, owner: ConversationReferenceOwner, reference: HomeReplyReference,
  read: (reference: HomeReplyReference) => Promise<Evidence>): Promise<HomeReplyContext> {
  const current = await currentNotificationSession(core, owner.sessionId);
  const original = await currentNotificationSession(core, reference.sessionId);
  if (!current || !original || current.id !== original.id || current.desktopId !== owner.desktopId
    || current.scope === 'workspace' || current.archived || await activeHomeDesktop(core, current.id) !== owner.desktopId)
    throw new ReplyReferenceUnavailableError('回复引用不属于当前可访问的 Home 会话');
  if (await agentToolDenial(core, current.id, 'workbench', { method: 'session.get', input: { sessionId: reference.sessionId } }))
    return { reference: { ...reference }, sourceRequestIds: [], handoffs: [], complete: false };
  const evidence = await read(reference);
  const handoffs: HomeReplyContext['handoffs'] = [];
  for (const candidate of evidence.candidates) {
    const run = (await core.getExecutionMeta(candidate.runId))?.value;
    if (!run?.sessionId || !run.sessionMessage) continue;
    const source = await currentNotificationSession(core, run.sessionMessage.sourceSessionId);
    const target = await currentNotificationSession(core, run.sessionId);
    const reported = await currentNotificationSession(core, candidate.sessionId);
    if (source?.id !== current.id || !target || target.id !== reported?.id || target.desktopId !== owner.desktopId
      || target.scope === 'workspace' || target.archived || target.id === current.id) continue;
    if (!candidate.reply && (!run.sessionMessage.sourceRequestId || !evidence.requestIds.includes(run.sessionMessage.sourceRequestId))) continue;
    const receipt = await core.getExecutionReceipt(candidate.runId);
    if (!receipt?.sessionId || receipt.sessionId !== run.sessionId) continue;
    if (!handoffs.some(item => item.runId === candidate.runId)) handoffs.push({
      runId: candidate.runId, sessionId: receipt.sessionId, activeSessionId: target.id, status: receipt.status,
    });
  }
  return { reference: { ...reference }, ...(evidence.message ? { message: evidence.message } : {}),
    sourceRequestIds: evidence.requestIds, handoffs, complete: evidence.complete };
}

/** Read the original submission journal by its claimed native request, never by latest arrival. */
export async function requestHomeReplyContext(core: Core, sessionId: string, requestId: string,
  read: (reference: HomeReplyReference) => Promise<Evidence>): Promise<HomeReplyContext | undefined> {
  const session = (await core.getSession(sessionId))?.value;
  if (!session?.desktopId) return;
  const owner = { sessionId, desktopId: session.desktopId };
  const submission = await readReferenceSubmission(core, owner, requestId);
  if (!submission?.replyContext || submission.state === 'failed' || submission.state === 'prepared') return;
  try { return await resolveHomeReplyContext(core, owner, submission.replyContext, read); }
  catch (error) {
    if (!(error instanceof ReplyReferenceUnavailableError)) throw error;
    // Permission or visibility may change after admission. Preserve the input,
    // exposing no stale targets; Home can clarify using current authority.
    return { reference: { ...submission.replyContext }, sourceRequestIds: [], handoffs: [], complete: false };
  }
}
