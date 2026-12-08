import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type { HomeReplyReference } from '../conversation-reference-contract';
import { nativeMotionPolicy } from './canvas-motion';
import type { NativePresentation } from './presentation';

const JUMP_HIGHLIGHT_ATTR = 'data-worka-reply-jump-target';
const JUMP_HIGHLIGHT_MS = 1600;
const JUMP_SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);

function currentHomeHistory(document: Document, state: NativePresentation, sessionId: string) {
  if (state.getSnapshot().historySessionId !== sessionId || document.documentElement.hasAttribute('data-worka-history-pending')) return;
  return document.querySelector<HTMLElement>('[data-worka-history-current]:not([data-worka-history-readonly])')
    ?? (!document.querySelector('[data-worka-history-deck]') ? document.querySelector<HTMLElement>('[data-worka-bound-history]') : null);
}

function replyMessageSeq(sessionId: string, messageId: string): number | undefined {
  const prefix = `message:${sessionId}:`;
  if (!messageId.startsWith(prefix)) return undefined;
  const suffix = messageId.slice(prefix.length);
  if (!/^(0|[1-9]\d*)$/.test(suffix)) return undefined;
  const seq = Number(suffix);
  return Number.isSafeInteger(seq) ? seq : undefined;
}

function findHomeMessageRow(owner: HTMLElement, key: string): HTMLElement | undefined {
  const candidates = Array.from(owner.querySelectorAll<HTMLElement>('[data-chat-flow-kind]'));
  const visible = (item: HTMLElement) => !item.hasAttribute('hidden')
    && item.dataset.turnProcessHidden !== 'true'
    && !item.closest('[hidden], [data-turn-process-hidden="true"], [data-worka-history-readonly], [data-worka-mascot-message-buried], [inert]');
  return candidates.find(item => item.dataset.chatFlowKey === key && visible(item))
    ?? candidates.find(item => (item.dataset.chatNodeKey ?? item.dataset.chatFlowKey) === key && visible(item));
}

function findScrollContainer(owner: HTMLElement, row: HTMLElement): HTMLElement | undefined {
  const explicit = row.closest<HTMLElement>('[data-conversation-scroll]');
  if (explicit && owner.contains(explicit)) return explicit;
  const win = row.ownerDocument.defaultView;
  for (let current = row.parentElement; current && owner.contains(current); current = current.parentElement) {
    if (!win) continue;
    const overflowY = win.getComputedStyle(current).overflowY;
    if ((overflowY === 'auto' || overflowY === 'scroll') && current.scrollHeight > current.clientHeight) {
      return current;
    }
  }
  return explicit ?? undefined;
}

function nextFrame(doc: Document): Promise<void> {
  const raf = doc.defaultView?.requestAnimationFrame;
  if (typeof raf === 'function') return new Promise(resolve => { raf(() => resolve()); });
  return new Promise(resolve => { setTimeout(resolve, 0); });
}

