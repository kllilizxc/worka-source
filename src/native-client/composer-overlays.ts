/** Inline command lists and portaled menus share the native frame's viewport. */
export function observeComposerOverlays(composer: HTMLElement, onHeight: (height: number) => void) {
  const document = composer.ownerDocument;
  const window = document.defaultView!;
  const selector = '[data-composer-options-panel], [data-question-key], [role="menu"], [role="listbox"], [role="dialog"], [role="tooltip"], [popover]';
  let layers: Element[] = [], inlineLayers: Element[] = [];
  let toolbar: HTMLElement | null = null;
  const positioned = (node: Element) => ['absolute', 'fixed'].includes(window.getComputedStyle(node).position);
  const visible = (node: Element) => node.getClientRects().length > 0 && window.getComputedStyle(node).visibility !== 'hidden';
  // A listbox's labels can sit outside its scrollport. Measure the positioned
  // surface, rather than just its rows, without depending on native CSS names.
  const surface = (element: Element) => {
    for (let node: Element | null = element; node && node !== composer && node !== document.body; node = node.parentElement) {
      if (positioned(node)) return node;
    }
    return element;
  };
  const measure = () => {
    const bounds = toolbar?.getBoundingClientRect();
    // Third-party controls may mount an inline positioned popup without a role.
    // Its layout rect is available even while the toolbar scrollport clips its paint.
    const escaping = bounds ? inlineLayers.filter(layer => {
      if (!visible(layer)) return false;
      const rect = layer.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && (rect.top < bounds.top - 1 || rect.bottom > bounds.bottom + 1
        || rect.left < bounds.left - 1 || rect.right > bounds.right + 1);
    }) : [];
    toolbar?.toggleAttribute('data-worka-toolbar-overlay', escaping.length > 0);
    const height = Math.max(0, ...[...layers.filter(visible), ...escaping].map(layer => window.innerHeight - layer.getBoundingClientRect().top + 20));
    onHeight(Math.min(window.innerHeight, Math.ceil(height)));
  };
  const resize = new ResizeObserver(measure);
  const placement = new MutationObserver(measure);
  const bind = () => {
    const portals = Array.from(document.body.children).filter(child => !child.contains(composer));
    const next = [...new Set([
      ...composer.querySelectorAll(selector),
      ...portals.flatMap(root => [...(root.matches(selector) ? [root] : []), ...root.querySelectorAll(selector)]),
    ].map(surface))];
    const nextToolbar = composer.querySelector<HTMLElement>('[data-composer-toolbar]');
    // Limit compatibility measurement to the small options toolbar, never the transcript.
    const nextInline = nextToolbar ? Array.from(nextToolbar.querySelectorAll('*')).filter(positioned) : [];
    const changed = (a: Element[], b: Element[]) => a.length !== b.length || a.some((layer, index) => layer !== b[index]);
    if (nextToolbar !== toolbar || changed(next, layers) || changed(nextInline, inlineLayers)) {
      toolbar?.removeAttribute('data-worka-toolbar-overlay');
      toolbar = nextToolbar;
      resize.disconnect(); placement.disconnect();
      layers = next; inlineLayers = nextInline;
      if (toolbar) resize.observe(toolbar);
      for (const layer of new Set([...layers, ...inlineLayers])) {
        resize.observe(layer);
        placement.observe(layer, { attributes: true, attributeFilter: ['style', 'class', 'hidden', 'aria-hidden', 'data-open', 'data-state', 'open'] });
      }
    }
    measure();
  };
  // Observe the composer and body portal mounts, never the streaming history.
  const children = new MutationObserver(bind);
  children.observe(composer, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-expanded', 'aria-controls', 'data-state', 'open'] });
  children.observe(document.body, { childList: true });
  const visibilityChanged = (event: TransitionEvent) => {
    if (event.propertyName === 'visibility' && (event.target as Element).matches('[data-composer-options-panel]')) measure();
  };
  composer.addEventListener('transitionend', visibilityChanged);
  composer.addEventListener('transitioncancel', visibilityChanged);
  window.addEventListener('resize', measure);
  bind();
  return () => {
    children.disconnect(); placement.disconnect(); resize.disconnect();
    toolbar?.removeAttribute('data-worka-toolbar-overlay');
    composer.removeEventListener('transitionend', visibilityChanged);
    composer.removeEventListener('transitioncancel', visibilityChanged);
    window.removeEventListener('resize', measure);
    onHeight(0);
  };
}
