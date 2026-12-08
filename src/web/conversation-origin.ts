import type { Anchor, ConversationTarget } from './ui-types';

/** Where on screen a conversation's identity comes from when it opens: the card of its note or the bubble of its conversation. */
const onScreen = (rect: DOMRect) => rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0 && rect.left < window.innerWidth && rect.top < window.innerHeight;

/** The icon corner of a note's card (a small card flies from its middle). */
export function noteOrigin(noteId: string): Anchor | undefined {
  const rect = document.querySelector<HTMLElement>(`.note-card-anchor[data-note-id="${window.CSS.escape(noteId)}"]`)?.getBoundingClientRect();
  if (!rect || !onScreen(rect)) return undefined;
  return { x: rect.left + Math.min(28, rect.width / 2), y: rect.top + Math.min(28, rect.height / 2) };
}

export function bubbleOrigin(sessionId: string): Anchor | undefined {
  const rect = document.querySelector<HTMLElement>(`.conversation-bubble[data-session-id="${window.CSS.escape(sessionId)}"] .conversation-bubble-symbol`)?.getBoundingClientRect();
  if (!rect || !onScreen(rect)) return undefined;
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

/** Active openings use today's source, including when the selected session is reused. */
export function conversationOrigin(target: ConversationTarget, anchor?: Anchor): Anchor {
  if (anchor) return anchor;
  if (target.noteId) {
    const icon = document.querySelector<HTMLElement>(`.note-detail-modal[open][data-comment-note-id="${window.CSS.escape(target.noteId)}"] .widget-modal-icon`)?.getBoundingClientRect();
    if (icon && onScreen(icon)) return { x: icon.left + icon.width / 2, y: icon.top + icon.height / 2 };
    const card = noteOrigin(target.noteId);
    if (card) return card;
  }
  const bubble = target.sessionId ? bubbleOrigin(target.sessionId) : undefined;
  return bubble ?? (target.flight === false ? { x: window.innerWidth / 2, y: window.innerHeight / 2 } : target.anchor);
}
