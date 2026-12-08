import { useEffect, useRef, useState, useSyncExternalStore } from 'react';

/** The same draw state the host passes in the composer (see SKILL.md). */
type Tone = { ink: string; text: string; surface: string; accent: string; onAccent: string };
type Design = { draw(ctx: CanvasRenderingContext2D, state: Record<string, unknown>): void };
type BubbleTone = { surface: string; text: string };
type BubbleState = { width: number; height: number; radius: number; dark: boolean; px: number; pixel: number; tone: BubbleTone; path?: string };
type BubbleDesign = { draw(ctx: CanvasRenderingContext2D, state: BubbleState): void };
export type PackModule = { bodies?: Record<string, Design & { bubble?: BubbleDesign }>; eyes?: Record<string, Design> };
type BodyEntry = { id: string; label?: string; tone?: { light?: Tone; dark?: Tone }; bubble?: { tone: { light: BubbleTone; dark: BubbleTone }; draw?: boolean } };
type EyesEntry = { id: string; label?: string };
export type Manifest = { id?: string; name?: string; version?: string; bodies?: BodyEntry[]; eyes?: EyesEntry[] };

const H = 56, FACE = 64, PAD = { top: 14, side: 10, bottom: 6 };
const FALLBACK_TONE: Tone = { ink: '#f5f3ec', text: '#e9e7e0', surface: '#1b1b1f', accent: '#f5f3ec', onAccent: '#1b1b1f' };
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

/** Plain stand-ins so a pack with only eyes, or only bodies, can still be seen. */
const standInBody: Design = { draw(c, s) { c.beginPath(); c.roundRect(0, 0, s.width as number, s.height as number, 24); c.fillStyle = '#1b1b1f'; c.fill(); } };
const standInEyes: Design = { draw(c, s) {
  const tone = s.tone as Tone, gx = s.gx as number, gy = s.gy as number, h = Math.max(1.8, 18 * (1 - (s.blink as number)));
  c.fillStyle = tone.ink;
  for (const side of [-1, 1]) { c.beginPath(); c.roundRect(32 + side * 8 + gx * 7 - 3.5, 28 + gy * 5 - h / 2, 7, h, Math.min(3.5, h / 2)); c.fill(); }
} };

const modules = new Map<string, Promise<PackModule>>();
/** Imports a pack's source once per version. */
export function loadPack(source: string): Promise<PackModule> {
  let loading = modules.get(source);
  if (!loading) {
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    loading = (import(/* @vite-ignore */ url) as Promise<PackModule>).finally(() => URL.revokeObjectURL(url));
    modules.set(source, loading);
  }
  return loading;
}

export function usePack(source: string): { module?: PackModule; error?: string } {
  const [state, setState] = useState<{ module?: PackModule; error?: string }>({});
  useEffect(() => {
    let live = true;
    setState({});
    loadPack(source).then(module => { if (live) setState({ module }); }, error => { if (live) setState({ error: error instanceof Error ? error.message : String(error) }); });
    return () => { live = false; };
  }, [source]);
  return state;
}

const isDark = () => typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark';
const subscribeTheme = (notify: () => void) => {
  window.addEventListener('worka-theme', notify);
  return () => window.removeEventListener('worka-theme', notify);
};