export function createHomeReplyJump(presentation: NativePresentation, sessions?: Pick<ISessions, 'binding'>) {
  let disposed = false;
  let activeToken = 0;
  let cancelPending: (() => void) | undefined;
  let highlighted: HTMLElement | undefined;
  let highlightTimer: ReturnType<typeof setTimeout> | undefined;

  const clearHighlight = () => {
    if (highlightTimer !== undefined) { clearTimeout(highlightTimer); highlightTimer = undefined; }
    highlighted?.removeAttribute(JUMP_HIGHLIGHT_ATTR);
    highlighted = undefined;
  };

  const applyHighlight = (row: HTMLElement) => {
    clearHighlight();
    if (row.hasAttribute(JUMP_HIGHLIGHT_ATTR)) row.removeAttribute(JUMP_HIGHLIGHT_ATTR);
    void row.offsetWidth;
    row.setAttribute(JUMP_HIGHLIGHT_ATTR, '');
    highlighted = row;
    highlightTimer = setTimeout(() => {
      if (highlighted === row) clearHighlight();
    }, JUMP_HIGHLIGHT_MS);
  };

  const resolveRow = (doc: Document, sessionId: string, seq: number) => {
    const owner = currentHomeHistory(doc, presentation, sessionId);
    const key = owner && presentation.messageMetadata.keyForSequence(sessionId, seq);
    const row = owner && key ? findHomeMessageRow(owner, key) : undefined;
    return owner && row ? { owner, row } : undefined;
  };

  const scrollAndHighlight = (doc: Document, owner: HTMLElement, row: HTMLElement) => {
    const behavior: ScrollBehavior = nativeMotionPolicy.reduced(doc) ? 'auto' : 'smooth';
    const scroller = findScrollContainer(owner, row);
    if (scroller) {
      const scrollerRect = scroller.getBoundingClientRect();
      const rowRect = row.getBoundingClientRect();
      const composerSeat = owner.querySelector<HTMLElement>('[data-conversation-region="composer"], [data-composer-seat]')
        ?? doc.querySelector<HTMLElement>('[data-conversation-region="composer"], [data-composer-seat]');
      const composerTop = composerSeat?.getBoundingClientRect().top;
      const visibleBottom = composerTop !== undefined && composerTop > scrollerRect.top
        ? Math.min(scrollerRect.bottom, composerTop)
        : scrollerRect.bottom;
      const visibleHeight = Math.max(0, visibleBottom - scrollerRect.top);
      const topOffset = Math.min(72, Math.max(40, visibleHeight * 0.16));
      const floor = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      const rawTarget = scroller.scrollTop + (rowRect.top - scrollerRect.top) - topOffset;
      const targetTop = Math.max(0, floor > 0 ? Math.min(floor, rawTarget) : rawTarget);
      if (behavior === 'auto' || typeof scroller.scrollTo !== 'function') {
        scroller.scrollTop = targetTop;
      } else {
        scroller.scrollTo({ top: targetTop, behavior });
      }
    } else if (typeof row.scrollIntoView === 'function') {
      row.scrollIntoView({ block: 'start', behavior });
    }
    applyHighlight(row);
  };

  const jump = async (doc: Document, sessionId: string | undefined, reference: HomeReplyReference) => {
    if (disposed || !sessionId || reference.sessionId !== sessionId) return;
    const seq = replyMessageSeq(sessionId, reference.messageId);
    if (seq === undefined) return;
    cancelPending?.();
    const token = ++activeToken;
    const immediate = resolveRow(doc, sessionId, seq);
    if (immediate) {
      scrollAndHighlight(doc, immediate.owner, immediate.row);
      return;
    }
    const session = sessions?.binding?.(sessionId as SessionId)?.session;
    const snap = session?.getSnapshot?.();
    if (!session || snap?.openState !== 'open' || !snap.hasMore) return;
    let cancelled = false;
    const abort = () => {
      if (cancelled) return;
      cancelled = true;
      cleanup();
    };
    const onIntent = (event: Event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('[data-worka-user-reply-quote], [data-conversation-region="composer"]')) return;
      if (event.type === 'keydown' && (!(event instanceof (doc.defaultView?.KeyboardEvent ?? KeyboardEvent)) || !JUMP_SCROLL_KEYS.has((event as KeyboardEvent).key))) return;
      abort();
    };
    const cleanup = () => {
      doc.removeEventListener('wheel', onIntent, true);
      doc.removeEventListener('touchmove', onIntent, true);
      doc.removeEventListener('pointerdown', onIntent, true);
      doc.removeEventListener('keydown', onIntent, true);
      if (cancelPending === abort) cancelPending = undefined;
    };
    cancelPending = abort;
    doc.addEventListener('wheel', onIntent, { capture: true, passive: true });
    doc.addEventListener('touchmove', onIntent, { capture: true, passive: true });
    doc.addEventListener('pointerdown', onIntent, { capture: true, passive: true });
    doc.addEventListener('keydown', onIntent, { capture: true, passive: true });
    try {
      await session.loadThrough(seq);
      for (let attempt = 0; attempt < 12; attempt++) {
        if (disposed || cancelled || token !== activeToken || presentation.getSnapshot().historySessionId !== sessionId) return;
        const resolved = resolveRow(doc, sessionId, seq);
        if (resolved) {
          await nextFrame(doc);
          if (disposed || cancelled || token !== activeToken || presentation.getSnapshot().historySessionId !== sessionId) return;
          const settled = resolveRow(doc, sessionId, seq) ?? resolved;
          scrollAndHighlight(doc, settled.owner, settled.row);
          return;
        }
        await nextFrame(doc);
      }
    } catch {
      // Failed page loads are surfaced by native session openError; never throw from click.
    } finally {
      cleanup();
    }
  };

  return {
    jump,
    dispose() {
      disposed = true;
      activeToken++;
      cancelPending?.();
      clearHighlight();
    },
  };
}

const SKIP_PREVIEW_TAGS = new Set(['STYLE', 'SCRIPT', 'TEMPLATE', 'NOSCRIPT', 'SVG']);
const BLOCK_PREVIEW_TAGS = new Set([
  'P', 'LI', 'UL', 'OL', 'DIV', 'PRE', 'BLOCKQUOTE', 'HR', 'BR',
  'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
]);

