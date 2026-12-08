import { springTrajectory, trajectoryAt, unit, cubicBezierAt } from '../surface-motion';

export const IDENTITY_EXIT_DURATION = 320;
export const IDENTITY_FLIGHT_EXIT_DURATION = 180;
const IDENTITY_FLIGHT_EXIT_CURVE = [.4, 0, .2, 1] as const;
export const IDENTITY_FLIGHT_EXIT_EASING = `cubic-bezier(${IDENTITY_FLIGHT_EXIT_CURVE.join(',')})`;
export type IdentityExitPose = { x: number; y: number; rotation: number; scale: number; opacity: number };
const lift = springTrajectory({ x: 0, v: 0 }, 1, IDENTITY_EXIT_DURATION, { response: .3, damping: .88, overshoot: .04 });
const fade = springTrajectory({ x: 1, v: 0 }, 0, IDENTITY_EXIT_DURATION, { response: .24, damping: 1, overshoot: 0 });
export const identityExitFrames: IdentityExitPose[] = lift.samples.map(({ x }, index) => ({
  x: -14 * x, y: -8 * x, rotation: -4 * x, scale: 1 - .04 * x, opacity: unit(fade.samples[index]!.x),
}));

export function identityExitPoseAt(elapsed: number, flying: boolean): IdentityExitPose {
  if (flying) {
    const progress = cubicBezierAt(elapsed / IDENTITY_FLIGHT_EXIT_DURATION, IDENTITY_FLIGHT_EXIT_CURVE);
    return { x: 0, y: 0, rotation: 0, scale: 1 - .4 * progress, opacity: 1 - progress };
  }
  const progress = trajectoryAt(lift, elapsed).x, opacity = unit(trajectoryAt(fade, elapsed).x);
  return { x: -14 * progress, y: -8 * progress, rotation: -4 * progress, scale: 1 - .04 * progress, opacity };
}

/** Return a worker's outgoing identity to its actual bubble. */
export function identityReturnPoseAt(elapsed: number, from: { x: number; y: number }, to: { x: number; y: number }): IdentityExitPose {
  const t = unit(elapsed / IDENTITY_EXIT_DURATION), progress = t * t * (3 - 2 * t);
  return { x: (to.x - from.x) * progress, y: (to.y - from.y) * progress,
    rotation: 0, scale: 1 - .4 * progress, opacity: 1 - progress };
}
