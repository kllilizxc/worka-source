import { DEFAULT_MASCOT_APPEARANCE, mascotMaterial, type BodyId, type MascotMaterial } from './appearance';
import { BUILTIN_BODIES, BUILTIN_EYES } from './builtin';
import { curveMascotEyes, mascotHeadGeometry, type MascotEyeCurve, type MascotEyeCurveCache, type MascotHeadPose } from './head';
import { drawMascotSweat, MASCOT_SWEAT_ACTIVE_MS, MASCOT_SWEAT_INTERVAL_MS, MASCOT_SWEAT_OVERFLOW } from './sweat';
import {
  MASCOT_OVERFLOW, sendIconMask,
  type MascotBubbleDrawState, type MascotBubbleTone,
  type MascotColorScheme, type MascotDrawState, type MascotSendIcon, type MascotTone,
} from './contract';

export type { MascotColorScheme } from './contract';
export type { MascotHeadPose } from './head';

/** Colours the composer around the mascot uses (CSS custom properties in the native editor). */
export interface MascotPalette {
  surface: string;
  ink: string;
  muted: string;
  accent: string;
  accentInk: string;
  material: MascotMaterial;
  /** CSS mask image for a custom send icon; absent keeps the native arrow. */
  sendIcon?: string;
}

/** Serializable reply styling. Pack code stays in the worker identified by its immutable URL. */
export interface MascotBubbleChrome {
  tone: MascotBubbleTone;
  paint?: { kind: 'builtin'; id: string } | { kind: 'pack'; url: string; id: string };
}

/** The native composer uses resolved colours; reply surfaces may also attach a sandboxed skin. */
export interface MascotChrome { colorScheme: MascotColorScheme; palette: MascotPalette; bubble?: MascotBubbleChrome }

interface MascotFrameSize {
  id: string;
  width: number;
  height: number;
  transform: [number, number, number, number, number, number];
  /** Host-owned eye projection; designs still receive their unchanged draw state. */
  curve?: MascotEyeCurve;
}
export type MascotPaintFrame = MascotFrameSize & (
  | { layer: 'body' | 'eyes'; state: MascotDrawState }
  | { layer: 'bubble'; state: MascotBubbleDrawState }
);

/** Draws a layer somewhere else (a sandboxed pack worker). It owns the canvas once attached. */
export interface MascotRemotePainter {
  attach(canvas: HTMLCanvasElement): string;
  detach(key: string): void;
  draw(key: string, frame: MascotPaintFrame): void;
}
type Paint = { kind: 'local'; draw(ctx: CanvasRenderingContext2D, state: MascotDrawState): void }
  | { kind: 'remote'; painter: MascotRemotePainter; id: string };

export interface ResolvedBody {
  id: string;
  material: MascotMaterial;
  ambient: boolean;
  reactive: boolean;
  tone(scheme: MascotColorScheme): MascotTone;
  send?: MascotSendIcon;
  bubble?: { tone(scheme: MascotColorScheme): MascotBubbleTone; paint?: MascotBubbleChrome['paint'] };
  paint: Paint;
}
export interface ResolvedEyes { id: string; ambient: boolean; paint: Paint }
/** Maps preference ids to designs. Unknown ids resolve to undefined and the view uses the default. */
export interface MascotDesignResolver {
  body(id: string): ResolvedBody | undefined;
  eyes(id: string): ResolvedEyes | undefined;
}

const builtinBodies = new Map(Object.entries(BUILTIN_BODIES).map(([id, design]) => [id, {
  id, material: design.material ?? 'solid', ambient: Boolean(design.ambient), reactive: Boolean(design.reactive),
  tone: (scheme: MascotColorScheme) => design.tone(scheme), ...(design.send ? { send: design.send } : {}),
  ...(design.bubble ? { bubble: { tone: design.bubble.tone, ...(design.bubble.draw ? { paint: { kind: 'builtin' as const, id } } : {}) } } : {}),
  paint: { kind: 'local', draw: design.draw },
} satisfies ResolvedBody]));
const builtinEyes = new Map(Object.entries(BUILTIN_EYES).map(([id, design]) => [id, {
  id, ambient: Boolean(design.ambient), paint: { kind: 'local', draw: design.draw },
} satisfies ResolvedEyes]));
export const builtinResolver: MascotDesignResolver = { body: id => builtinBodies.get(id), eyes: id => builtinEyes.get(id) };

