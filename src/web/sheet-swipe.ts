import { Spring } from './spring';
import { springTrajectory, trajectoryAt, type MotionTrajectory } from './surface-motion';

/** Bottom sheets on a phone: the toolbar panels and the dialogs that rise from the bottom edge (sheets.css). */
export const SWIPE_SHEETS = '.utility-panel, dialog:is(.updates-dialog, .desktop-settings, .phone-continuation-dialog)[open]';
const PHONE_QUERY = '(max-width: 680px)';
/** Travel before a touch counts as a drag rather than a tap. */
const SLOP = 8;

/**
 * One finger on a sheet. A drag starts on its header (grabber, title, close), or in its content once that content is
 * scrolled to the top and the finger moves down; sideways movement and upward content scrolls stay the content's own.
 * The sheet follows the finger 1:1 down and resists up; it closes past a third of its height or on a downward flick.
 */
export class SheetSwipe {
  offset: number;
  engaged: boolean;
  private originY: number;
  private velocity = 0;
  private lastY: number;
  private lastTime: number;
  /** `initial`: a sheet caught while still settling continues from where it is, already dragging. */
  constructor(private readonly startX: number, private readonly startY: number, readonly height: number, time: number, private readonly fromContent: boolean, initial = 0) {
    this.lastY = startY;
    this.lastTime = time;
    this.offset = initial;
    this.engaged = initial !== 0;
    this.originY = startY - initial;
  }
  /** `wait`: too early to tell, leave the event alone; `claim`: the touch is the sheet's, keep the page still;
   * `drag`: also move the sheet; `release`: not the sheet's. */
  move(x: number, y: number, time: number): 'wait' | 'claim' | 'drag' | 'release' {
    const dx = x - this.startX, dy = y - this.startY;
    if (!this.engaged) {
      const distance = Math.hypot(dx, dy);
      if (distance < 3) return 'wait';
      if (Math.abs(dx) > Math.abs(dy)) return 'release';
      if (this.fromContent && dy < 0) return 'release';
      if (distance < SLOP) return 'claim';
      this.engaged = true;
      this.originY = y;
      this.lastY = y;
      this.lastTime = time;
      return 'drag';
    }
    const elapsed = time - this.lastTime;
    if (elapsed > 0) this.velocity = (y - this.lastY) / elapsed;
    this.lastY = y;
    this.lastTime = time;
    const travel = y - this.originY;
    this.offset = travel >= 0 ? travel : -Math.min(24, -travel / 4);
    return 'drag';
  }
  /** Downward speed in px/s, only while the finger was still moving at release. */
  releaseVelocity(time: number) { return time - this.lastTime < 100 ? this.velocity * 1000 : 0; }
  get threshold() { return this.height / 3; }
  shouldClose(time: number) {
    const velocity = this.releaseVelocity(time);
    if (velocity > 500 && this.offset > 16) return true;
    if (velocity < -300) return false;
    return this.offset > this.threshold;
  }
}

/** True when some scroller between the finger and the sheet is away from its top, so a downward move scrolls it back. */
function scrolledAway(target: Element, sheet: Element) {
  for (let element: Element | null = target; element && element !== sheet; element = element.parentElement) {
    if (element.scrollTop > 0 && element.scrollHeight > element.clientHeight + 1) return true;
  }
  return false;
}

/** The finger's sheet and how far it has come. A settling sheet can be caught again mid-flight. */
type Live = {
  sheet: HTMLElement;
  scrim: HTMLElement | null;
  swipe?: SheetSwipe;
  spring?: Spring;
  frame?: number;
  compositor?: { lead: Animation; scrim?: Animation; trajectory: MotionTrajectory };
};

/**
 * Lets a swipe down put any phone sheet away, the way the system's own sheets go. Closing is one step back on the shared
 * layer stack (`dismiss`), the same as Escape and Back, so a sheet showing a sub-page returns to its parent page and
 * springs back up instead of leaving. Returns the uninstaller.
 */
