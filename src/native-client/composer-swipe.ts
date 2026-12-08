import type { NativeSheetGesture } from '../native-conversation-contract';

/** Editing owns its scroll, selection and controls. Only an idle editor or the
 * composer's free surface can become the start of a conversation reveal. */
export function composerSwipeTarget(target: Element, root: HTMLElement) {
  const composer = target.closest<HTMLElement>('[data-conversation-region="composer"]');
  if (!composer || !root.contains(composer) || target.closest('button, a, input, select, summary, [role="button"], [data-worka-reference-chips], [data-worka-home-links]')) return false;
  const doc = root.ownerDocument;
  if (doc.getSelection()?.isCollapsed === false) return false;
  const editor = target.closest<HTMLElement>('textarea, [contenteditable="true"], [role="textbox"]');
  if (editor) {
    if (editor.contains(doc.activeElement)) return false;
    if (editor instanceof HTMLTextAreaElement && editor.selectionStart !== editor.selectionEnd) return false;
  }
  for (let node: Element | null = target; node && node !== composer; node = node.parentElement) {
    if (node.scrollHeight > node.clientHeight + 1 && (node === editor || /auto|scroll/.test(getComputedStyle(node).overflowY))) return false;
  }
  return true;
}

/** Touch events let the native editor keep taps without disabling native scroll
 * up front. Once the upward intent is clear, this document owns the remaining
 * samples and suppresses the synthetic click; the host owns all visual motion. */
export function installComposerSwipe(root: HTMLElement, enabled: () => boolean, publish: (gesture: NativeSheetGesture) => void) {
  let serial = 0, composing = false, suppressClickUntil = 0;
  let live: { id: number; gestureId: number; x: number; y: number; time: number; lastY: number; lastTime: number; engaged: boolean } | undefined;
  const emit = (phase: NativeSheetGesture['phase'], y: number, time: number) => publish({ phase, gestureId: live!.gestureId, y, time });
  const cancel = () => {
    if (live?.engaged) emit('cancel', live.lastY, live.lastTime);
    live = undefined;
  };
  const start = (event: TouchEvent) => {
    cancel(); suppressClickUntil = 0;
    const target = event.target;
    if (event.touches.length !== 1 || composing || !enabled() || !(target instanceof Element) || !composerSwipeTarget(target, root)) return;
    const touch = event.touches[0]!;
    live = { id: touch.identifier, gestureId: ++serial, x: touch.clientX, y: touch.clientY, time: event.timeStamp, lastY: touch.clientY, lastTime: event.timeStamp, engaged: false };
  };
  const move = (event: TouchEvent) => {
    if (!live) return;
    if (event.touches.length !== 1 || composing || !enabled()) { cancel(); return; }
    const touch = Array.from(event.touches).find(touch => touch.identifier === live!.id);
    if (!touch) { cancel(); return; }
    if (!live.engaged) {
      const dx = touch.clientX - live.x, dy = touch.clientY - live.y;
      if (Math.hypot(dx, dy) < 10) return;
      // Non-cancelable samples also occur when the embedded page has no native
      // scroll to cancel. Only touchcancel relinquishes an accepted gesture.
      if (dy >= 0 || Math.abs(dx) > -dy || event.timeStamp - live.time > 350) { cancel(); return; }
      live.engaged = true; suppressClickUntil = performance.now() + 500;
      emit('start', live.y, live.time);
    }
    if (event.cancelable) event.preventDefault();
    live.lastY = touch.clientY; live.lastTime = event.timeStamp;
    emit('move', touch.clientY, event.timeStamp);
  };
  const end = (event: TouchEvent) => {
    if (!live) return;
    const touch = Array.from(event.changedTouches).find(touch => touch.identifier === live!.id);
    if (!touch) return;
    if (live.engaged) {
      if (event.cancelable) event.preventDefault();
      suppressClickUntil = performance.now() + 500;
      emit(event.type === 'touchcancel' ? 'cancel' : 'end', touch.clientY, event.timeStamp);
    }
    live = undefined;
  };
  const click = (event: MouseEvent) => { if (event.detail !== 0 && performance.now() < suppressClickUntil) { suppressClickUntil = 0; event.preventDefault(); event.stopPropagation(); } };
  const compositionStart = () => { composing = true; cancel(); };
  const compositionEnd = () => { composing = false; };
  const doc = root.ownerDocument, win = doc.defaultView!;
  root.addEventListener('touchstart', start, { capture: true, passive: true });
  root.addEventListener('touchmove', move, { capture: true, passive: false });
  root.addEventListener('touchend', end, { capture: true, passive: false });
  root.addEventListener('touchcancel', end, { capture: true, passive: false });
  root.addEventListener('click', click, true);
  root.addEventListener('compositionstart', compositionStart, true);
  root.addEventListener('compositionend', compositionEnd, true);
  win.addEventListener('blur', cancel); doc.addEventListener('visibilitychange', cancel);
  return () => {
    cancel();
    root.removeEventListener('touchstart', start, true); root.removeEventListener('touchmove', move, true);
    root.removeEventListener('touchend', end, true); root.removeEventListener('touchcancel', end, true);
    root.removeEventListener('click', click, true); root.removeEventListener('compositionstart', compositionStart, true); root.removeEventListener('compositionend', compositionEnd, true);
    win.removeEventListener('blur', cancel); doc.removeEventListener('visibilitychange', cancel);
  };
}
