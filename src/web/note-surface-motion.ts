import { unit } from './surface-motion';

export const NOTE_EXPAND_DURATION = 420;
export const NOTE_COMPACT_LAUNCH_DELAY = 60;
/** The shell's press and arc apply equally to a DOM or Canvas tag launch. */
export function noteExpandBox(from: { x: number; y: number; w: number; h: number }, to: { x: number; y: number; w: number; h: number }, p: number) {
  const lerp = (a: number, b: number) => a + (b - a) * p, phase = unit(p);
  const press = 1 - .025 * Math.sin(Math.PI * unit(phase / .16)) ** 2;
  const w = Math.max(1, lerp(from.w, to.w) * press), h = Math.max(1, lerp(from.h, to.h) * press);
  const arc = -Math.min(24, Math.hypot(to.x - from.x, to.y - from.y) * .06) * Math.sin(Math.PI * phase);
  return { x: lerp(from.x + from.w / 2, to.x + to.w / 2) - w / 2,
    y: lerp(from.y + from.h / 2, to.y + to.h / 2) - h / 2 + arc, w, h };
}

export const NOTE_TAG_LAUNCH_MAX_AGE = 120;
/** A delayed identity cannot still ride the note's initial launch. */
export const freshNoteTagLaunch = (now: number, start: number) => now - start <= NOTE_TAG_LAUNCH_MAX_AGE;
export type NoteTagLaunch = { startTime: number; points: Array<{ x: number; y: number; vx: number; vy: number }> };

export type NotePullPose = {
  progress: number;
  tx: number;
  ty: number;
  scaleX: number;
  scaleY: number;
  perspective: number;
  tiltX: number;
  skewX: number;
  topShiftY: number;
  chromeOpacity: number;
  transform: string;
};

export type NotePullOptions = {
  width?: number;
  height?: number;
  driftX?: number;
  startOffsetX?: number;
  reduced?: boolean;
};

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const round3 = (value: number) => Math.round(value * 1000) / 1000;

/**
 * Computes a GPU-composited macOS Genie-inspired pull-to-exit pose:
 * - Progressive rubber-band shrink (`scaleX < scaleY < 1`)
 * - Perspective downward funnel (`perspective` + negative `rotateX`) that pinches the bottom edge
 *   narrower than the top while keeping top and bottom edges strictly horizontal
 * - Subtle horizontal shear (`skewX`) and translation steering toward the finger's pull vector
 */
export function notePullPose(offset: number, options: NotePullOptions = {}): NotePullPose {
  const clamped = Math.max(0, offset);
  const height = Math.max(1, options.height ?? 720);
  const perspective = Math.max(420, Math.round(height * 0.92));
  if (options.reduced || clamped <= 0) {
    return {
      progress: 0,
      tx: 0,
      ty: clamped,
      scaleX: 1,
      scaleY: 1,
      perspective,
      tiltX: 0,
      skewX: 0,
      topShiftY: clamped,
      chromeOpacity: 1,
      transform: clamped > 0 ? `translate3d(0,${clamped}px,0)` : '',
    };
  }
  const span = Math.min(250, Math.max(170, height * 0.33));
  const t = 1 - Math.exp(-clamped / span);
  const driftX = options.driftX ?? 0;
  const startOffsetX = options.startOffsetX ?? 0;
  const hWeight = Math.min(1, t * 2.2);
  const scaleX = 1 - 0.42 * t;
  const scaleY = 1 - 0.32 * t;
  const ty = clamped * (1 - 0.20 * t);
  const tx = clamp(driftX * 0.42, -72, 72) * hWeight + clamp(startOffsetX * 0.14, -24, 24) * t;
  const tiltX = -19 * t;
  const skewX = clamp((driftX + startOffsetX * 0.35) / 24, -7, 7) * t;
  const topShiftY = ty + (1 - scaleY) * height * 0.5;
  const chromeOpacity = 1 - Math.min(0.88, t * 1.15);
  const rTx = round3(tx), rTy = round3(ty), rSx = round3(scaleX), rSy = round3(scaleY);
  const rTilt = round3(tiltX), rSkew = round3(skewX);
  return {
    progress: t,
    tx: rTx,
    ty: rTy,
    scaleX: rSx,
    scaleY: rSy,
    perspective,
    tiltX: rTilt,
    skewX: rSkew,
    topShiftY: round3(topShiftY),
    chromeOpacity: round3(chromeOpacity),
    transform: `translate3d(${rTx}px, ${rTy}px, 0) scale(${rSx}, ${rSy}) perspective(${perspective}px) rotateX(${rTilt}deg) skewX(${rSkew}deg)`,
  };
}

export function notePullSpatialState(
  final: { x: number; y: number; w: number; h: number },
  offset: number,
  velocity: number,
  options: NotePullOptions = {},
) {
  const clamped = Math.max(0, offset);
  const merged = { ...options, width: final.w, height: final.h };
  const pose = notePullPose(clamped, merged);
  const w = Math.max(1, final.w * pose.scaleX);
  const h = Math.max(1, final.h * pose.scaleY);
  const box = {
    x: final.x + (final.w - w) / 2 + pose.tx,
    y: final.y + (final.h - h) / 2 + pose.ty,
    w,
    h,
  };
  if (options.reduced || clamped <= 0) {
    return { pose, box, velocity: { x: 0, y: velocity, w: 0, h: 0 } };
  }
  const height = Math.max(1, final.h);
  const span = Math.min(250, Math.max(170, height * 0.33));
  const t = 1 - Math.exp(-clamped / span);
  const dtDs = (1 - t) / span;
  const driftX = options.driftX ?? 0;
  const startOffsetX = options.startOffsetX ?? 0;
  const scaleXRate = -0.42 * dtDs * velocity;
  const scaleYRate = -0.32 * dtDs * velocity;
  const tyRate = ((1 - 0.20 * t) - 0.20 * clamped * dtDs) * velocity;
  const txRate = (clamp(driftX * 0.42, -72, 72) * (t < 1 / 2.2 ? 2.2 * dtDs : 0) + clamp(startOffsetX * 0.14, -24, 24) * dtDs) * velocity;
  const vw = final.w * scaleXRate;
  const vh = final.h * scaleYRate;
  return {
    pose,
    box,
    velocity: {
      x: -vw / 2 + txRate,
      y: -vh / 2 + tyRate,
      w: vw,
      h: vh,
    },
  };
}