function extractPreviewText(node: Node, parts: string[]) {
  if (node.nodeType === 3) {
    if (node.nodeValue) parts.push(node.nodeValue);
    return;
  }
  if (node.nodeType !== 1) return;
  const element = node as Element;
  if (SKIP_PREVIEW_TAGS.has(element.tagName) || element.hasAttribute('hidden') || element.getAttribute('aria-hidden') === 'true') return;
  const block = BLOCK_PREVIEW_TAGS.has(element.tagName);
  if (block) parts.push(' ');
  for (let child = element.firstChild; child; child = child.nextSibling) extractPreviewText(child, parts);
  if (block) parts.push(' ');
}

/** An explicit footer action can address its original row even after scrolling its text above the viewport. */
export function selectedHomeReply(document: Document, state: NativePresentation, sessionId: string, key: string) {
  const owner = currentHomeHistory(document, state, sessionId);
  const row = owner && Array.from(owner.querySelectorAll<HTMLElement>('[data-chat-flow-kind]'))
    .find(item => (item.dataset.chatNodeKey ?? item.dataset.chatFlowKey) === key);
  if (!row || row.closest('[data-worka-history-readonly], [data-worka-mascot-message-buried], [inert]')) return;
  const message = state.messageMetadata.get(sessionId, key);
  if (!message || message.kind === 'failure') return;
  const body = row.querySelector<HTMLElement>('[data-slot="conversation.chat.node"], [data-worka-home-notice]') ?? row;
  const parts: string[] = [];
  extractPreviewText(body, parts);
  const preview = (parts.join('') || body.innerText || body.textContent || '').replace(/\s+/gu, ' ').trim();
  if (!preview) return;
  return { reference: { sessionId, messageId: `message:${sessionId}:${message.seq}` }, preview: Array.from(preview).slice(0, 240).join('') };
}

/** Use the native row's original event identity, never its title or rendered text. */
export function visibleHomeReply(document: Document, state: NativePresentation, sessionId: string, selectedOnly = false): HomeReplyReference | undefined {
  const owner = currentHomeHistory(document, state, sessionId);
  if (!owner) return;
  const window = document.defaultView;
  if (!window) return;
  const readable = (row: HTMLElement): boolean => {
    if (!owner.contains(row) || row.closest('[data-worka-history-readonly], [data-worka-mascot-message-buried], [inert]')) return false;
    const content = row.querySelector<HTMLElement>('[data-slot="conversation.chat.node"], [data-worka-home-notice]') ?? row;
    const style = window.getComputedStyle(content), rect = content.getBoundingClientRect();
    if (style.display === 'none' || style.visibility === 'hidden' || style.contentVisibility === 'hidden' || style.opacity === '0'
      || rect.width <= 0 || rect.height <= 0 || rect.bottom <= 0 || rect.top >= window.innerHeight || rect.right <= 0 || rect.left >= window.innerWidth) return false;
    for (let ancestor = content.parentElement; ancestor; ancestor = ancestor.parentElement) {
      const css = window.getComputedStyle(ancestor);
      if (css.display === 'none' || css.opacity === '0' || css.contentVisibility === 'hidden') return false;
      if (/(auto|scroll|hidden|clip)/.test(css.overflowY) && css.display !== 'contents') {
        const clip = ancestor.getBoundingClientRect();
        if (clip.height > 0 && (rect.bottom <= clip.top || rect.top >= clip.bottom)) return false;
      }
    }
    return true;
  };
  const reference = (row: HTMLElement | null) => {
    if (!row || !readable(row)) return;
    const message = state.messageMetadata.get(sessionId, row.dataset.chatNodeKey ?? row.dataset.chatFlowKey);
    if (!message || message.kind === 'failure') return;
    return { sessionId, messageId: `message:${sessionId}:${message.seq}` };
  };
  const selection = document.getSelection();
  if (selection && !selection.isCollapsed && selection.anchorNode && selection.focusNode) {
    const element = (node: Node) => node.nodeType === 1 ? node as Element : node.parentElement;
    const start = element(selection.anchorNode)?.closest<HTMLElement>('[data-chat-flow-kind]');
    const end = element(selection.focusNode)?.closest<HTMLElement>('[data-chat-flow-kind]');
    if (start && start === end) { const chosen = reference(start); if (chosen) return chosen; }
  }
  if (selectedOnly) return;
  const rows = owner.querySelectorAll<HTMLElement>('[data-chat-flow-kind="assistant-step"], [data-chat-flow-kind="worka-home-notice"]');
  for (let index = rows.length - 1; index >= 0; index--) {
    const value = reference(rows[index]!);
    if (value) return value;
  }
}
