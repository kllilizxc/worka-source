import { MASCOT_BUBBLE_OVERFLOW } from '../shared/mascot/contract';
import { MascotBubbleView, type MascotBubbleViewOptions } from '../shared/mascot/bubble-view';
import { PackPainter } from '../shared/mascot/pack-painter';
import type { MascotBubbleChrome, MascotColorScheme, MascotRemotePainter } from '../shared/mascot/renderer';
import { mascotAssistantRow } from './mascot-messages';
import type { NativePresentation } from './presentation';

const SVG = 'http://www.w3.org/2000/svg';
const SKIN = 'data-worka-mascot-bubble-skin';
const UNDERLAY = 'data-worka-mascot-bubble-underlay';
const SURFACE = 'data-worka-mascot-bubble-surface';
const surfaces = `${mascotAssistantRow}, [data-chat-flow-kind="worka-home-notice"]:has([data-worka-home-notice]), [data-worka-home-failure], [data-worka-home-typing]`;
const hasNativeContent = (element: Element): boolean => [...element.childNodes].some(node => node.nodeType === 1
  ? !(node as Element).matches(`[${SKIN}], [data-worka-reply-fold-decoration]`)
  : (node.nodeType === 3 || node.nodeType === 4) && Boolean(node.textContent?.length));

type BubbleView = {
  update(...args: Parameters<MascotBubbleView['update']>): void;
  resize(...args: Parameters<MascotBubbleView['resize']>): void;
  destroy(): void;
};
type Painter = MascotRemotePainter & { failed: boolean; dispose(): void };
interface Renderers {
  view(host: HTMLElement, options: MascotBubbleViewOptions): BubbleView;
  painter(url: string, fail: () => void): Painter;
}
const defaultRenderers: Renderers = {
  view: (host, options) => new MascotBubbleView(host, options),
  painter: (url, fail) => new PackPainter(url, fail),
};

/** Material is a passive sibling of native text. Folded materials sit between
 * the existing SVG body and rail, so the spring keeps its exact path, paint,
 * hitbox and clock. Stacked materials borrow the slot's existing transform. */