export interface MascotViewOptions {
  bodyId?: string;
  eyesId?: string;
  appearance?: MascotColorScheme;
  /** Fixed face/eye height. Multiline input grows the body, not the face. */
  faceHeight?: number;
  resolver?: MascotDesignResolver;
  /** The owner supplies the animated size each frame, so no host observer is needed. */
  manualSize?: boolean;
  /** Pre-allocate eye curve padding up front so head-follow never resizes the canvas mid-flight. */
  padEyes?: boolean;
}

/** Owner-driven face pose. Gaze is -1..1 on both axes; velocity is in gaze units per second. */
export interface MascotPose {
  x: number;
  y: number;
  vx?: number;
  vy?: number;
  /** 0..1: how close the pointer is. */
  near?: number;
  /** Brief brightening when something arrives. */
  surprise?: number;
}

/** A host-owned expression on the complete eye layer, including worker-painted eyes. */
export interface MascotEyeExpression {
  /** Offsets in the shared 64×56 face units; rotation in degrees. */
  x: number;
  y: number;
  rotate: number;
  scaleY: number;
}

interface MascotFrame {
  width: number;
  height: number;
  /** Anchor the fixed face to the top for a growing recommendation. */
  faceAtTop?: boolean;
  /** Reserve the backing store at the movement's largest size. */
  reserve?: { width: number; height: number };
  gaze: MascotPose;
  blink: number;
  time: number;
  /** Already smoothed and weighted by the owner. Omitted keeps the face flat. */
  head?: MascotHeadPose;
  expression?: MascotEyeExpression;
  /** Transient message-thought expression, shared by built-in and pack eyes. */
  thought?: number;
  /** Milliseconds since overload began; omitted clears the host-owned sweat layer. */
  sweatTime?: number;
}

const BODY = 1;
const EYES = 2;
const SWEAT = 4;

/** The face box every body and eye design is drawn in. */
export const MASCOT_FACE = Object.freeze({ width: 64, height: 56 });
const FACE_W: number = MASCOT_FACE.width, FACE_H: number = MASCOT_FACE.height;
const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));
const finite = (value: number, fallback = 0): number => Number.isFinite(value) ? value : fallback;

/** The composer palette for a resolved body. */
export function mascotPalette(body: Pick<ResolvedBody, 'tone' | 'material' | 'send'>, appearance: MascotColorScheme): MascotPalette {
  const tone = body.tone(appearance), sendIcon = sendIconMask(body.send);
  return {
    surface: tone.surface, ink: tone.text, accent: tone.accent, accentInk: tone.onAccent,
    muted: `color-mix(in srgb, ${tone.text} 62%, ${tone.surface})`,
    material: body.material,
    ...(sendIcon ? { sendIcon } : {}),
  };
}

/** Built-in palette lookup, safe in non-DOM consumers. */
export function mascotPaletteFor(bodyId: BodyId, appearance: MascotColorScheme): MascotPalette {
  return mascotPalette({ ...builtinBodies.get(bodyId)!, material: mascotMaterial(bodyId) }, appearance);
}
/** Reply colours plus a serializable painter reference; absent preserves legacy replies. */
export function mascotBubbleChrome(body: Pick<ResolvedBody, 'bubble'>, scheme: MascotColorScheme): MascotBubbleChrome | undefined {
  const bubble = body.bubble;
  return bubble ? { tone: { ...bubble.tone(scheme) }, ...(bubble.paint ? { paint: { ...bubble.paint } } : {}) } : undefined;
}
export const mascotChromeFor = (bodyId: BodyId, colorScheme: MascotColorScheme): MascotChrome => ({
  colorScheme, palette: mascotPaletteFor(bodyId, colorScheme),
  bubble: mascotBubbleChrome(builtinBodies.get(bodyId)!, colorScheme),
});

