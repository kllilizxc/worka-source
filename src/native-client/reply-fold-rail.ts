import { replyFoldBubbleGeometry, replyFoldCollapsedSpan, replyFoldRailOpacity } from './reply-fold-geometry';

export const REPLY_FOLD_RAIL_STOPS = Array.from({ length: 33 }, (_, index) => {
  const offset = index / 32;
  return { offset, opacity: replyFoldRailOpacity(offset, 0) };
});

const SURFACE = 'data-worka-reply-fold-surface';
let nextOwner = 0;
const clamp = (value: number) => Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;

interface ReplyFoldRailOptions {
  readonly host: HTMLElement | null;
  readonly frame: HTMLElement | null;
  readonly button: HTMLButtonElement;
  readonly svg: SVGSVGElement;
  readonly body: SVGPathElement;
  readonly path: SVGPathElement;
  readonly initial: number;
}

/** Read layout dimensions before considering a transformed visual rectangle. */
function layoutSize(element: HTMLElement): { width: number; height: number } {
  const width = element.clientWidth || element.offsetWidth;
  const height = element.clientHeight || element.offsetHeight;
  if (width > 0 && height > 0) return { width, height };
  const rect = element.getBoundingClientRect();
  return { width: width || rect.width, height: height || rect.height };
}

/** Follow the native fold clock and the actual bubble surface. No independent
 * animation or background is introduced, and the existing source arrow stays
 * with its native owner. */
export function attachReplyFoldRail({ host, frame, button, svg, body, path, initial }: ReplyFoldRailOptions) {
  const doc = button.ownerDocument;
  const view = doc.defaultView;
  const row = host && frame ? frame.parentElement : null;
  const slot = row?.querySelector<HTMLElement>(':scope > [data-slot="conversation.chat.node"]') ?? null;
  const gradient = svg.querySelector<SVGLinearGradientElement>('linearGradient');
  const stops = gradient ? [...gradient.querySelectorAll<SVGStopElement>('stop')] : [];
  // The suffix distinguishes controllers even when a surviving SVG is rebound.
  const owner = `${gradient?.id || 'worka-reply-fold'}-${++nextOwner}`;
  let progress = clamp(initial);
  let ownedSurface: HTMLElement | null = null;
  let disposed = false;

  const releaseSurface = () => {
    if (ownedSurface?.getAttribute(SURFACE) === owner) ownedSurface.removeAttribute(SURFACE);
    ownedSurface = null;
  };
  const ownSurface = (surface: HTMLElement) => {
    if (ownedSurface !== surface) {
      releaseSurface();
      ownedSurface = surface;
      surface.setAttribute(SURFACE, owner);
    } else if (!surface.hasAttribute(SURFACE)) {
      surface.setAttribute(SURFACE, owner);
    }
  };

  const draw = (next = progress) => {
    if (disposed) return;
    progress = clamp(next);
    button.dataset.workaReplyFoldProgress = String(progress);
    const stacked = Boolean(slot?.hasAttribute('data-worka-mascot-message-bubble'));
    const surface = row && frame ? stacked ? slot : row : null;
    const { width, height } = layoutSize(surface ?? button);

    if (surface && frame) {
      frame.toggleAttribute('data-worka-reply-fold-stacked', stacked);
      frame.inert = stacked;
      frame.style.left = stacked ? slot!.style.getPropertyValue('--worka-mascot-slot-left').trim() || '0px' : '0px';
      frame.style.top = stacked ? slot!.style.getPropertyValue('--worka-mascot-slot-top').trim() || '0px' : '0px';
      frame.style.width = `${width}px`;
      frame.style.height = `${height}px`;
      frame.style.transform = stacked ? slot!.style.transform : '';
      frame.style.opacity = stacked ? slot!.style.opacity : '';
      frame.style.willChange = '';
    }

    const surfaceStyle = surface && view ? view.getComputedStyle(surface) : null;
    const radius = parseFloat(surfaceStyle?.borderTopRightRadius ?? '') || 0;
    // The native Markdown root keeps the content font axis across replacement
    // of a prose summary with code, lists or headings in the expanded body.
    const proseStyle = view?.getComputedStyle(host ?? button);
    const lineHeight = parseFloat(proseStyle?.lineHeight ?? '') || (parseFloat(proseStyle?.fontSize ?? '') || 16) * 1.5;
    const padding = (parseFloat(surfaceStyle?.paddingTop ?? '') || 0) + (parseFloat(surfaceStyle?.paddingBottom ?? '') || 0);
    const collapsedSpan = replyFoldCollapsedSpan(height, lineHeight, padding);
    // Isolated Markdown markers keep a centered line without manufacturing a
    // bubble. Real bubbles use their unscaled right boundary at x = width.
    const geometry = replyFoldBubbleGeometry(surface ? width : width / 2, height, progress, radius, collapsedSpan);
    svg.setAttribute('viewBox', `0 0 ${width || 1} ${height || 1}`);
    body.setAttribute('d', surface ? geometry.body : '');
    path.setAttribute('d', geometry.rail);
    for (let i = 0; i < stops.length; i++) {
      stops[i]!.setAttribute('stop-opacity', String(replyFoldRailOpacity(i / Math.max(1, stops.length - 1), progress)));
    }
    // Hide the old native fill only once its replacement is ready.
    if (surface && geometry.body) ownSurface(surface);
    else releaseSurface();
  };

  const Resize = view?.ResizeObserver;
  const resize = Resize ? new Resize(() => draw()) : null;
  const observed = new Set<HTMLElement>();
  for (const target of row ? [host, row, slot] : [button]) {
    if (!target || observed.has(target)) continue;
    observed.add(target);
    resize?.observe(target);
  }

  const Mutation = view?.MutationObserver;
  const mutation = Mutation && row ? new Mutation(() => draw()) : null;
  if (row) mutation?.observe(row, {
    attributes: true,
    attributeFilter: ['data-worka-mascot-message-seat'],
  });
  if (slot) mutation?.observe(slot, {
    attributes: true,
    attributeFilter: ['data-worka-mascot-message-bubble', 'style'],
  });

  draw();
  return {
    draw,
    dispose() {
      if (disposed) return;
      disposed = true;
      resize?.disconnect();
      mutation?.disconnect();
      releaseSurface();
    },
  };
}
