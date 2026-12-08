export type MotionSample = { x: number; v: number };
export type MotionTrajectory = { duration: number; samples: MotionSample[] };
export const motionTime = () => Number(document.timeline?.currentTime ?? performance.now());
export function cssDuration(style: Pick<CSSStyleDeclaration, 'getPropertyValue'>, name: string, fallback: number) {
  const value = style.getPropertyValue(name).trim();
  const duration = parseFloat(value) * (value.endsWith('ms') ? 1 : 1000);
  return Number.isFinite(duration) && duration >= 0 ? duration : fallback;
}
export const unit = (x: number) => Math.max(0, Math.min(1, x));
export const smooth = (x: number) => { const t = unit(x); return t * t * (3 - 2 * t); };

/** Numerical work happens at retarget time. Browser effects share these poses
 * and one clock; a reversal starts with the sampled velocity, never -velocity. */
export function springTrajectory(from: MotionSample, target: number, duration: number,
  { response = 0.32, damping = 0.82, overshoot = Infinity }: { response?: number; damping?: number; overshoot?: number } = {}): MotionTrajectory {
  const count = Math.max(2, Math.ceil(duration / (1000 / 120))), dt = duration / count / 1000;
  const omega = 2 * Math.PI / response, decay = damping * omega, delta = from.x - target;
  const sample = (seconds: number): MotionSample => {
    if (damping < 1) {
      const frequency = omega * Math.sqrt(1 - damping * damping), b = (from.v + decay * delta) / frequency;
      const cos = Math.cos(frequency * seconds), sin = Math.sin(frequency * seconds), envelope = Math.exp(-decay * seconds);
      return { x: target + envelope * (delta * cos + b * sin),
        v: envelope * ((b * frequency - decay * delta) * cos - (delta * frequency + decay * b) * sin) };
    }
    if (damping === 1) {
      const b = from.v + omega * delta, envelope = Math.exp(-omega * seconds);
      return { x: target + envelope * (delta + b * seconds), v: envelope * (b - omega * (delta + b * seconds)) };
    }
    const root = omega * Math.sqrt(damping * damping - 1), aRate = -decay + root, bRate = -decay - root;
    const a = (from.v - bRate * delta) / (aRate - bRate), b = delta - a;
    return { x: target + a * Math.exp(aRate * seconds) + b * Math.exp(bRate * seconds),
      v: a * aRate * Math.exp(aRate * seconds) + b * bRate * Math.exp(bRate * seconds) };
  };
  const samples: MotionSample[] = [{ ...from }];
  const direction = Math.sign(target - from.x) || -Math.sign(from.v) || 1;
  for (let i = 1; i <= count; i++) {
    // Exact samples keep the inherited initial derivative. Euler substeps can
    // visibly discard momentum when a nearby target changes across the bow.
    const spring = sample(i * dt), excess = (spring.x - target) * direction;
    if (excess > 0 && Number.isFinite(overshoot)) {
      const t = Math.tanh(excess / Math.max(0.001, overshoot));
      samples.push({ x: target + direction * overshoot * t, v: spring.v * (1 - t * t) });
    } else samples.push({ x: spring.x, v: spring.v });
  }
  // C1 landing: preserve the spring's position and velocity at the join, and
  // remove its subpixel residual over the tail rather than snapping on finish.
  const join = Math.floor(count * 0.8), start = samples[join]!, seconds = (count - join) * dt;
  for (let i = join + 1; i <= count; i++) {
    const t = (i - join) / (count - join), t2 = t * t, t3 = t2 * t;
    samples[i] = {
      x: (2 * t3 - 3 * t2 + 1) * start.x + (t3 - 2 * t2 + t) * seconds * start.v + (-2 * t3 + 3 * t2) * target,
      v: ((6 * t2 - 6 * t) * start.x + (3 * t2 - 4 * t + 1) * seconds * start.v + (-6 * t2 + 6 * t) * target) / seconds,
    };
  }
  samples[count] = { x: target, v: 0 };
  return { duration, samples };
}

export function trajectoryAt(trajectory: MotionTrajectory, elapsed: number): MotionSample {
  const p = unit(elapsed / trajectory.duration) * (trajectory.samples.length - 1), i = Math.floor(p);
  const a = trajectory.samples[i]!, b = trajectory.samples[Math.min(i + 1, trajectory.samples.length - 1)]!;
  return { x: a.x + (b.x - a.x) * (p - i), v: a.v + (b.v - a.v) * (p - i) };
}

export function trajectoryFrames(trajectory: MotionTrajectory, pose: (sample: MotionSample, progress: number) => Keyframe): Keyframe[] {
  return trajectory.samples.map((sample, i) => ({ offset: i / (trajectory.samples.length - 1), ...pose(sample, i / (trajectory.samples.length - 1)) }));
}

/** Sample a monotone cubic-bezier by its input coordinate. Swap axes for its inverse. */
export function cubicBezierAt(progress: number, [x1, y1, x2, y2]: readonly [number, number, number, number]) {
  if (progress <= 0) return 0;
  if (progress >= 1) return 1;
  const at = (s: number, a: number, b: number) => 3 * a * s * (1 - s) ** 2 + 3 * b * s * s * (1 - s) + s ** 3;
  let low = 0, high = 1;
  for (let i = 0; i < 24; i++) { const s = (low + high) / 2; if (at(s, x1, x2) < progress) low = s; else high = s; }
  return at((low + high) / 2, y1, y2);
}
