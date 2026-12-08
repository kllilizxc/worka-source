import { NOTE_READ_LIMITS, NOTE_READ_TAGS, type NoteReadNode, type NoteReadProjection, type NoteReadTag } from './note-read-projection';
import { captureSavedImage, SAVED_IMAGE_LIMITS } from './saved-media';

export interface CapturedNoteRead { projection: NoteReadProjection; scroll: number }
export interface NoteCaptureDependencies {
  limits: typeof NOTE_READ_LIMITS; tags: readonly string[]; imageLimits: typeof SAVED_IMAGE_LIMITS;
  captureImage: typeof captureSavedImage;
}

/** Read the already rendered document, never business state or editor values.
 * Passive semantic markup is reconstructed; source attributes are not copied. */
export async function captureNoteReadContent(root: HTMLElement, signal?: AbortSignal, dependencies: NoteCaptureDependencies = {
  limits: NOTE_READ_LIMITS, tags: NOTE_READ_TAGS, imageLimits: SAVED_IMAGE_LIMITS, captureImage: captureSavedImage,
}): Promise<CapturedNoteRead | undefined> {
  const tags = new Set<string>(dependencies.tags), limits = dependencies.limits, imageLimits = dependencies.imageLimits;
  const excluded = 'script,style,link,meta,template,noscript,input,textarea,select,button,label,form,nav,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[role="combobox"],[role="button"],[role="toolbar"],[role="menu"],[role="menubar"],[role="listbox"],[role="tablist"],[data-worka-read-exclude]';
  const hidden = '[hidden],[aria-hidden="true"],[inert]';
  const view = root.ownerDocument.defaultView;
  if (!view || signal?.aborted) return;
  const shown = (node: Element) => {
    for (let current: Element | null = node; current; current = current.parentElement) {
      const style = view.getComputedStyle(current);
      if (current.matches(hidden) || style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || style.opacity === '0') return false;
      if (current === root) break;
    }
    return true;
  };
  // Direct-fetch views may not use framework resources. Their explicit loading
  // and error surfaces are still not successful reading content.
  const blockers = '[aria-busy="true"],[role="progressbar"],[role="alert"],.worka-widget-loading,.runtime-note-error';
  if (root.matches(blockers) && shown(root) || [...root.querySelectorAll(blockers)].some(shown)) return;
  let count = 0, textSize = 0, truncated = false, scroll = 0, scrollRange = 0;
  const documentScroll = root === root.ownerDocument.body ? root.ownerDocument.scrollingElement : null;
  if (documentScroll && documentScroll.scrollTop > 0) {
    scrollRange = documentScroll.scrollHeight - documentScroll.clientHeight;
    if (scrollRange > 0) scroll = Math.min(1, documentScroll.scrollTop / scrollRange);
  }
  let placeholder = false;
  const images: Array<{ image: HTMLImageElement; node: Extract<NoteReadNode, { tag: 'img' }> }> = [];
  const read = (node: Node, depth: number): NoteReadNode[] => {
    if (depth > limits.depth || ++count > limits.nodes) { truncated = true; return []; }
    if (node.nodeType === 3) {
      const value = node.textContent ?? '';
      if (!node.parentElement?.closest('pre,code') && /^(?:loading(?:[ .…]*)|please wait(?:[ .…]*)|正在(?:加载|读取|连接|打开)(?:[ .。…]*)|加载中(?:[ .。…]*)|worka unavailable)$/i.test(value.trim())) placeholder = true;
      if (!value.trim()) return value ? [' '] : [];
      const remaining = limits.text - textSize;
      textSize += Math.min(value.length, remaining);
      if (value.length > remaining) truncated = true;
      return remaining ? [value.slice(0, remaining)] : [];
    }
    if (node.nodeType !== 1) return [];
    const element = node as HTMLElement;
    if (element.matches(excluded) || element.matches(hidden)) return [];
    const style = view.getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || style.opacity === '0') return [];
    const range = element.scrollHeight - element.clientHeight;
    if (range > scrollRange && element.scrollTop > 0) { scrollRange = range; scroll = Math.min(1, element.scrollTop / range); }
    const tag = element.tagName.toLowerCase();
    if (tag === 'img') {
      const result: Extract<NoteReadNode, { tag: 'img' }> = { tag: 'img', alt: (element.getAttribute('alt') ?? '').slice(0, 1024) };
      if (images.length < imageLimits.count) images.push({ image: element as HTMLImageElement, node: result });
      else truncated = true;
      return [result];
    }
    if (['iframe', 'canvas', 'svg', 'video', 'audio', 'object', 'embed'].includes(tag)) {
      // The original accessible name is useful, but a live embed cannot become
      // a fake static picture. The host explicitly labels its missing media.
      const label = element.getAttribute('aria-label') ?? element.getAttribute('title') ?? (tag === 'svg' ? element.querySelector('title')?.textContent : undefined) ?? '';
      if (tag === 'svg' && !label) return [];
      return [{ tag: 'img', alt: label.slice(0, 1024) }];
    }
    const children: NoteReadNode[] = [];
    for (const child of element.childNodes) {
      if (count >= limits.nodes || textSize >= limits.text) { truncated = true; break; }
      if (tag !== 'details' || element.hasAttribute('open') || child.nodeType === 1 && (child as Element).tagName === 'SUMMARY') children.push(...read(child, depth + 1));
    }
    if (!children.length && tag !== 'br' && tag !== 'hr') return [];
    const selected: NoteReadTag = tags.has(tag) ? tag as NoteReadTag : tag === 'a' || tag === 'label' ? 'span' : 'div';
    return [{ tag: selected, children }];
  };
  const nodes = read(root, 0);
  if (placeholder || !textSize && !images.length) return;
  let mediaBytes = 0;
  for (const { image, node } of images) {
    if (signal?.aborted) return;
    const media = await dependencies.captureImage(image, signal);
    if (media) {
      const bytes = Math.ceil((media.length - media.indexOf(',') - 1) * 3 / 4);
      if (mediaBytes + bytes <= imageLimits.totalBytes) { node.media = media; mediaBytes += bytes; }
      else truncated = true;
    }
  }
  if (signal?.aborted) return;
  return { projection: { version: 1, nodes, truncated }, scroll };
}

