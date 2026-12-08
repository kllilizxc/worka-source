import { springTrajectory, trajectoryAt, type MotionTrajectory } from '../../surface-motion';

/** Pure scene math shared by the presenter worker and its tests. */
export type Rect = { x: number; y: number; width: number; height: number };
export type Point = { x: number; y: number };
export type Camera = { x: number; y: number; scale: number };

export const OPEN_DURATION = 420;
/** The expanded content fades in over this long once its first picture arrives. */
export const APPEARANCE_DURATION = 120;
const axes = ['x', 'y', 'width', 'height'] as const;
const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));
export const smooth = (value: number) => { const t = clamp(value, 0, 1); return t * t * (3 - 2 * t); };

export function screenRect(world: Rect, camera: Camera): Rect {
  return { x: camera.x + world.x * camera.scale, y: camera.y + world.y * camera.scale,
    width: world.width * camera.scale, height: world.height * camera.scale };
}

export function contains(rect: Rect, point: Point) {
  return point.x >= rect.x && point.x < rect.x + rect.width && point.y >= rect.y && point.y < rect.y + rect.height;
}

/** Mirrors `.note-detail-modal` until the real dialog reports its measured box. */
export function estimatedDetailRect(viewport: { width: number; height: number }): Rect {
  const width = Math.min(1040, viewport.width - 48), height = Math.min(860, viewport.height - 64);
  return { x: (viewport.width - width) / 2, y: (viewport.height - height) / 2, width, height };
}

export type Pose = { rect: Rect; velocity: Rect; open: number; openVelocity: number; done: boolean };
export type Transition = { start: number; duration: number; targetOpen: number; targetRect: Rect;
  tracks: Record<keyof Rect, MotionTrajectory>; open: MotionTrajectory };

export function restingPose(rect: Rect, open: number): Pose {
  return { rect: { ...rect }, velocity: { x: 0, y: 0, width: 0, height: 0 }, open, openVelocity: 0, done: true };
}

/** One continuous pose: retargeting inherits every current velocity. */
export function transitionFrom(pose: Pose, targetRect: Rect, targetOpen: number, now: number, duration = OPEN_DURATION): Transition {
  // Keep the shape of the spring when its duration changes. Merely truncating
  // the old spring would force the landing to cover too much in its final frames.
  const response = 0.33 * duration / OPEN_DURATION;
  const tracks = Object.fromEntries(axes.map(key => [key,
    springTrajectory({ x: pose.rect[key], v: pose.velocity[key] }, targetRect[key], duration, { response, damping: 0.9, overshoot: 3 }),
  ])) as Transition['tracks'];
  return { start: now, duration, targetOpen, targetRect: { ...targetRect }, tracks,
    open: springTrajectory({ x: pose.open, v: pose.openVelocity }, targetOpen, duration, { response, damping: 0.9, overshoot: 0.001 }) };
}

export function sampleTransition(transition: Transition, now: number): Pose {
  const elapsed = Math.max(0, now - transition.start);
  const samples = axes.map(key => [key, trajectoryAt(transition.tracks[key], elapsed)] as const);
  const open = trajectoryAt(transition.open, elapsed);
  return { rect: Object.fromEntries(samples.map(([key, value]) => [key, value.x])) as Rect,
    velocity: Object.fromEntries(samples.map(([key, value]) => [key, value.v])) as Rect,
    open: open.x, openVelocity: open.v, done: elapsed >= transition.duration };
}

/** Content keeps its final layout size. The shell moves it by its center and
 * clips it; text never stretches with the shell. */
export function contentOffset(shell: Rect, final: Rect, openness: number) {
  const opacity = smooth((openness - 0.12) / 0.7);
  return { dx: shell.x + shell.width / 2 - (final.x + final.width / 2),
    dy: shell.y + shell.height / 2 - (final.y + final.height / 2) + (1 - opacity) * 12, opacity };
}

/** Copy the geometry without DOMRect's prototype or extra edges. */
export const rectOf = ({ x, y, width, height }: Rect): Rect => ({ x, y, width, height });
