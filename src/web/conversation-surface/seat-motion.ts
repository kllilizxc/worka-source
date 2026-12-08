import { MASCOT_FACE_HEIGHT } from '../../native-conversation-contract';
import type { MascotAppearance } from '../../shared/mascot/appearance';
import { MASCOT_FACE, MascotView, type MascotChrome, type MascotDesignResolver } from '../../shared/mascot/renderer';
import { cubicBezierAt, springTrajectory, trajectoryAt, type MotionSample, type MotionTrajectory } from '../surface-motion';

export type Rect = { x: number; y: number; width: number; height: number };
export type ColumnSeat = Rect & { background: string };
export type SeatMascotSpec = {
  appearance: MascotAppearance;
  chrome: MascotChrome;
  resolver?: MascotDesignResolver;
  /** Which end of this seat switch is the Mascot: 'from' when opening from Home, 'to' when closing back to Home. */
  end: 'from' | 'to';
  hint?: string;
};
const axes = ['x', 'y', 'width', 'height'] as const;
type Pose = Record<(typeof axes)[number], MotionSample>;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const HANDOFF = 140;
/** Closing folds the column straight into the composer: it moves at once and stops hard. */
const FOLD = [0.4, 0, 0.1, 1] as const;

function curveTrajectory(from: number, to: number, duration: number, curve: readonly [number, number, number, number]): MotionTrajectory {
  const count = Math.max(2, Math.ceil(duration / (1000 / 120)));
  const at = (i: number) => from + (to - from) * cubicBezierAt(i / count, curve);
  return { duration, samples: Array.from({ length: count + 1 }, (_, i) => ({ x: at(i), v: (at(Math.min(count, i + 1)) - at(Math.max(0, i - 1))) / (2 * duration / count / 1000) })) };
}

/** The composer card the host draws, in viewport coordinates: its two halves meet at the centre. */
export function composerSeat(panel: HTMLElement | null): Rect | undefined {
  const start = panel?.querySelector<HTMLElement>('.native-conversation-composer-face[data-side="start"]')?.getBoundingClientRect();
  const end = panel?.querySelector<HTMLElement>('.native-conversation-composer-face[data-side="end"]')?.getBoundingClientRect();
  if (!start || !end || !start.height || end.right <= start.left) return;
  return { x: start.left, y: start.top, width: end.right - start.left, height: start.height };
}

/** The split column's own box, while the panel sits in it. */
export function columnSeat(panel: HTMLElement | null): ColumnSeat | undefined {
  if (!panel?.hasAttribute('data-split')) return;
  const body = panel.querySelector<HTMLElement>('.native-conversation-column-body');
  const inner = body?.querySelector<HTMLElement>('.native-conversation-column-inner');
  const rect = body?.getBoundingClientRect();
  const background = (inner ? getComputedStyle(inner).backgroundColor : '') || (body ? getComputedStyle(body).backgroundColor : '');
  return body && rect?.width ? { x: rect.left, y: rect.top, width: rect.width, height: rect.height, background } : undefined;
}

/**
 * A seat switch between the canvas and the note's column. The one native frame is laid out once in its destination and
 * stays hidden; two host stand-ins carry the motion: a composer card that springs between the seats, and the column's
 * sheet that grows up out of it or folds back into it. When the card lands, the real panel fades in under it.
 */
export class ComposerSeatMotion {
  private card?: HTMLElement;
  private sheet?: HTMLElement;
  private panel?: HTMLElement;
  private frameRoot?: HTMLElement;
  private columnNodes: HTMLElement[] = [];
  private mascotViews: MascotView[] = [];
  private mascotFrame = 0;
  private cleanupReady?: () => void;
  private tracks?: Record<(typeof axes)[number], MotionTrajectory>;
  private mascotTrack?: MotionTrajectory;
  private fold?: MotionTrajectory;
  private foldOpacity?: MotionTrajectory;
  private foldDelay = 0;
  private lead?: Animation;
  private animations: Animation[] = [];
  private liveAnimations: Animation[] = [];
  private sequence = 0;

