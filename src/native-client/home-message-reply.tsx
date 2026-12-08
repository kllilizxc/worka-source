import { useSyncExternalStore } from 'react';
import type { HomeReplyQuote as HomeReplyQuoteData } from '../conversation-reference-contract';
import type { NativePresentation } from './presentation';
import type { NativeReferenceAdmission, SelectedHomeReply } from './reference-admission';
import { selectedHomeReply } from './home-reply-reference';
import { useNativeCopy } from './messages';

export type HomeMessageReplies = { presentation: NativePresentation; admission: NativeReferenceAdmission };

const replyIcon = <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m9 5-6 6 6 6" /><path d="M3 11h11a7 7 0 0 1 7 7v1" /></svg>;
const quoteIcon = <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m9 5-6 6 6 6" /><path d="M3 11h11a7 7 0 0 1 7 7v1" /></svg>;

export function userReplyRequestId(source: unknown): string | undefined {
  if (!source || typeof source !== 'object') return undefined;
  const record = source as Record<string, unknown>;
  return record.kind === 'user' && typeof record.rpcId === 'string' && record.rpcId ? record.rpcId : undefined;
}

export function HomeReplyQuote({ quote, onJump }: { quote: HomeReplyQuoteData; onJump?: (document: Document) => void }) {
  const m = useNativeCopy();
  const label = quote.preview || m.replyToMessage;
  return <button type="button" data-worka-user-reply-quote="" title={label} aria-label={`${m.jumpToQuotedMessage}: ${label}`}
    onClick={event => {
      if (event.currentTarget.closest('[data-worka-history-readonly], [data-worka-mascot-message-buried], [inert]')) return;
      onJump?.(event.currentTarget.ownerDocument);
    }}>
    {quoteIcon}
    <span>{label}</span>
  </button>;
}

/** A native message action: source identity comes from the final row, never the latest arrival. */
export function HomeReplyAction({ replies, sessionId, nodeKey, messageId }: {
  replies: HomeMessageReplies; sessionId: string; nodeKey?: string; messageId?: string;
}) {
  const m = useNativeCopy();
  const { presentation, admission } = replies;
  const current = useSyncExternalStore(presentation.subscribe, () => presentation.getSnapshot().historySessionId === sessionId, () => false);
  const key = useSyncExternalStore(presentation.messageMetadata.subscribe, () => {
    if (messageId !== undefined) return presentation.messageMetadata.replyKeyForMessage(sessionId, messageId);
    const metadata = presentation.messageMetadata.get(sessionId, nodeKey);
    return metadata && metadata.kind !== 'failure' ? nodeKey : undefined;
  }, () => undefined);
  if (!current || !key) return null;
  return <button type="button" data-worka-reply-action="" aria-label={m.replyToMessage} title={m.replyToMessage}
    onClick={event => {
      const reply = selectedHomeReply(event.currentTarget.ownerDocument, presentation, sessionId, key);
      if (!reply) return;
      admission.selectReply(sessionId, reply.reference, reply.preview);
      presentation.dispatch({ type: 'expand' });
      presentation.requestComposerFocus(sessionId, crypto.randomUUID());
    }}>{replyIcon}</button>;
}

/** One quiet chip in the existing composer reference rail. It never changes the editor's text. */
export function HomeReplyChip({ reply, onCancel }: { reply: SelectedHomeReply; onCancel?: () => void }) {
  const m = useNativeCopy();
  return <span role="listitem" data-worka-reply-chip="" title={reply.preview || m.replyToMessage}>
    <span data-worka-reply-preview="">{replyIcon}<span>{reply.preview || m.replyToMessage}</span></span>
    <button type="button" data-worka-reply-cancel="" aria-label={m.cancelReply} title={m.cancelReply} onClick={onCancel}>
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
    </button>
  </span>;
}
