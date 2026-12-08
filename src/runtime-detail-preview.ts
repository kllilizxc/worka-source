import { renderDomSnapshot, snapshotBlob } from './dom-snapshot';
import { DETAIL_PREVIEW_PIXELS } from './detail-preview-contract';

const INPUT_QUIET_MS = 450, REFRESH_INTERVAL_MS = 2_000;
const inputEvents = ['keydown', 'input', 'change'];
const pointerEvents = ['pointerdown', 'pointermove', 'pointerup', 'pointercancel'] as const;

export type DetailPreviewImage = {
  picture: Blob; width: number; height: number; dpr: number; presentation: string; capturedAt: number;
};

/** One capture at a time, only for the settled expanded surface. DOM churn
 * requests a later refresh without cancelling a viable frame already in progress. */
export function detailPreviews(publish: (preview: DetailPreviewImage) => void) {
  let expanded = false, active = false, dirty = false, running = false;
  const pressed = new Set<number>();
  let composing = false;
  let revision = 0, presentation = '', inputAt = -Infinity, attempted = -Infinity;
  let timer: number | undefined, idle: number | undefined, observer: MutationObserver | undefined;
  let listeners: AbortController | undefined;

  function schedule() {
    if (!active || !dirty || running || composing || pressed.size || document.visibilityState === 'hidden' || timer !== undefined || idle !== undefined) return;
    const wait = Math.max(0, inputAt + INPUT_QUIET_MS - performance.now(), attempted + REFRESH_INTERVAL_MS - performance.now());
    timer = window.setTimeout(() => {
      timer = undefined;
      idle = requestIdleCallback(capture);
    }, wait);
  }
  function changed() { dirty = true; schedule(); }
  function input() { inputAt = performance.now(); revision++; changed(); }
  function pointer(event: PointerEvent) {
    // A move with no buttons also repairs a release that occurred outside the iframe.
    const wasDown = pressed.has(event.pointerId);
    const down = event.type === 'pointerdown' || (event.type === 'pointermove' && event.buttons !== 0);
    if (down === wasDown) return;
    if (down) pressed.add(event.pointerId); else pressed.delete(event.pointerId);
    input();
  }
  function composition(event: CompositionEvent) { composing = event.type === 'compositionstart'; input(); }
  function release() { if (pressed.size || composing) { pressed.clear(); composing = false; input(); } }
  function visibility() { if (document.visibilityState === 'hidden') release(); else changed(); }
  function trackInput() {
    if (listeners || typeof requestIdleCallback !== 'function') return;
    listeners = new AbortController();
    const options = { capture: true, signal: listeners.signal };
    for (const event of pointerEvents) window.addEventListener(event, pointer, options);
    for (const event of inputEvents) document.addEventListener(event, input, options);
    document.addEventListener('compositionstart', composition, options);
    document.addEventListener('compositionend', composition, options);
    window.addEventListener('blur', release, { signal: listeners.signal });
    window.addEventListener('scroll', input, options);
    window.addEventListener('resize', changed, options);
    document.addEventListener('visibilitychange', visibility, options);
    document.fonts.addEventListener('loadingdone', changed, options);
    document.addEventListener('load', changed, options);
  }
  async function capture() {
    idle = undefined;
    if (!active || running || composing || pressed.size || document.visibilityState === 'hidden') return;
    if (performance.now() - inputAt < INPUT_QUIET_MS) { schedule(); return; }
    running = true; dirty = false; attempted = performance.now();
    const version = revision, width = innerWidth, height = innerHeight, dpr = devicePixelRatio, capturedAt = Date.now();
    const current = () => active && revision === version && width === innerWidth && height === innerHeight && devicePixelRatio === dpr;
    let canvas: HTMLCanvasElement | undefined;
    try {
      if (!width || !height) return;
      if (document.fonts.status === 'loading') return;
      ({ canvas } = await renderDomSnapshot(document.documentElement, { x: 0, y: 0, width, height },
        { preview: true, selectedAt: capturedAt, scale: Math.min(1, dpr, Math.sqrt(DETAIL_PREVIEW_PIXELS / (width * height))), isCurrent: current }));
      if (!current()) return;
      const picture = await snapshotBlob(canvas);
      if (current()) publish({ picture, width, height, dpr, presentation, capturedAt });
    } catch { /* Keep the last successfully decoded image. */ }
    finally {
      if (canvas) { canvas.width = 0; canvas.height = 0; }
      running = false; schedule();
    }
  }
  function pause() {
    if (!active) return;
    active = false; revision++;
    clearTimeout(timer); timer = undefined;
    if (idle !== undefined) { cancelIdleCallback(idle); idle = undefined; }
    observer?.disconnect(); observer = undefined;
  }
  return {
    mode(mode: 'compact' | 'expanded', next: string) {
      expanded = mode === 'expanded';
      if (!expanded) {
        pause(); listeners?.abort(); listeners = undefined;
        pressed.clear(); composing = false;
        return;
      }
      // Keep input state through a reversed exit, even while capture is paused.
      trackInput();
      if (presentation !== next) { presentation = next; revision++; attempted = -Infinity; changed(); }
    },
    pause,
    start() {
      if (!expanded || active || !listeners) return;
      active = true;
      observer = new MutationObserver(changed);
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
      changed();
    },
  };
}
