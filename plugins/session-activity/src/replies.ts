import type {SessionController, SessionAddress, SessionFollowFrame, SessionHistoryRecord} from '@deepseek-ai/dsh-api-session-controller';
import type {SessionEvent, SessionId} from '@deepseek-ai/dsh-session';
import type {ResourceDefinition, WorkaExtensionHost} from '@realiz3r/worka/host';
import {linkedSessionPage, requestedSessionIds, type LinkedSession} from './resource';

type History = Pick<SessionController, 'follow' | 'page'>;
type ReplyListener = (ids: readonly string[], invalidate: () => void) => () => void;
type Reply = {id: string; state: 'ready' | 'empty' | 'unavailable' | 'error'; excerpt?: string};

/** Visible assistant text only. Never include reasoning, tool output or attachment URLs. */
export function replyExcerpt(records: readonly SessionHistoryRecord[]): string | undefined {
  for (let index = records.length - 1; index >= 0; index--) {
    const event = records[index]!.event;
    if (event.type !== 'assistant/message') continue;
    const message = event as unknown as SessionEvent<'assistant/message'>;
    const text = message.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/```[^\n]*\n|```/g, '')
      .replace(/(^|\n)\s{0,3}(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/g, '$1')
      .replace(/\*\*|__|~~|`/g, '').replace(/\s+/g, ' ').trim();
    if (text) {
      const characters = Array.from(text);
      return characters.length > 240 ? characters.slice(0, 240).join('') + '…' : text;
    }
  }
}

/** Read a small tail, walking backwards only when it contains no visible reply. */
export async function latestReply(history: History, session: LinkedSession, signal: AbortSignal): Promise<string | undefined> {
  const address: SessionAddress = session.parentId
    ? {kind: 'subagent', parentSessionId: session.parentId as SessionId, childSessionId: session.id as SessionId, mode: session.mode ?? 'unknown'}
    : {kind: 'session', sessionId: session.id as SessionId};
  const opening = new AbortController();
  let snapshot: Extract<SessionFollowFrame, {type: 'snapshot'}> | undefined;
  try {
    for await (const frame of history.follow({address, maxMessages: 4}, AbortSignal.any([signal, opening.signal]))) {
      if (frame.type !== 'snapshot') throw new Error('Missing session history snapshot');
      snapshot = frame;
      break; // Returning the iterator releases the native follower immediately.
    }
  } finally { opening.abort(); }
  if (!snapshot) throw new Error('Missing session history snapshot');
  let page: Pick<typeof snapshot, 'records' | 'hasMore'> = snapshot;
  for (;;) {
    signal.throwIfAborted();
    const excerpt = replyExcerpt(page.records);
    if (excerpt || !page.hasMore) return excerpt;
    const beforeSeq = page.records[0]?.event.seq;
    if (beforeSeq === undefined) throw new Error('Missing session history cursor');
    const previous = await history.page({address, throughSeq: snapshot.cursor, beforeSeq, maxMessages: 4}, signal);
    page = previous;
  }
}

/** A separate resource keeps transcript failures independent from runtime status. */
export function sessionRepliesResource(host: Pick<WorkaExtensionHost, 'app'>, history: History, listen: ReplyListener): ResourceDefinition {
  return {
    version: '1', access: 'owner',
    async load(input, context) {
      const {ids, sessions} = await linkedSessionPage(host, input, context, 24);
      const replies: Reply[] = [];
      // Bound simultaneous cold-history reads to the visible page.
      for (let offset = 0; offset < ids.length; offset += 4) {
        replies.push(...await Promise.all(ids.slice(offset, offset + 4).map(async id => {
          const session = sessions.get(id);
          if (!session) return {id, state: 'unavailable'} as Reply;
          try {
            const excerpt = await latestReply(history, session, context.signal);
            return excerpt ? {id, state: 'ready', excerpt} as Reply : {id, state: 'empty'} as Reply;
          } catch {
            context.signal.throwIfAborted();
            return {id, state: 'error'} as Reply;
          }
        })));
      }
      return replies;
    },
    async subscribe(input, invalidate, context) {
      const ids = requestedSessionIds(input, 24);
      if (!await context.note()) throw new Error('Session replies require a note');
      return listen(ids, invalidate);
    },
  };
}
