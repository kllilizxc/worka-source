import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { useEscapeBack, escapeLayer, hasEscapeLayerAbove } from './use-escape-back';
import {
  createPreviewWheelStepper,
  normalizePreviewImages,
  stepPreviewIndex,
  type PreviewImageItem,
} from '../shared/image-preview-navigation';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronLeft, ChevronRight, LoaderCircle, Pin, X } from 'lucide-react';

/** Original-image preview for native conversation pictures. It renders in the
 * host document so the backdrop spans the whole window; inside the centred
 * native frame a fixed layer can only cover that frame's box. Mirrors the
 * native lightbox: Escape, backdrop press or the close control dismiss it and
 * focus returns to the opener (the frame, since the click happened inside it).
 * When opened from a stack or multi-image group, supports switching via
 * ArrowLeft/ArrowRight, wheel/trackpad scroll, touch swipe, or left/right controls. */
export function ImagePreviewLayer({
  src,
  alt,
  images,
  initialIndex,
  onPinImage,
  onClose,
}: {
  src?: string;
  alt?: string;
  images?: readonly { readonly src: string; readonly alt?: string }[];
  initialIndex?: number;
  onPinImage?: (image: PreviewImageItem, originRect?: { left: number; top: number; width: number; height: number }) => Promise<void> | void;
  onClose: () => void;
}) {
  useHostLocale();
  const dialogRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const restoreRef = useRef<HTMLElement | null>(null);
  const swipeRef = useRef<{ id: number; x: number; y: number } | null>(null);
  const stepper = useMemo(() => createPreviewWheelStepper(), []);
  const [pinState, setPinState] = useState<'idle' | 'pinning' | 'pinned'>('idle');

  const normalized = useMemo(
    () => normalizePreviewImages({ src, alt, images, index: initialIndex }),
    [src, alt, images, initialIndex],
  );
  const [index, setIndex] = useState(normalized.index);

  useEffect(() => {
    setIndex(normalized.index);
    stepper.reset();
  }, [normalized, stepper]);

  useEffect(() => {
    setPinState('idle');
  }, [index, normalized]);

  const items: readonly PreviewImageItem[] = normalized.images;
  const total = items.length;
  const multiple = total > 1;
  const current = items[index] ?? items[0];

  useEscapeBack(true, escapeLayer.imagePreview, onClose, dialogRef);

  useEffect(() => {
    restoreRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.focus();
    return () => restoreRef.current?.focus();
  }, []);

  useLayoutEffect(() => {
    if (!multiple) return;
    if (document.activeElement === document.body) {
      dialogRef.current?.focus();
    }
  }, [index, multiple]);

  useEffect(() => {
    if (!multiple) return;
    for (const neighbor of [items[index - 1], items[index + 1]]) {
      if (!neighbor?.src) continue;
      const preload = document.createElement('img');
      preload.referrerPolicy = 'no-referrer';
      preload.src = neighbor.src;
    }
  }, [index, items, multiple]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const onWheel = (event: WheelEvent) => {
      if (!multiple || hasEscapeLayerAbove(escapeLayer.imagePreview)) return;
      event.preventDefault();
      event.stopPropagation();
      const delta = stepper.step(event);
      if (delta !== 0) setIndex(cur => stepPreviewIndex(cur, total, delta));
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || hasEscapeLayerAbove(escapeLayer.imagePreview)) return;
      if (event.key === 'Tab' && !event.altKey && !event.ctrlKey && !event.metaKey) {
        const enabled = [...dialog.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
        if (enabled.length === 0) return;
        event.preventDefault();
        const activeIdx = enabled.indexOf(document.activeElement as HTMLButtonElement);
        if (activeIdx < 0) {
          (event.shiftKey ? enabled[enabled.length - 1] : enabled[0])?.focus();
        } else {
          const nextIdx = (activeIdx + (event.shiftKey ? -1 : 1) + enabled.length) % enabled.length;
          enabled[nextIdx]?.focus();
        }
        return;
      }
      if (!multiple || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        event.stopPropagation();
        setIndex(cur => stepPreviewIndex(cur, total, -1));
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        event.stopPropagation();
        setIndex(cur => stepPreviewIndex(cur, total, 1));
      } else if (event.key === 'Home') {
        event.preventDefault();
        event.stopPropagation();
        setIndex(0);
      } else if (event.key === 'End') {
        event.preventDefault();
        event.stopPropagation();
        setIndex(total - 1);
      }
    };

    dialog.addEventListener('wheel', onWheel, { passive: false });
    window.addEventListener('keydown', onKeyDown);
    return () => {
      dialog.removeEventListener('wheel', onWheel);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [multiple, stepper, total]);

  if (!current) return null;

  return createPortal(
    <div
      ref={dialogRef}
      className="image-preview-backdrop"
      data-multiple={multiple || undefined}
      role="dialog"
      aria-modal="true"
      aria-label={ui("查看图片")}
      tabIndex={-1}
    >
      <div
        className="image-preview-mask"
        aria-hidden="true"
        onMouseDown={event => {
          event.preventDefault();
          onClose();
        }}
      />
      <img
        ref={imageRef}
        className="image-preview-image"
        src={current.src}
        alt={current.alt}
        referrerPolicy="no-referrer"
        onPointerDown={event => {
          if (!multiple || event.pointerType !== 'touch') return;
          swipeRef.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
        }}
        onPointerUp={event => {
          const start = swipeRef.current;
          swipeRef.current = null;
          if (!multiple || !start || start.id !== event.pointerId) return;
          const dx = event.clientX - start.x;
          const dy = event.clientY - start.y;
          if (Math.abs(dx) >= 40 && Math.abs(dx) > Math.abs(dy) * 1.4) {
            setIndex(cur => stepPreviewIndex(cur, total, dx < 0 ? 1 : -1));
          }
        }}
        onPointerCancel={() => { swipeRef.current = null; }}
      />
      {multiple && (
        <>
          <button
            type="button"
            className="image-preview-nav image-preview-prev"
            aria-label={ui("上一张图片")}
            disabled={index <= 0}
            onClick={() => setIndex(cur => stepPreviewIndex(cur, total, -1))}
          >
            <ChevronLeft size={20} />
          </button>
          <button
            type="button"
            className="image-preview-nav image-preview-next"
            aria-label={ui("下一张图片")}
            disabled={index >= total - 1}
            onClick={() => setIndex(cur => stepPreviewIndex(cur, total, 1))}
          >
            <ChevronRight size={20} />
          </button>
          <div className="image-preview-counter" role="status" aria-live="polite">
            {`${index + 1} / ${total}`}
          </div>
        </>
      )}
      <div className="image-preview-actions" role="toolbar" aria-label={ui("图片操作")}>
        {onPinImage && (
          <button
            type="button"
            className="image-preview-pin"
            data-pinned={pinState === 'pinned' || undefined}
            aria-label={pinState === 'pinned' ? ui("已固定到桌面") : ui("固定到桌面")}
            title={pinState === 'pinned' ? ui("已固定到桌面") : ui("固定到桌面")}
            disabled={pinState === 'pinning'}
            onClick={() => {
              if (!current || pinState === 'pinning') return;
              const box = imageRef.current?.getBoundingClientRect();
              const originRect = box && box.width > 0 && box.height > 0
                ? { left: Math.round(box.left), top: Math.round(box.top), width: Math.round(box.width), height: Math.round(box.height) }
                : undefined;
              setPinState('pinning');
              void Promise.resolve(onPinImage(current, originRect)).then(
                () => setPinState('pinned'),
                () => setPinState('idle'),
              );
            }}
          >
            {pinState === 'pinning'
              ? <LoaderCircle size={15} className="animate-spin" aria-hidden="true" />
              : pinState === 'pinned'
                ? <Check size={15} aria-hidden="true" />
                : <Pin size={15} aria-hidden="true" />}
            <span>{pinState === 'pinning' ? ui("正在固定…") : pinState === 'pinned' ? ui("已固定") : ui("固定到桌面")}</span>
          </button>
        )}
        <button
          ref={closeRef}
          type="button"
          className="image-preview-close"
          aria-label={ui("关闭图片预览")}
          onClick={onClose}
        >
          <X size={16} />
        </button>
      </div>
    </div>,
    document.body,
  );
}
