/** Lazy images outside this viewport need not delay the visible handoff. */
export function pendingHistoryImages(root: HTMLElement): HTMLImageElement[] {
  const scroll = root.querySelector<HTMLElement>('[data-conversation-scroll]');
  if (!scroll) return [];
  // Native until-found folds are searchable, but not part of this paint.
  // Skip layout reads completely when all visible-tree images are already complete.
  const incomplete = [...root.querySelectorAll('img')].filter(image =>
    !image.complete && !image.hasAttribute('data-worka-image-slot') && !image.closest('[hidden]'));
  if (!incomplete.length) return [];
  const viewport = scroll.getBoundingClientRect();
  return incomplete.filter(image => {
    const box = image.getBoundingClientRect();
    return box.bottom >= viewport.top && box.top <= viewport.bottom;
  });
}

export const HISTORY_IMAGE_WAIT = 1200;

/** A stalled image gets a lasting letterboxed seat. The native image/preview
 * keeps its ownership; a later decode or error cannot collapse its block. */
export class HistoryImageSeats {
  private releases = new Set<() => void>();
  private failed = new WeakSet<HTMLImageElement>();
  private revealed = new WeakSet<HTMLElement>();
  private animations = new Set<Animation>();
  /** A reservation follows its actual history owner, including cached bodies. */
  dispose() {
    for (const release of this.releases) release();
    for (const animation of this.animations) animation.cancel();
    this.animations.clear();
  }
  private reveal(element: HTMLElement, frames: Keyframe[]) {
    this.revealed.add(element);
    const window = element.ownerDocument.defaultView!;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches || typeof element.animate !== 'function') return;
    const animation = element.animate(frames, { duration: 180, easing: 'ease-out' });
    this.animations.add(animation);
    const finish = () => { this.animations.delete(animation); animation.cancel(); };
    void animation.finished.then(finish, finish);
  }
  reserve(image: HTMLImageElement, scroll: HTMLElement) {
    const window = image.ownerDocument.defaultView!;
    const imageSurface = () => {
      const style = window.getComputedStyle(image);
      return {
        backgroundColor: image.style.backgroundColor || (style.getPropertyValue('--dsw-alias-bg-base').trim() ? 'var(--dsw-alias-bg-base)' : style.backgroundColor),
        borderRadius: image.style.borderRadius || (style.getPropertyValue('--dsw-radius-md').trim() ? 'var(--dsw-radius-md)' : style.borderRadius),
      };
    };
    let surface = imageSurface();
    const parent = image.parentElement;
    const button = parent?.tagName === 'BUTTON' && parent.childElementCount === 1 ? parent : undefined;
    if (button) {
      button.style.width = 'min(560px, 100%)';
      // Native preview buttons align to the middle of an inline line. A failed
      // image becomes text, so pin the reserved seat to the line's top first.
      button.style.verticalAlign = 'top';
      // The native image paints its own placeholder. Keep that same surface
      // behind a late decode while the actual image pixels fade into view.
      Object.assign(button.style, surface);
    }
    image.dataset.workaImageSlot = '';
    Object.assign(image.style, { width: button ? '100%' : 'min(560px, 100%)', height: 'auto', aspectRatio: '16 / 9', objectFit: 'contain', maxHeight: 'none' });
    const block = image.closest<HTMLElement>('p,h1,h2,h3,h4,h5,h6,li,td,th,blockquote,div');
    if (block && scroll.contains(block)) {
      // Native Markdown uses inline paragraphs in tight lists. Promote this
      // exceptional stalled-image seat so its minimum survives error fallback.
      if (image.ownerDocument.defaultView!.getComputedStyle(block).display === 'inline') {
        block.style.display = 'inline-block'; block.style.width = 'min(560px, 100%)';
        // Tight-list markers must not inherit the image/button's changing
        // baseline when the native renderer replaces a failed image with text.
        block.style.verticalAlign = 'top';
      }
      block.style.minHeight = `${block.getBoundingClientRect().height}px`;
    }
    const seat = button ?? image, container = seat.parentElement;
    if (!container) return;
    const failed = () => { surface = imageSurface(); this.failed.add(image); };
    const loaded = () => {
      if (button) Object.assign(button.style, imageSurface());
      release();
      // Async decoding may outlive load. Hold the actual image against its
      // native seat until decoded pixels can participate in the full fade.
      const opacity = image.style.opacity;
      let pending = true;
      image.style.opacity = '0';
      const stopPaint = () => { pending = false; image.style.opacity = opacity; this.releases.delete(stopPaint); };
      this.releases.add(stopPaint);
      const paint = () => {
        if (!pending) return;
        stopPaint();
        this.reveal(image, [{ opacity: 0 }, { opacity: 1 }]);
      };
      void image.decode().then(paint, paint);
    };
    image.addEventListener('error', failed, { once: true });
    image.addEventListener('load', loaded, { once: true });
    const release = () => {
      observer.disconnect(); image.removeEventListener('error', failed); image.removeEventListener('load', loaded);
      this.releases.delete(release);
    };
    const observer = new window.MutationObserver(records => {
      if (!container.isConnected) { release(); return; }
      const removedAt = records.findIndex(record => [...record.removedNodes].includes(seat));
      if (removedAt < 0) return;
      if (!this.failed.has(image)) { release(); return; }
      const removed = records[removedAt]!;
      // Native error rendering replaces its preview with one alt-text span.
      // Preserve that same inline seat without moving or cloning React children.
      const additions = records.flatMap((record, at) => [...record.addedNodes].map(node => ({ record, at, node })));
      const allImages = new Set(records.flatMap(record => [...record.removedNodes]).flatMap(node => {
        if (!(node instanceof window.HTMLElement)) return [];
        const removedImage = node.matches('img') ? node : node.querySelector('img');
        return removedImage instanceof window.HTMLImageElement ? [removedImage] : [];
      }));
      const removedImages = new Set([...allImages].filter(image => image.hasAttribute('data-worka-image-slot') && this.failed.has(image)));
      const labeled = new Set([...removedImages].map(image => image.alt).filter(Boolean));
      const nativeFailure = ({ node }: { node: Node }) => {
        if (!(node instanceof window.HTMLElement) || node.tagName !== 'SPAN' || node.parentNode !== container) return false;
        // LoadedMarkdownImage owns these text children: [failedLabel + ' · ',
        // alt || destination] with a preview, or [alt || destination] alone.
        // Require the real image error and exact alt text, including empty alt.
        const text = [...node.childNodes];
        return text.every(child => child.nodeType === 3) && (button
          ? text.length === 2 && text[0]!.textContent!.endsWith(' · ')
          : text.length === 1);
      };
      const nativeAlt = (item: { node: Node }) => nativeFailure(item) && (image.alt
        ? item.node.lastChild?.textContent === image.alt : !labeled.has(item.node.lastChild?.textContent ?? ''));
      const matching = additions.filter(nativeAlt);
      const group = [...removedImages].filter(removedImage => removedImage.alt === image.alt);
      const replacement = additions.find(item => nativeAlt(item) && item.at > removedAt
        && (item.record.previousSibling === removed.previousSibling && item.record.nextSibling === removed.nextSibling
          || item.node.previousSibling === removed.previousSibling && item.node.nextSibling === removed.nextSibling))?.node
        ?? additions.find(item => nativeAlt(item) && item.at < removedAt
          && (removed.previousSibling === item.node || removed.nextSibling === item.node))?.node;
      // Native batches may replace several adjacent previews after removing
      // their old neighbors. Matching alt labels keep those slots independent;
      // equal labels have identical geometry and can share the same batch.
      const failures = additions.filter(nativeFailure);
      const completeBatch = allImages.size === removedImages.size && failures.length === removedImages.size;
      const replacements = completeBatch ? failures.map(item => item.node)
        : matching.length === group.length ? matching.map(item => item.node) : [replacement];
      for (const node of replacements) if (node instanceof window.HTMLElement && !this.revealed.has(node)) {
        Object.assign(node.style, { display: 'inline-block', width: 'min(560px, 100%)', height: 'auto',
          aspectRatio: '16 / 9', verticalAlign: 'top', boxSizing: 'border-box', ...surface });
        // Keep the solid seat throughout native replacement; fade only its
        // new text so neither the surface nor the inline geometry blinks away.
        this.reveal(node, [{ color: 'transparent' }, { color: window.getComputedStyle(node).color }]);
      }
      release();
    });
    observer.observe(container, { childList: true });
    this.releases.add(release);
  }
}

