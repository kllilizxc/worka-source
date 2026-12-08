import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { Context } from '@deepseek-ai/cordis';
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment';
import type { ChatConversationViewNode } from '@deepseek-ai/dsh-client-ui-chat/client';
import type {
  ConversationDisplayProjection,
  ConversationNodeContext,
  ConversationViewNode,
  MessageImageLoader,
  MessageImageSource,
  MessageImagesOwnerProps,
} from '@deepseek-ai/dsh-client-ui-conversation/client';
import {
  createPreviewWheelStepper,
  stepPreviewIndex,
  type PreviewImageItem,
} from '../shared/image-preview-navigation';
import { bindImagePreviewGroup } from './image-preview';
import { useNativeCopy } from './messages';

const STACK_STYLE_ID = 'worka-message-image-stack-style';

const MESSAGE_IMAGE_STACK_CSS = `
[data-worka-image-single] {
  display: flex;
  max-width: 100%;
}
[data-worka-image-single][data-align="start"] {
  justify-content: flex-start;
  align-self: flex-start;
}
[data-worka-image-single][data-align="end"] {
  justify-content: flex-end;
  align-self: flex-end;
}
[data-worka-image-button] {
  position: relative;
  display: grid;
  place-items: center;
  flex: none;
  min-width: var(--ui-touch);
  min-height: var(--ui-touch);
  max-width: 100%;
  padding: 0;
  border: 1px solid var(--ui-hairline);
  border-radius: var(--ui-radius-lg);
  background: var(--ui-surface-subtle);
  color: var(--muted-foreground);
  box-shadow: var(--shadow-card);
  cursor: zoom-in;
  overflow: hidden;
  box-sizing: border-box;
  transition: transform var(--ui-duration-fast) var(--ui-ease-out), box-shadow var(--ui-duration-fast) ease;
}
[data-worka-image-button][data-variant="tile"] {
  width: var(--ui-tile-hero);
  height: var(--ui-tile-hero);
}
[data-worka-image-button][data-variant="thumbnail"] {
  width: var(--ui-tile-xl);
  height: var(--ui-tile-xl);
  padding: 2px;
  border-radius: var(--ui-radius-md);
}
[data-worka-image-button] > img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}
[data-worka-image-button][data-variant="thumbnail"] > img {
  object-fit: contain;
}
[data-worka-image-status] {
  padding: 8px 12px;
  font-size: var(--ui-text-small);
  line-height: 1.4;
  color: var(--muted-foreground);
  text-align: center;
}
[data-worka-image-error] {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  max-width: 240px;
  min-width: var(--ui-touch);
  min-height: var(--ui-touch);
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--destructive) 28%, transparent);
  border-radius: var(--ui-radius-md);
  background: color-mix(in srgb, var(--destructive) 8%, var(--background));
  color: var(--destructive);
  font: inherit;
  font-size: var(--ui-text-small);
  cursor: pointer;
  box-sizing: border-box;
}
[data-worka-image-stack] {
  position: relative;
  display: inline-flex;
  max-width: 100%;
  padding: 12px 24px 4px 2px;
  box-sizing: border-box;
  isolation: isolate;
  vertical-align: top;
}
[data-worka-image-stack][data-align="start"] {
  align-self: flex-start;
}
[data-worka-image-stack][data-align="end"] {
  align-self: flex-end;
  padding: 12px 2px 4px 24px;
}
[data-worka-stack-stage] {
  position: relative;
  display: inline-grid;
  max-width: 100%;
}
[data-worka-stack-layer] {
  position: absolute;
  inset: 0;
  border: 1px solid var(--ui-hairline);
  border-radius: var(--ui-radius-lg);
  background: var(--card, var(--background));
  box-shadow: var(--shadow-card);
  overflow: hidden;
  pointer-events: none;
  box-sizing: border-box;
  transform-origin: 50% 85%;
  transition: transform var(--ui-duration) var(--ui-ease-out), opacity var(--ui-duration-fast) ease;
}
[data-worka-stack-layer="1"] {
  z-index: 1;
  opacity: .9;
  transform: translate3d(10px, -5px, 0) rotate(4deg) scale(.95);
}
[data-worka-stack-layer="2"] {
  z-index: 0;
  opacity: .74;
  transform: translate3d(18px, -9px, 0) rotate(7.5deg) scale(.9);
}
[data-worka-image-stack][data-align="end"] [data-worka-stack-layer="1"],
[data-worka-dom-stack-head][data-worka-dom-stack-align="end"] [data-worka-stack-layer="1"] {
  transform: translate3d(-10px, -5px, 0) rotate(-4deg) scale(.95);
}
[data-worka-image-stack][data-align="end"] [data-worka-stack-layer="2"],
[data-worka-dom-stack-head][data-worka-dom-stack-align="end"] [data-worka-stack-layer="2"] {
  transform: translate3d(-18px, -9px, 0) rotate(-7.5deg) scale(.9);
}
[data-worka-stack-layer] > img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}
[data-worka-stack-layer]::after {
  content: "";
  position: absolute;
  inset: 0;
  background: color-mix(in srgb, var(--background) 20%, transparent);
  pointer-events: none;
}
[data-worka-stack-layer="2"]::after {
  background: color-mix(in srgb, var(--background) 36%, transparent);
}
[data-worka-stack-trigger] {
  position: relative;
  z-index: 2;
  display: grid;
  place-items: center;
  max-width: 100%;
  padding: 0;
  border: 1px solid var(--ui-hairline);
  border-radius: var(--ui-radius-lg);
  background: var(--card, var(--background));
  color: var(--foreground);
  box-shadow: var(--shadow-card);
  cursor: zoom-in;
  overflow: hidden;
  box-sizing: border-box;
  transition: transform var(--ui-duration) var(--ui-ease-out), box-shadow var(--ui-duration-fast) ease;
}
[data-worka-stack-trigger] > img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}
[data-worka-stack-badge] {
  position: absolute;
  right: 8px;
  bottom: 8px;
  z-index: 3;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  padding: 0 8px;
  border-radius: var(--ui-radius-pill);
  background: var(--ui-material-float);
  -webkit-backdrop-filter: var(--ui-material-blur);
  backdrop-filter: var(--ui-material-blur);
  color: var(--foreground);
  box-shadow: var(--shadow-card);
  font-size: var(--ui-text-caption);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  line-height: 1;
  pointer-events: none;
  user-select: none;
  -webkit-user-select: none;
}
[data-worka-stack-badge] > svg {
  flex: none;
}
[data-worka-dom-stack-hidden] {
  display: none !important;
}
[data-worka-dom-stack-head] {
  position: relative !important;
  display: inline-flex !important;
  width: fit-content !important;
  max-width: 100% !important;
  margin-inline: 0 !important;
  padding: 12px 24px 4px 2px !important;
  box-sizing: border-box !important;
  isolation: isolate;
  vertical-align: top;
}
[data-worka-dom-stack-head][data-worka-dom-stack-align="end"] {
  align-self: flex-end;
  margin-inline-start: auto !important;
  padding: 12px 2px 4px 24px !important;
}
[data-worka-dom-stack-head] > button:not([data-worka-dom-stack-hidden]) {
  position: relative;
  z-index: 2;
  display: grid !important;
  place-items: center;
  width: 196px !important;
  height: 152px !important;
  max-width: 100% !important;
  padding: 0 !important;
  border: 1px solid var(--ui-hairline) !important;
  border-radius: var(--ui-radius-lg) !important;
  background: var(--card, var(--background)) !important;
  box-shadow: var(--shadow-card) !important;
  overflow: hidden !important;
  cursor: zoom-in;
  box-sizing: border-box;
  transition: transform var(--ui-duration) var(--ui-ease-out), box-shadow var(--ui-duration-fast) ease;
}
[data-worka-dom-stack-head] > button:not([data-worka-dom-stack-hidden]) > img {
  display: block !important;
  width: 100% !important;
  height: 100% !important;
  max-width: none !important;
  max-height: none !important;
  margin: 0 !important;
  border-radius: 0 !important;
  object-fit: cover !important;
  object-position: center top;
}
[data-worka-dom-stack-chrome] {
  position: absolute;
  inset: 12px 24px 4px 2px;
  pointer-events: none;
}
[data-worka-dom-stack-head][data-worka-dom-stack-align="end"] > [data-worka-dom-stack-chrome] {
  inset: 12px 2px 4px 24px;
}
:is([data-worka-image-button], [data-worka-stack-trigger], [data-worka-image-error], [data-worka-dom-stack-head] > button):focus-visible {
  outline: var(--ui-ring-focus);
  outline-offset: 2px;
}
@media (hover: hover) and (prefers-reduced-motion: no-preference) {
  [data-worka-image-button]:hover {
    transform: translate3d(0, -1px, 0);
    box-shadow: var(--shadow-card-hover);
  }
  [data-worka-stack-stage]:hover > [data-worka-stack-trigger],
  [data-worka-dom-stack-head]:hover > button:not([data-worka-dom-stack-hidden]) {
    transform: translate3d(0, -1.5px, 0);
    box-shadow: var(--shadow-card-hover);
  }
  [data-worka-stack-stage]:hover > [data-worka-stack-layer="1"],
  [data-worka-dom-stack-head]:not([data-worka-dom-stack-align="end"]):hover [data-worka-stack-layer="1"] {
    transform: translate3d(13px, -7px, 0) rotate(5.5deg) scale(.955);
  }
  [data-worka-stack-stage]:hover > [data-worka-stack-layer="2"],
  [data-worka-dom-stack-head]:not([data-worka-dom-stack-align="end"]):hover [data-worka-stack-layer="2"] {
    transform: translate3d(23px, -12px, 0) rotate(9.5deg) scale(.91);
  }
  [data-worka-image-stack][data-align="end"] [data-worka-stack-stage]:hover > [data-worka-stack-layer="1"],
  [data-worka-dom-stack-head][data-worka-dom-stack-align="end"]:hover [data-worka-stack-layer="1"] {
    transform: translate3d(-13px, -7px, 0) rotate(-5.5deg) scale(.955);
  }
  [data-worka-image-stack][data-align="end"] [data-worka-stack-stage]:hover > [data-worka-stack-layer="2"],
  [data-worka-dom-stack-head][data-worka-dom-stack-align="end"]:hover [data-worka-stack-layer="2"] {
    transform: translate3d(-23px, -12px, 0) rotate(-9.5deg) scale(.91);
  }
}
@media (prefers-reduced-motion: reduce) {
  [data-worka-image-button],
  [data-worka-stack-trigger],
  [data-worka-stack-layer],
  [data-worka-dom-stack-head] > button {
    transition: none;
  }
}
dialog[data-worka-standalone-lightbox] {
  position: fixed;
  inset: 0;
  width: 100vw;
  height: 100dvh;
  max-width: none;
  max-height: none;
  margin: 0;
  padding: var(--ui-gutter);
  border: 0;
  background: transparent;
  box-sizing: border-box;
}
dialog[data-worka-standalone-lightbox]::backdrop {
  background: var(--ui-scrim);
  -webkit-backdrop-filter: var(--ui-scrim-filter);
  backdrop-filter: var(--ui-scrim-filter);
}
[data-worka-standalone-lightbox-body] {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
}
[data-worka-standalone-lightbox-body] > img {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  border-radius: var(--ui-radius-lg);
  background: var(--background);
  box-shadow: var(--shadow-popover);
}
[data-worka-standalone-lightbox-control] {
  position: absolute;
  display: grid;
  place-items: center;
  width: var(--ui-touch);
  height: var(--ui-touch);
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: var(--ui-material-float);
  -webkit-backdrop-filter: var(--ui-material-blur);
  backdrop-filter: var(--ui-material-blur);
  color: var(--foreground);
  box-shadow: var(--shadow-card);
  cursor: pointer;
}
[data-worka-standalone-lightbox-control]:disabled {
  opacity: .45;
  cursor: not-allowed;
}
[data-worka-standalone-lightbox-control]:focus-visible {
  outline: var(--ui-ring-focus);
  outline-offset: 2px;
}
[data-worka-standalone-lightbox-control="close"] {
  top: 0;
  right: 0;
}
[data-worka-standalone-lightbox-control="prev"] {
  left: 0;
  top: 50%;
  translate: 0 -50%;
}
[data-worka-standalone-lightbox-control="next"] {
  right: 0;
  top: 50%;
  translate: 0 -50%;
}
[data-worka-standalone-lightbox-counter] {
  position: absolute;
  bottom: 0;
  left: 50%;
  translate: -50% 0;
  display: inline-flex;
  align-items: center;
  height: var(--ui-control);
  padding: 0 12px;
  border-radius: var(--ui-radius-pill);
  background: var(--ui-material-float);
  -webkit-backdrop-filter: var(--ui-material-blur);
  backdrop-filter: var(--ui-material-blur);
  color: var(--foreground);
  box-shadow: var(--shadow-card);
  font-size: var(--ui-text-small);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
`;

