type Rect = { x: number; y: number; width: number; height: number };
/** Count half the smaller area, so a zoomed-in card larger than the viewport can still qualify. */
export function compactVisible(card: Rect, viewport: Rect) {
  const area = Math.min(card.width * card.height, viewport.width * viewport.height);
  const width = Math.max(0, Math.min(card.x + card.width, viewport.x + viewport.width) - Math.max(card.x, viewport.x));
  const height = Math.max(0, Math.min(card.y + card.height, viewport.y + viewport.height) - Math.max(card.y, viewport.y));
  return area > 0 && width * height >= 0.5 * area;
}

/** Respect ancestor clipping (including the phone feed) and adapt the threshold as a card is zoomed. */
export function observeCompactViewport(element: HTMLElement, update: (visible: boolean) => void) {
  if (typeof IntersectionObserver !== 'function') return;
  let observer: IntersectionObserver | undefined, threshold = -1;
  const attach = () => {
    const rect = element.getBoundingClientRect();
    const area = rect.width * rect.height;
    const desired = area > 0 ? 0.5 * Math.min(1, innerWidth * innerHeight / area) : 0.5;
    if (threshold === desired) return;
    threshold = desired;
    observer?.disconnect();
    observer = new IntersectionObserver(entries => {
      const entry = entries.at(-1);
      if (!entry) return;
      const bounds = entry.boundingClientRect, intersection = entry.intersectionRect;
      const limit = Math.min(bounds.width * bounds.height, innerWidth * innerHeight);
      update(entry.isIntersecting && limit > 0 && intersection.width * intersection.height >= limit / 2);
    }, { threshold: desired });
    observer.observe(element);
  };
  const world = element.closest('.world');
  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(attach) : undefined;
  resize?.observe(element);
  window.addEventListener('resize', attach);
  world?.addEventListener('dsh-workbench-canvas-layout', attach);
  attach();
  return () => {
    observer?.disconnect(); resize?.disconnect(); window.removeEventListener('resize', attach);
    world?.removeEventListener('dsh-workbench-canvas-layout', attach); update(false);
  };
}