export function installSheetSwipe(dismiss: () => void, reducedMotion: () => boolean) {
  let live: Live | undefined;
  const paint = (state: Live, offset: number) => {
    state.sheet.style.translate = offset ? `0 ${offset}px` : '';
    if (state.scrim) state.scrim.style.opacity = offset > 0 ? String(Math.max(0, 1 - offset / Math.max(1, state.sheet.offsetHeight))) : '';
  };
  const stopCompositor = (state: Live) => {
    if (!state.compositor) return;
    state.compositor.lead.cancel();
    state.compositor.scrim?.cancel();
    state.compositor = undefined;
  };
  const clear = (state: Live) => {
    if (state.frame) cancelAnimationFrame(state.frame);
    state.frame = undefined;
    stopCompositor(state);
    paint(state, 0);
    if (live === state) live = undefined;
  };
  const shown = (sheet: HTMLElement) => sheet.isConnected && (!(sheet instanceof HTMLDialogElement) || sheet.open) && sheet.getClientRects().length > 0;
  const settle = (state: Live, from: number, velocity: number, close: boolean) => {
    const height = Math.max(1, state.sheet.offsetHeight);
    const target = close ? height + 24 : 0;
    stopCompositor(state);
    if (reducedMotion()) { if (close) dismiss(); requestAnimationFrame(() => after(state, close)); return; }
    if (typeof state.sheet.animate === 'function') {
      const duration = close ? 280 : 380;
      const trajectory = springTrajectory({ x: from, v: velocity }, target, duration, close ? { response: .3, damping: 1 } : { response: .36, damping: .78 });
      const clamped = trajectory.samples.map(sample => close ? Math.min(sample.x, target) : sample.x);
      paint(state, close ? target : 0);
      const lead = state.sheet.animate(clamped.map((y, index) => ({
        offset: index / (clamped.length - 1), translate: `0 ${y}px`,
      })), { duration, easing: 'linear', fill: 'both' });
      const scrim = state.scrim?.animate(clamped.map((y, index) => ({
        offset: index / (clamped.length - 1), opacity: y > 0 ? Math.max(0, 1 - y / height) : 1,
      })), { duration, easing: 'linear', fill: 'both' });
      const current = state.compositor = { lead, scrim, trajectory };
      void lead.finished.then(() => {
        if (state.compositor !== current) return;
        stopCompositor(state);
        if (!close) { clear(state); return; }
        dismiss();
        requestAnimationFrame(() => after(state, true));
      }, () => {});
      return;
    }
    const spring = state.spring = new Spring(from, close ? { response: .3, damping: 1 } : { response: .36, damping: .78 });
    spring.v = velocity;
    spring.t = target;
    let last = performance.now();
    const tick = (now: number) => {
      spring.step(Math.min(.064, (now - last) / 1000));
      last = now;
      // Closing never springs past the edge and back into view.
      const done = close ? spring.x >= target - 1 : spring.settled(.5);
      paint(state, close ? Math.min(spring.x, target) : spring.x);
      if (!done) { state.frame = requestAnimationFrame(tick); return; }
      state.frame = undefined; state.spring = undefined;
      if (!close) { clear(state); return; }
      dismiss();
      // A sub-page went back and the sheet is still up: bring it back into view.
      requestAnimationFrame(() => after(state, true));
    };
    state.frame = requestAnimationFrame(tick);
  };
  const after = (state: Live, closed: boolean) => {
    if (closed && shown(state.sheet)) { settle(state, state.sheet.offsetHeight + 24, 0, false); return; }
    clear(state);
  };
  const start = (event: TouchEvent) => {
    if (event.touches.length !== 1 || !window.matchMedia?.(PHONE_QUERY).matches) return;
    const target = event.target instanceof Element ? event.target : null;
    const sheet = target?.closest<HTMLElement>(SWIPE_SHEETS);
    if (!target || !sheet || target.closest('input[type="range"], textarea, [contenteditable="true"], [data-sheet-swipe="off"]')) return;
    const touch = event.touches[0]!;
    const header = sheet.querySelector('.panel-header');
    const top = sheet.getBoundingClientRect().top;
    const fromContent = touch.clientY > (header ? header.getBoundingClientRect().bottom : top + 56);
    if (fromContent && scrolledAway(target, sheet)) return;
    if (live && live.sheet !== sheet) clear(live);
    const state: Live = live?.sheet === sheet ? live : { sheet, scrim: document.querySelector<HTMLElement>('.utility-sheet-scrim') };
    // Caught mid-settle: continue from where it is, without waiting for the slop.
    const from = state.compositor
      ? Math.round(trajectoryAt(state.compositor.trajectory, Number(state.compositor.lead.currentTime ?? 0)).x)
      : state.spring ? Math.round(state.spring.x) : 0;
    if (state.frame) cancelAnimationFrame(state.frame);
    state.frame = undefined; state.spring = undefined;
    stopCompositor(state);
    if (from) paint(state, from);
    state.swipe = new SheetSwipe(touch.clientX, touch.clientY, sheet.offsetHeight, event.timeStamp, fromContent && !from, from);
    live = state;
  };
  const move = (event: TouchEvent) => {
    const state = live, swipe = state?.swipe;
    if (!state || !swipe) return;
    const touch = event.touches[0];
    if (!touch) return;
    const result = swipe.move(touch.clientX, touch.clientY, event.timeStamp);
    if (result === 'wait') return;
    if (result === 'release') { state.swipe = undefined; if (!state.frame && !state.compositor) clear(state); return; }
    if (event.cancelable) event.preventDefault();
    if (result === 'drag') paint(state, swipe.offset);
  };
  const end = (event: TouchEvent) => {
    const state = live, swipe = state?.swipe;
    if (!state || !swipe) return;
    state.swipe = undefined;
    if (!swipe.engaged) { if (!state.frame && !state.compositor) clear(state); return; }
    const close = event.type === 'touchend' && swipe.shouldClose(event.timeStamp);
    settle(state, swipe.offset, swipe.releaseVelocity(event.timeStamp), close);
  };
  const options = { capture: true, passive: false } as const;
  document.addEventListener('touchstart', start, { capture: true, passive: true });
  document.addEventListener('touchmove', move, options);
  document.addEventListener('touchend', end, options);
  document.addEventListener('touchcancel', end, options);
  return () => {
    document.removeEventListener('touchstart', start, { capture: true });
    document.removeEventListener('touchmove', move, options);
    document.removeEventListener('touchend', end, options);
    document.removeEventListener('touchcancel', end, options);
    if (live) clear(live);
  };
}