export function ensureMessageImageStackStyles(doc: Document | undefined = typeof document === 'undefined' ? undefined : document): void {
  if (!doc || doc.getElementById(STACK_STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STACK_STYLE_ID;
  style.textContent = MESSAGE_IMAGE_STACK_CSS;
  doc.head.appendChild(style);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function isInvisibleBetweenImages(block: unknown): boolean {
  if (block === undefined) return true;
  if (!isRecord(block)) return false;
  if (block.kind === 'image' || block.kind === 'reasoning' || block.kind === 'tool-call') return true;
  if (block.kind === 'text' && typeof block.text === 'string' && block.text.trim() === '') return true;
  return false;
}

/**
 * Coalesce consecutive `image` blocks in an assistant step when separated only by
 * blocks that produce no prose in the response bubble (`reasoning`, `tool-call`,
 * or empty `text`). Preserves exact array length, reasoning order, and prose boundaries.
 */
export function coalesceAssistantImageBlocks<T>(blocks: readonly T[]): readonly T[] {
  let changed = false;
  const out = blocks.slice();
  let i = 0;
  while (i < out.length) {
    if (!isInvisibleBetweenImages(out[i])) {
      i++;
      continue;
    }
    const start = i;
    const images: T[] = [];
    const others: T[] = [];
    let firstImageOffset = -1;
    let nonImageAfterImage = false;
    while (i < out.length && isInvisibleBetweenImages(out[i])) {
      const item = out[i]!;
      const raw: unknown = item;
      if (isRecord(raw) && raw.kind === 'image') {
        if (firstImageOffset < 0) firstImageOffset = i - start;
        images.push(item);
      } else {
        if (firstImageOffset >= 0) nonImageAfterImage = true;
        others.push(item);
      }
      i++;
    }
    if (images.length >= 2 && nonImageAfterImage && others.length > 0) {
      changed = true;
      let cursor = start;
      for (const other of others) out[cursor++] = other;
      for (const img of images) out[cursor++] = img;
    }
  }
  return changed ? out : blocks;
}

interface Dimensions {
  readonly width: number;
  readonly height: number;
}

function dimensionsOf(image: MessageImageSource): Dimensions | undefined {
  if ('attachment' in image) {
    const att = image.attachment as ImageAttachmentRef & { width?: number; height?: number };
    return typeof att.width === 'number' && att.width > 0 && typeof att.height === 'number' && att.height > 0
      ? { width: att.width, height: att.height }
      : undefined;
  }
  return typeof image.preview.width === 'number' && image.preview.width > 0
    && typeof image.preview.height === 'number' && image.preview.height > 0
    ? { width: image.preview.width, height: image.preview.height }
    : undefined;
}

export function singleImageFit(dimensions: Dimensions | undefined): { width: number; height: number; objectPosition: string } {
  if (!dimensions) return { width: 220, height: 165, objectPosition: 'center' };
  const natural = dimensions.width / dimensions.height;
  const ratio = Math.min(4, Math.max(0.25, natural));
  const box = ratio >= 1 ? { width: 240, height: 240 / ratio } : { width: 240 * ratio, height: 240 };
  const scale = Math.min(1, dimensions.width / box.width, dimensions.height / box.height);
  return {
    width: Math.max(44, Math.round(box.width * scale)),
    height: Math.max(44, Math.round(box.height * scale)),
    objectPosition: natural < 0.25 ? 'center top' : natural > 4 ? 'left center' : 'center',
  };
}

export function stackCardFit(dimensions: Dimensions | undefined): { width: number; height: number; objectPosition: string } {
  if (!dimensions) return { width: 196, height: 152, objectPosition: 'center top' };
  const natural = dimensions.width / dimensions.height;
  const ratio = Math.min(1.55, Math.max(0.65, natural));
  const maxEdge = ratio >= 0.88 && ratio <= 1.14 ? 184 : 208;
  const box = ratio >= 1 ? { width: maxEdge, height: maxEdge / ratio } : { width: maxEdge * ratio, height: maxEdge };
  const scale = Math.min(1, Math.max(96 / Math.min(box.width, box.height), Math.min(dimensions.width / box.width, dimensions.height / box.height)));
  const clampedScale = Math.min(1, scale);
  return {
    width: Math.max(96, Math.round(box.width * clampedScale)),
    height: Math.max(96, Math.round(box.height * clampedScale)),
    objectPosition: natural < 0.65 ? 'center top' : natural > 1.8 ? 'left center' : 'center',
  };
}

function labelOf(image: MessageImageSource, fallback: string): string {
  if ('attachment' in image) return image.label ?? image.attachment.name ?? fallback;
  return image.preview.name ?? fallback;
}

function keyOf(image: MessageImageSource, index: number): string {
  return 'attachment' in image ? `${image.attachment.attachmentId}:${index}` : `${image.preview.url}:${index}`;
}

function StackCardsIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2" y="4" width="9.5" height="9.5" rx="2" />
      <path d="M5.5 2.2H12a2 2 0 0 1 2 2v6.5" />
    </svg>
  );
}

function StandaloneLightbox({
  items,
  initialIndex,
  onClose,
}: {
  readonly items: readonly PreviewImageItem[];
  readonly initialIndex: number;
  readonly onClose: () => void;
}) {
  const copy = useNativeCopy();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const stepper = useMemo(() => createPreviewWheelStepper(), []);
  const [index, setIndex] = useState(() => Math.max(0, Math.min(items.length - 1, initialIndex)));

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open && typeof dialog.showModal === 'function') {
      try { dialog.showModal(); } catch { dialog.setAttribute('open', ''); }
    }
    const onWheel = (event: WheelEvent) => {
      if (items.length <= 1) return;
      event.preventDefault();
      const delta = stepper.step(event);
      if (delta !== 0) setIndex(cur => stepPreviewIndex(cur, items.length, delta));
    };
    dialog.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      dialog.removeEventListener('wheel', onWheel);
      if (dialog.open && typeof dialog.close === 'function') {
        try { dialog.close(); } catch { dialog.removeAttribute('open'); }
      }
    };
  }, [items.length, stepper]);

  const current = items[index] ?? items[0];
  if (!current) return null;

  return (
    <dialog
      ref={dialogRef}
      data-worka-standalone-lightbox=""
      aria-label={copy.imageOpen}
      onCancel={event => {
        event.preventDefault();
        onClose();
      }}
      onKeyDown={event => {
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        } else if (event.key === 'ArrowLeft' && items.length > 1) {
          event.preventDefault();
          setIndex(cur => stepPreviewIndex(cur, items.length, -1));
        } else if (event.key === 'ArrowRight' && items.length > 1) {
          event.preventDefault();
          setIndex(cur => stepPreviewIndex(cur, items.length, 1));
        }
      }}
      onMouseDown={event => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        data-worka-standalone-lightbox-body=""
        onMouseDown={event => {
          if (event.target === event.currentTarget) onClose();
        }}
      >
        <img src={current.src} alt={current.alt} referrerPolicy="no-referrer" />
        {items.length > 1 && (
          <>
            <button
              type="button"
              data-worka-standalone-lightbox-control="prev"
              aria-label={copy.imagePrev}
              disabled={index <= 0}
              onClick={() => setIndex(cur => stepPreviewIndex(cur, items.length, -1))}
            >
              ‹
            </button>
            <button
              type="button"
              data-worka-standalone-lightbox-control="next"
              aria-label={copy.imageNext}
              disabled={index >= items.length - 1}
              onClick={() => setIndex(cur => stepPreviewIndex(cur, items.length, 1))}
            >
              ›
            </button>
            <span data-worka-standalone-lightbox-counter="">{`${index + 1} / ${items.length}`}</span>
          </>
        )}
        <button
          type="button"
          data-worka-standalone-lightbox-control="close"
          aria-label={copy.imageClose}
          onClick={onClose}
        >
          ×
        </button>
      </div>
    </dialog>
  );
}

