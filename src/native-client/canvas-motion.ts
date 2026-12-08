/** A single native motion policy covers Canvas handoffs and reduced motion.
 * It suppresses decoration only; input, history readiness and interaction are
 * still owned by their respective components. */
export function nativeMotionReduced(doc: Document | undefined) {
  return Boolean(doc?.documentElement?.hasAttribute('data-worka-canvas-motion')
    || doc?.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
}

/** The two CSS transitions that accompany native decoration use the same
 * policy as the imperative effects. Keep this in the embedded document once. */
export const NATIVE_CANVAS_MOTION_CSS = `html[data-worka-canvas-motion] :is([data-worka-embedded] [data-composer-primary], [data-worka-history-deck]) { transition: none; }`;

type Watch = { observer: MutationObserver; callbacks: Set<() => void> };
const watches = new WeakMap<Document, Watch>();

/** One observer per native document finishes effects that were already running
 * when the presenter took ownership. Subscribers keep their own cleanup. */
function onCanvasMotion(doc: Document, finish: () => void) {
  const Observer = doc.defaultView?.MutationObserver;
  if (!Observer || !doc.documentElement) return () => {};
  let watch = watches.get(doc);
  if (!watch) {
    const callbacks = new Set<() => void>();
    const observer = new Observer(() => {
      if (!doc.documentElement.hasAttribute('data-worka-canvas-motion')) return;
      for (const callback of [...callbacks]) if (callbacks.has(callback)) callback();
    });
    observer.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-worka-canvas-motion'] });
    watch = { observer, callbacks }; watches.set(doc, watch);
  }
  const current = watch;
  const callback = () => finish();
  current.callbacks.add(callback);
  return () => {
    current.callbacks.delete(callback);
    if (!current.callbacks.size && watches.get(doc) === current) {
      current.observer.disconnect(); watches.delete(doc);
    }
  };
}

export const nativeMotionPolicy = { reduced: nativeMotionReduced, onCanvas: onCanvasMotion };