  get active() { return Boolean(this.lead); }

  private pose(): { card: Pose; fold?: MotionSample; opacity?: number; mascot?: MotionSample } | undefined {
    const elapsed = this.lead?.currentTime;
    if (!this.tracks || typeof elapsed !== 'number') return;
    return {
      card: Object.fromEntries(axes.map(axis => [axis, trajectoryAt(this.tracks![axis], elapsed)])) as Pose,
      fold: this.fold && trajectoryAt(this.fold, Math.max(0, elapsed - this.foldDelay)),
      opacity: this.foldOpacity && trajectoryAt(this.foldOpacity, Math.max(0, elapsed - this.foldDelay)).x,
      mascot: this.mascotTrack && trajectoryAt(this.mascotTrack, elapsed),
    };
  }

  /** `column` is the split column: the destination when opening, the source when closing. A move during a move
   * starts from the stand-ins' visible pose and velocity. */
  move(from: Rect, to: Rect, column: ColumnSeat | undefined, panel: HTMLElement, opening: boolean, reduced: boolean, onLand?: () => void,
    tag?: { icon: Element | null; iconStyle?: string; title?: string }, hint?: string, accentOverride?: string, mascot?: SeatMascotSpec) {
    const inherited = this.pose();
    this.clear();
    if (reduced || typeof document.body.animate !== 'function' || !from.width || !to.width) { onLand?.(); return; }
    const sequence = ++this.sequence;
    // Read the accent before mutating flight attributes so style invalidation is not flushed synchronously.
    const accent = (accentOverride ?? panel.style.getPropertyValue('--note-accent')).trim();
    // Match Worka's ~360–420ms spatial scale with near-critical vertical damping so the stand-in lands cleanly on its
    // exact destination seat before handing back to the live composer (never oscillating over an already-visible card).
    const duration = opening ? 420 : 360;
    const tracks = this.tracks = Object.fromEntries(axes.map(axis => [axis,
      springTrajectory(inherited?.card[axis] ?? { x: from[axis], v: 0 }, to[axis], duration,
        axis === 'y' || axis === 'height' ? { response: 0.32, damping: 0.9 } : { response: 0.3, damping: 1 })])) as Record<(typeof axes)[number], MotionTrajectory>;
    this.panel = panel;
    panel.dataset.seatFlight = opening ? 'open' : 'close';
    let frameRoot: HTMLElement | undefined;
    try { frameRoot = panel.querySelector('iframe')?.contentDocument?.documentElement ?? undefined; } catch { /* A navigating page has no composer to cover. */ }
    frameRoot?.setAttribute('data-worka-seat-flight', '');
    this.frameRoot = frameRoot;

    if (column) {
      // The column's top edge below its top: 0 is the full column, `folded` is down at the composer row.
      const folded = Math.max(0, column.height - (opening ? to : from).height - 20);
      const fold = this.fold = opening
        ? springTrajectory(inherited?.fold ?? { x: folded, v: 0 }, 0, 340, { response: 0.3, damping: 0.94 })
        : curveTrajectory(inherited?.fold?.x ?? 0, folded, 190, FOLD);
      // Opening grows the real column, already laid out in place, with its messages via a counter-translated
      // rounded aperture. Closing folds and dissolves the outgoing sheet within 180ms so it never lingers as an L-slab.
      const delay = this.foldDelay = opening && !inherited ? 40 : 0;
      const body = opening ? panel.querySelector<HTMLElement>('.native-conversation-column-body') : null;
      const aperture = body?.querySelector<HTMLElement>('.native-conversation-column-aperture') ?? null;
      const inner = aperture?.querySelector<HTMLElement>('.native-conversation-column-inner') ?? null;
      const startOpacity = inherited?.opacity ?? Number(!opening);
      const fadeInEnd = body && aperture && inner ? .16 : .28;
      const fade = this.foldOpacity = { duration: fold.duration, samples: fold.samples.map((_, i, all) => {
        const progress = i / (all.length - 1);
        const x = opening ? startOpacity + (1 - startOpacity) * Math.min(1, progress / fadeInEnd)
          : startOpacity * Math.pow(1 - progress, 1.35);
        return { x, v: 0 };
      }) };
      if (body && aperture && inner) {
        body.style.willChange = 'opacity';
        aperture.style.willChange = 'transform';
        inner.style.willChange = 'transform';
        this.columnNodes = [body, aperture, inner];
        this.animations.push(
          body.animate(fade.samples.map(sample => ({ opacity: sample.x })), { duration: fold.duration, delay, fill: 'both' }),
          aperture.animate(fold.samples.map((sample, i, all) => ({
            offset: i / (all.length - 1), transform: `translate3d(0, ${Math.max(0, sample.x)}px, 0)`,
          })), { duration: fold.duration, delay, fill: 'both' }),
          inner.animate(fold.samples.map((sample, i, all) => ({
            offset: i / (all.length - 1), transform: `translate3d(0, ${-Math.max(0, sample.x)}px, 0)`,
          })), { duration: fold.duration, delay, fill: 'both' }),
        );
      } else {
        const sheet = this.sheet = document.createElement('div');
        sheet.className = 'native-seat-sheet';
        sheet.setAttribute('aria-hidden', 'true');
        Object.assign(sheet.style, { left: `${column.x}px`, top: `${column.y}px`, width: `${column.width}px`, height: `${column.height}px` });
        const plane = document.createElement('div');
        plane.className = 'native-seat-sheet-plane';
        if (column.background) plane.style.background = column.background;
        sheet.append(plane);
        document.body.append(sheet);
        this.animations.push(plane.animate(fold.samples.map((sample, i) => ({
          transform: `translate3d(0, ${Math.max(0, sample.x)}px, 0)`, opacity: fade.samples[i]!.x,
        })), { duration: fold.duration, delay, fill: 'both' }));
      }
    }

    const rawSpanWidth = Math.ceil(Math.max(1, from.width, to.width, ...tracks.width.samples.map(sample => sample.x)));
    // Keep an even span width and snap the card's X translation to physical pixels so the 50% clip join never splits a device pixel.
    const spanWidth = rawSpanWidth + (rawSpanWidth % 2);
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const snapPx = (value: number) => Math.round(value * dpr) / dpr;
    const baseHeight = Math.max(1, to.height);
    const scaleHeight = Math.abs(from.height - to.height) > 0.5 || tracks.height.samples.some(sample => Math.abs(sample.x - baseHeight) > 0.5);
    const mascotTrack = this.mascotTrack = mascot
      ? springTrajectory(inherited?.mascot ?? { x: mascot.end === 'from' ? 1 : 0, v: 0 }, mascot.end === 'to' ? 1 : 0, duration, { response: 0.22, damping: 1 })
      : undefined;
    const glassMascot = mascot?.chrome.palette.material === 'glass';
    const card = this.card = document.createElement('div');
    card.className = 'native-seat-card';
    card.dataset.direction = opening ? 'open' : 'close';
    if (mascot) {
      card.dataset.mascot = mascot.end;
      card.dataset.mascotMaterial = mascot.chrome.palette.material;
    }
    card.setAttribute('aria-hidden', 'true');
    Object.assign(card.style, { width: `${spanWidth}px`, height: `${baseHeight}px` });
    if (accent) {
      card.style.setProperty('--note-accent', accent);
      card.dataset.tinted = '';
    }
    if (column?.background) card.style.setProperty('--seat-column-bg', column.background);
    const half = (parent: HTMLElement, side: 'start' | 'end', childClass: string) => {
      const clip = document.createElement('span');
      clip.className = 'native-seat-card-half';
      clip.dataset.side = side;
      const inner = document.createElement('span');
      inner.className = childClass;
      inner.dataset.side = side;
      clip.append(inner);
      parent.append(clip);
      return inner;
    };
    const composerLayer = document.createElement('span');
    composerLayer.className = 'native-seat-card-composer';
    card.append(composerLayer);
    // Both directions intersect two nested `transform`-only rounded pills on the GPU compositor (zero PaintWorklet clip-path,
    // zero per-frame backdrop-filter resampling while flying across the desk).
    const startShadow = half(composerLayer, 'start', 'native-seat-card-shadow');
    const endShadow = half(composerLayer, 'end', 'native-seat-card-shadow');
    const surface = document.createElement('span');
    surface.className = 'native-seat-card-surface';
    const composerChrome = document.createElement('span');
    composerChrome.className = 'native-seat-card-chrome';
    const tint = document.createElement('span');
    tint.className = 'native-seat-card-tint';
    composerChrome.append(tint);
    surface.append(composerChrome);
    const pillOuter = document.createElement('span');
    pillOuter.className = 'native-seat-card-pill';
    pillOuter.append(surface);
    const startFace = document.createElement('span');
    startFace.className = 'native-seat-card-edge native-seat-card-face';
    startFace.dataset.side = 'start';
    const endFace = document.createElement('span');
    endFace.className = 'native-seat-card-edge native-seat-card-face';
    endFace.dataset.side = 'end';
    composerLayer.append(pillOuter, startFace, endFace);
    const startParts: HTMLElement[] = [startShadow, pillOuter, startFace];
    // Render a tag only when the destination composer actually has one (never an empty circle on bare Super Agent).
    const hasTag = Boolean(tag && (tag.icon || tag.title));
    const cardSeatWidth = mascot?.end === 'to' ? from.width : to.width;
    let leadingEl: HTMLElement | undefined;
    if (hasTag || hint) {
      const leading = leadingEl = document.createElement('span');
      leading.className = 'native-seat-card-leading';
      leading.style.maxWidth = `${Math.max(0, cardSeatWidth - 122)}px`;
      if (hasTag && tag) {
        const label = document.createElement('span');
        label.className = 'native-conversation-loading-label native-seat-card-label';
        label.style.maxWidth = `${Math.min(168, Math.max(0, (cardSeatWidth - 12) * 0.43 - 6))}px`;
        const icon = document.createElement('span');
        if (tag.iconStyle) icon.style.cssText = tag.iconStyle;
        if (tag.icon) {
          let node: Node;
          if (typeof HTMLCanvasElement !== 'undefined' && tag.icon instanceof HTMLCanvasElement && tag.icon.width > 0) {
            const copy = document.createElement('canvas');
            copy.width = tag.icon.width;
            copy.height = tag.icon.height;
            copy.style.cssText = tag.icon.style.cssText;
            copy.setAttribute('data-conversation-face', '');
            copy.getContext('2d')?.drawImage(tag.icon, 0, 0);
            node = copy;
          } else {
            const clone = tag.icon.cloneNode(true) as Element;
            const svg = clone.tagName.toLowerCase() === 'svg' ? clone : clone.querySelector('svg');
            if (svg) { svg.setAttribute('width', '14'); svg.setAttribute('height', '14'); }
            node = clone;
          }
          icon.append(node);
        }
        label.append(icon);
        if (tag.title) label.append(Object.assign(document.createElement('strong'), { textContent: tag.title }));
        leading.append(label);
      }
      if (hint) {
        const hintEl = document.createElement('span');
        hintEl.className = 'native-conversation-loading-hint native-seat-card-hint';
        hintEl.textContent = hint;
        leading.append(hintEl);
      }
      composerChrome.append(leading);
    }
    const more = document.createElement('span');
    more.className = 'native-seat-card-more';
    more.innerHTML = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3 9C3.55228 9 4 8.55228 4 8C4 7.44772 3.55228 7 3 7C2.44772 7 2 7.44772 2 8C2 8.55228 2.44772 9 3 9Z" fill="currentColor"/><path d="M8 9C8.55228 9 9 8.55228 9 8C9 7.44772 8.55228 7 8 7C7.44772 7 7 7.44772 7 8C7 8.55228 7.44772 9 8 9Z" fill="currentColor"/><path d="M13 9C13.5523 9 14 8.55228 14 8C14 7.44772 13.5523 7 13 7C12.4477 7 12 7.44772 12 8C12 8.55228 12.4477 9 13 9Z" fill="currentColor"/></svg>';
    const send = document.createElement('span');
    send.className = 'native-seat-card-send';
    send.innerHTML = '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5m-6.5 6.5L12 5l6.5 6.5"/></svg>';
    // Keep controls inside the nested pill aperture so narrow seats (such as the 64px mascot) never uncover buttons past the left edge.
    composerChrome.append(more, send);
    const endParts: HTMLElement[] = [endShadow, endFace];

    let mascotLayer: HTMLElement | undefined;
    let mascotHost: HTMLElement | undefined;
    let mascotStretchSurface: HTMLElement | undefined;
    let mascotHintSurface: HTMLElement | undefined;
    let mascotHintEl: HTMLElement | undefined;
    let renderMascotAt: ((width: number) => void) | undefined;
    const mascotSeat = mascot ? (mascot.end === 'from' ? from : to) : undefined;
    const mascotSeatWidth = mascotSeat ? Math.max(MASCOT_FACE.width, Math.round(mascotSeat.width)) : MASCOT_FACE.width;
    const mascotSeatHeight = mascotSeat ? Math.max(MASCOT_FACE_HEIGHT, Math.round(mascotSeat.height)) : MASCOT_FACE_HEIGHT;
    if (mascot) {
      mascotLayer = document.createElement('span');
      mascotLayer.className = 'native-seat-card-mascot';
      const { palette, colorScheme } = mascot.chrome;
      const hasCanvas = Boolean(document.createElement('canvas').getContext?.('2d'));
      const isRemoteBody = mascot.resolver?.body(mascot.appearance.bodyId)?.paint.kind === 'remote';
      const wideMascot = hasCanvas && !isRemoteBody && mascotSeatWidth > MASCOT_FACE.width;
      if (!glassMascot && !wideMascot) {
        const stretchOuter = document.createElement('span');
        stretchOuter.className = 'native-seat-card-mascot-pill';
        const stretchInner = mascotStretchSurface = document.createElement('span');
        stretchInner.className = 'native-seat-card-mascot-pill';
        stretchInner.style.background = palette.surface;
        stretchOuter.append(stretchInner);
        mascotLayer.append(stretchOuter);
        startParts.push(stretchOuter);
      }
      const host = mascotHost = document.createElement('span');
      host.className = 'native-seat-card-mascot-host';
      Object.assign(host.style, { width: `${wideMascot ? spanWidth : mascotSeatWidth}px`, height: `${mascotSeatHeight}px` });
      mascotLayer.append(host);
      if (hasCanvas) {
        const view = new MascotView(host, {
          ...mascot.appearance,
          appearance: colorScheme,
          faceHeight: MASCOT_FACE_HEIGHT,
          resolver: mascot.resolver,
          manualSize: true,
        });
        if (wideMascot) {
          const mascotReserve = { width: spanWidth, height: mascotSeatHeight };
          renderMascotAt = (width: number) => {
            view.renderFrame({
              width: Math.max(MASCOT_FACE.width, width),
              height: mascotSeatHeight,
              reserve: mascotReserve,
              faceAtTop: true,
              gaze: { x: 0, y: 0 },
              blink: 0,
              time: 0,
            });
          };
          renderMascotAt(tracks.width.samples[0]!.x);
        } else {
          view.renderFrame({
            width: mascotSeatWidth,
            height: mascotSeatHeight,
            faceAtTop: true,
            gaze: { x: 0, y: 0 },
            blink: 0,
            time: 0,
          });
        }
        this.mascotViews.push(view);
      } else if (!glassMascot) {
        host.style.background = palette.surface;
      }
      if (mascot.hint) {
        const hintOuter = document.createElement('span');
        hintOuter.className = 'native-seat-card-mascot-pill';
        const hintInner = mascotHintSurface = document.createElement('span');
        hintInner.className = 'native-seat-card-mascot-pill';
        const hintNode = mascotHintEl = document.createElement('span');
        hintNode.className = 'native-seat-card-mascot-hint';
        hintNode.style.color = palette.muted;
        // Keep the source recommendation's wrapping while the snapshot flies;
        // the moving pill crops it without squeezing the text into new lines.
        hintNode.style.width = `${Math.max(0, mascotSeatWidth - 82)}px`;
        hintNode.style.height = `${mascotSeatHeight}px`;
        hintNode.textContent = mascot.hint;
        hintInner.append(hintNode);
        hintOuter.append(hintInner);
        mascotLayer.append(hintOuter);
        startParts.push(hintOuter);
      }
      card.append(mascotLayer);
    }
    const timerNode = document.createElement('span');
    card.append(timerNode);
    document.body.append(card);

    const cardFrames: Keyframe[] = [];
    const startFrames: Keyframe[] = [];
    const leadingFrames: Keyframe[] = [];
    const controlScaleFrames: Keyframe[] = [];
    const endFrames: Keyframe[] = [];
    const surfaceFrames: Keyframe[] = [];
    const composerFadeFrames: Keyframe[] = [];
    const mascotMixFrames: Keyframe[] = [];
    const mascotHostFrames: Keyframe[] = [];
    const mascotStretchFrames: Keyframe[] = [];
    const mascotHintFrames: Keyframe[] = [];
    const total = tracks.x.samples.length;
    for (let i = 0; i < total; i++) {
      const offset = i / (total - 1);
      const x = tracks.x.samples[i]!.x;
      const y = tracks.y.samples[i]!.x;
      const w = Math.max(1, tracks.width.samples[i]!.x);
      const h = Math.max(1, tracks.height.samples[i]!.x);
      const inset = snapPx((spanWidth - w) / 2);
      const tx = snapPx(x + w / 2 - spanWidth / 2);
      const invScaleY = scaleHeight ? baseHeight / h : 1;
      cardFrames.push({ offset, transform: scaleHeight ? `translate3d(${tx}px, ${y}px, 0) scaleY(${h / baseHeight})` : `translate3d(${tx}px, ${y}px, 0)` });
      startFrames.push({ offset, transform: `translate3d(${inset}px, 0, 0)` });
      leadingFrames.push({
        offset,
        transform: scaleHeight ? `translate3d(${2 * inset}px, 0, 0) scaleY(${invScaleY})` : `translate3d(${2 * inset}px, 0, 0)`,
        opacity: inherited || mascot ? 1 : Math.min(1, 0.35 + offset / 0.18),
      });
      if (scaleHeight) controlScaleFrames.push({ offset, transform: `scaleY(${invScaleY})` });
      endFrames.push({ offset, transform: `translate3d(${-inset}px, 0, 0)` });
      surfaceFrames.push({ offset, transform: `translate3d(${-2 * inset}px, 0, 0)` });
      if (mascotTrack) {
        const mix = clamp(mascotTrack.samples[Math.min(i, mascotTrack.samples.length - 1)]!.x, 0, 1);
        composerFadeFrames.push({ offset, opacity: glassMascot ? clamp(1 - mix, 0, 1) : clamp((1 - mix) * 1.35, 0, 1) });
        mascotMixFrames.push({ offset, opacity: glassMascot ? clamp(mix, 0, 1) : clamp(mix * 1.35, 0, 1) });
        mascotHostFrames.push({ offset, transform: scaleHeight ? `translate3d(${inset}px, 0, 0) scaleY(${invScaleY})` : `translate3d(${inset}px, 0, 0)` });
        if (mascotStretchSurface) mascotStretchFrames.push({ offset, transform: `translate3d(${-2 * inset}px, 0, 0)`, opacity: clamp((w - mascotSeatWidth) / 28, 0, 1) });
        if (mascotHintEl) mascotHintFrames.push({ offset, transform: scaleHeight ? `translate3d(${2 * inset}px, 0, 0) scaleY(${invScaleY})` : `translate3d(${2 * inset}px, 0, 0)` });
      }
    }
    // Commit the terminal keyframe pose onto inline DOM styles up front so a finished compositor track can never fall back
    // to `inset = 0` (`spanWidth`) for even a single frame during handoff.
    card.style.transform = String(cardFrames.at(-1)!.transform);
    const lastStartTransform = String(startFrames.at(-1)!.transform);
    const lastEndTransform = String(endFrames.at(-1)!.transform);
    const lastSurfaceTransform = String(surfaceFrames.at(-1)!.transform);
    for (const part of startParts) part.style.transform = lastStartTransform;
    if (leadingEl) leadingEl.style.transform = String(leadingFrames.at(-1)!.transform);
    if (scaleHeight) {
      const lastScale = String(controlScaleFrames.at(-1)!.transform);
      more.style.transform = lastScale;
      send.style.transform = lastScale;
    }
    for (const part of endParts) part.style.transform = lastEndTransform;
    surface.style.transform = lastSurfaceTransform;
    const composerFadeTarget = glassMascot ? composerChrome : composerLayer;
    if (mascotLayer && mascotHost) {
      composerFadeTarget.style.opacity = String(composerFadeFrames.at(-1)!.opacity);
      mascotLayer.style.opacity = String(mascotMixFrames.at(-1)!.opacity);
      mascotHost.style.transform = String(mascotHostFrames.at(-1)!.transform);
      if (mascotStretchSurface) {
        mascotStretchSurface.style.transform = String(mascotStretchFrames.at(-1)!.transform);
        mascotStretchSurface.style.opacity = String(mascotStretchFrames.at(-1)!.opacity);
      }
      if (mascotHintSurface) mascotHintSurface.style.transform = lastSurfaceTransform;
      if (mascotHintEl) mascotHintEl.style.transform = String(mascotHintFrames.at(-1)!.transform);
    }

    const lead = this.lead = card.animate(cardFrames, { duration, fill: 'both' });
    // Run the handoff clock on a detached child span rather than `card` opacity so `card` never forms a Backdrop Root during flight.
    const handoff = timerNode.animate([{ opacity: 1 }, { opacity: 1 }], { duration: Math.round(duration * 0.82) });
    this.animations.push(lead, handoff, surface.animate(surfaceFrames, { duration, fill: 'both' }));
    if (leadingEl) this.animations.push(leadingEl.animate(leadingFrames, { duration, fill: 'both' }));
    if (scaleHeight) this.animations.push(more.animate(controlScaleFrames, { duration, fill: 'both' }), send.animate(controlScaleFrames, { duration, fill: 'both' }));
    for (const part of startParts) this.animations.push(part.animate(startFrames, { duration, fill: 'both' }));
    for (const part of endParts) this.animations.push(part.animate(endFrames, { duration, fill: 'both' }));
    if (mascotLayer && mascotHost) {
      this.animations.push(
        composerFadeTarget.animate(composerFadeFrames, { duration, fill: 'both' }),
        mascotLayer.animate(mascotMixFrames, { duration, fill: 'both' }),
        mascotHost.animate(mascotHostFrames, { duration, fill: 'both' }),
      );
      if (mascotStretchSurface) this.animations.push(mascotStretchSurface.animate(mascotStretchFrames, { duration, fill: 'both' }));
      if (mascotHintSurface) this.animations.push(mascotHintSurface.animate(surfaceFrames, { duration, fill: 'both' }));
      if (mascotHintEl) this.animations.push(mascotHintEl.animate(mascotHintFrames, { duration, fill: 'both' }));
      if (renderMascotAt && typeof requestAnimationFrame === 'function') {
        const tickMascot = () => {
          if (this.sequence !== sequence || !this.lead) { this.mascotFrame = 0; return; }
          const elapsed = this.lead.currentTime;
          if (typeof elapsed === 'number') {
            renderMascotAt(trajectoryAt(tracks.width, elapsed).x);
            if (elapsed >= duration) { this.mascotFrame = 0; return; }
          }
          this.mascotFrame = requestAnimationFrame(tickMascot);
        };
        this.mascotFrame = requestAnimationFrame(tickMascot);
      }
    }
    void handoff.finished.then(() => {
      if (this.sequence !== sequence) return;
      if (this.mascotFrame) { cancelAnimationFrame(this.mascotFrame); this.mascotFrame = 0; }
      renderMascotAt?.(to.width);
      const revealLive = () => {
        if (this.sequence !== sequence) return;
        this.cleanupReady = undefined;
        // Only the plate dissolves over the live composer. The controls and
        // mascot face change owner together so misaligned text never doubles.
        for (const ink of [leadingEl, more, send, mascotHintEl, mascotHost]) {
          if (ink) ink.style.visibility = 'hidden';
        }
        panel.removeAttribute('data-seat-flight');
        this.frameRoot?.removeAttribute('data-worka-seat-flight');
        onLand?.();
        if (!opening) {
          // Only non-composer chrome fades up; the composer material, reading plane and frame stay beneath the dissolving stand-in.
          const inner = panel.querySelector<HTMLElement>('.native-conversation-column-inner') ?? panel.querySelector<HTMLElement>('.native-conversation-column-body');
          const parts = inner && !panel.hasAttribute('data-split')
            ? ([...inner.children] as HTMLElement[]).filter(part => !part.classList.contains('native-conversation-composer-material')
              && !part.classList.contains('native-conversation-frame-wrap')
              && !part.classList.contains('native-conversation-dome')
              && !part.classList.contains('native-conversation-peek-glass')
              && !part.classList.contains('native-conversation-halo'))
            : [];
          for (const part of parts) this.liveAnimations.push(part.animate([{ opacity: 0, offset: 0 }], { duration: HANDOFF, easing: 'ease-out' }));
        }
        const release = card.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 90, easing: 'ease-out', fill: 'forwards' });
        this.animations.push(release);
        void release.finished.then(() => { if (this.sequence === sequence) this.clear(true); }, () => {});
      };
      // If the destination session handshake is milliseconds away from clearing [data-loading], hold the landed stand-in
      // motionless on its seat briefly so the user never sees a transient loading spinner swap before the live composer.
      // A compact resting mascot hides loading chrome and already renders its live surface at 64x56, so reveal at once.
      const compactMascotTarget = mascot?.end === 'to' && mascotSeatWidth <= MASCOT_FACE.width;
      const frameWrap = compactMascotTarget ? null : panel.querySelector<HTMLElement>('.native-conversation-frame-wrap');
      if (frameWrap?.hasAttribute('data-loading') && typeof MutationObserver !== 'undefined') {
        let settled = false;
        const finishReady = () => {
          if (settled) return;
          settled = true;
          observer.disconnect();
          clearTimeout(timer);
          revealLive();
        };
        const observer = new MutationObserver(() => {
          if (!frameWrap.hasAttribute('data-loading')) finishReady();
        });
        observer.observe(frameWrap, { attributes: true, attributeFilter: ['data-loading'] });
        const timer = setTimeout(finishReady, 900);
        this.cleanupReady = () => { settled = true; observer.disconnect(); clearTimeout(timer); };
      } else {
        revealLive();
      }
    }, () => {});
  }

  clear(settled = false) {
    this.sequence++;
    this.cleanupReady?.(); this.cleanupReady = undefined;
    this.panel?.removeAttribute('data-seat-flight');
    this.frameRoot?.removeAttribute('data-worka-seat-flight'); this.frameRoot = undefined;
    for (const animation of this.animations) animation.cancel();
    if (!settled) for (const animation of this.liveAnimations) animation.cancel();
    this.liveAnimations = [];
    if (this.mascotFrame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.mascotFrame);
    this.mascotFrame = 0;
    for (const view of this.mascotViews) view.destroy();
    this.mascotViews = [];
    for (const node of this.columnNodes) node.style.willChange = '';
    this.columnNodes = [];
    this.animations = []; this.lead = undefined; this.tracks = undefined; this.mascotTrack = undefined; this.fold = undefined; this.foldOpacity = undefined;
    this.card?.remove(); this.sheet?.remove(); this.card = undefined; this.sheet = undefined; this.panel = undefined;
  }
}