function SingleMessageImage({
  image,
  load,
  align,
  compact = false,
  thumbnail = false,
}: {
  readonly image: MessageImageSource;
  readonly load: MessageImageLoader;
  readonly align: 'start' | 'end';
  readonly compact?: boolean;
  readonly thumbnail?: boolean;
}) {
  ensureMessageImageStackStyles();
  const copy = useNativeCopy();
  const preview = 'preview' in image ? image.preview : undefined;
  const attachment = 'attachment' in image ? image.attachment : undefined;
  const [loaded, setLoaded] = useState<string | null>(() => (attachment === undefined ? null : load.peek?.(attachment) ?? null));
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [measured, setMeasured] = useState<Dimensions | undefined>(undefined);
  const [standaloneOpen, setStandaloneOpen] = useState(false);

  useEffect(() => {
    if (attachment === undefined) return;
    let live = true;
    setError(false);
    const cached = load.peek?.(attachment) ?? null;
    setLoaded(cached);
    load(attachment)
      .then(url => { if (live) setLoaded(url); })
      .catch(() => { if (live) setError(true); });
    return () => { live = false; };
  }, [attachment, load, attempt]);

  const src = preview?.url ?? loaded;
  const label = labelOf(image, copy.imageLabel);
  const variant = thumbnail ? 'thumbnail' : compact ? 'tile' : 'single';
  const fit = useMemo(
    () => (variant === 'single' ? singleImageFit(dimensionsOf(image) ?? measured) : undefined),
    [image, measured, variant],
  );

  if (error) {
    return (
      <div data-worka-image-single="" data-align={align}>
        <button
          type="button"
          data-worka-image-error=""
          onClick={() => setAttempt(a => a + 1)}
        >
          {copy.imageRetry}
        </button>
      </div>
    );
  }

  return (
    <div data-worka-image-single="" data-align={align}>
      <button
        type="button"
        data-worka-image-button=""
        data-variant={variant}
        style={fit ? { width: fit.width, height: fit.height } : undefined}
        title={src === null ? copy.imageLoading : copy.imageOpen}
        aria-label={src === null ? copy.imageLoading : copy.imageOpenNamed.replace('{name}', label)}
        onClick={event => {
          if (!event.defaultPrevented && src !== null) setStandaloneOpen(true);
        }}
      >
        {src === null ? (
          <span data-worka-image-status="">{copy.imageLoading}</span>
        ) : (
          <img
            src={src}
            alt={label}
            data-worka-image-slot=""
            style={fit ? { objectPosition: fit.objectPosition } : undefined}
            onLoad={event => {
              const el = event.currentTarget;
              if (el.naturalWidth > 0 && el.naturalHeight > 0 && !dimensionsOf(image)) {
                setMeasured({ width: el.naturalWidth, height: el.naturalHeight });
              }
            }}
          />
        )}
      </button>
      {standaloneOpen && src !== null && (
        <StandaloneLightbox
          items={[{ src, alt: label }]}
          initialIndex={0}
          onClose={() => setStandaloneOpen(false)}
        />
      )}
    </div>
  );
}