interface Layer {
  canvas: HTMLCanvasElement;
  ctx?: CanvasRenderingContext2D;
  remote?: { painter: MascotRemotePainter; key: string };
  /** Backing-store size; a remote layer's worker applies it. */
  width: number;
  height: number;
  /** Bounds painted on the previous local frame so clearRect skips empty reserved buffer space. */
  dirtyWidth?: number;
  dirtyHeight?: number;
  curve?: MascotEyeCurveCache;
}

/**
 * Passive Canvas view: callers own pointer coordinates, blink timing, ambient time,
 * reduced motion and visibility. No timers or animation frames run inside this class.
 * The body and the eyes paint on separate layers, so gaze and blinks never repaint a wide body.
 */
export class MascotView {
  private host: HTMLElement | null;
  private resolver: MascotDesignResolver;
  private bodyId: string;
  private eyesId: string;
  private body: ResolvedBody;
  private eyes: ResolvedEyes;
  private appearance: MascotColorScheme;
  private readonly bodyLayer: Layer;
  private readonly eyeLayer: Layer;
  private sweatLayer: Layer | undefined;
  private sweatTime: number | undefined;
  private observer: ResizeObserver | undefined;
  private readonly originalPosition: string;
  private readonly originalPositionPriority: string;
  private positionOwned = false;
  private pose: Required<MascotPose> = { x: 0, y: 0, vx: 0, vy: 0, near: 0, surprise: 0 };
  private blink = 0;
  private time = 0;
  private head = mascotHeadGeometry();
  private thought = 0;
  private expression: MascotEyeExpression = { x: 0, y: 0, rotate: 0, scaleY: 1 };
  private paddedEyes = false;
  private eyePad = 0;
  private width = 0;
  private height = 0;
  private faceHeight: number;
  private faceAtTop = false;
  private scale = 1;
  private dpr = 1;
  private destroyed = false;

