import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import {
  clampNoteSplitWidth,
  clearNoteSplitWidth,
  readNoteSplitWidth,
  resolveNoteSplitBounds,
  writeNoteSplitWidth,
  type NoteSplitBounds,
} from './note-split-width';
import { ui } from './ui-copy';
import { useWideNoteLayout } from './use-media-query';

const KEYBOARD_STEP = 24;
const KEYBOARD_LARGE_STEP = 64;
const TOUCH_MOVE_THRESHOLD = 4;
const MOUSE_MOVE_THRESHOLD = 1;
const DOUBLE_TAP_MAX_DELAY_MS = 320;
const DOUBLE_TAP_MAX_DISTANCE = 28;
const SPLIT_WIDTH_CSS_VAR = '--note-split-column-width';
const SPLIT_RESIZING_ATTR = 'data-note-split-resizing';

function measureLiveSplitEnvironment(): { bounds: NoteSplitBounds; live: boolean } {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return { bounds: resolveNoteSplitBounds({ viewportWidth: 1440 }), live: true };
  }
  const viewportWidth = window.innerWidth;
  const surface = document.querySelector<HTMLElement>('.note-detail-modal.is-fullscreen[open] .widget-modal-surface');
  const panel = document.querySelector<HTMLElement>('.native-conversation-popover[data-split]:not([data-split-preview])');
  const surfaceRect = surface?.getBoundingClientRect();
  const panelRect = panel?.getBoundingClientRect();
  if (surfaceRect && surfaceRect.width > 0 && panelRect && panelRect.width > 0) {
    const inlineStart = Math.max(0, surfaceRect.left);
    const inlineEnd = Math.max(0, viewportWidth - panelRect.right);
    const gap = Math.max(0, panelRect.left - surfaceRect.right);
    return { bounds: resolveNoteSplitBounds({ viewportWidth, inlineStart, inlineEnd, gap }), live: true };
  }
  return { bounds: resolveNoteSplitBounds({ viewportWidth }), live: false };
}

function measureLiveSplitBounds(): NoteSplitBounds {
  return measureLiveSplitEnvironment().bounds;
}

function measureCurrentColumnWidth(bounds: NoteSplitBounds): number {
  const measurePanel = () => document.querySelector<HTMLElement>('.native-conversation-popover[data-split]:not([data-split-preview])');
  if (typeof document !== 'undefined') {
    const width = measurePanel()?.getBoundingClientRect().width;
    if (width && width > 0) return clampNoteSplitWidth(width, bounds);
  }
  return bounds.defaultWidth;
}

function applyRootSplitWidth(px: number | undefined) {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (px === undefined) root.style.removeProperty(SPLIT_WIDTH_CSS_VAR);
  else root.style.setProperty(SPLIT_WIDTH_CSS_VAR, `${Math.round(px)}px`);
}

function setRootResizing(active: boolean) {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (active) root.setAttribute(SPLIT_RESIZING_ATTR, '');
  else root.removeAttribute(SPLIT_RESIZING_ATTR);
}

export interface NoteSplitResizeHandleProps {
  /** Currently open expanded note ID (drives interactive handle visibility). */
  openNoteId?: string;
  /** Open or exiting expanded note ID (retains CSS width through close flight). */
  retainedNoteId?: string;
  /** Hide handle while annotation selection overlay is active. */
  annotating?: boolean;
}