interface ResolvedSlotState {
  readonly urls: ReadonlyMap<number, string>;
  readonly errors: ReadonlySet<number>;
}

function MessageImageStack({
  images,
  load,
  align,
}: {
  readonly images: readonly MessageImageSource[];
  readonly load: MessageImageLoader;
  readonly align: 'start' | 'end';
}) {
  ensureMessageImageStackStyles();
  const copy = useNativeCopy();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [attempt, setAttempt] = useState(0);
  const [measuredFirst, setMeasuredFirst] = useState<Dimensions | undefined>(undefined);
  const [standaloneItems, setStandaloneItems] = useState<readonly PreviewImageItem[] | null>(null);

  const initialUrls = useMemo(() => {
    const map = new Map<number, string>();
    images.forEach((item, idx) => {
      if ('preview' in item) {
        map.set(idx, item.preview.url);
      } else {
        const cached = load.peek?.(item.attachment);
        if (cached) map.set(idx, cached);
      }
    });
    return map;
  }, [images, load]);

  const [resolved, setResolved] = useState<ResolvedSlotState>(() => ({
    urls: initialUrls,
    errors: new Set(),
  }));

  useEffect(() => {
    let live = true;
    const nextUrls = new Map<number, string>();
    const pending: Array<Promise<void>> = [];

    images.forEach((item, idx) => {
      if ('preview' in item) {
        nextUrls.set(idx, item.preview.url);
        return;
      }
      const cached = load.peek?.(item.attachment);
      if (cached) nextUrls.set(idx, cached);
      pending.push(
        load(item.attachment)
          .then(url => {
            if (!live) return;
            setResolved(prev => {
              if (prev.urls.get(idx) === url && !prev.errors.has(idx)) return prev;
              const urls = new Map(prev.urls);
              urls.set(idx, url);
              const errors = new Set(prev.errors);
              errors.delete(idx);
              return { urls, errors };
            });
          })
          .catch(() => {
            if (!live) return;
            setResolved(prev => {
              if (prev.errors.has(idx)) return prev;
              const errors = new Set(prev.errors);
              errors.add(idx);
              return { urls: prev.urls, errors };
            });
          }),
      );
    });

    setResolved({ urls: nextUrls, errors: new Set() });
    void Promise.allSettled(pending);
    return () => { live = false; };
  }, [images, load, attempt]);

  const resolveAllPreviewItems = useCallback(async (): Promise<{ images: PreviewImageItem[]; index: number }> => {
    const entries = await Promise.all(
      images.map(async (item, idx) => {
        const label = labelOf(item, `${copy.imageLabel} ${idx + 1}`);
        if ('preview' in item) return { src: item.preview.url, alt: label };
        const existing = resolved.urls.get(idx) ?? load.peek?.(item.attachment);
        if (existing) return { src: existing, alt: label };
        try {
          const url = await load(item.attachment);
          return { src: url, alt: label };
        } catch {
          return null;
        }
      }),
    );
    const valid = entries.filter((entry): entry is PreviewImageItem => entry !== null && entry.src.length > 0);
    return { images: valid, index: 0 };
  }, [copy.imageLabel, images, load, resolved.urls]);

  useEffect(() => {
    const el = triggerRef.current;
    if (!el) return;
    return bindImagePreviewGroup(el, resolveAllPreviewItems);
  }, [resolveAllPreviewItems]);

  const first = images[0]!;
  const firstSrc = 'preview' in first ? first.preview.url : resolved.urls.get(0) ?? load.peek?.(first.attachment) ?? null;
  const firstError = resolved.errors.has(0) && firstSrc === null;
  const secondSrc = images[1]
    ? ('preview' in images[1] ? images[1].preview.url : resolved.urls.get(1) ?? load.peek?.(images[1].attachment) ?? null)
    : null;
  const thirdSrc = images[2]
    ? ('preview' in images[2] ? images[2].preview.url : resolved.urls.get(2) ?? load.peek?.(images[2].attachment) ?? null)
    : null;

  const fit = useMemo(
    () => stackCardFit(dimensionsOf(first) ?? measuredFirst),
    [first, measuredFirst],
  );
  const stackTitle = copy.imageStackOpen.replace('{count}', String(images.length));
  const firstLabel = labelOf(first, `${copy.imageLabel} 1`);

  if (firstError && resolved.urls.size === 0) {
    return (
      <div data-worka-image-single="" data-align={align}>
        <button
          type="button"
          data-worka-image-error=""
          onClick={() => setAttempt(a => a + 1)}
        >
          {copy.imageRetry}
        </button>
      </div>
    );
  }

  return (
    <div data-worka-image-stack="" data-align={align} data-count={images.length}>
      <div data-worka-stack-stage="" style={{ width: fit.width, height: fit.height }}>
        {images.length >= 3 && (
          <span data-worka-stack-layer="2" aria-hidden="true">
            {thirdSrc ? <img src={thirdSrc} alt="" data-worka-image-slot="" loading="lazy" decoding="async" /> : null}
          </span>
        )}
        <span data-worka-stack-layer="1" aria-hidden="true">
          {secondSrc ? <img src={secondSrc} alt="" data-worka-image-slot="" loading="lazy" decoding="async" /> : null}
        </span>
        <button
          ref={triggerRef}
          type="button"
          data-worka-stack-trigger=""
          style={{ width: fit.width, height: fit.height }}
          aria-label={stackTitle}
          title={stackTitle}
          onClick={event => {
            if (event.defaultPrevented) return;
            void resolveAllPreviewItems().then(res => {
              if (res.images.length > 0) setStandaloneItems(res.images);
            });
          }}
        >
          {firstSrc ? (
            <img
              src={firstSrc}
              alt={firstLabel}
              data-worka-image-slot=""
              style={{ objectPosition: fit.objectPosition }}
              onLoad={event => {
                const el = event.currentTarget;
                if (el.naturalWidth > 0 && el.naturalHeight > 0 && !dimensionsOf(first)) {
                  setMeasuredFirst({ width: el.naturalWidth, height: el.naturalHeight });
                }
              }}
            />
          ) : (
            <span data-worka-image-status="">{copy.imageLoading}</span>
          )}
          <span data-worka-stack-badge="" aria-hidden="true">
            <StackCardsIcon />
            <span>{images.length}</span>
          </span>
        </button>
      </div>
      {standaloneItems && (
        <StandaloneLightbox
          items={standaloneItems}
          initialIndex={0}
          onClose={() => setStandaloneItems(null)}
        />
      )}
    </div>
  );
}

