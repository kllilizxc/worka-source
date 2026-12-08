import type { ConversationDisplayProjection, ConversationNodeContext, ConversationViewNode } from '../../vendor/dsh-conversation/src/client/contract/conversation';
import type { MascotUnreadProjection } from '../native-conversation-contract';
import { workaMarker } from '../message-source';

type Value = Record<string, unknown>;
const object = (value: unknown): value is Value => !!value && typeof value === 'object' && !Array.isArray(value);
export type HomeMessageMetadata = {
  kind: 'reply' | 'notice' | 'failure';
  id: string;
  seq: number;
  time: number;
  requestIds: readonly string[];
};
type StoredMessage = Omit<HomeMessageMetadata, 'requestIds'> & { turn?: number; completedTurn?: boolean };
type SessionMetadata = {
  messages: Map<string, StoredMessage>;
  requests: Map<string, { turn: number; id: string; seq?: number }>;
};

/** Match the same producer identities used by Harness admission, never model-authored text. */
function requestId(source: unknown): string | undefined {
  if (object(source) && source.kind === 'user' && typeof source.rpcId === 'string') return source.rpcId;
  const marker = workaMarker(source);
  return marker?.startsWith('workbench/') ? marker.slice('workbench/'.length) : undefined;
}

export function isUnreadHomeMessage(message: HomeMessageMetadata | undefined, unread: MascotUnreadProjection | undefined): boolean {
  if (!message || !unread) return false;
  if (message.kind === 'notice') return unread.noticeIds.includes(message.id);
  return message.kind === 'reply' && message.time > unread.seenReplyAt && message.time <= unread.lastReplyAt;
}

/** Metadata beside native rows. No copied content, unread store, or replacement renderer. */
export class HomeMessageMetadataStore {
  private sessions = new Map<string, SessionMetadata>();
  private unregister?: () => void;
  private stopCompletion?: () => void;
  private completedAnswer?: (sessionId: string, turn: number, seq: number) => boolean;
  private listeners = new Set<() => void>();
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private changed() { for (const listener of this.listeners) listener(); }
  replyKeyForMessage(sessionId: string, messageId: string): string | undefined {
    const messages = this.sessions.get(sessionId)?.messages;
    if (!messages) return;
    for (const [key, message] of messages) {
      if (message.kind === 'reply' && message.id === messageId && this.get(sessionId, key)) return key;
    }
  }
  keyForSequence(sessionId: string, seq: number): string | undefined {
    const messages = this.sessions.get(sessionId)?.messages;
    if (!messages) return;
    for (const [key, message] of messages) {
      if (message.kind !== 'failure' && message.seq === seq) return key;
    }
  }
  get(sessionId: string, key: string | undefined): HomeMessageMetadata | undefined {
    const session = this.sessions.get(sessionId), message = key === undefined ? undefined : session?.messages.get(key);
    if (!session || !message) return;
    const { turn, completedTurn, ...metadata } = message;
    if (message.kind === 'reply' && (!completedTurn || turn === undefined
      || this.completedAnswer && !this.completedAnswer(sessionId, turn, message.seq))) return;
    const requestIds = turn === undefined ? [] : [...new Set([...session.requests.values()]
      .filter(request => request.turn === turn && (request.seq === undefined || request.seq <= message.seq))
      .map(request => request.id))];
    return { ...metadata, requestIds };
  }
  viewNode = (node: ConversationViewNode, context: Pick<ConversationNodeContext, 'sessionId'>): ConversationViewNode => {
    if (!context.sessionId || node.target !== 'chat' || !object(node.data)) return node;
    let session = this.sessions.get(context.sessionId);
    if (!session) {
      session = { messages: new Map(), requests: new Map() };
      this.sessions.set(context.sessionId, session);
      // Match the native Home identity cache; inactive histories never provide a current row.
      while (this.sessions.size > 12) this.sessions.delete(this.sessions.keys().next().value!);
    }
    const located = node as ConversationViewNode & { anchorSeq?: unknown; visibility?: string; location?: { kind: string; turn?: { turn: number; status?: string } } };
    const turn = located.location?.kind === 'turn' || located.location?.kind === 'step' ? located.location.turn?.turn : undefined;
    const sourceId = requestId(node.data.source);
    const reqSeq = typeof located.anchorSeq === 'number' && Number.isFinite(located.anchorSeq)
      ? located.anchorSeq
      : typeof node.data.seq === 'number' && Number.isFinite(node.data.seq) ? node.data.seq : undefined;
    const previousRequest = session.requests.get(node.key);
    if (sourceId && turn !== undefined) {
      if (previousRequest?.id !== sourceId || previousRequest.turn !== turn || previousRequest.seq !== reqSeq) {
        session.requests.set(node.key, { turn, id: sourceId, ...(reqSeq !== undefined ? { seq: reqSeq } : {}) }); this.changed();
      }
    } else if (previousRequest) { session.requests.delete(node.key); this.changed(); }

    let next: StoredMessage | undefined;
    const final = node.kind === 'assistant-step' && object(node.data.finalNode) ? node.data.finalNode : undefined;
    const data = final ?? (node.kind === 'worka-home-notice' || node.kind === 'turn-error' ? node.data : undefined);
    if (located.visibility !== 'hidden' && data && data.interrupted !== true
      && typeof data.seq === 'number' && Number.isSafeInteger(data.seq)
      && typeof data.time === 'number' && Number.isFinite(data.time)) {
      next = { kind: final ? 'reply' : node.kind === 'worka-home-notice' ? 'notice' : 'failure',
        id: typeof data.messageId === 'string' ? data.messageId : node.id, seq: data.seq, time: data.time, turn,
        ...(final ? { completedTurn: located.location?.turn?.status === 'closed' } : {}) };
    }
    const before = session.messages.get(node.key);
    if (next && (!before || before.kind !== next.kind || before.id !== next.id || before.seq !== next.seq || before.time !== next.time || before.turn !== next.turn || before.completedTurn !== next.completedTurn)) {
      session.messages.set(node.key, next); this.changed();
    } else if (!next && before) { session.messages.delete(node.key); this.changed(); }
    return node;
  };
  register(registry: { registerDisplayProjection(value: ConversationDisplayProjection): () => void }, completion?: {
    isCompletedAnswer(sessionId: string, turn: number, seq: number): boolean;
    subscribe(listener: () => void): () => void;
  }) {
    this.completedAnswer = completion?.isCompletedAnswer;
    this.stopCompletion = completion?.subscribe(() => this.changed());
    this.unregister = registry.registerDisplayProjection({ id: 'worka-home-message-metadata', viewNode: this.viewNode });
    return this;
  }
  dispose() { this.unregister?.(); this.unregister = undefined; this.stopCompletion?.(); this.stopCompletion = undefined; this.completedAnswer = undefined; this.sessions.clear(); this.listeners.clear(); }
}