/** Let intrinsic image layout and the native reading anchor settle before paint.
 * Network waiting uses events. A finite deadline reserves unresolved geometry
 * and yields two frames for native anchoring even during continuous streaming. */
export function waitForHistoryImagePaint(root: HTMLElement, ready: () => void, seats: HistoryImageSeats, startedAt?: number): () => void {
  const window = root.ownerDocument.defaultView!;
  const scroll = root.querySelector<HTMLElement>('[data-conversation-scroll]')!;
  const watched = new Map<HTMLImageElement, string | null>();
  let frame = 0, stopped = false, stable = 0, previous = '', settlingFallback = false;
  const stop = () => {
    stopped = true; window.clearTimeout(deadline); window.cancelAnimationFrame(frame); mutations.disconnect(); resize?.disconnect();
    for (const [image, loading] of watched) {
      image.removeEventListener('load', schedule); image.removeEventListener('error', schedule);
      if (loading === null) image.removeAttribute('loading'); else image.setAttribute('loading', loading);
    }
    watched.clear();
  };
  function check() {
    frame = 0;
    if (stopped) return;
    const pending = pendingHistoryImages(root);
    for (const image of pending) if (!watched.has(image)) {
      watched.set(image, image.getAttribute('loading'));
      image.addEventListener('load', schedule); image.addEventListener('error', schedule);
      // A host clip can hide an otherwise visible native viewport. Admit only
      // these few images now, so its lazy heuristic cannot deadlock readiness.
      image.loading = 'eager';
    }
    if (pending.length) { stable = 0; previous = ''; return; }
    const geometry = `${scroll.scrollTop}:${scroll.scrollHeight}:${scroll.clientHeight}`;
    stable = geometry === previous ? stable + 1 : 0; previous = geometry;
    if (stable >= 2) { stop(); ready(); }
    else frame = window.requestAnimationFrame(check);
  }
  function schedule() {
    if (stopped || settlingFallback) return;
    stable = 0; previous = '';
    if (!frame) frame = window.requestAnimationFrame(check);
  }
  const mutations = new window.MutationObserver(schedule);
  mutations.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
  const resize = typeof window.ResizeObserver === 'function' ? new window.ResizeObserver(schedule) : undefined;
  if (scroll.firstElementChild) resize?.observe(scroll.firstElementChild);
  const deadline = window.setTimeout(() => {
    if (stopped) return;
    settlingFallback = true; window.cancelAnimationFrame(frame);
    for (const image of pendingHistoryImages(root)) seats.reserve(image, scroll);
    frame = window.requestAnimationFrame(() => {
      frame = window.requestAnimationFrame(() => { if (!stopped) { stop(); ready(); } });
    });
  }, Math.max(0, HISTORY_IMAGE_WAIT - (window.performance.now() - (startedAt ?? window.performance.now()))));
  schedule();
  return stop;
}