/** The host keeps the reading surface; a declared painter only adds a static decoration. */
export function PackBubble({ module, manifest, bodyId, text, failedText, width = 260 }: {
  module: PackModule; manifest: Manifest; bodyId?: string; text: string; failedText: string; width?: number;
}) {
  const dark = useSyncExternalStore(subscribeTheme, isDark, () => false);
  const element = useRef<HTMLDivElement>(null), canvas = useRef<HTMLCanvasElement>(null);
  const [failed, setFailed] = useState(false);
  const entry = manifest.bodies?.find(item => item.id === bodyId);
  const scheme = dark ? 'dark' : 'light', tone = entry?.bubble?.tone?.[scheme];
  const surface = entry?.tone?.[scheme]?.surface ?? FALLBACK_TONE.surface;
  const decorated = entry?.bubble?.draw === true;
  useEffect(() => {
    setFailed(false);
    if (!decorated) return;
    const box = element.current, layer = canvas.current;
    const drawing = bodyId ? module.bodies?.[bodyId]?.bubble : undefined;
    const ctx = layer?.getContext('2d');
    if (!box || !layer || !ctx || !drawing?.draw || !tone) { setFailed(true); return; }
    let stopped = false;
    const paint = () => {
      if (stopped) return;
      const { width, height } = box.getBoundingClientRect();
      if (!width || !height) return;
      const dpr = Math.min(2.5, Math.max(1, window.devicePixelRatio || 1));
      // The same overflow as the installed painter; the DOM text is never clipped with this layer.
      layer.width = Math.ceil((width + 24) * dpr); layer.height = Math.ceil((height + 36) * dpr);
      layer.style.width = `${width + 24}px`; layer.style.height = `${height + 36}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 12 * dpr, 20 * dpr);
      const radius = parseFloat(getComputedStyle(box).borderTopRightRadius) || 24;
      ctx.save();
      try { drawing.draw(ctx, { width, height, radius, dark, px: 1, pixel: dpr, tone: { ...tone } }); }
      catch {
        stopped = true;
        ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, layer.width, layer.height);
        setFailed(true);
      } finally { ctx.restore(); }
    };
    paint();
    const observer = new ResizeObserver(paint);
    observer.observe(box);
    window.addEventListener('resize', paint);
    return () => { stopped = true; observer.disconnect(); window.removeEventListener('resize', paint); layer.width = layer.height = 0; };
  }, [module, bodyId, decorated, dark, tone]);
  return <div className="flex max-w-full flex-col items-center gap-2" style={{ width }}>
    <div ref={element} data-pack-bubble="" style={{ position: 'relative', isolation: 'isolate', width: '100%', padding: '12px 16px',
      borderRadius: 'var(--ui-radius-bubble,24px)', background: tone?.surface ?? `color-mix(in srgb,${surface} 6%,var(--background))`,
      color: tone?.text ?? 'var(--foreground)', boxShadow: 'var(--shadow-card)', fontSize: 'var(--ui-text-body)', lineHeight: 1.6 }}>
      {decorated && <canvas ref={canvas} aria-hidden="true" style={{ position: 'absolute', left: -12, top: -20, zIndex: 0, pointerEvents: 'none' }} />}
      <span style={{ position: 'relative', zIndex: 1, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{text}</span>
    </div>
    {failed && <span role="alert" className="text-xs text-destructive">{failedText}</span>}
  </div>;
}

/** One living face: a pack body wearing pack eyes, at `width` design units wide. */
export function PackFace({ module, manifest, bodyId, eyesId, width = FACE, scale = 1.6, label, failedText }: {
  module: PackModule; manifest: Manifest; bodyId?: string; eyesId?: string; width?: number; scale?: number; label: string; failedText: string;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const element = canvas.current, ctx = element?.getContext('2d');
    if (!element || !ctx) return;
    const body = (bodyId && module.bodies?.[bodyId]) || standInBody, eyes = (eyesId && module.eyes?.[eyesId]) || standInEyes;
    const entry = manifest.bodies?.find(item => item.id === bodyId);
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    let pointer = { x: 0, y: 0, at: -Infinity }, gx = 0, gy = 0, near = 0, frame = 0, blinkAt = -Infinity, nextBlink = performance.now() + 1500 + Math.random() * 3000;
    const move = (event: PointerEvent) => { pointer = { x: event.clientX, y: event.clientY, at: performance.now() }; };
    addEventListener('pointermove', move, { passive: true });
    const paint = (time: number) => {
      const dpr = devicePixelRatio || 1, cw = (width + 2 * PAD.side) * scale, ch = (H + PAD.top + PAD.bottom) * scale;
      if (element.width !== Math.round(cw * dpr)) { element.width = Math.round(cw * dpr); element.height = Math.round(ch * dpr); element.style.width = `${cw}px`; element.style.height = `${ch}px`; }
      const box = element.getBoundingClientRect(), fx = box.left + (PAD.side + 32) * scale, fy = box.top + (PAD.top + 28) * scale;
      const active = !reduced && time - pointer.at < 4000, dx = pointer.x - fx, dy = pointer.y - fy;
      const tx = active ? Math.tanh(dx / 220) : 0, ty = active ? Math.tanh(dy / 160) : 0, tn = active ? clamp(1 - Math.hypot(dx, dy) / 200, 0, 1) : 0;
      gx += (tx - gx) * .18; gy += (ty - gy) * .18; near += (tn - near) * .15;
      if (!reduced && time > nextBlink) { blinkAt = time; nextBlink = time + 2200 + Math.random() * 3400; }
      const e = time - blinkAt, blink = e < 0 || e > 250 ? 0 : e < 70 ? (e / 70) ** 2 : e < 105 ? 1 : 1 - ((e - 105) / 145) * (2 - (e - 105) / 145);
      const dark = isDark(), tone = (dark ? entry?.tone?.dark : entry?.tone?.light) ?? FALLBACK_TONE;
      const state = { width, height: H, gx, gy, vx: 0, vy: 0, near, blink, surprise: 0, time: reduced ? 0 : time, dark, px: 1 / scale, pixel: dpr * scale, tone };
      try {
        ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, element.width, element.height);
        ctx.setTransform(dpr * scale, 0, 0, dpr * scale, PAD.side * dpr * scale, PAD.top * dpr * scale);
        ctx.save(); body.draw(ctx, { ...state }); ctx.restore();
        ctx.save(); eyes.draw(ctx, { ...state, width: FACE }); ctx.restore();
      } catch { setFailed(true); return; }
      frame = requestAnimationFrame(paint);
    };
    frame = requestAnimationFrame(paint);
    return () => { cancelAnimationFrame(frame); removeEventListener('pointermove', move); };
  }, [module, manifest, bodyId, eyesId, width, scale]);
  return failed ? <span className="text-xs text-destructive">{failedText}</span> : <canvas ref={canvas} role="img" aria-label={label} className="block max-w-full" />;
}