/** Capture lifetime cache: changing text never re-encodes unchanged images.
 * The cache is weak, and a source/decoded-size change invalidates its bytes. */
export function createNoteImageCapture(read: (image: HTMLImageElement, signal?: AbortSignal) => Promise<string | undefined>) {
  const entries = new WeakMap<HTMLImageElement, { key: string; value?: string }>();
  return async (image: HTMLImageElement, signal?: AbortSignal) => {
    if (signal?.aborted || !image.complete || image.naturalWidth <= 0 || image.naturalHeight <= 0) return;
    const key = JSON.stringify([image.currentSrc || image.src, image.naturalWidth, image.naturalHeight]);
    const prior = entries.get(image);
    if (prior?.key === key) return prior.value;
    const value = await read(image, signal);
    if (!signal?.aborted && JSON.stringify([image.currentSrc || image.src, image.naturalWidth, image.naturalHeight]) === key) entries.set(image, { key, value });
    return value;
  };
}

/** One bounded capture after a burst; continuous streaming cannot postpone
 * persistence forever. DOM changes during media work retire that result. */
export function observeNoteReadContent(root: HTMLElement, options: {
  current(): { route: string; key: string } | undefined;
  readable(): boolean;
  subscribeReadable(listener: () => void): () => void;
  publish(value: CapturedNoteRead & { route: string; key: string }): void;
  delayMs?: number;
}, readContent = captureNoteReadContent) {
  let stopped = false, revision = 0, timer: ReturnType<typeof setTimeout> | undefined;
  let running: AbortController | undefined, last = '';
  const schedule = () => {
    revision++;
    if (stopped || timer !== undefined) return;
    timer = setTimeout(() => { timer = undefined; void capture(); }, options.delayMs ?? 750);
  };
  const capture = async () => {
    if (stopped || !options.readable()) return;
    const context = options.current();
    if (!context) return;
    running?.abort();
    const controller = running = new AbortController(), observed = revision;
    try {
      const value = await readContent(root, controller.signal), current = options.current();
      if (!value || stopped || controller.signal.aborted || observed !== revision || !options.readable()
        || current?.route !== context.route || current.key !== context.key) return;
      const signature = JSON.stringify({ ...value, ...context });
      if (signature !== last) { last = signature; options.publish({ ...value, ...context }); }
    } catch { /* A failed snapshot must leave the prior saved content intact. */ }
  };
  const observer = new MutationObserver(schedule);
  observer.observe(root, { subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: ['hidden', 'aria-hidden', 'aria-busy', 'style', 'class', 'src', 'alt', 'open'] });
  root.addEventListener('scroll', schedule, true);
  root.addEventListener('load', schedule, true);
  const release = options.subscribeReadable(schedule);
  schedule();
  return () => { stopped = true; clearTimeout(timer); running?.abort(); observer.disconnect(); root.removeEventListener('scroll', schedule, true); root.removeEventListener('load', schedule, true); release(); };
}
