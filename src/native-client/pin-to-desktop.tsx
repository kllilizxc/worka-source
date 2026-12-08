import { useEffect, useState } from 'react';
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type { NativePinOriginRect, NativePinToDesktopPayload } from '../native-conversation-contract';
import { assistantUserText } from '../home-notebook-user-projection';
import { briefReply } from '../reply-fold';

function cleanPinnedMessageText(raw: string): string {
  const projected = assistantUserText(raw, true).trim();
  if (projected) return briefReply(projected).trim();
  const answerMatch = /^[ \t]*<worka:answer>[ \t]*\r?\n?/m.exec(raw);
  if (answerMatch) {
    const tail = assistantUserText(raw.slice(answerMatch.index + answerMatch[0].length), true).trim();
    if (tail) return briefReply(tail).trim();
  }
  return briefReply(raw).trim();
}
import { useNativeCopy } from './messages';

export type NativePinHandler = (sessionId: string, payload: NativePinToDesktopPayload) => void;

function normalizeMessageId(messageId: unknown): string | undefined {
  if (typeof messageId !== 'string') return undefined;
  const trimmed = messageId.trim();
  return trimmed ? trimmed.slice(0, 256) : undefined;
}

export function measureHostOriginRect(element: Element | null | undefined): NativePinOriginRect | undefined {
  if (!element || typeof element.getBoundingClientRect !== 'function') return undefined;
  const box = element.getBoundingClientRect();
  if (!Number.isFinite(box.left) || !Number.isFinite(box.top) || !Number.isFinite(box.width) || !Number.isFinite(box.height)
    || box.width <= 0 || box.height <= 0) {
    return undefined;
  }
  let offsetLeft = 0;
  let offsetTop = 0;
  try {
    const frameRect = element.ownerDocument?.defaultView?.frameElement?.getBoundingClientRect();
    if (frameRect && Number.isFinite(frameRect.left) && Number.isFinite(frameRect.top)) {
      offsetLeft = frameRect.left;
      offsetTop = frameRect.top;
    }
  } catch {
    // Cross-origin frames keep their own coordinates.
  }
  return {
    left: Math.round(offsetLeft + box.left),
    top: Math.round(offsetTop + box.top),
    width: Math.round(box.width),
    height: Math.round(box.height),
  };
}

const pinIcon = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 17v5" />
    <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
  </svg>
);

const checkIcon = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M20 6 9 17l-5-5" />
  </svg>
);

const MAX_PIN_IMAGES = 12;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function collectImagesFromRoot(root: Element | null | undefined): Array<{ src: string; alt?: string }> {
  if (!root) return [];
  const seen = new Set<string>();
  const images: Array<{ src: string; alt?: string }> = [];
  for (const img of root.querySelectorAll<HTMLImageElement>('img')) {
    if (img.closest('[data-worka-reply-action], [data-worka-pin-action], [data-worka-object-tag-icon]')) continue;
    const src = img.currentSrc || img.getAttribute('src') || '';
    if (!src || seen.has(src)) continue;
    seen.add(src);
    const alt = img.alt?.trim();
    images.push({ src, ...(alt ? { alt: alt.slice(0, 1024) } : {}) });
    if (images.length >= MAX_PIN_IMAGES) break;
  }
  return images;
}

export function extractUserContentText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === 'string') {
      if (part.trim()) parts.push(part);
    } else if (isRecord(part) && part.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
      parts.push(part.text);
    }
  }
  return parts.join('\n').trim();
}

export function extractAssistantMessageFromEvents(
  sessions: Pick<ISessions, 'binding'> | undefined,
  sessionId: string,
  messageId: string,
): string | undefined {
  const entries = sessions?.binding?.(sessionId as SessionId)?.eventSource?.getSnapshot()?.entries;
  if (!entries?.length) return undefined;

  const seqMatch = /^message:[^:]+:(\d+)$/.exec(messageId);
  const targetSeq = seqMatch ? Number(seqMatch[1]) : undefined;

  for (let index = entries.length - 1; index >= 0; index--) {
    const event = entries[index]?.event;
    if (!event || event.type !== 'assistant/message') continue;
    const rawData: unknown = event.data;
    const data = isRecord(rawData) ? rawData : undefined;
    if (!data) continue;
    const msg = isRecord(data.message) ? data.message : undefined;
    const matched = data.messageId === messageId
      || data.id === messageId
      || msg?.id === messageId
      || (targetSeq !== undefined && Number(event.seq) === targetSeq);
    if (!matched) continue;
    const content = msg?.content ?? data.content;
    if (typeof content === 'string') {
      const cleaned = cleanPinnedMessageText(content);
      if (cleaned) return cleaned;
    } else if (Array.isArray(content)) {
      const text = content
        .filter(block => isRecord(block) && block.type === 'text' && typeof block.text === 'string')
        .map(block => String((block as { text: string }).text))
        .join('\n');
      const cleaned = cleanPinnedMessageText(text);
      if (cleaned) return cleaned;
    }
  }
  return undefined;
}

