import { MASCOT_THOUGHT_EXIT_MS } from '../shared/mascot/thought-exit';
import { springTrajectory, trajectoryAt, type MotionSample, type MotionTrajectory } from '../web/surface-motion';

/** Flight poses blend from composer-relative to native screen coordinates.
 * The live composer anchor is composed at paint time, never chased by a spring. */
export type MascotMessagePose = { x: number; y: number; width: number; height: number; rotation: number; opacity: number; attachment: number; anchor: number; brightness?: number; scale?: number };
export type SampledMascotMessagePose = Required<MascotMessagePose>;
const axes = ['x', 'y', 'width', 'height', 'rotation', 'opacity', 'attachment', 'anchor', 'brightness', 'scale'] as const;
type Axis = typeof axes[number];
const resolvePose = (pose: MascotMessagePose): SampledMascotMessagePose => ({ ...pose, brightness: pose.brightness ?? 1, scale: pose.scale ?? 1 });
export class MascotMessageMotion {
  private values: Record<Axis, MotionSample>;
  private paths?: Record<Axis, MotionTrajectory>;
  private started = 0;
  private duration = 440;
  private destination: SampledMascotMessagePose;
  private shifted = false;
  constructor(pose: MascotMessagePose) {
    const resolved = resolvePose(pose);
    this.destination = resolved;
    this.values = Object.fromEntries(axes.map(key => [key, { x: resolved[key], v: 0 }])) as Record<Axis, MotionSample>;
  }
  sample(now: number): SampledMascotMessagePose {
    if (this.paths) {
      for (const key of axes) this.values[key] = trajectoryAt(this.paths[key], Math.max(0, now - this.started));
      if (now - this.started >= this.duration) this.paths = undefined;
    }
    return Object.fromEntries(axes.map(key => [key, this.values[key].x])) as SampledMascotMessagePose;
  }
  velocity(key: Axis, now: number) { this.sample(now); return this.values[key].v; }
  get moving() { return Boolean(this.paths); }
  move(pose: MascotMessagePose, now: number, immediate = false) {
    const next = resolvePose(pose);
    this.sample(now);
    const shifted = this.shifted;
    this.shifted = false;
    if (immediate) {
      this.paths = undefined;
      for (const key of axes) this.values[key] = { x: next[key], v: 0 };
    } else if (shifted || axes.some(key => Math.abs(next[key] - this.destination[key]) > .01)) {
      const closing = next.attachment > .5 && this.values.attachment.x < .5 || next.opacity < .01 && this.values.opacity.x > .01;
      const disappearing = next.scale === 0 && next.opacity === 0 && this.values.scale.x > .001;
      this.duration = disappearing ? MASCOT_THOUGHT_EXIT_MS : closing ? 380 : 440;
      const response = disappearing ? .62 : closing ? .28 : .34;
      this.started = now;
      this.paths = Object.fromEntries(axes.map(key => [key,
        springTrajectory(this.values[key], next[key], this.duration, { response, damping: 1, overshoot: 0 }),
      ])) as Record<Axis, MotionTrajectory>;
    }
    this.destination = next;
  }
  /** Keep screen position continuous when the composer's dock clearance changes underneath attached cards. */
  shiftAnchor(dy: number, now: number) {
    if (Math.abs(dy) <= .01) return;
    this.sample(now);
    if (Math.abs(this.values.attachment.x) <= .001) return;
    this.values.y.x += dy * this.values.attachment.x;
    this.shifted = true;
  }
  /** A user's scroll moves the in-flow seat and its travelling contents together. */
  scroll(dx: number, dy: number, now: number) {
    this.sample(now);
    for (const [key, delta] of [['x', dx], ['y', dy]] as const) {
      this.values[key].x += delta;
      this.destination[key] += delta;
      if (this.paths) for (const sample of this.paths[key].samples) sample.x += delta;
    }
  }
  finish(now: number) { this.move(this.destination, now, true); }
}