export function StackedMessageImages({
  images,
  loadImage,
  align,
  compact = false,
  thumbnail = false,
}: MessageImagesOwnerProps) {
  if (images.length === 0) return null;
  if (thumbnail) {
    return (
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: align === 'end' ? 'flex-end' : 'flex-start' }}>
        {images.map((image, idx) => (
          <SingleMessageImage
            key={keyOf(image, idx)}
            image={image}
            load={loadImage}
            align={align}
            thumbnail
          />
        ))}
      </div>
    );
  }
  if (images.length === 1) {
    return (
      <SingleMessageImage
        image={images[0]!}
        load={loadImage}
        align={align}
        compact={compact}
      />
    );
  }
  return (
    <MessageImageStack
      images={images}
      load={loadImage}
      align={align}
    />
  );
}

const STACK_BADGE_SVG = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="4" width="9.5" height="9.5" rx="2"></rect><path d="M5.5 2.2H12a2 2 0 0 1 2 2v6.5"></path></svg>';

function isImageOnlyButton(node: Element): node is HTMLButtonElement {
  if (node.tagName !== 'BUTTON' || node.closest('a[href]')) return false;
  if (node.children.length !== 1) return false;
  const img = node.querySelector(':scope > img');
  return Boolean(img);
}

function extractImageOnlyParagraphButtons(p: Element): HTMLButtonElement[] | null {
  if (p.tagName !== 'P') return null;
  for (const node of p.childNodes) {
    if (node.nodeType === Node.TEXT_NODE && node.textContent?.trim()) return null;
    if (node.nodeType === Node.ELEMENT_NODE) {
      const el = node as Element;
      if (
        el.tagName === 'BR'
        || el.hasAttribute('data-worka-reply-fold-anchor')
        || el.hasAttribute('data-worka-dom-stack-chrome')
      ) {
        continue;
      }
      if (!isImageOnlyButton(el)) return null;
    }
  }
  const buttons = [...p.children].filter(isImageOnlyButton);
  return buttons.length > 0 ? buttons : null;
}

