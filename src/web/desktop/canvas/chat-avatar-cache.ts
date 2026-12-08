import { cleanIdentityClone, freezeAppearance } from '../../conversation-surface/identity-exit';
import type { CanvasDesktopHost } from './host';

// Cache only small pictures. A cold target still uses the normal capture path.
const MAX_AVATARS = 8;
const SCAN_PER_TURN = 16;
const APPEARANCE = ['display', 'align-items', 'justify-content', 'gap', 'padding', 'border', 'border-radius', 'color', 'background-color',
  'font-family', 'font-size', 'font-weight', 'line-height', 'letter-spacing', 'white-space', 'overflow', 'text-overflow', 'flex', 'box-sizing', 'clip-path', 'width', 'height', 'min-width', 'max-width'] as const;
let sequence = 0;

type Entry = { owner: string; sessionId: string; signature: string; ready: boolean; timeout: ReturnType<typeof setTimeout>; release: () => void };

/** Small, owned speculative pictures for already visible bubble destinations.
 * Never substitute a cached picture until the live destination matches it. */
export class ChatAvatarCache {
  private readonly bubbles = new Map<string, HTMLElement>();
  private readonly entries = new Map<string, Entry>();
  private readonly observers = new Map<string, MutationObserver>();
  private scan?: IterableIterator<[string, HTMLElement]>;
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private readonly unlisten: () => void;
  constructor(private readonly host: CanvasDesktopHost) {
    this.unlisten = host.onMessage(message => {
      if (message.kind !== 'chat-avatar-ready') return;
      const entry = [...this.entries.values()].find(value => value.owner === message.id);
      if (!entry) return;
      if (message.ok) { clearTimeout(entry.timeout); entry.ready = true; }
      else this.remove(entry.sessionId);
    });
  }
  register(sessionId: string, surface: HTMLElement) {
    this.observers.get(sessionId)?.disconnect();
    if (this.bubbles.get(sessionId) !== surface) this.remove(sessionId);
    this.bubbles.set(sessionId, surface); this.warm();
    let accent = surface.querySelector<HTMLElement>('.conversation-bubble')?.style.getPropertyValue('--c');
    const observer = new MutationObserver(records => {
      const nextAccent = surface.querySelector<HTMLElement>('.conversation-bubble')?.style.getPropertyValue('--c');
      const changed = accent !== nextAccent || records.some(record => record.type === 'childList'
        && ((record.target as Element).closest?.('.conversation-bubble-symbol')
          || [...record.addedNodes, ...record.removedNodes].some(node => node.nodeType === 1 && (node as Element).matches('.conversation-bubble-symbol'))));
      accent = nextAccent;
      if (changed) {
        this.remove(sessionId); this.warm();
      }
    });
    observer.observe(surface, { subtree: true, childList: true });
    const bubble = surface.querySelector('.conversation-bubble');
    if (bubble) observer.observe(bubble, { attributes: true, attributeFilter: ['style'] });
    this.observers.set(sessionId, observer);
    return () => {
      observer.disconnect();
      if (this.bubbles.get(sessionId) !== surface || this.observers.get(sessionId) !== observer) return;
      this.observers.delete(sessionId);
      this.bubbles.delete(sessionId); this.remove(sessionId); this.warm();
    };
  }
  warm() {
    this.scan = this.bubbles.entries();
    this.schedule();
  }
  private schedule() {
    if (this.stopped || this.timer !== undefined) return;
    this.timer = setTimeout(() => { this.timer = undefined; this.fill(); }, 100);
  }
  invalidate() { this.scan = undefined; for (const key of [...this.entries.keys()]) this.remove(key); this.warm(); }
  private fill() {
    if (this.stopped || this.host.disposed) return;
    const doc = this.host.canvas.ownerDocument, view = doc.defaultView;
    if (!view || view.matchMedia?.('(prefers-reduced-motion: reduce)').matches) { this.scan = undefined; return; }
    const template = doc.querySelector<HTMLElement>('.native-conversation-identity-flight .native-conversation-avatar');
    if (!template || !template.querySelector('.native-conversation-identity-tail')) { this.scan = undefined; return; }
    const visible = (surface: HTMLElement) => {
      const rect = surface.querySelector('.conversation-bubble-symbol')?.getBoundingClientRect();
      return Boolean(rect?.width && rect.height && rect.right > 0 && rect.bottom > 0 && rect.left < view.innerWidth && rect.top < view.innerHeight);
    };
    for (const [id] of this.entries) {
      const bubble = this.bubbles.get(id);
      if (!bubble?.isConnected || !visible(bubble)) this.remove(id);
    }
    if (this.entries.size >= MAX_AVATARS) { this.scan = undefined; return; }
    for (let checked = 0; checked < SCAN_PER_TURN; checked++) {
      const next = this.scan?.next();
      if (!next || next.done) { this.scan = undefined; return; }
      const [sessionId, surface] = next.value;
      if (this.entries.has(sessionId) || !surface.isConnected) continue;
      const bubble = surface.querySelector<HTMLElement>('.conversation-bubble-symbol');
      const source = bubble?.querySelector('svg');
      if (!bubble || !source) continue;
      if (!visible(surface)) continue;
      const original = view.getComputedStyle(template), tint = view.getComputedStyle(bubble);
      const glyph = source.cloneNode(true) as SVGElement; glyph.setAttribute('width', '17'); glyph.setAttribute('height', '17');
      const tailSource = template.querySelector<HTMLElement>('.native-conversation-identity-tail')!;
      const picture = template.cloneNode(true) as HTMLElement;
      // The current note can use an emoji or image instead of an SVG. The
      // cached picture must always contain the destination bubble's glyph.
      picture.replaceChildren(glyph); cleanIdentityClone(picture); freezeAppearance(template, picture);
      Object.assign(picture.style, { width: '24px', height: '24px', display: 'grid', placeItems: 'center', pointerEvents: 'none', opacity: '1', transform: 'none', color: tint.color, background: tint.backgroundColor });
      picture.inert = true; picture.setAttribute('aria-hidden', 'true');
      const tail = tailSource.cloneNode(true) as HTMLElement, tailStyle = view.getComputedStyle(tailSource);
      cleanIdentityClone(tail); tail.inert = true; tail.setAttribute('aria-hidden', 'true');
      tail.style.cssText = `position:static;left:auto;top:auto;display:block;width:${tailStyle.width};height:${tailStyle.height};pointer-events:none;opacity:1;transform:none`;
      tail.style.background = tint.backgroundColor; tail.style.clipPath = tailStyle.clipPath;
      const signature = JSON.stringify([APPEARANCE.map(name => name === 'color' ? tint.color : name === 'background-color' ? tint.backgroundColor : original.getPropertyValue(name)), glyph.outerHTML, tailStyle.width, tailStyle.height, tailStyle.clipPath]);
      const owner = `chat-avatar-cache-${++sequence}`;
      this.host.post({ kind: 'chat-avatar-prepare', id: owner });
      this.host.canvas.append(picture, tail);
      let remaining = 2;
      const captured = () => { if (--remaining === 0) {
        const current = this.entries.get(sessionId);
        if (!current || current.owner !== owner) return;
        current.release();
        this.host.post({ kind: 'chat-avatar-check', id: owner });
      } };
      const captureOnce = () => { let done = false; return () => { if (!done) { done = true; captured(); } }; };
      const releasePicture = this.host.register(picture, { id: 'conversation', flightId: owner, flightTransient: true, speculative: true, role: () => 'chat-identity', rect: () => ({ x: 0, y: 0, width: 24, height: 24 }), captured: captureOnce() });
      const releaseTail = this.host.register(tail, { id: 'conversation', flightId: owner, flightTransient: true, speculative: true, role: () => 'chat-tail', rect: () => ({ x: 0, y: 0, width: tail.offsetWidth, height: tail.offsetHeight }), captured: captureOnce() });
      const timeout = setTimeout(() => {
        if (this.entries.get(sessionId)?.owner === owner) this.remove(sessionId);
      }, 1500);
      this.entries.set(sessionId, { owner, sessionId, signature, ready: false, timeout, release: () => { releasePicture(); releaseTail(); picture.remove(); tail.remove(); } });
      // Avoid capturing many cache entries in the same paint.
      if (this.entries.size < MAX_AVATARS) this.schedule(); else this.scan = undefined;
      return;
    }
    // A large mostly offscreen board advances over multiple idle turns rather
    // than forcing layout for every bubble in a single frame.
    this.schedule();
  }
  take(sessionId: string | undefined, icon: HTMLElement, owner: string) {
    const entry = sessionId ? this.entries.get(sessionId) : undefined;
    if (!entry?.ready || this.stopped || this.host.disposed) return false;
    const view = icon.ownerDocument.defaultView, tail = icon.querySelector<HTMLElement>('.native-conversation-identity-tail'), glyph = icon.querySelector('svg');
    if (!view || !tail || !glyph) return false;
    const style = view.getComputedStyle(icon), tailStyle = view.getComputedStyle(tail);
    const signature = JSON.stringify([APPEARANCE.map(name => style.getPropertyValue(name)), glyph.outerHTML, tailStyle.width, tailStyle.height, tailStyle.clipPath]);
    if (signature !== entry.signature) { this.remove(entry.sessionId); this.warm(); return false; }
    this.entries.delete(entry.sessionId); clearTimeout(entry.timeout); entry.release();
    this.host.post({ kind: 'chat-avatar-adopt', id: owner, cached: entry.owner });
    this.warm();
    return true;
  }
  private remove(sessionId: string) {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    this.entries.delete(sessionId); clearTimeout(entry.timeout); entry.release();
    this.host.post({ kind: 'chat-avatar-discard', id: entry.owner });
  }
  dispose() {
    if (this.stopped) return;
    this.stopped = true; clearTimeout(this.timer); this.timer = undefined; this.scan = undefined; this.unlisten();
    for (const key of [...this.entries.keys()]) this.remove(key);
    for (const observer of this.observers.values()) observer.disconnect();
    this.observers.clear();
    this.bubbles.clear();
  }
}
