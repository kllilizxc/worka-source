export const NOTE_EXPANDED_PULL_EVENT = 'worka:note-expanded-pull';
export type ExpandedNotePullPhase = 'start' | 'move' | 'end' | 'cancel';
export type ExpandedNotePullPoint = { pointerId: number; x: number; y: number };
export type ExpandedNotePullDetail = ExpandedNotePullPoint & {
  noteId: string;
  phase: ExpandedNotePullPhase;
  at: number;
};

/**
 * Installs a touch pull-down-to-dismiss gesture on an expanded note document or host surface.
 * Self-contained so it can be serialized into RUNTIME_NOTE_LAYOUT_HELPER for sandboxed note iframes:
 * - Yield immediately when the note prevents default, stops propagation, has active text selection,
 *   scrolled content (`scrollTop > 0`), editable/range/draggable/canvas/dialog targets, or explicit
 *   touch/pointer drag handlers on the pressed path.
 * - Upward and horizontal swipes release to native scrolling without interference.
 */
export function installExpandedNotePull(root: Document | HTMLElement, options: {
  enabled(): boolean;
  emit(phase: ExpandedNotePullPhase, point: ExpandedNotePullPoint): boolean | void;
}) {
  const documentValue = root.nodeType === 9 ? root as Document : root.ownerDocument!;
  const view = documentValue.defaultView!;
  const blockedSelector = [
    'input:not([type="button"],[type="submit"],[type="reset"],[type="checkbox"],[type="radio"])',
    'textarea',
    'select',
    '[contenteditable]:not([contenteditable="false"])',
    '[draggable="true"]',
    '[role="slider"]',
    '[role="scrollbar"]',
    'canvas',
    'video',
    'audio',
    'dialog',
    '[role="dialog"]',
    '[data-radix-popper-content-wrapper]',
    '[data-sheet-swipe="off"]',
    '[data-pull-dismiss="off"]',
  ].join(',');
  const dragReactProps = [
    'onTouchMove',
    'onTouchMoveCapture',
    'onPointerMoveCapture',
    'onDragStart',
  ];

  type ActivePull = {
    id: number;
    source: 'touch' | 'pointer';
    startX: number;
    startY: number;
    startScreenX: number;
    startScreenY: number;
    screenScale: number;
    lastX: number;
    lastY: number;
    engaged: boolean;
  };

  let active: ActivePull | undefined;
  let suppressClick = false;
  let touchActiveUntil = 0;

  const canStartOnPath = (target: EventTarget | null, path: EventTarget[]): boolean => {
    const startEl = target instanceof view.Element
      ? target
      : (target as Node | null)?.parentElement ?? null;
    if (!startEl || view.getSelection?.()?.toString()) return false;

    for (const node of path) {
      if (!(node instanceof view.Element)) continue;
      if (node === root) break;
      const htmlEl = node as HTMLElement;
      const isDocRoot = node === documentValue.body || node === documentValue.documentElement;
      if (!isDocRoot) {
        if (htmlEl.matches?.(blockedSelector)) return false;
        const keys = Object.keys(htmlEl);
        const reactRoot = keys.some(key => key.startsWith('__reactContainer$'));
        if (!reactRoot && (htmlEl.ontouchstart || htmlEl.ontouchmove || htmlEl.onpointerdown || htmlEl.onpointermove || htmlEl.ondragstart)) {
          return false;
        }
        const propsKey = keys.find(key => key.startsWith('__reactProps$'));
        const props = propsKey ? (htmlEl as unknown as Record<string, Record<string, unknown>>)[propsKey] : undefined;
        if (props && dragReactProps.some(name => typeof props[name] === 'function')) return false;
        const style = view.getComputedStyle(htmlEl);
        const touchAction = style.touchAction;
        if (touchAction === 'none' || touchAction === 'pan-x' || touchAction === 'pinch-zoom') return false;
      }
      if (htmlEl.scrollTop > 2 && htmlEl.scrollHeight > htmlEl.clientHeight + 1) return false;
    }

    if (root.nodeType === 9) {
      const scroller = documentValue.scrollingElement || documentValue.documentElement;
      if (scroller && scroller.scrollTop > 2) return false;
      if (documentValue.body && documentValue.body.scrollTop > 2) return false;
    } else if ((root as HTMLElement).scrollTop > 2) {
      return false;
    }
    return true;
  };

  const abort = () => {
    const current = active;
    active = undefined;
    if (current?.engaged) {
      options.emit('cancel', { pointerId: current.id, x: current.lastX, y: current.lastY });
    }
  };

  const stepMove = (id: number, source: 'touch' | 'pointer', clientX: number, clientY: number, screenX: number, screenY: number, event: Event) => {
    if (!active || active.id !== id || active.source !== source) return;
    if (!options.enabled() || event.defaultPrevented) {
      abort();
      return;
    }
    if (!active.engaged) {
      const dx = clientX - active.startX;
      const dy = clientY - active.startY;
      const dist = Math.hypot(dx, dy);
      if (dist < 4) return;
      if (dy < -5 || (Math.abs(dx) > 10 && Math.abs(dx) > Math.max(0, dy) * 1.35)) {
        active = undefined;
        return;
      }
      if (dy <= 0 || Math.abs(dx) > dy * 1.25) return;
      if (event.cancelable) event.preventDefault();
      if (dy < 8) return;
      const dScreenY = screenY - active.startScreenY;
      active.screenScale = Math.abs(dScreenY) > 0.5 ? dy / dScreenY : 0;
      if (options.emit('start', { pointerId: id, x: active.startX, y: active.startY }) === false) {
        active = undefined;
        return;
      }
      active.engaged = true;
      suppressClick = true;
      active.lastX = clientX;
      active.lastY = clientY;
      options.emit('move', { pointerId: id, x: clientX, y: clientY });
      return;
    }
    if (event.cancelable) event.preventDefault();
    const x = active.screenScale > 0 ? active.startX + (screenX - active.startScreenX) * active.screenScale : clientX;
    const y = active.screenScale > 0 ? active.startY + (screenY - active.startScreenY) * active.screenScale : clientY;
    active.lastX = x;
    active.lastY = y;
    options.emit('move', { pointerId: id, x, y });
  };

  const stepEnd = (id: number, source: 'touch' | 'pointer', clientX: number, clientY: number, screenX: number, screenY: number, cancelled: boolean, event: Event) => {
    if (!active || active.id !== id || active.source !== source) return;
    const current = active;
    active = undefined;
    if (!current.engaged) return;
    if (!cancelled && event.cancelable) event.preventDefault();
    const x = current.screenScale > 0 ? current.startX + (screenX - current.startScreenX) * current.screenScale : clientX;
    const y = current.screenScale > 0 ? current.startY + (screenY - current.startScreenY) * current.screenScale : clientY;
    options.emit(cancelled ? 'cancel' : 'end', { pointerId: id, x, y });
  };

  const onTouchStart = (event: TouchEvent) => {
    touchActiveUntil = Date.now() + 1000;
    suppressClick = false;
    if (event.touches.length !== 1) {
      abort();
      return;
    }
    if (active && !(active.source === 'pointer' && !active.engaged)) return;
    if (!options.enabled() || event.defaultPrevented) return;
    const touch = event.touches[0]!;
    if (!canStartOnPath(event.target, event.composedPath())) return;
    active = {
      id: touch.identifier,
      source: 'touch',
      startX: touch.clientX,
      startY: touch.clientY,
      startScreenX: touch.screenX,
      startScreenY: touch.screenY,
      screenScale: 0,
      lastX: touch.clientX,
      lastY: touch.clientY,
      engaged: false,
    };
  };

  const onTouchMove = (event: TouchEvent) => {
    touchActiveUntil = Date.now() + 1000;
    if (!active || active.source !== 'touch') return;
    if (event.touches.length !== 1) {
      abort();
      return;
    }
    const touch = Array.from(event.touches).find(item => item.identifier === active!.id);
    if (!touch) return;
    stepMove(touch.identifier, 'touch', touch.clientX, touch.clientY, touch.screenX, touch.screenY, event);
  };

  const onTouchEnd = (event: TouchEvent) => {
    touchActiveUntil = Date.now() + 1000;
    if (!active || active.source !== 'touch') return;
    const touch = Array.from(event.changedTouches).find(item => item.identifier === active!.id);
    if (!touch) return;
    stepEnd(touch.identifier, 'touch', touch.clientX, touch.clientY, touch.screenX, touch.screenY, event.type !== 'touchend', event);
  };

  const onPointerDown = (event: PointerEvent) => {
    if (event.pointerType !== 'touch' || Date.now() < touchActiveUntil) return;
    suppressClick = false;
    if (active && active.id !== event.pointerId) {
      abort();
      return;
    }
    if (active || !options.enabled() || !event.isPrimary || event.button !== 0 || event.defaultPrevented) return;
    if (!canStartOnPath(event.target, event.composedPath())) return;
    active = {
      id: event.pointerId,
      source: 'pointer',
      startX: event.clientX,
      startY: event.clientY,
      startScreenX: event.screenX,
      startScreenY: event.screenY,
      screenScale: 0,
      lastX: event.clientX,
      lastY: event.clientY,
      engaged: false,
    };
  };

  const onPointerMove = (event: PointerEvent) => {
    if (event.pointerType !== 'touch' || !active || active.source !== 'pointer') return;
    stepMove(event.pointerId, 'pointer', event.clientX, event.clientY, event.screenX, event.screenY, event);
  };

  const onPointerEnd = (event: PointerEvent) => {
    if (event.pointerType !== 'touch' || !active || active.source !== 'pointer') return;
    stepEnd(event.pointerId, 'pointer', event.clientX, event.clientY, event.screenX, event.screenY, event.type !== 'pointerup', event);
  };

  const onClickCapture = (event: Event) => {
    if (!suppressClick) return;
    suppressClick = false;
    event.preventDefault();
    event.stopPropagation();
  };

  root.addEventListener('touchstart', onTouchStart as EventListener, { passive: true });
  root.addEventListener('touchmove', onTouchMove as EventListener, { passive: false });
  root.addEventListener('touchend', onTouchEnd as EventListener, { passive: false });
  root.addEventListener('touchcancel', onTouchEnd as EventListener, { passive: true });
  root.addEventListener('pointerdown', onPointerDown as EventListener, { passive: true });
  view.addEventListener('pointermove', onPointerMove as EventListener, { passive: false });
  view.addEventListener('pointerup', onPointerEnd as EventListener, { passive: false });
  view.addEventListener('pointercancel', onPointerEnd as EventListener, { passive: true });
  root.addEventListener('click', onClickCapture, true);
  view.addEventListener('blur', abort);

  return {
    cancel: abort,
    dispose() {
      abort();
      root.removeEventListener('touchstart', onTouchStart as EventListener);
      root.removeEventListener('touchmove', onTouchMove as EventListener);
      root.removeEventListener('touchend', onTouchEnd as EventListener);
      root.removeEventListener('touchcancel', onTouchEnd as EventListener);
      root.removeEventListener('pointerdown', onPointerDown as EventListener);
      view.removeEventListener('pointermove', onPointerMove as EventListener);
      view.removeEventListener('pointerup', onPointerEnd as EventListener);
      view.removeEventListener('pointercancel', onPointerEnd as EventListener);
      root.removeEventListener('click', onClickCapture, true);
      view.removeEventListener('blur', abort);
    },
  };
}
