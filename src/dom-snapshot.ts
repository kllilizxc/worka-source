import { createContext, destroyContext, domToCanvas } from 'modern-screenshot';
import type { CommentRect } from './comment-contract';
import { COMMENT_IMAGE_MAX_BYTES, COMMENT_IMAGE_MAX_DIMENSION, COMMENT_IMAGE_MAX_PIXELS } from './comment-image-contract';
import { ANNOTATION_UI, DOM_SNAPSHOT_DEADLINE_MS, DOM_SNAPSHOT_ERRORS } from './dom-snapshot-contract';
import { frameSnapshotRect, visibleSnapshotRect } from './dom-snapshot-geometry';
import { requestFrameSnapshot } from './dom-snapshot-frame';

export function snapshotScale(rect: CommentRect, preferred = devicePixelRatio) {
  return Math.min(preferred, COMMENT_IMAGE_MAX_DIMENSION / rect.width, COMMENT_IMAGE_MAX_DIMENSION / rect.height,
    Math.sqrt(COMMENT_IMAGE_MAX_PIXELS / (rect.width * rect.height)));
}

export function encodeSnapshotPng(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => canvas.toBlob(blob => {
    if (!blob?.size) reject(new Error(DOM_SNAPSHOT_ERRORS.size));
    else resolve(blob);
  }, 'image/png'));
}

export async function snapshotBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  const blob = await encodeSnapshotPng(canvas);
  if (blob.size > COMMENT_IMAGE_MAX_BYTES) throw new Error(DOM_SNAPSHOT_ERRORS.size);
  return blob;
}

export function snapshotDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(new Error(DOM_SNAPSHOT_ERRORS.read));
    reader.readAsDataURL(blob);
  });
}

/** Keep an inline SVG's own url(#id) references out of the CSS resource
 * embedder's URL scan. Only detached clone styles change; no external fetch. */