function extractSingleGalleryButton(el: Element): HTMLButtonElement | null {
  if (el.hasAttribute('data-worka-image-stack')) return null;
  const isSingleSlot = el.hasAttribute('data-worka-image-single')
    || (typeof el.className === 'string' && el.className.includes('_gallery'));
  if (!isSingleSlot) return null;
  const buttons = [...el.children].filter(isImageOnlyButton);
  const nonChromeChildren = [...el.children].filter(child => !child.hasAttribute('data-worka-dom-stack-chrome'));
  if (buttons.length !== 1 || nonChromeChildren.length !== 1) return null;
  return buttons[0]!;
}

function isIgnorableSiblingBetweenStacks(el: Element): boolean {
  return el.hasAttribute('hidden') || el.hasAttribute('data-worka-reply-fold-empty');
}

function renderDomStackChrome(doc: Document, head: HTMLElement, buttons: readonly HTMLButtonElement[]): void {
  let chrome = head.querySelector<HTMLSpanElement>(':scope > [data-worka-dom-stack-chrome]');
  if (!chrome) {
    chrome = doc.createElement('span');
    chrome.setAttribute('data-worka-dom-stack-chrome', '');
    chrome.setAttribute('aria-hidden', 'true');
    head.appendChild(chrome);
  }
  const srcAt = (idx: number) => {
    const img = buttons[idx]?.querySelector<HTMLImageElement>(':scope > img');
    return img?.currentSrc || img?.getAttribute('src') || '';
  };
  const second = srcAt(1);
  const third = buttons.length >= 3 ? srcAt(2) : '';
  const signature = `${buttons.length}|${second}|${third}`;
  if (chrome.dataset.signature === signature) return;
  chrome.dataset.signature = signature;
  chrome.replaceChildren();

  if (buttons.length >= 3) {
    const layer2 = doc.createElement('span');
    layer2.setAttribute('data-worka-stack-layer', '2');
    if (third) {
      const img2 = doc.createElement('img');
      img2.src = third;
      img2.alt = '';
      img2.setAttribute('data-worka-image-slot', '');
      layer2.appendChild(img2);
    }
    chrome.appendChild(layer2);
  }

  const layer1 = doc.createElement('span');
  layer1.setAttribute('data-worka-stack-layer', '1');
  if (second) {
    const img1 = doc.createElement('img');
    img1.src = second;
    img1.alt = '';
    img1.setAttribute('data-worka-image-slot', '');
    layer1.appendChild(img1);
  }
  chrome.appendChild(layer1);

  const badge = doc.createElement('span');
  badge.setAttribute('data-worka-stack-badge', '');
  badge.innerHTML = `${STACK_BADGE_SVG}<span>${buttons.length}</span>`;
  chrome.appendChild(badge);
}