export const NoteSplitResizeHandle = memo(function NoteSplitResizeHandle({
  openNoteId,
  retainedNoteId,
  annotating = false,
}: NoteSplitResizeHandleProps) {
  const wideViewport = useWideNoteLayout();
  const activeNoteId = openNoteId ?? retainedNoteId;
  const handleRef = useRef<HTMLDivElement>(null);
  const preferredWidthRef = useRef<number | undefined>(undefined);
  const dragSessionRef = useRef<{
    pointerId: number;
    pointerType: string;
    noteId: string;
    startX: number;
    startWidth: number;
    bounds: NoteSplitBounds;
    latestWidth: number;
    moved: boolean;
  } | null>(null);
  const lastTouchTapRef = useRef<{
    noteId: string;
    at: number;
    x: number;
    y: number;
  } | null>(null);

  const [dragging, setDragging] = useState(false);

  const updateAriaMetrics = useCallback((bounds: NoteSplitBounds, value: number) => {
    const el = handleRef.current;
    if (!el) return;
    el.setAttribute('aria-valuemin', String(bounds.min));
    el.setAttribute('aria-valuemax', String(bounds.max));
    el.setAttribute('aria-valuenow', String(value));
  }, []);

  const syncNoteWidth = useCallback((targetNoteId: string | undefined, wide: boolean): boolean => {
    if (!wide || !targetNoteId) {
      preferredWidthRef.current = undefined;
      applyRootSplitWidth(undefined);
      return true;
    }
    const saved = readNoteSplitWidth(targetNoteId);
    preferredWidthRef.current = saved;
    const { bounds, live } = measureLiveSplitEnvironment();
    if (saved !== undefined) {
      const clamped = clampNoteSplitWidth(saved, bounds);
      applyRootSplitWidth(clamped);
      updateAriaMetrics(bounds, clamped);
    } else {
      applyRootSplitWidth(undefined);
      updateAriaMetrics(bounds, bounds.defaultWidth);
    }
    return live;
  }, [updateAriaMetrics]);

  useLayoutEffect(() => {
    syncNoteWidth(activeNoteId, wideViewport);
  }, [activeNoteId, wideViewport, syncNoteWidth]);

  useEffect(() => {
    if (!wideViewport || !activeNoteId) return;
    const refreshBounds = () => {
      if (dragSessionRef.current) return;
      const { bounds, live } = measureLiveSplitEnvironment();
      const saved = preferredWidthRef.current;
      if (saved !== undefined) {
        const clamped = clampNoteSplitWidth(saved, bounds);
        applyRootSplitWidth(clamped);
        updateAriaMetrics(bounds, clamped);
      } else {
        updateAriaMetrics(bounds, measureCurrentColumnWidth(bounds));
      }
      return live;
    };
    let domObserver: MutationObserver | undefined;
    if (!refreshBounds() && typeof MutationObserver !== 'undefined') {
      domObserver = new MutationObserver(() => {
        if (refreshBounds()) {
          domObserver?.disconnect();
          domObserver = undefined;
        }
      });
      domObserver.observe(document.documentElement, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['open', 'data-split', 'data-split-preview', 'data-corner-status'],
      });
    }
    const visualViewport = window.visualViewport;
    window.addEventListener('resize', refreshBounds);
    visualViewport?.addEventListener('resize', refreshBounds);
    return () => {
      domObserver?.disconnect();
      window.removeEventListener('resize', refreshBounds);
      visualViewport?.removeEventListener('resize', refreshBounds);
    };
  }, [activeNoteId, wideViewport, updateAriaMetrics]);

  const finishDrag = useCallback((commit: boolean) => {
    const session = dragSessionRef.current;
    if (!session) return;
    dragSessionRef.current = null;
    setRootResizing(false);
    setDragging(false);
    if (commit && session.moved) {
      preferredWidthRef.current = session.latestWidth;
      writeNoteSplitWidth(session.noteId, session.latestWidth);
    }
  }, []);

  useEffect(() => {
    if (!dragging) return;
    const cancelOnBlur = () => finishDrag(true);
    window.addEventListener('blur', cancelOnBlur);
    return () => window.removeEventListener('blur', cancelOnBlur);
  }, [dragging, finishDrag]);

  useEffect(() => () => {
    dragSessionRef.current = null;
    setRootResizing(false);
    applyRootSplitWidth(undefined);
  }, []);

  const resetToDefault = useCallback(() => {
    if (!openNoteId) return;
    dragSessionRef.current = null;
    lastTouchTapRef.current = null;
    setRootResizing(false);
    setDragging(false);
    preferredWidthRef.current = undefined;
    clearNoteSplitWidth(openNoteId);
    applyRootSplitWidth(undefined);
    const bounds = measureLiveSplitBounds();
    updateAriaMetrics(bounds, bounds.defaultWidth);
  }, [openNoteId, updateAriaMetrics]);

  const handlePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (!openNoteId || dragSessionRef.current || (event.pointerType === 'mouse' && event.button !== 0)) return;
    event.preventDefault();
    event.stopPropagation();
    const bounds = measureLiveSplitBounds();
    const startWidth = preferredWidthRef.current !== undefined
      ? clampNoteSplitWidth(preferredWidthRef.current, bounds)
      : measureCurrentColumnWidth(bounds);
    dragSessionRef.current = {
      pointerId: event.pointerId,
      pointerType: event.pointerType,
      noteId: openNoteId,
      startX: event.clientX,
      startWidth,
      bounds,
      latestWidth: startWidth,
      moved: false,
    };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic pointer events in tests may not register an active pointer id.
    }
    setRootResizing(true);
    setDragging(true);
    updateAriaMetrics(bounds, startWidth);
  }, [openNoteId, updateAriaMetrics]);

  const handlePointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const session = dragSessionRef.current;
    if (!session || session.pointerId !== event.pointerId) return;
    const deltaX = session.startX - event.clientX;
    if (!session.moved) {
      const threshold = session.pointerType === 'mouse' ? MOUSE_MOVE_THRESHOLD : TOUCH_MOVE_THRESHOLD;
      if (Math.abs(deltaX) < threshold) return;
      session.moved = true;
      lastTouchTapRef.current = null;
    }
    const nextWidth = clampNoteSplitWidth(session.startWidth + deltaX, session.bounds);
    if (nextWidth === session.latestWidth && preferredWidthRef.current === nextWidth) return;
    session.latestWidth = nextWidth;
    applyRootSplitWidth(nextWidth);
    updateAriaMetrics(session.bounds, nextWidth);
  }, [updateAriaMetrics]);

  const handlePointerUp = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const session = dragSessionRef.current;
    if (!session || session.pointerId !== event.pointerId) return;
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch { /* ignore */ }
    const isTouchTap = !session.moved && session.pointerType !== 'mouse';
    finishDrag(true);
    if (isTouchTap) {
      const now = performance.now();
      const prev = lastTouchTapRef.current;
      if (
        prev
        && prev.noteId === session.noteId
        && now - prev.at <= DOUBLE_TAP_MAX_DELAY_MS
        && Math.hypot(event.clientX - prev.x, event.clientY - prev.y) <= DOUBLE_TAP_MAX_DISTANCE
      ) {
        lastTouchTapRef.current = null;
        resetToDefault();
      } else {
        lastTouchTapRef.current = { noteId: session.noteId, at: now, x: event.clientX, y: event.clientY };
      }
    }
  }, [finishDrag, resetToDefault]);

  const handlePointerCancel = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const session = dragSessionRef.current;
    if (!session || session.pointerId !== event.pointerId) return;
    lastTouchTapRef.current = null;
    finishDrag(false);
    syncNoteWidth(openNoteId, wideViewport);
  }, [finishDrag, openNoteId, wideViewport, syncNoteWidth]);

  const handleKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!openNoteId) return;
    const bounds = measureLiveSplitBounds();
    const current = preferredWidthRef.current !== undefined
      ? clampNoteSplitWidth(preferredWidthRef.current, bounds)
      : measureCurrentColumnWidth(bounds);
    const step = event.shiftKey ? KEYBOARD_LARGE_STEP : KEYBOARD_STEP;
    let next: number | undefined;
    if (event.key === 'ArrowLeft') next = clampNoteSplitWidth(current + step, bounds);
    else if (event.key === 'ArrowRight') next = clampNoteSplitWidth(current - step, bounds);
    else if (event.key === 'Home') next = bounds.max;
    else if (event.key === 'End') next = bounds.min;
    else if (event.key === 'Enter' || event.key === 'Backspace' || event.key === 'Delete') {
      event.preventDefault();
      resetToDefault();
      return;
    }
    if (next === undefined) return;
    event.preventDefault();
    preferredWidthRef.current = next;
    writeNoteSplitWidth(openNoteId, next);
    applyRootSplitWidth(next);
    updateAriaMetrics(bounds, next);
  }, [openNoteId, resetToDefault, updateAriaMetrics]);

  if (!wideViewport || !openNoteId || annotating) return null;

  const initialBounds = measureLiveSplitBounds();
  const initialSaved = readNoteSplitWidth(openNoteId);
  const initialValue = initialSaved !== undefined
    ? clampNoteSplitWidth(initialSaved, initialBounds)
    : initialBounds.defaultWidth;

  return (
    <div
      ref={handleRef}
      role="separator"
      aria-orientation="vertical"
      aria-label={ui('调整便笺与对话栏宽度')}
      aria-valuemin={initialBounds.min}
      aria-valuemax={initialBounds.max}
      aria-valuenow={initialValue}
      tabIndex={0}
      data-note-split-handle=""
      data-note-id={openNoteId}
      data-dragging={dragging || undefined}
      className="note-split-resize-handle"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onLostPointerCapture={() => finishDrag(true)}
      onDoubleClick={resetToDefault}
      onKeyDown={handleKeyDown}
    />
  );
});
