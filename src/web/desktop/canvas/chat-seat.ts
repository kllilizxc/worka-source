/** Run a capture callback at most once, even if a surface repaints. */
export function once(callback: () => void) {
  let done = false;
  return () => { if (!done) { done = true; callback(); } };
}

/** Follow the shared identity seat using geometry notifications. Transform-only
 * animations require frame sampling because ResizeObserver cannot see them. */
export function followCanvasSeat({ view, anchor, panel, observed, update, until, watchAttributes = false }: {
  view: Window & typeof globalThis;
  anchor?: HTMLElement | null;
  panel?: HTMLElement | null;
  observed: Array<Element | null | undefined>;
  update: () => boolean | void;
  until?: number;
  watchAttributes?: boolean;
}) {
  let stopped = false, frame = 0;
  const available = () => !stopped && (until === undefined || performance.now() < until);
  const moving = () => {
    // The reveal's native tracks live in the iframe, where no host ancestor animates: its flag keeps the seat followed.
    if (panel?.hasAttribute('data-reveal-moving')) return true;
    for (let node: HTMLElement | null | undefined = anchor; node; node = node === panel ? undefined : node.parentElement) {
      for (const animation of node.getAnimations?.() ?? []) {
        if (animation.playState !== 'running') continue;
        const frames = (animation.effect as KeyframeEffect | null)?.getKeyframes?.();
        if (!frames || frames.some(keyframe => 'transform' in keyframe || 'translate' in keyframe)) return true;
      }
      if (node === panel) break;
    }
    return false;
  };
  const schedule = () => { if (available() && !frame) frame = view.requestAnimationFrame(follow); };
  const follow = () => {
    frame = 0;
    if (!available() || !anchor?.isConnected || update() === false) return;
    if (moving()) schedule();
  };
  const resize = anchor && typeof view.ResizeObserver === 'function' ? new view.ResizeObserver(schedule) : undefined;
  for (const element of new Set(observed)) if (element) resize?.observe(element);
  const mutation = anchor && watchAttributes && typeof view.MutationObserver === 'function' ? new view.MutationObserver(schedule) : undefined;
  if (mutation) for (let node: HTMLElement | null | undefined = anchor; node; node = node === panel ? undefined : node.parentElement) {
    mutation.observe(node, { attributes: true, attributeFilter: ['style', 'class', 'data-reveal-moving', 'data-dragging', 'data-sheet-height'] });
    if (node === panel) break;
  }
  panel?.addEventListener('worka-reveal-motion', schedule);
  panel?.addEventListener('animationstart', schedule, true);
  panel?.addEventListener('transitionrun', schedule, true);
  view.addEventListener('resize', schedule);
  if (anchor) schedule();
  return () => {
    stopped = true; view.cancelAnimationFrame(frame); resize?.disconnect(); mutation?.disconnect();
    panel?.removeEventListener('worka-reveal-motion', schedule);
    panel?.removeEventListener('animationstart', schedule, true);
    panel?.removeEventListener('transitionrun', schedule, true);
    view.removeEventListener('resize', schedule);
  };
}