/**
 * Stack consecutive single-image slots (user message attachments, Codex image
 * segments) and consecutive standalone Markdown images without reparenting
 * React-owned DOM nodes.
 */
export function observeDomImageStacks(doc: Document): () => void {
  ensureMessageImageStackStyles(doc);
  const view = doc.defaultView;
  let frame = 0;
  let unbinders = new Set<() => void>();

  const clearHead = (el: Element) => {
    el.removeAttribute('data-worka-dom-stack-head');
    el.removeAttribute('data-worka-dom-stack-align');
    el.querySelector(':scope > [data-worka-dom-stack-chrome]')?.remove();
  };

  const sync = () => {
    frame = 0;
    for (const unbind of unbinders) unbind();
    unbinders = new Set();

    const activeHeads = new Set<Element>();
    const activeHidden = new Set<Element>();

    const containers = new Set<HTMLElement>();
    for (const node of doc.querySelectorAll<HTMLElement>(
      '[data-conversation-scroll] [data-message-attachments], [data-conversation-scroll] [data-codex-final-answer], [data-conversation-scroll] [data-codex-process-content], [data-conversation-scroll] [class*="_markdown"], [data-conversation-scroll] [data-worka-image-single]',
    )) {
      if (node.closest('[data-conversation-region="composer"], [data-worka-image-stack]')) continue;
      if (node.hasAttribute('data-worka-image-single')) {
        if (node.parentElement) containers.add(node.parentElement);
      } else {
        containers.add(node);
      }
    }

    for (const container of containers) {
      const alignEnd = container.hasAttribute('data-message-attachments');
      const children = [...container.children];
      let idx = 0;
      while (idx < children.length) {
        const child = children[idx]!;
        if (isIgnorableSiblingBetweenStacks(child)) {
          idx++;
          continue;
        }
        const pButtons = extractImageOnlyParagraphButtons(child);
        const galleryBtn = pButtons ? null : extractSingleGalleryButton(child);
        if (!pButtons && !galleryBtn) {
          idx++;
          continue;
        }

        const runElements: HTMLElement[] = [child as HTMLElement];
        const runButtons: HTMLButtonElement[] = pButtons ? [...pButtons] : [galleryBtn!];
        let nextIdx = idx + 1;
        while (nextIdx < children.length) {
          const sibling = children[nextIdx]!;
          if (isIgnorableSiblingBetweenStacks(sibling)) {
            nextIdx++;
            continue;
          }
          const sibP = pButtons ? extractImageOnlyParagraphButtons(sibling) : null;
          const sibGal = !pButtons ? extractSingleGalleryButton(sibling) : null;
          if (!sibP && !sibGal) break;
          runElements.push(sibling as HTMLElement);
          if (sibP) runButtons.push(...sibP);
          else if (sibGal) runButtons.push(sibGal);
          nextIdx++;
        }

        if (runButtons.length >= 2) {
          const head = runElements[0]!;
          activeHeads.add(head);
          head.setAttribute('data-worka-dom-stack-head', String(runButtons.length));
          head.setAttribute('data-worka-dom-stack-align', alignEnd ? 'end' : 'start');

          const firstImg = runButtons[0]?.querySelector('img');
          if (firstImg) firstImg.setAttribute('data-worka-image-slot', '');

          for (let b = 1; b < runButtons.length; b++) {
            const btn = runButtons[b]!;
            const img = btn.querySelector('img');
            if (img) img.setAttribute('data-worka-image-slot', '');
            if (btn.parentElement === head) {
              activeHidden.add(btn);
              btn.setAttribute('data-worka-dom-stack-hidden', '');
            }
          }
          for (let e = 1; e < runElements.length; e++) {
            const tailEl = runElements[e]!;
            activeHidden.add(tailEl);
            tailEl.setAttribute('data-worka-dom-stack-hidden', '');
          }

          renderDomStackChrome(doc, head, runButtons);
          const capturedButtons = [...runButtons];
          unbinders.add(
            bindImagePreviewGroup(head, () => {
              const items: PreviewImageItem[] = [];
              for (const btn of capturedButtons) {
                const img = btn.querySelector<HTMLImageElement>(':scope > img');
                const src = img?.currentSrc || img?.src || '';
                if (src) items.push({ src, alt: img?.alt ?? '' });
              }
              return { images: items, index: 0 };
            }),
          );
        }
        idx = nextIdx;
      }
    }

    for (const staleHead of doc.querySelectorAll('[data-worka-dom-stack-head]')) {
      if (!activeHeads.has(staleHead)) clearHead(staleHead);
    }
    for (const staleHidden of doc.querySelectorAll('[data-worka-dom-stack-hidden]')) {
      if (!activeHidden.has(staleHidden)) staleHidden.removeAttribute('data-worka-dom-stack-hidden');
    }
  };

  const schedule = () => {
    if (frame) return;
    if (view?.requestAnimationFrame) frame = view.requestAnimationFrame(sync);
    else sync();
  };

  const observer = view?.MutationObserver
    ? new view.MutationObserver(records => {
      const relevant = records.some(record => {
        const target = record.target.nodeType === 1 ? (record.target as Element) : record.target.parentElement;
        if (!target || target.closest('[data-worka-dom-stack-chrome], [data-worka-reply-fold-decoration], [data-worka-mascot-thought]')) {
          return false;
        }
        const changed = [...record.addedNodes, ...record.removedNodes];
        if (changed.length > 0 && changed.every(n => n.nodeType === 1 && (n as Element).hasAttribute('data-worka-dom-stack-chrome'))) {
          return false;
        }
        return Boolean(target.closest('[data-conversation-scroll]')) || target.querySelector?.('[data-conversation-scroll]') != null;
      });
      if (relevant) schedule();
    })
    : undefined;

  observer?.observe(doc.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['src', 'hidden'],
  });
  const onLoad = (event: Event) => {
    if (event.target instanceof Element && event.target.tagName === 'IMG' && event.target.closest('[data-conversation-scroll]')) {
      schedule();
    }
  };
  doc.addEventListener('load', onLoad, true);
  sync();

  return () => {
    if (frame && view?.cancelAnimationFrame) view.cancelAnimationFrame(frame);
    observer?.disconnect();
    doc.removeEventListener('load', onLoad, true);
    for (const unbind of unbinders) unbind();
    unbinders.clear();
    for (const head of doc.querySelectorAll('[data-worka-dom-stack-head]')) clearHead(head);
    for (const hidden of doc.querySelectorAll('[data-worka-dom-stack-hidden]')) hidden.removeAttribute('data-worka-dom-stack-hidden');
  };
}