function findAssistantContentRoots(button: HTMLElement): HTMLElement[] {
  const turnTail = button.closest<HTMLElement>('[data-turn-tail]');
  const turn = turnTail?.dataset.turnTail;
  const flow = button.closest<HTMLElement>('[data-chat-flow]') ?? button.closest<HTMLElement>('[data-conversation-content]');
  if (turn && flow) {
    const steps = Array.from(flow.querySelectorAll<HTMLElement>(`[data-chat-turn="${CSS.escape(turn)}"][data-chat-flow-kind="assistant-step"]`))
      .filter(el => el.dataset.chatGroupPart !== 'reasoning' && !el.hasAttribute('hidden'));
    if (steps.length > 0) return steps;
  }
  const row = button.closest<HTMLElement>('[data-chat-flow-kind]');
  if (row) {
    const prev = row.previousElementSibling;
    if (prev instanceof HTMLElement && prev.dataset.chatFlowKind === 'assistant-step') return [prev];
    return [row];
  }
  return [];
}

function extractTextFromElement(element: Element): string {
  const clone = element.cloneNode(true) as Element;
  for (const skip of clone.querySelectorAll('[data-worka-reply-action], [data-worka-pin-action], [data-turn-tail], [data-clock], style, script, svg')) {
    skip.remove();
  }
  return (clone.textContent ?? '').replace(/\n{3,}/g, '\n\n').trim();
}

export function buildAssistantPinPayload(
  sessions: Pick<ISessions, 'binding'> | undefined,
  sessionId: string,
  messageId: string,
  button: HTMLElement,
): NativePinToDesktopPayload | undefined {
  const roots = findAssistantContentRoots(button);
  const images: Array<{ src: string; alt?: string }> = [];
  const seen = new Set<string>();
  for (const root of roots) {
    for (const image of collectImagesFromRoot(root)) {
      if (seen.has(image.src)) continue;
      seen.add(image.src);
      images.push(image);
      if (images.length >= MAX_PIN_IMAGES) break;
    }
  }
  const fromEvents = extractAssistantMessageFromEvents(sessions, sessionId, messageId);
  const fromDom = roots.map(extractTextFromElement).filter(Boolean).join('\n\n').trim();
  const text = (fromEvents || fromDom).slice(0, 100_000);
  if (!text && images.length === 0) return undefined;
  const normalizedId = normalizeMessageId(messageId);
  const originRect = measureHostOriginRect(roots[roots.length - 1] ?? button);
  return {
    kind: !text && images.length > 0 ? 'image' : 'message',
    ...(text ? { text } : {}),
    ...(images.length > 0 ? { images } : {}),
    ...(normalizedId ? { messageId: normalizedId } : {}),
    role: 'assistant',
    ...(originRect ? { originRect } : {}),
  };
}

export function buildUserPinPayload(
  content: unknown,
  messageId: string | undefined,
  button: HTMLElement,
  rowRoot?: HTMLElement | null,
): NativePinToDesktopPayload | undefined {
  const row = rowRoot
    ?? button.closest<HTMLElement>('[data-worka-user-pin-host]')
    ?? button.closest<HTMLElement>('[data-chat-flow-kind]');
  const images = collectImagesFromRoot(row);
  const rawText = extractUserContentText(content);
  const domText = !rawText && row ? extractTextFromElement(row) : '';
  const text = (rawText || domText).slice(0, 100_000);
  if (!text && images.length === 0) return undefined;
  const normalizedId = normalizeMessageId(messageId);
  const bubble = row?.querySelector<HTMLElement>('[data-slot="conversation.chat.user.content"]')
    ?? (row?.firstElementChild instanceof HTMLElement ? row.firstElementChild : null)
    ?? button;
  const originRect = measureHostOriginRect(bubble);
  return {
    kind: !text && images.length > 0 ? 'image' : 'message',
    ...(text ? { text } : {}),
    ...(images.length > 0 ? { images } : {}),
    ...(normalizedId ? { messageId: normalizedId } : {}),
    role: 'user',
    ...(originRect ? { originRect } : {}),
  };
}

export function buildNoticePinPayload(
  text: string,
  messageId: string | undefined,
  button: HTMLElement,
): NativePinToDesktopPayload | undefined {
  const cleaned = text.trim().slice(0, 100_000);
  if (!cleaned) return undefined;
  const normalizedId = normalizeMessageId(messageId);
  const originRect = measureHostOriginRect(button.closest<HTMLElement>('[data-worka-home-notice]') ?? button);
  return {
    kind: 'message',
    text: cleaned,
    ...(normalizedId ? { messageId: normalizedId } : {}),
    role: 'notice',
    ...(originRect ? { originRect } : {}),
  };
}

export function PinMessageAction({ onPin, resolvePayload }: {
  onPin: NativePinHandler;
  resolvePayload: (button: HTMLElement) => { sessionId: string; payload: NativePinToDesktopPayload } | undefined;
}) {
  const m = useNativeCopy();
  const [pinned, setPinned] = useState(false);

  useEffect(() => {
    if (!pinned) return;
    const timer = setTimeout(() => setPinned(false), 1800);
    return () => clearTimeout(timer);
  }, [pinned]);

  return (
    <button
      type="button"
      data-worka-pin-action=""
      data-pinned={pinned || undefined}
      aria-label={pinned ? m.pinnedToDesktop : m.pinToDesktop}
      title={pinned ? m.pinnedToDesktop : m.pinToDesktop}
      onClick={event => {
        if (event.currentTarget.closest('[data-worka-history-readonly], [data-worka-mascot-message-buried], [inert]')) return;
        const resolved = resolvePayload(event.currentTarget);
        if (!resolved) return;
        onPin(resolved.sessionId, resolved.payload);
        setPinned(true);
      }}
    >
      {pinned ? checkIcon : pinIcon}
    </button>
  );
}