function inlineSnapshotSvgUrls(css: string, cache: Map<string, string>): string {
  const urls = /url\(\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')\s*\)/gi;
  return css.replace(urls, (match, double: string | undefined, single: string | undefined) => {
    const url = (double ?? single!).replace(/\\(["'\\])/g, '$1');
    if (!/^data:image\/svg\+xml(?:;[^,]*)?,/i.test(url) || /;base64,/i.test(url)) return match;
    let embedded = cache.get(url);
    if (!embedded) {
      const comma = url.indexOf(','), bytes = new TextEncoder().encode(url.slice(comma + 1));
      let binary = '';
      // Data URLs decode percent escapes as bytes, including non-UTF-8 SVGs.
      // Decode locally: fetching even data: is forbidden by opaque view CSP.
      for (let index = 0; index < bytes.length; index++) {
        const hex = bytes[index] === 37 && index + 2 < bytes.length ? String.fromCharCode(bytes[index + 1]!, bytes[index + 2]!) : '';
        if (/^[a-f0-9]{2}$/i.test(hex)) { binary += String.fromCharCode(parseInt(hex, 16)); index += 2; }
        else binary += String.fromCharCode(bytes[index]!);
      }
      embedded = url.slice(0, comma) + ';base64,' + btoa(binary);
      cache.set(url, embedded);
    }
    return `url("${embedded}")`;
  });
}

/** Normalize legacy one-line -webkit-box clamps into standard ellipsis on detached card clones so SVG rasterization retains the ellipsis. */
export function normalizeCardSnapshotTextClamp(
  original: HTMLElement,
  clone: HTMLElement,
  view: Pick<Window, 'getComputedStyle'>,
): void {
  const style = view.getComputedStyle(original);
  // Some browsers compute an active vertical -webkit-box clamp as flow-root.
  if (style.display !== '-webkit-box' && style.display !== 'flow-root') return;
  if (style.getPropertyValue('-webkit-line-clamp') !== '1'
    || style.getPropertyValue('-webkit-box-orient') !== 'vertical'
    || style.whiteSpace !== 'normal'
    || (style.overflowX !== 'hidden' && style.overflow !== 'hidden')) return;
  if (original.childElementCount > 0
    && !Array.from(original.children).every(child => view.getComputedStyle(child).display.startsWith('inline'))) return;
  clone.style.removeProperty('-webkit-line-clamp');
  clone.style.removeProperty('-webkit-box-orient');
  clone.style.display = 'flow-root';
  clone.style.whiteSpace = 'nowrap';
  clone.style.textOverflow = 'ellipsis';
}

/** Shared by the host and the injected runtime. Only detached clones are changed. */
export async function renderDomSnapshot(root: HTMLElement, clip: CommentRect, options: (
  { selectedAt: number; card?: false; preview?: false }
  | { card: true; preview?: false; selectedAt?: never; isCurrent: () => boolean }
  | { preview: true; card?: false; selectedAt: number; isCurrent: () => boolean }
) & {
  scale?: number;
  /** Keep the full iframe viewport for composition, but inspect only selected pixels. */
  captureClip?: CommentRect;
}) {
  const document = root.ownerDocument, view = document.defaultView!;
  // Cloning styled DOM and composing child frames can take longer than a
  // compositor capture. All documents share one budget from selection time.
  const selectedAt = options.selectedAt ?? Date.now();
  const deadlineAt = options.card ? Infinity : selectedAt + DOM_SNAPSHOT_DEADLINE_MS;
  const viewport = { width: view.innerWidth, height: view.innerHeight };
  const scroll = { x: view.scrollX, y: view.scrollY };
  const assertCurrent = () => {
    if ((options.card || options.preview) && !options.isCurrent()) throw new Error(DOM_SNAPSHOT_ERRORS.changed);
    if (Date.now() > deadlineAt || scroll.x !== view.scrollX || scroll.y !== view.scrollY)
      throw new Error(DOM_SNAPSHOT_ERRORS.changed);
    if (viewport.width !== view.innerWidth || viewport.height !== view.innerHeight)
      throw new Error(DOM_SNAPSHOT_ERRORS.viewport);
  };
  assertCurrent();
  const bounds = root === document.documentElement
    ? { x: 0, y: 0, width: view.innerWidth, height: view.innerHeight } : root.getBoundingClientRect();
  const rootStyle = view.getComputedStyle(root);
  // HTML propagates a transparent root's body background to the viewport.
  // An SVG foreignObject does not perform that document-level propagation.
  const bodyBackground = root === document.documentElement && document.body && rootStyle.backgroundImage === 'none'
    && /^(?:transparent|rgba\(.+,\s*0\))$/.test(rootStyle.backgroundColor)
    ? view.getComputedStyle(document.body).background : undefined;
  const replacements: Array<{ node: HTMLImageElement; image: Promise<Blob> }> = [];
  const originals: Node[] = [root];
  const clones = new Map<Node, Node>();
  const inlineSvgUrls = new Map<string, string>();
  const frameSlots = new Map<Node, Array<{ frame: HTMLIFrameElement; style: string; image?: Promise<Blob> }>>();
  let capturedAt = 0;
  let incomplete = false;
  let scrolled = Boolean(scroll.x || scroll.y), fixed = false;
  let lastYield = performance.now();
  const context = await createContext(root, {
    width: bounds.width, height: bounds.height, scale: snapshotScale(bounds, options.scale), timeout: 5000,
    style: { width: `${bounds.width}px`, height: `${bounds.height}px` },
    features: { restoreScrollPosition: true },
    // System fonts need no CSSOM reads (opaque views cannot inspect a normal
    // stylesheet). Custom web fonts still go through resource embedding.
    font: document.fonts.size ? undefined : false,
    // There is no screenshot proxy: normal CORS and credentials rules still apply.
    fetch: { requestInit: { cache: 'force-cache', credentials: 'same-origin' } },
    filter: node => {
      if (node.nodeType === Node.ELEMENT_NODE && ((node as Element).matches('head, script, style, noscript') || (node as Element).matches(ANNOTATION_UI))) return false;
      // Hidden HTML subtrees do not contribute pixels. Keep SVG definitions,
      // which may be referenced by visible SVG elements, and the document body.
      if ((options.card || options.preview) && node instanceof view.HTMLElement) {
        const style = view.getComputedStyle(node);
        if (node !== document.body && style.display === 'none') return false;
        if (options.preview) {
          // The clone cannot safely reproduce a fixed element and restored
          // scroll offsets together. Check during the existing walk.
          scrolled ||= Boolean(node.scrollLeft || node.scrollTop);
          fixed ||= style.position === 'fixed' && node.getClientRects().length > 0;
          if (scrolled && fixed) throw new Error(DOM_SNAPSHOT_ERRORS.changed);
        }
      }
      if (node.nodeName === 'IFRAME') {
        const frame = node as HTMLIFrameElement;
        const visible = visibleSnapshotRect(frame, options.captureClip ?? clip);
        const frameClip = visible && frameSnapshotRect(frame, visible);
        const style = view.getComputedStyle(frame);
        let image: Promise<Blob> | undefined;
        if (frameClip) {
          if (options.card) throw new Error('Embedded documents cannot be captured in compact cards');
          const source = frame.src;
          const frameUrl = new URL(source || 'about:blank', document.baseURI);
          const scale = Math.min(4, context.scale * frame.getBoundingClientRect().width / frame.offsetWidth);
          // Same-origin documents (including native conversations and srcdoc)
          // are readable directly. Isolated framework views use their injected capability.
          let inner: Document | null = null;
          const framework = frameUrl.searchParams.has('token') && frameUrl.searchParams.get('origin') === window.origin;
          if (!framework && (!frame.hasAttribute('sandbox') || frame.sandbox.contains('allow-same-origin'))
            && (frameUrl.origin === view.origin || frameUrl.href === 'about:blank')) {
            try { inner = frame.contentDocument; } catch { /* An HTTP CSP may still make this document opaque. */ }
          }
          image = inner?.documentElement
            ? renderDomSnapshot(inner.documentElement, { x: 0, y: 0, width: frame.clientWidth, height: frame.clientHeight },
              options.preview ? { selectedAt, scale, captureClip: frameClip, preview: true, isCurrent: options.isCurrent }
                : { selectedAt, scale, captureClip: frameClip }).then(async result => {
                if (!frame.isConnected || frame.src !== source || frame.contentDocument !== inner) throw new Error(DOM_SNAPSHOT_ERRORS.frameChanged);
                return snapshotBlob(result.canvas);
              })
            : requestFrameSnapshot(frame, frameClip, selectedAt, scale);
          // A later clone error must not leave an earlier iframe rejection unobserved.
          void image.catch(() => {});
        }
        const slots = frameSlots.get(node.parentNode!) ?? [];
        const css = [...style].map(name => `${name}:${style.getPropertyValue(name)};`).join('');
        slots.push({ frame, style: css, image }); frameSlots.set(node.parentNode!, slots);
        // Never let the library probe contentDocument, including in WebKit.
        return false;
      }
      // The renderer visits children in order and calls onCloneEachNode after
      // their subtree. Text nodes return directly without that callback.
      if (node.nodeType !== Node.TEXT_NODE) originals.push(node);
      return true;
    },
    onCloneEachNode: async node => {
      const original = originals.pop()!;
      clones.set(original, node);
      if (options.card && node instanceof view.HTMLElement && original instanceof view.HTMLElement) {
        normalizeCardSnapshotTextClamp(original, node, view);
      }
      if ((node instanceof view.HTMLElement || node instanceof view.SVGElement) && node.style.cssText.includes('data:image/svg+xml')) {
        for (const property of Array.from(node.style)) {
          const value = node.style.getPropertyValue(property);
          if (value.includes('data:image/svg+xml')) node.style.setProperty(property, inlineSnapshotSvgUrls(value, inlineSvgUrls), node.style.getPropertyPriority(property));
        }
      }
      for (const slot of frameSlots.get(original) ?? []) {
        let index = 0;
        for (const sibling of original.childNodes) {
          if (sibling === slot.frame) break;
          if (sibling.nodeType === Node.TEXT_NODE || clones.has(sibling)) index++;
        }
        const img = document.createElement('img');
        img.style.cssText = slot.style; img.style.objectFit = 'fill';
        // Unselected frames still occupy their original layout space. Removing
        // an in-flow iframe would shift the selected content that follows it.
        if (!slot.image) img.src = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>';
        const matrix = new DOMMatrix(img.style.transform);
        if ('scrollLeft' in original) { matrix.e -= (original as HTMLElement).scrollLeft; matrix.f -= (original as HTMLElement).scrollTop; }
        img.style.transform = matrix.toString();
        node.insertBefore(img, node.childNodes[index] ?? null);
        clones.set(slot.frame, img);
        if (slot.image) replacements.push({ node: img, image: slot.image });
      }
      if ((options.card || options.preview) && performance.now() - lastYield >= 8) {
        // Promise continuations alone never give incoming mode changes a turn.
        await new Promise<void>(resolve => view.setTimeout(resolve, 0));
        assertCurrent();
        lastYield = performance.now();
      }
    },
    onCloneNode: async node => {
      capturedAt = Date.now();
      assertCurrent();
      if (bodyBackground) {
        (node as HTMLElement).style.background = inlineSnapshotSvgUrls(bodyBackground, inlineSvgUrls);
        (clones.get(document.body) as HTMLElement).style.background = 'none';
      }
      const styles = context.svgStyleElement;
      if (styles?.textContent?.includes('data:image/svg+xml')) styles.textContent = inlineSnapshotSvgUrls(styles.textContent, inlineSvgUrls);
      // All host DOM/styles are already cloned before waiting for other origins.
      await Promise.all(replacements.map(async ({ node, image }) => { node.src = await snapshotDataUrl(await image); }));
    },
  });
  try {
    // Keep the local PingFang unicode-range faces: the embedder only copies URL fonts.
    const systemFonts = document.querySelector('style[data-worka-system-fonts]')?.textContent;
    if ((options.card || options.preview) && systemFonts) context.svgStyleElement?.append(document.createTextNode(systemFonts));
    // A detached sandbox copies full computed styles in opaque documents and
    // prevents card capture from mutating the observed body.
    if (options.card || options.preview || view.origin === 'null') context.sandbox = document.createElement('iframe');
    // The renderer can otherwise replace failed resources/tainted canvases with
    // transparent pixels. Never present that output as a complete reference.
    context.log.warn = () => { incomplete = true; };
    const canvas = await domToCanvas(context);
    assertCurrent();
    if (incomplete && !options.card && !options.preview) throw new Error(DOM_SNAPSHOT_ERRORS.resources);
    if (options.preview && clip.x === bounds.x && clip.y === bounds.y && clip.width === bounds.width && clip.height === bounds.height) {
      return { canvas, capturedAt };
    }
    // Preserve the original layout viewport through SVG rendering. Cropping
    // the SVG viewport first can drop absolute host portals in WebKit.
    const cropped = document.createElement('canvas');
    const sx = canvas.width / bounds.width, sy = canvas.height / bounds.height;
    cropped.width = Math.max(1, Math.floor(clip.width * sx));
    cropped.height = Math.max(1, Math.floor(clip.height * sy));
    const drawing = cropped.getContext('2d');
    if (!drawing) throw new Error(DOM_SNAPSHOT_ERRORS.failed);
    drawing.drawImage(canvas, (clip.x - bounds.x) * sx, (clip.y - bounds.y) * sy,
      clip.width * sx, clip.height * sy, 0, 0, cropped.width, cropped.height);
    return { canvas: cropped, capturedAt };
  } finally { destroyContext(context); }
}
