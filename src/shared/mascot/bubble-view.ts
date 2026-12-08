import type { BodyId } from './appearance';
import { BUILTIN_BUBBLES } from './builtin-bubbles';
import { MASCOT_BUBBLE_OVERFLOW, type MascotBubbleDrawState, type MascotColorScheme } from './contract';
import type { MascotBubbleChrome, MascotRemotePainter } from './renderer';

export interface MascotBubbleViewOptions {
  bubble: MascotBubbleChrome;
  appearance?: MascotColorScheme;
  /** Shared by the owning document's views of one pack; the view never disposes it. */
  painter?: MascotRemotePainter;
}

const finite = (value: number, fallback: number): number => Number.isFinite(value) ? value : fallback;
const keyOf = (bubble: MascotBubbleChrome): string => JSON.stringify([bubble.tone.surface, bubble.tone.text, bubble.paint]);

/**
 * A passive, decorative canvas. The host owns size, fold geometry, text, tail and
 * shadow. It calls resize on its existing clock; this view has no observers or
 * timers. A transferred canvas is replaced whenever its painting owner changes.
 */
export class MascotBubbleView {
  private host: HTMLElement | null;
  private bubble: MascotBubbleChrome;
  private appearance: MascotColorScheme;
  private painter?: MascotRemotePainter;
  private key: string;
  private canvas?: HTMLCanvasElement;
  private ctx?: CanvasRenderingContext2D;
  private remote?: { painter: MascotRemotePainter; key: string };
  private width = 0;
  private height = 0;
  private radius = 24;
  private path?: string;
  private dpr = 1;
  private readonly originalPosition: string;
  private readonly originalPositionPriority: string;
  private positionOwned = false;

  constructor(host: HTMLElement, options: MascotBubbleViewOptions) {
    if (!host?.ownerDocument || host.nodeType !== 1) throw new TypeError('MascotBubbleView requires a host HTMLElement.');
    this.host = host;
    this.bubble = options.bubble;
    this.key = keyOf(options.bubble);
    this.appearance = options.appearance === 'dark' ? 'dark' : 'light';
    this.painter = options.painter;
    this.originalPosition = host.style.getPropertyValue('position');
    this.originalPositionPriority = host.style.getPropertyPriority('position');
    if (host.ownerDocument.defaultView?.getComputedStyle(host).position === 'static') {
      host.style.position = 'relative';
      this.positionOwned = true;
    }
    this.bind();
  }

  update(bubble: MascotBubbleChrome, appearance: MascotColorScheme = this.appearance, painter?: MascotRemotePainter): this {
    if (!this.host) return this;
    const key = keyOf(bubble), scheme = appearance === 'dark' ? 'dark' : 'light';
    if (key === this.key && scheme === this.appearance && painter === this.painter) return this;
    this.bubble = bubble;
    this.key = key;
    this.appearance = scheme;
    this.painter = painter;
    this.bind();
    this.paint();
    return this;
  }

  /** Untransformed CSS dimensions and the host's current optional SVG body outline. */
  resize(width: number, height: number, radius = 24, path?: string): this {
    if (!this.host) return this;
    const w = Math.max(1, finite(width, 1)), h = Math.max(1, finite(height, 1));
    const r = Math.max(0, Math.min(finite(radius, 24), w / 2, h / 2));
    const { side, top, bottom } = MASCOT_BUBBLE_OVERFLOW;
    // Very long native replies retain their layout while the decorative buffer stays bounded.
    const dpr = Math.min(Math.max(1, Math.min(2.5, this.host.ownerDocument.defaultView?.devicePixelRatio || 1)),
      8192 / (w + 2 * side), 8192 / (h + top + bottom));
    const outline = path || undefined;
    if (w === this.width && h === this.height && r === this.radius && outline === this.path && dpr === this.dpr) return this;
    this.width = w; this.height = h; this.radius = r; this.path = outline; this.dpr = dpr;
    this.paint();
    return this;
  }

  private localDraw() {
    const paint = this.bubble.paint;
    return paint?.kind === 'builtin' && Object.hasOwn(BUILTIN_BUBBLES, paint.id)
      ? BUILTIN_BUBBLES[paint.id as BodyId].draw : undefined;
  }

  private bind(): void {
    const host = this.host;
    if (!host) return;
    const remote = this.bubble.paint?.kind === 'pack' ? this.painter : undefined;
    const local = Boolean(this.localDraw());
    if (remote ? this.remote?.painter === remote : local && this.ctx) return;
    this.release();
    if (!remote && !local) return;
    const canvas = host.ownerDocument.createElement('canvas');
    const { side, top } = MASCOT_BUBBLE_OVERFLOW;
    canvas.className = 'mascot-bubble-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    canvas.width = canvas.height = 0;
    Object.assign(canvas.style, { position: 'absolute', left: `-${side}px`, top: `-${top}px`, display: 'block', pointerEvents: 'none' });
    this.canvas = canvas;
    host.append(canvas);
    try {
      if (remote) this.remote = { painter: remote, key: remote.attach(canvas) };
      else this.ctx = canvas.getContext('2d') ?? undefined;
      if (!this.ctx && !this.remote) this.release();
    } catch { this.release(); }
  }

  private paint(): void {
    const canvas = this.canvas;
    if (!canvas || !this.width || !this.height) return;
    const { side, top, bottom } = MASCOT_BUBBLE_OVERFLOW;
    const w = this.width + 2 * side, h = this.height + top + bottom;
    const width = Math.ceil(w * this.dpr), height = Math.ceil(h * this.dpr);
    canvas.style.width = `${w}px`; canvas.style.height = `${h}px`;
    const transform: [number, number, number, number, number, number] = [this.dpr, 0, 0, this.dpr, side * this.dpr, top * this.dpr];
    const state: MascotBubbleDrawState = {
      width: this.width, height: this.height, radius: this.radius,
      dark: this.appearance === 'dark', px: 1, pixel: this.dpr,
      tone: { ...this.bubble.tone }, ...(this.path ? { path: this.path } : {}),
    };
    if (this.remote && this.bubble.paint?.kind === 'pack') {
      try { this.remote.painter.draw(this.remote.key, { layer: 'bubble', id: this.bubble.paint.id, width, height, transform, state }); }
      catch { this.release(); }
      return;
    }
    const ctx = this.ctx, draw = this.localDraw();
    if (!ctx || !draw) return;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.setTransform(...transform);
    ctx.save();
    let failed = false;
    try {
      if (state.path) {
        const Path = this.host?.ownerDocument.defaultView?.Path2D ?? globalThis.Path2D;
        const clip = new Path(state.path);
        clip.rect(-side, -top, Math.max(0, state.width - Math.max(state.radius, 24)) + side, state.height + top + bottom);
        ctx.clip(clip);
      }
      draw(ctx, state);
    } catch { failed = true; }
    finally { ctx.restore(); }
    if (failed) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, width, height);
    }
  }

  private release(): void {
    const canvas = this.canvas, remote = this.remote;
    this.canvas = undefined; this.ctx = undefined; this.remote = undefined;
    try { if (remote) remote.painter.detach(remote.key); else if (canvas) canvas.width = canvas.height = 0; }
    finally { canvas?.remove(); }
  }

  destroy(): void {
    const host = this.host;
    if (!host) return;
    this.host = null;
    this.release();
    if (this.positionOwned && host.style.getPropertyValue('position') === 'relative') {
      if (this.originalPosition) host.style.setProperty('position', this.originalPosition, this.originalPositionPriority);
      else host.style.removeProperty('position');
    }
  }
}
