import { useCallback, useEffect, useInsertionEffect, useLayoutEffect, useRef, type ComponentPropsWithoutRef } from 'react';

const STYLE_ID = 'worka-scroll-shadow-style';
const SCROLL_SHADOW_CSS = `
[data-scroll-shadow] {
  position: relative;
}
[data-scroll-shadow="horizontal"] {
  overflow-x: auto;
  overflow-y: hidden;
}
[data-scroll-shadow="vertical"] {
  overflow-x: hidden;
  overflow-y: auto;
}
[data-scroll-shadow][data-hide-scrollbar] {
  scrollbar-width: none;
}
[data-scroll-shadow][data-hide-scrollbar]::-webkit-scrollbar {
  display: none;
}
[data-scroll-shadow="horizontal"][data-scroll-masked]:not([data-preserve-backdrop]),
[data-scroll-shadow="vertical"][data-scroll-masked]:not([data-preserve-backdrop]) {
  -webkit-mask-image: var(--worka-scroll-shadow-mask);
  mask-image: var(--worka-scroll-shadow-mask);
}
[data-scroll-shadow="horizontal"][data-preserve-backdrop][data-scroll-masked] > [data-scroll-shadow-item] {
  -webkit-mask-image: var(--worka-scroll-shadow-mask);
  mask-image: var(--worka-scroll-shadow-mask);
  -webkit-mask-size: var(--worka-scroll-shadow-span) 100%;
  mask-size: var(--worka-scroll-shadow-span) 100%;
  -webkit-mask-repeat: no-repeat;
  mask-repeat: no-repeat;
  -webkit-mask-position: calc(var(--worka-scroll-shadow-offset) - var(--worka-scroll-item-offset, 0px)) 0;
  mask-position: calc(var(--worka-scroll-shadow-offset) - var(--worka-scroll-item-offset, 0px)) 0;
}
[data-scroll-shadow="vertical"][data-preserve-backdrop][data-scroll-masked] > [data-scroll-shadow-item] {
  -webkit-mask-image: var(--worka-scroll-shadow-mask);
  mask-image: var(--worka-scroll-shadow-mask);
  -webkit-mask-size: 100% var(--worka-scroll-shadow-span);
  mask-size: 100% var(--worka-scroll-shadow-span);
  -webkit-mask-repeat: no-repeat;
  mask-repeat: no-repeat;
  -webkit-mask-position: 0 calc(var(--worka-scroll-shadow-offset) - var(--worka-scroll-item-offset, 0px));
  mask-position: 0 calc(var(--worka-scroll-shadow-offset) - var(--worka-scroll-item-offset, 0px));
}
`;