  constructor(host: HTMLElement, options: MascotViewOptions = {}) {
    if (!host?.ownerDocument || host.nodeType !== 1) throw new TypeError('MascotView requires a host HTMLElement.');
    this.host = host;
    this.resolver = options.resolver ?? builtinResolver;
    this.bodyId = options.bodyId ?? DEFAULT_MASCOT_APPEARANCE.bodyId;
    this.eyesId = options.eyesId ?? DEFAULT_MASCOT_APPEARANCE.eyesId;
    this.body = this.resolveBody(this.bodyId);
    this.eyes = this.resolveEyes(this.eyesId);
    this.appearance = options.appearance === 'dark' ? 'dark' : 'light';
    this.faceHeight = Math.max(1, finite(options.faceHeight ?? FACE_H, FACE_H));
    this.paddedEyes = Boolean(options.padEyes);
    this.originalPosition = host.style.getPropertyValue('position');
    this.originalPositionPriority = host.style.getPropertyPriority('position');
    this.bodyLayer = { canvas: this.createCanvas('body'), width: 0, height: 0 };
    this.eyeLayer = { canvas: this.createCanvas('eyes'), width: 0, height: 0 };
    try {
      this.bind(this.bodyLayer, this.body.paint);
      this.bind(this.eyeLayer, this.eyes.paint);
      if (host.ownerDocument.defaultView?.getComputedStyle(host).position === 'static') {
        host.style.position = 'relative';
        this.positionOwned = true;
      }
      host.append(this.bodyLayer.canvas, this.eyeLayer.canvas);
      this.resize(host.clientWidth || FACE_W, host.clientHeight || FACE_H);
      const Observer = host.ownerDocument.defaultView?.ResizeObserver ?? globalThis.ResizeObserver;
      if (!options.manualSize && typeof Observer === 'function') {
        this.observer = new Observer(entries => {
          if (this.destroyed) return;
          const rect = entries[0]?.contentRect;
          // A hidden settings panel must not clear its cached thumbnail buffers.
          if (rect && rect.width > 0 && rect.height > 0) this.resize(rect.width, rect.height);
        });
        this.observer.observe(host);
      }
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  /** The current body or eyes animate with time, so the owner should keep ticking setTime. */
  get ambient(): boolean { return this.body.ambient || this.eyes.ambient; }
  get material(): MascotMaterial { return this.body.material; }

  // The built-in glass body is painted by CSS. Glass packs can still draw their own decoration.
  private get drawsBody() { return this.body !== builtinBodies.get(DEFAULT_MASCOT_APPEARANCE.bodyId); }

  private resolveBody(id: string): ResolvedBody {
    return this.resolver.body(id) ?? builtinBodies.get(DEFAULT_MASCOT_APPEARANCE.bodyId)!;
  }
  private resolveEyes(id: string): ResolvedEyes {
    return this.resolver.eyes(id) ?? builtinEyes.get(DEFAULT_MASCOT_APPEARANCE.eyesId)!;
  }

  private createCanvas(kind: 'body' | 'eyes' | 'sweat'): HTMLCanvasElement {
    const canvas = this.host!.ownerDocument.createElement('canvas');
    canvas.className = `mascot-${kind}-canvas`;
    canvas.setAttribute('aria-hidden', 'true');
    Object.assign(canvas.style, { position: 'absolute', pointerEvents: 'none', display: 'block' });
    if (kind === 'body') {
      // Ears, tufts and tails may reach past the body box; the layer carries that room around it.
      const { top, side, bottom } = MASCOT_OVERFLOW;
      Object.assign(canvas.style, { left: `-${side}px`, top: `-${top}px`, width: `calc(100% + ${2 * side}px)`, height: `calc(100% + ${top + bottom}px)`, zIndex: '0' });
    } else if (kind === 'eyes') {
      Object.assign(canvas.style, { left: '0', bottom: '0', zIndex: '1' });
      if (this.width) Object.assign(canvas.style, { width: FACE_W * this.scale + 'px', height: FACE_H * this.scale + 'px' });
    } else {
      Object.assign(canvas.style, { bottom: '0', zIndex: '2' });
    }
    return canvas;
  }

  /** Point a layer at its paint. A transferred canvas cannot come back, so a change of owner gets a fresh one. */
  private bind(layer: Layer, paint: Paint): void {
    if (paint.kind === 'local' ? layer.ctx : layer.remote?.painter === paint.painter) return;
    if (layer.ctx || layer.remote) {
      const fresh = this.createCanvas(layer === this.bodyLayer ? 'body' : 'eyes');
      this.release(layer);
      layer.canvas.replaceWith(fresh);
      layer.canvas = fresh;
    }
    if (paint.kind === 'local') {
      const ctx = layer.canvas.getContext('2d', layer === this.eyeLayer ? { willReadFrequently: true } : undefined);
      if (!ctx) throw new Error('MascotView requires a 2D canvas context.');
      layer.ctx = ctx;
      if (layer.width) { layer.canvas.width = layer.width; layer.canvas.height = layer.height; }
    } else {
      layer.remote = { painter: paint.painter, key: paint.painter.attach(layer.canvas) };
    }
  }

  private release(layer: Layer): void {
    if (layer.remote) layer.remote.painter.detach(layer.remote.key);
    else if (layer.ctx) layer.canvas.width = layer.canvas.height = 0;
    layer.ctx = undefined;
    layer.remote = undefined;
    layer.curve = undefined;
  }

  private sizeLayer(layer: Layer, width: number, height: number): void {
    layer.width = width;
    layer.height = height;
    if (layer.ctx) {
      if (layer.canvas.width !== width) { layer.canvas.width = width; layer.dirtyWidth = undefined; }
      if (layer.canvas.height !== height) { layer.canvas.height = height; layer.dirtyHeight = undefined; }
    }
  }

  setBody(id: string): this {
    if (this.destroyed || id === this.bodyId) return this;
    this.bodyId = id;
    return this.reresolve();
  }

  setEyes(id: string): this {
    if (this.destroyed || id === this.eyesId) return this;
    this.eyesId = id;
    return this.reresolve();
  }

  /** Re-read the designs, for example after packs load or one is withdrawn. */
  setResolver(resolver: MascotDesignResolver): this {
    if (this.destroyed || resolver === this.resolver) return this;
    this.resolver = resolver;
    return this.reresolve();
  }

  private reresolve(): this {
    const body = this.resolveBody(this.bodyId), eyes = this.resolveEyes(this.eyesId);
    const bodyChanged = body.id !== this.body.id || body.paint !== this.body.paint;
    const eyesChanged = eyes.id !== this.eyes.id || eyes.paint !== this.eyes.paint;
    this.body = body;
    this.eyes = eyes;
    if (bodyChanged) {
      this.bind(this.bodyLayer, body.paint);
      this.sizeBodyLayer();
      this.drawBody();
    }
    // Eyes read the body's tone, so a new body repaints them too.
    if (eyesChanged) { this.bind(this.eyeLayer, eyes.paint); this.sizeEyeLayer(); }
    if (bodyChanged || eyesChanged) this.drawEyes();
    return this;
  }

  setAppearance(appearance: MascotColorScheme): this {
    const next = appearance === 'dark' ? 'dark' : 'light';
    if (this.destroyed || next === this.appearance) return this;
    this.appearance = next;
    this.drawBody();
    this.drawEyes();
    this.drawSweat();
    return this;
  }

  getPalette(): Readonly<MascotPalette> { return mascotPalette(this.body, this.appearance); }

  /** Where the face looks. Velocity, nearness and surprise are optional. */
  setGaze(x: number, y: number, extra: Omit<MascotPose, 'x' | 'y'> = {}): this {
    if (!this.destroyed) this.drawLayers(this.updateGaze({ x, y, ...extra }));
    return this;
  }

  private updateGaze({ x, y, ...extra }: MascotPose): number {
    const next: Required<MascotPose> = {
      x: clamp(finite(x), -1, 1), y: clamp(finite(y), -1, 1),
      vx: clamp(finite(extra.vx ?? 0), -40, 40), vy: clamp(finite(extra.vy ?? 0), -40, 40),
      near: clamp(finite(extra.near ?? 0), 0, 1), surprise: clamp(finite(extra.surprise ?? 0), -1, 1),
    };
    const old = this.pose;
    if ((Object.keys(next) as (keyof MascotPose)[]).every(key => Math.abs(next[key] - old[key]) < .001)) return 0;
    const bodyNear = Math.abs(next.near - old.near) >= .001 || Math.abs(next.surprise - old.surprise) >= .001;
    this.pose = next;
    return EYES | (bodyNear && this.body.reactive ? BODY : 0);
  }

  setBlink(amount: number): this {
    if (!this.destroyed) this.drawLayers(this.updateBlink(amount));
    return this;
  }

  private updateBlink(amount: number): number {
    const next = clamp(finite(amount), 0, 1);
    if (Math.abs(next - this.blink) < .001) return 0;
    this.blink = next;
    return EYES;
  }

  /** Ambient time in ms. Owners leave it at 0 under reduced motion. */
  setTime(ms: number): this {
    if (!this.destroyed) this.drawLayers(this.updateTime(ms));
    return this;
  }

  private updateTime(ms: number): number {
    if (!this.ambient) return 0;
    const next = Math.max(0, finite(ms));
    if (next === this.time) return 0;
    this.time = next;
    return (this.body.ambient ? BODY : 0) | (this.eyes.ambient ? EYES : 0);
  }

  /** Width/height are untransformed CSS dimensions; faceHeight is sticky. */
  resize(width: number, height = FACE_H, faceHeight?: number): this {
    if (this.destroyed) return this;
    if (faceHeight !== undefined) this.faceHeight = Math.max(1, finite(faceHeight, this.faceHeight));
    this.drawLayers(this.updateSize(width, height));
    return this;
  }

  /** Commit one owner-driven frame. Each canvas or pack worker gets at most one draw. */
  renderFrame({ width, height, reserve, gaze, blink, time, head, expression, thought, sweatTime, faceAtTop = false }: MascotFrame): void {
    if (this.destroyed) return;
    const anchorChanged = faceAtTop !== this.faceAtTop;
    this.faceAtTop = faceAtTop;
    const resized = this.updateSize(width, height, reserve);
    if (anchorChanged) {
      this.sizeEyeLayer();
      if (this.sweatLayer) this.sizeSweatLayer();
    }
    this.updateExpression(expression);
    this.drawLayers(resized | this.updateHead(head) | this.updateThought(thought) | this.updateGaze(gaze) | this.updateBlink(blink) | this.updateTime(time) | this.updateSweat(sweatTime));
  }

  private updateSweat(time?: number): number {
    const next = time !== undefined && Number.isFinite(time) && time >= 0 && time % MASCOT_SWEAT_INTERVAL_MS < MASCOT_SWEAT_ACTIVE_MS
      ? time : undefined;
    if (next === this.sweatTime) return 0;
    this.sweatTime = next;
    return SWEAT;
  }

  private updateThought(thought = 0): number {
    const next = Math.round(clamp(finite(thought), 0, 1) * 100) / 100;
    if (next === this.thought) return 0;
    this.thought = next;
    return EYES;
  }

  private updateExpression(expression?: MascotEyeExpression): void {
    const next = {
      x: finite(expression?.x ?? 0), y: finite(expression?.y ?? 0),
      rotate: finite(expression?.rotate ?? 0), scaleY: Math.max(.1, finite(expression?.scaleY ?? 1, 1)),
    };
    if ((Object.keys(next) as (keyof MascotEyeExpression)[]).every(key => next[key] === this.expression[key])) return;
    this.expression = next;
    // A compositor-only pose neither repaints a local canvas nor wakes a pack worker.
    this.applyEyeTransform();
  }

  private updateHead(head?: MascotHeadPose): number {
    const next = mascotHeadGeometry(head);
    if (next.yaw === this.head.yaw && next.pitch === this.head.pitch) return 0;
    this.head = next;
    // Keep the buffer after the first turn so returning to neutral never churns it.
    const wasPadded = this.paddedEyes;
    if (next.yaw || next.pitch) this.paddedEyes = true;
    if (wasPadded !== this.paddedEyes) this.sizeEyeLayer();
    else this.applyEyeTransform();
    return EYES;
  }

  private updateSize(width: number, height: number, reserve?: MascotFrame['reserve']): number {
    const w = Math.max(1, finite(width, FACE_W));
    const h = Math.max(1, finite(height, FACE_H));
    const scale = Math.min(h, this.faceHeight) / FACE_H;
    const dpr = clamp(this.host?.ownerDocument.defaultView?.devicePixelRatio || 1, 1, 2.5);
    const sizeChanged = Math.abs(w - this.width) >= .1 || Math.abs(h - this.height) >= .1 || Math.abs(scale - this.scale) >= .001 || dpr !== this.dpr;
    const eyesChanged = sizeChanged && (scale !== this.scale || dpr !== this.dpr || !this.width);
    if (sizeChanged) {
      this.width = w;
      this.height = h;
      this.scale = scale;
      this.dpr = dpr;
    }
    const bodyBufferChanged = this.sizeBodyLayer(reserve);
    if (eyesChanged) {
      this.sizeEyeLayer();
      if (this.sweatLayer) this.sizeSweatLayer();
    }
    return ((sizeChanged || bodyBufferChanged) && this.drawsBody ? BODY : 0) | (eyesChanged ? EYES : 0)
      | (eyesChanged && this.sweatTime !== undefined ? SWEAT : 0);
  }

  private sizeSweatLayer(): void {
    const layer = this.sweatLayer;
    if (!layer) return;
    const { side, top } = MASCOT_SWEAT_OVERFLOW;
    const width = (FACE_W + 2 * side) * this.scale, height = (FACE_H + top) * this.scale;
    this.sizeLayer(layer, Math.ceil(width * this.dpr), Math.ceil(height * this.dpr));
    Object.assign(layer.canvas.style, { left: `${-side * this.scale}px`, width: `${width}px`, height: `${height}px`,
      top: this.faceAtTop ? `${-top * this.scale}px` : '', bottom: this.faceAtTop ? '' : '0px' });
  }

  private sizeEyeLayer(): void {
    const k = this.scale * this.dpr;
    const faceWidth = Math.ceil(FACE_W * k), faceHeight = Math.ceil(FACE_H * k);
    const pad = this.eyePad = this.paddedEyes ? Math.ceil(10 * k) : 0;
    this.sizeLayer(this.eyeLayer, faceWidth + pad * 2, faceHeight + pad * 2);
    // Integer device-pixel padding cancels in CSS even at fractional DPR. The
    // original face keeps exactly the same pixel phase and CSS size at neutral.
    const pixelX = FACE_W * this.scale / faceWidth, pixelY = FACE_H * this.scale / faceHeight;
    const style = this.eyeLayer.canvas.style;
    const left = -pad * pixelX + 'px', inset = -pad * pixelY + 'px';
    const top = this.faceAtTop ? inset : '', bottom = this.faceAtTop ? '' : inset;
    const cssWidth = this.eyeLayer.width * pixelX + 'px', cssHeight = this.eyeLayer.height * pixelY + 'px';
    if (style.left !== left) style.left = left;
    if (style.top !== top) style.top = top;
    if (style.bottom !== bottom) style.bottom = bottom;
    if (style.width !== cssWidth) style.width = cssWidth;
    if (style.height !== cssHeight) style.height = cssHeight;
    this.applyEyeTransform();
  }

  private applyEyeTransform(): void {
    const { x, y, rotate, scaleY } = this.expression;
    const dx = (this.head.offsetX + x) * this.scale, dy = (this.head.offsetY + y) * this.scale;
    const expression = rotate || scaleY !== 1 ? ` rotate(${rotate}deg) scaleY(${scaleY})` : '';
    const transform = dx || dy || expression ? `translate(${dx}px, ${dy}px)${expression}` : '';
    const style = this.eyeLayer.canvas.style;
    // Symmetric eye padding keeps this at the original (32, 28) face centre.
    style.transformOrigin = '50% 50%';
    if (style.transform !== transform) style.transform = transform;
  }

  private sizeBodyLayer(reserve?: MascotFrame['reserve']): boolean {
    const layer = this.bodyLayer;
    const { top, side, bottom } = MASCOT_OVERFLOW;
    const width = this.drawsBody ? Math.ceil((Math.max(this.width, reserve?.width ?? 0) + 2 * side) * this.dpr) : 1;
    const height = this.drawsBody ? Math.ceil((Math.max(this.height, reserve?.height ?? 0) + top + bottom) * this.dpr) : 1;
    const changed = width !== layer.width || height !== layer.height;
    if (changed) this.sizeLayer(layer, width, height);
    // Render at native pixel density even when the backing store is larger than the visible body.
    const style = layer.canvas.style;
    const cssWidth = reserve ? `${width / this.dpr}px` : `calc(100% + ${2 * side}px)`;
    const cssHeight = reserve ? `${height / this.dpr}px` : `calc(100% + ${top + bottom}px)`;
    if (style.width !== cssWidth) style.width = cssWidth;
    if (style.height !== cssHeight) style.height = cssHeight;
    const display = this.drawsBody ? 'block' : 'none';
    if (style.display !== display) style.display = display;
    return changed;
  }

  private drawLayers(layers: number): void {
    if (layers & BODY) this.drawBody();
    if (layers & EYES) this.drawEyes();
    if (layers & SWEAT) this.drawSweat();
  }

  private state(width: number, height: number): MascotDrawState {
    const { x, y, vx, vy, near, surprise } = this.pose;
    return {
      width, height, gx: x, gy: y, vx, vy, near, surprise, blink: this.blink, time: this.time,
      dark: this.appearance === 'dark', px: 1 / this.scale, pixel: this.dpr * this.scale,
      tone: this.body.tone(this.appearance),
    };
  }

  private paint(layer: Layer, paint: Paint, kind: 'body' | 'eyes', translate: [number, number], state: MascotDrawState): void {
    const k = this.dpr * this.scale;
    const transform: [number, number, number, number, number, number] = [k, 0, 0, k, translate[0], translate[1]];
    const curve = kind === 'eyes' && (this.head.curveX || this.head.curveY || this.thought)
      ? { x: this.head.curveX, y: this.head.curveY, ...(this.thought ? { thought: this.thought } : {}) } : undefined;
    if (layer.remote && paint.kind === 'remote') {
      layer.remote.painter.draw(layer.remote.key, { layer: kind, id: paint.id, width: layer.width, height: layer.height, transform, state, ...(curve ? { curve } : {}) });
      return;
    }
    const ctx = layer.ctx;
    if (!ctx || paint.kind !== 'local') return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    const clearWidth = Math.min(layer.canvas.width, layer.dirtyWidth ?? layer.canvas.width);
    const clearHeight = Math.min(layer.canvas.height, layer.dirtyHeight ?? layer.canvas.height);
    ctx.clearRect(0, 0, clearWidth, clearHeight);
    const margin = kind === 'body' ? MASCOT_OVERFLOW.side * 2 + 12 : 24;
    layer.dirtyWidth = Math.min(layer.canvas.width, Math.ceil(translate[0] + (state.width + margin) * k));
    layer.dirtyHeight = Math.min(layer.canvas.height, Math.ceil(translate[1] + (state.height + margin) * k));
    ctx.setTransform(...transform);
    ctx.save();
    paint.draw(ctx, state);
    ctx.restore();
    if (curve) layer.curve = curveMascotEyes(ctx, curve, transform, layer.curve);
  }

  private drawBody(): void {
    if (this.destroyed || !this.width || !this.drawsBody) return;
    const { top, side } = MASCOT_OVERFLOW;
    this.paint(this.bodyLayer, this.body.paint, 'body', [side * this.dpr, top * this.dpr],
      this.state(Math.max(FACE_W, this.width / this.scale), this.height / this.scale));
  }

  private drawEyes(): void {
    if (this.destroyed || !this.width) return;
    this.paint(this.eyeLayer, this.eyes.paint, 'eyes', [this.eyePad, this.eyePad], this.state(FACE_W, FACE_H));
  }

  private drawSweat(): void {
    if (this.destroyed || !this.width) return;
    if (this.sweatTime === undefined) {
      const layer = this.sweatLayer;
      if (layer?.ctx && layer.canvas.style.display !== 'none') {
        layer.ctx.setTransform(1, 0, 0, 1, 0, 0);
        layer.ctx.clearRect(0, 0, layer.canvas.width, layer.canvas.height);
        layer.canvas.style.display = 'none';
      }
      return;
    }
    if (!this.sweatLayer) {
      const canvas = this.createCanvas('sweat'), ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('MascotView requires a 2D canvas context.');
      this.sweatLayer = { canvas, ctx, width: 0, height: 0 };
      this.host!.append(canvas);
      this.sizeSweatLayer();
    }
    const layer = this.sweatLayer, ctx = layer.ctx!;
    layer.canvas.style.display = 'block';
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, layer.canvas.width, layer.canvas.height);
    const k = this.scale * this.dpr, { side, top } = MASCOT_SWEAT_OVERFLOW;
    ctx.save();
    ctx.setTransform(k, 0, 0, k, side * k, top * k);
    drawMascotSweat(ctx, this.sweatTime, this.appearance === 'dark');
    ctx.restore();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.observer?.disconnect();
    this.observer = undefined;
    for (const layer of [this.bodyLayer, this.eyeLayer, this.sweatLayer]) {
      if (!layer) continue;
      layer.canvas.remove();
      // Releases local backing stores; a worker-owned canvas is cleared by its worker.
      this.release(layer);
    }
    if (this.host && this.positionOwned && this.host.style.position === 'relative') {
      if (this.originalPosition) this.host.style.setProperty('position', this.originalPosition, this.originalPositionPriority);
      else this.host.style.removeProperty('position');
    }
    this.host = null;
  }
}

