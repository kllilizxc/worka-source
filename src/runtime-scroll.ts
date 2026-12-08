/** Runs inside the isolated note document; only offsets cross the authenticated bridge. */
export function installNoteScrollMemory(version: number) {
  const url = new URL(location.href);
  const token = url.searchParams.get('token');
  const origin = url.searchParams.get('origin');
  const generation = url.searchParams.get('scrollGeneration');
  if (!token || !origin || parent === window) return;
  let mode = url.searchParams.get('mode') === 'compact' ? 'compact' : 'expanded';
  type Position = { selector: string; x: number; y: number };
  const positions = new Map<string, Position>();
  let pending = new Map<string, Position>();
  let received = false;
  let interacted = url.searchParams.has('focus');
  let restoring = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let frame = 0;
  const post = (method: string, params: object) => parent.postMessage({ bridge: 'dsh-workbench-iframe', version, token, kind: 'notification', method, params: { ...params, generation, mode } }, origin);
  const locate = (element: Element): string | undefined => {
    if (element === document.scrollingElement || element === document.documentElement || element === document.body) return 'document';
    const path: string[] = [];
    let current: Element | null = element;
    while (current && current !== document.body && path.length < 32) {
      const parentElement: Element | null = current.parentElement;
      if (!parentElement) return;
      path.unshift(`${current.tagName.toLowerCase()}:nth-child(${Array.prototype.indexOf.call(parentElement.children, current) + 1})`);
      current = parentElement;
    }
    return current === document.body ? `body>${path.join('>')}` : undefined;
  };
  const flush = () => {
    frame = 0;
    if (received && !restoring) post('ui.scrollSnapshot', { positions: [...positions.values()].slice(-64) });
  };
  const stop = () => {
    pending.clear(); restoring = false;
    observer.disconnect(); resize.disconnect();
    if (timer) clearTimeout(timer);
  };
  const restore = () => {
    for (const [key, value] of pending) {
      let element: Element | null;
      try { element = key === 'document' ? document.scrollingElement : document.querySelector(key); } catch { pending.delete(key); continue; }
      if (!element) continue;
      resize.observe(element);
      // Async note content may not have reached its saved extent yet.
      if (element.scrollHeight - element.clientHeight < value.y || element.scrollWidth - element.clientWidth < value.x) continue;
      element.scrollTo({ left: value.x, top: value.y, behavior: 'instant' });
      pending.delete(key);
    }
    if (!pending.size) stop();
  };
  const observer = new MutationObserver(restore);
  const resize = new ResizeObserver(restore);
  document.addEventListener('scroll', event => {
    if (restoring) return;
    const element = event.target === document ? document.scrollingElement : event.target;
    if (!(element instanceof Element)) return;
    const selector = locate(element);
    if (!selector) return;
    positions.delete(selector);
    positions.set(selector, { selector, x: element.scrollLeft, y: element.scrollTop });
    if (positions.size > 64) positions.delete(positions.keys().next().value!);
    if (!frame) frame = requestAnimationFrame(flush);
  }, true);
  // A deliberate user gesture wins over delayed restoration.
  for (const name of ['pointerdown', 'wheel', 'touchstart', 'keydown']) document.addEventListener(name, () => { interacted = true; stop(); }, { capture: true, passive: true });
  addEventListener('message', event => {
    const data = event.data;
    if (event.source !== parent || event.origin !== origin || data?.bridge !== 'dsh-workbench-parent' || data.version !== version || data.token !== token) return;
    if (data.kind === 'init') {
      if ((data.mode === 'compact' || data.mode === 'expanded') && data.mode !== mode) {
        // Changing the presentation can clamp or hide a live scroller. Its next
        // offsets belong to the new mode, never to the previous reading position.
        if (frame) cancelAnimationFrame(frame);
        flush(); stop(); positions.clear();
        mode = data.mode; received = false; interacted = Boolean(data.focus);
        post('ui.scrollReady', {});
      }
      if (data.focus) { interacted = true; stop(); }
      return;
    }
    if (received || data.generation !== generation || data.kind !== 'scroll-restore' || (data.mode !== undefined && data.mode !== mode) || !Array.isArray(data.positions)) return;
    received = true;
    if (interacted) { flush(); return; }
    for (const value of data.positions.slice(0, 64)) {
      if (!value || typeof value.selector !== 'string' || value.selector.length > 2048 || !Number.isFinite(value.x) || !Number.isFinite(value.y) || value.x < 0 || value.y < 0) continue;
      positions.set(value.selector, value); pending.set(value.selector, value);
    }
    if (!pending.size) return;
    restoring = true;
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'hidden'] });
    resize.observe(document.body);
    timer = setTimeout(stop, 10_000);
    restore();
  });
  addEventListener('pagehide', () => { stop(); flush(); });
  post('ui.scrollReady', {});
}

/** Report a mode handoff after its layout has reached the resident iframe. */
export function installNotePresentationPaint(version: number) {
  const url = new URL(location.href), token = url.searchParams.get('token'), origin = url.searchParams.get('origin');
  const generation = url.searchParams.get('frontendGeneration');
  if (!token || !origin || parent === window) return;
  let mode = url.searchParams.get('mode') === 'compact' ? 'compact' : 'expanded';
  addEventListener('message', event => {
    const data = event.data;
    if (event.source !== parent || event.origin !== origin || data?.bridge !== 'dsh-workbench-parent' || data.version !== version || data.token !== token) return;
    // The host may receive the init paint before a slow React commit.
    // Echo the request that marks that specific expanded commit.
    const paint = data.kind === 'presentation-commit' && typeof data.paint === 'number' ? data.paint : null;
    if (paint !== null) {
      if (mode !== 'expanded') return;
    } else {
      if (data.kind !== 'init' || (data.mode !== 'compact' && data.mode !== 'expanded')) return;
      mode = data.mode;
    }
    const next = mode;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (next === mode) parent.postMessage({ bridge: 'dsh-workbench-iframe', version, token, kind: 'notification', method: 'ui.presentationPainted', params: { mode, paint, ...(generation ? { generation } : {}) } }, origin);
    }));
  });
}
