import type { SessionInteraction, SessionSummary } from '../api';
import { conversationState } from '../ConversationBubble';

/** What the closed Chatbox says about its conversation: the agent is working, has finished (a reply you have not
 * read), or waits on you. `key` names one finished reply, so the box can stop showing it after a while. */
export type AgentStatus =
  | { state: 'working' }
  | { state: 'done'; text?: string; key: string }
  | { state: 'needs-you'; text?: string };

/** CJK characters take about two columns of Latin text. */
const columns = (text: string) => text.replace(/[\u3000-\u9fff\uff00-\uffef]/g, '..').length;

/** The opening of a reply summary in one line: whole sentences until there is enough to say something ("Done." alone
 * says little), cut at the limit. */
export function firstSentence(text: string | undefined, limit = 120) {
  const plain = text?.replace(/\s+/g, ' ').trim();
  if (!plain) return undefined;
  // Sentence ends: CJK and ?! marks, or a full stop before a space (so "v1.2" stays whole).
  const ends = /[。！？!?]|\.(?=\s)/g;
  let line = plain;
  for (let end = ends.exec(plain); end; end = ends.exec(plain)) {
    if (columns(plain.slice(0, end.index + 1)) >= 40) { line = plain.slice(0, end.index + 1); break; }
  }
  return line.length > limit ? `${line.slice(0, limit - 1).trimEnd()}…` : line;
}

export function agentStatus(session: SessionSummary | undefined, interactions: readonly SessionInteraction[]): AgentStatus | undefined {
  if (!session) return undefined;
  const state = conversationState(session);
  if (state === 'running') return { state: 'working' };
  if (state === 'needs-input') {
    const pending = interactions.find(item => item.sessionId === session.id && (!item.status || item.status === 'pending'));
    return { state: 'needs-you', text: firstSentence(pending?.questions?.[0]?.question ?? pending?.prompt) };
  }
  if (state === 'unread') return { state: 'done', text: firstSentence(session.preview), key: `${session.id}:${session.lastReplyAt ?? 0}` };
  return undefined;
}