export class MessageImageStackProjection {
  viewNode = (node: ConversationViewNode, _context: ConversationNodeContext): ConversationViewNode => {
    if (node.kind !== 'assistant-step' || !isRecord(node.data)) return node;
    const chatNode = node as ChatConversationViewNode;
    if (chatNode.visibility === 'hidden') return node;
    const blocks = node.data.blocks;
    if (!Array.isArray(blocks) || blocks.length < 2) return node;
    const coalesced = coalesceAssistantImageBlocks(blocks);
    if (coalesced === blocks) return node;
    return { ...node, data: { ...node.data, blocks: coalesced } } as ConversationViewNode;
  };

  toDisplayProjection(): ConversationDisplayProjection {
    return {
      id: 'worka-message-image-stack',
      viewNode: this.viewNode,
    };
  }
}

export function registerMessageImageStacks(ctx: Context, doc?: Document): () => void {
  const projection = new MessageImageStackProjection();
  const events = (ctx as Context & {
    uiConversation?: {
      events?: {
        registerDisplayProjection(value: ConversationDisplayProjection): () => void;
      };
    };
  }).uiConversation?.events;

  const stopProjection = events?.registerDisplayProjection(projection.toDisplayProjection());
  const stopMessageImages = ctx.slots.inject('conversation.chat.message.images', () =>
    ctx.slots.register({ name: 'conversation.chat.message.images', priority: -20 }, StackedMessageImages),
  );
  const stopUserImages = ctx.slots.inject('conversation.chat.user.images', () =>
    ctx.slots.register({ name: 'conversation.chat.user.images', priority: -20 }, StackedMessageImages),
  );
  const stopToolImages = ctx.slots.inject('tool.call.images', () =>
    ctx.slots.register({ name: 'tool.call.images', priority: -20 }, StackedMessageImages),
  );
  const stopDomStacks = doc ? observeDomImageStacks(doc) : undefined;

  return () => {
    stopDomStacks?.();
    stopToolImages();
    stopUserImages();
    stopMessageImages();
    stopProjection?.();
  };
}