export function observeMascotBubbleTheme(document: Document, state: NativePresentation, renderers: Renderers = defaultRenderers): () => void {
  const window = document.defaultView;
  if (!window) return () => {};
  const html = document.documentElement;
  const previousTheme = html.getAttribute('data-worka-mascot-bubble-theme');
  const previousFill = html.style.getPropertyValue('--worka-mascot-bubble-fill');
  const previousText = html.style.getPropertyValue('--worka-mascot-bubble-text');
  let disposed = false;
  let chrome: MascotBubbleChrome | undefined;
  let appearance: MascotColorScheme = 'light';
  let signature = '';
  let painter: Painter | undefined, painterUrl: string | undefined;
  const failed = new Set<string>();
  const entries = new Map<HTMLElement, Entry>();

  interface Entry {
    row: HTMLElement;
    source: HTMLElement;
    host: HTMLDivElement;
    view: BubbleView;
    slot?: HTMLElement;
    surface?: HTMLElement;
    body?: SVGPathElement;
    foreign?: SVGForeignObjectElement;
    observer?: MutationObserver;
    observed: Element[];
    themed?: HTMLElement;
    radius?: number;
  }

  const property = (name: string, value?: string) => {
    if (value) html.style.setProperty(name, value); else html.style.removeProperty(name);
  };
  const releaseMarks = (entry: Entry) => {
    entry.themed?.removeAttribute(SURFACE);
    entry.slot?.removeAttribute(UNDERLAY);
    entry.themed = undefined;
  };
  const release = (entry: Entry) => {
    entry.observer?.disconnect();
    for (const element of entry.observed) resize?.unobserve(element);
    releaseMarks(entry);
    entry.view.destroy();
    entry.foreign?.remove();
    entry.host.remove();
  };
  const clear = () => { for (const entry of entries.values()) release(entry); entries.clear(); };
  const canPaint = () => chrome?.paint && !(chrome.paint.kind === 'pack' && failed.has(chrome.paint.url));

  function update(entry: Entry): void {
    if (disposed || !chrome || !entry.row.isConnected) return;
    const row = entry.row;
    const slot = row.querySelector<HTMLElement>(':scope > [data-worka-mascot-message-bubble]') ?? undefined;
    const surface = slot ?? entry.source;
    const body = row.querySelector<SVGPathElement>(':scope > [data-worka-reply-fold-decoration] > svg > [data-worka-reply-fold-body]') ?? undefined;
    const svg = body?.parentNode as SVGSVGElement | undefined;
    const path = body?.getAttribute('d') || undefined;
    const folded = Boolean(svg && path);
    // Layout dimensions are unscaled. Reading explicit slot CSS lengths first
    // avoids forcing synchronous reflows on every transform/opacity frame.
    let width = (slot ? parseFloat(slot.style.getPropertyValue('--worka-mascot-slot-width')) : 0)
      || surface.clientWidth || surface.offsetWidth;
    let height = (slot ? parseFloat(slot.style.getPropertyValue('--worka-mascot-slot-height')) : 0)
      || surface.clientHeight || surface.offsetHeight;
    if (!width || !height) {
      const box = surface.getBoundingClientRect();
      width ||= box.width; height ||= box.height;
    }
    const changed = entry.slot !== slot || entry.surface !== surface || entry.body !== body;
    if (changed || entry.radius === undefined) {
      entry.radius = parseFloat(window!.getComputedStyle(surface).borderTopRightRadius) || 0;
    }
    const radius = entry.radius;
    if (changed) {
      releaseMarks(entry);
      entry.observer?.disconnect();
      for (const element of entry.observed) resize?.unobserve(element);
      entry.slot = slot; entry.surface = surface; entry.body = body;
      entry.observed = [...new Set<Element>([row, surface, ...(body ? [body] : [])])];
      for (const element of entry.observed) {
        entry.observer?.observe(element, { attributes: true, attributeFilter: element === body ? ['d'] : ['style', 'data-worka-mascot-message-bubble', 'data-worka-reply-fold-surface', 'data-worka-mascot-message-seat'] });
        if (element !== body) resize?.observe(element);
      }
    }
    entry.themed = surface;
    surface.setAttribute(SURFACE, '');
    if (folded && svg) {
      slot?.removeAttribute(UNDERLAY);
      const { side, top, bottom } = MASCOT_BUBBLE_OVERFLOW;
      entry.foreign ??= document.createElementNS(SVG, 'foreignObject');
      entry.foreign.setAttribute(SKIN, 'fold');
      entry.foreign.setAttribute('aria-hidden', 'true');
      entry.foreign.setAttribute('x', String(-side));
      entry.foreign.setAttribute('y', String(-top));
      entry.foreign.setAttribute('width', String(width + side * 2));
      entry.foreign.setAttribute('height', String(height + top + bottom));
      entry.foreign.style.pointerEvents = 'none';
      entry.foreign.style.overflow = 'visible';
      if (entry.foreign.parentNode !== svg || entry.foreign.previousElementSibling !== body) body!.after(entry.foreign);
      if (entry.host.parentNode !== entry.foreign) entry.foreign.append(entry.host);
      Object.assign(entry.host.style, { position: 'relative', left: `${side}px`, top: `${top}px`, width: `${width}px`, height: `${height}px`, transform: '', opacity: '', zIndex: '', background: '', borderRadius: '' });
      entry.host.dataset.workaMascotBubbleMode = 'fold';
    } else {
      const parent = slot ? row : surface;
      if (entry.host.parentElement !== parent) parent.append(entry.host);
      entry.foreign?.remove(); entry.foreign = undefined;
      entry.host.dataset.workaMascotBubbleMode = slot ? 'stack' : 'flow';
      if (slot) {
        // The slot keeps its shadow and rounded text clip. Its default fill is
        // borrowed by this separate layer, leaving fur/cloud edges unclipped.
        slot.setAttribute(UNDERLAY, '');
        Object.assign(entry.host.style, {
          position: 'fixed', left: slot.style.getPropertyValue('--worka-mascot-slot-left').trim() || '0px',
          top: slot.style.getPropertyValue('--worka-mascot-slot-top').trim() || '0px',
          width: `${width}px`, height: `${height}px`, transform: slot.style.transform,
          opacity: slot.style.opacity, transformOrigin: '0 0', zIndex: '-1',
          background: 'var(--worka-agent-bubble-fill)', borderRadius: `${radius}px`,
        });
      } else {
        Object.assign(entry.host.style, { position: 'absolute', left: '0px', top: '0px', width: `${width}px`, height: `${height}px`, transform: '', opacity: '', zIndex: '-1', background: '', borderRadius: '' });
      }
    }
    const seatHeight = slot ? parseFloat(row.style.getPropertyValue('--worka-mascot-seat-height')) || 0 : 0;
    const canvasHeight = slot && !folded && html.hasAttribute('data-worka-mascot-opening')
      ? Math.max(height, seatHeight || entry.source.clientHeight || entry.source.offsetHeight || height)
      : height;
    entry.view.resize(width, canvasHeight, radius, folded ? path : undefined);
  }

  function sync(): void {
    if (disposed) return;
    if (!canPaint()) { clear(); return; }
    const wanted = new Map<HTMLElement, HTMLElement>();
    for (const messages of document.querySelectorAll<HTMLElement>('[data-worka-messages]')) {
      for (const candidate of messages.querySelectorAll<HTMLElement>(surfaces)) {
        // A previous material must not keep an otherwise empty native row alive.
        if (!hasNativeContent(candidate)) continue;
        if (candidate.matches(mascotAssistantRow) && [...candidate.querySelectorAll(':scope > [data-slot="conversation.chat.node"]')].some(slot => !hasNativeContent(slot))) continue;
        const row = candidate.closest<HTMLElement>('[data-chat-flow-kind], [data-worka-home-typing-row]') ?? candidate;
        if (!wanted.has(row)) wanted.set(row, candidate);
      }
    }
    for (const [row, entry] of entries) if (!wanted.has(row)) { release(entry); entries.delete(row); }
    for (const [row, source] of wanted) {
      let entry = entries.get(row);
      if (!entry) {
        const host = document.createElement('div');
        host.setAttribute(SKIN, ''); host.setAttribute('aria-hidden', 'true');
        Object.assign(host.style, { pointerEvents: 'none', position: 'absolute' });
        source.append(host);
        try {
          const view = renderers.view(host, { bubble: chrome!, appearance, painter });
          if (!canPaint() || painter?.failed) { view.destroy(); host.remove(); continue; }
          entry = { row, source, host, view, observed: [] };
          if (window!.MutationObserver) entry.observer = new window!.MutationObserver(() => update(entry!));
          entries.set(row, entry);
        } catch { host.remove(); continue; }
      }
      entry.source = source;
      update(entry);
    }
  }

  const resize = window.ResizeObserver ? new window.ResizeObserver(changes => {
    const dirty = new Set(changes.map(change => change.target));
    for (const entry of entries.values()) if (entry.observed.some(element => dirty.has(element))) update(entry);
  }) : undefined;
  function apply(): void {
    const { chrome: next } = state.getSnapshot();
    const bubble = next.agentBubbles ? next.mascot?.bubble : undefined;
    const scheme = next.mascot?.colorScheme ?? 'light';
    const key = JSON.stringify([bubble, scheme]);
    if (key === signature) return;
    signature = key; chrome = bubble; appearance = scheme;
    html.toggleAttribute('data-worka-mascot-bubble-theme', Boolean(bubble));
    property('--worka-mascot-bubble-fill', bubble?.tone.surface);
    property('--worka-mascot-bubble-text', bubble?.tone.text);
    const url = bubble?.paint?.kind === 'pack' ? bubble.paint.url : undefined;
    if (url !== painterUrl) {
      clear(); painter?.dispose(); painter = undefined; painterUrl = url;
      if (url && !failed.has(url)) {
        painter = renderers.painter(url, () => {
          failed.add(url);
          if (painterUrl === url) clear();
        });
      }
    }
    for (const entry of entries.values()) { entry.radius = undefined; if (bubble) entry.view.update(bubble, appearance, painter); }
    sync();
  }
  const ignoredSubtree = `[data-worka-mascot-thought], [${SKIN}], [data-chat-running], [data-worka-working], [data-chat-flow-kind="model-retry"]`;
  const mutations = window.MutationObserver ? new window.MutationObserver(records => {
    const relevant = records.some(record => {
      const target = record.target.nodeType === 1 ? record.target as Element : record.target.parentElement;
      if (target?.closest(ignoredSubtree)) return false;
      const nodes = [...record.addedNodes, ...record.removedNodes];
      if (nodes.length && nodes.every(node => node.nodeType === 1 && (node as Element).matches(ignoredSubtree))) return false;
      if (target?.closest('[data-worka-messages]')) return true;
      return nodes.some(node => node.nodeType === 1 && ((node as Element).matches('[data-worka-messages]') || (node as Element).querySelector('[data-worka-messages]')));
    });
    if (relevant) sync();
  }) : undefined;
  mutations?.observe(document.body, { childList: true, characterData: true, subtree: true, attributeFilter: ['hidden'] });
  const stop = state.subscribe(apply);
  const viewport = () => { for (const entry of entries.values()) { entry.radius = undefined; update(entry); } };
  window.addEventListener('resize', viewport);
  apply();
  return () => {
    if (disposed) return;
    disposed = true; stop(); mutations?.disconnect(); resize?.disconnect();
    window.removeEventListener('resize', viewport);
    clear(); painter?.dispose();
    if (previousTheme === null) html.removeAttribute('data-worka-mascot-bubble-theme'); else html.setAttribute('data-worka-mascot-bubble-theme', previousTheme);
    property('--worka-mascot-bubble-fill', previousFill); property('--worka-mascot-bubble-text', previousText);
  };
}