function ensureScrollShadowStyles(doc: Document | undefined) {
  if (!doc?.head || doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = SCROLL_SHADOW_CSS;
  doc.head.appendChild(style);
}

export type ScrollShadowProps = ComponentPropsWithoutRef<'div'> & {
  orientation?: 'horizontal' | 'vertical';
  size?: number;
  hideScrollBar?: boolean;
  /** Mask overflowing items individually so descendant backdrop-filter still samples behind this scroller. */
  preserveBackdrop?: boolean;
};

export function ScrollShadow({
  orientation = 'horizontal',
  size = 24,
  hideScrollBar = true,
  preserveBackdrop = false,
  onScroll,
  onWheel,
  children,
  ...props
}: ScrollShadowProps) {
  const ref = useRef<HTMLDivElement>(null);
  useInsertionEffect(() => {
    if (typeof document !== 'undefined') ensureScrollShadowStyles(document);
  }, []);

  const sync = useCallback(() => {
    const node = ref.current;
    if (!node) return;
    ensureScrollShadowStyles(node.ownerDocument);
    const horizontal = orientation === 'horizontal';
    const span = horizontal ? node.clientWidth : node.clientHeight;
    const total = horizontal ? node.scrollWidth : node.scrollHeight;
    const offset = Math.max(0, horizontal ? node.scrollLeft : node.scrollTop);
    const remaining = Math.max(0, total - span - offset);
    const fadeStart = offset > 1 ? Math.min(size, offset) : 0;
    const fadeEnd = remaining > 1 ? Math.min(size, remaining) : 0;
    node.toggleAttribute('data-scroll-start', fadeStart > 0);
    node.toggleAttribute('data-scroll-end', fadeEnd > 0);
    if (!fadeStart && !fadeEnd || span <= 0) {
      node.removeAttribute('data-scroll-masked');
      node.style.removeProperty('--worka-scroll-shadow-mask');
      node.style.removeProperty('--worka-scroll-shadow-span');
      node.style.removeProperty('--worka-scroll-shadow-offset');
      if (preserveBackdrop) {
        for (const child of node.children) {
          if (!(child instanceof HTMLElement)) continue;
          child.removeAttribute('data-scroll-shadow-item');
          child.style.removeProperty('--worka-scroll-item-offset');
        }
      }
      return;
    }
    const direction = horizontal ? 'to right' : 'to bottom';
    const startStops = fadeStart
      ? `transparent 0px, #000 ${fadeStart.toFixed(1)}px`
      : '#000 0px';
    const endStops = fadeEnd
      ? `#000 calc(100% - ${fadeEnd.toFixed(1)}px), transparent 100%`
      : '#000 100%';
    node.setAttribute('data-scroll-masked', '');
    node.style.setProperty('--worka-scroll-shadow-span', `${span}px`);
    node.style.setProperty('--worka-scroll-shadow-offset', `${offset}px`);
    node.style.setProperty('--worka-scroll-shadow-mask', `linear-gradient(${direction}, ${startStops}, ${endStops})`);
    if (!preserveBackdrop) return;
    const viewStart = offset + fadeStart;
    const viewEnd = offset + span - fadeEnd;
    for (const child of node.children) {
      if (!(child instanceof HTMLElement) || child.tagName === 'STYLE') continue;
      const itemStart = horizontal ? child.offsetLeft : child.offsetTop;
      const itemSpan = horizontal ? child.offsetWidth : child.offsetHeight;
      const itemEnd = itemStart + itemSpan;
      const intersectsFade = itemSpan > 0 && (fadeStart > 0 && itemStart < viewStart || fadeEnd > 0 && itemEnd > viewEnd);
      if (intersectsFade) {
        child.setAttribute('data-scroll-shadow-item', '');
        child.style.setProperty('--worka-scroll-item-offset', `${itemStart}px`);
      } else {
        child.removeAttribute('data-scroll-shadow-item');
        child.style.removeProperty('--worka-scroll-item-offset');
      }
    }
  }, [orientation, preserveBackdrop, size]);

  useLayoutEffect(() => { sync(); });

  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const win = node.ownerDocument.defaultView;
    const Resize = win?.ResizeObserver ?? (typeof ResizeObserver === 'undefined' ? undefined : ResizeObserver);
    const Mutation = win?.MutationObserver ?? (typeof MutationObserver === 'undefined' ? undefined : MutationObserver);
    const resize = Resize ? new Resize(() => sync()) : undefined;
    if (resize) {
      resize.observe(node);
      for (const child of node.children) if (child instanceof HTMLElement && child.tagName !== 'STYLE') resize.observe(child);
    }
    const mutations = Mutation ? new Mutation(() => {
      if (resize) {
        resize.disconnect();
        resize.observe(node);
        for (const child of node.children) if (child instanceof HTMLElement && child.tagName !== 'STYLE') resize.observe(child);
      }
      sync();
    }) : undefined;
    mutations?.observe(node, { childList: true });
    return () => {
      resize?.disconnect();
      mutations?.disconnect();
    };
  }, [sync]);

  return (
    <div
      {...props}
      ref={ref}
      data-scroll-shadow={orientation}
      data-hide-scrollbar={hideScrollBar ? '' : undefined}
      data-preserve-backdrop={preserveBackdrop ? '' : undefined}
      onScroll={event => {
        sync();
        onScroll?.(event);
      }}
      onWheel={event => {
        const node = ref.current;
        if (node && orientation === 'horizontal' && !event.shiftKey && Math.abs(event.deltaY) > Math.abs(event.deltaX) && node.scrollWidth > node.clientWidth + 1) {
          node.scrollLeft += event.deltaY;
          sync();
        }
        onWheel?.(event);
      }}
    >
      {children}
    </div>
  );
}
