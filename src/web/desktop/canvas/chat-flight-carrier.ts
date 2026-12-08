import { springTrajectory, trajectoryAt, type MotionTrajectory } from '../../surface-motion';
import type { FlightSample } from '../../conversation-surface/flight-trajectory';
import type { Rect } from './scene';

/** The DOM avatar's spring is relative to the composer, whose own width
 * spring moves its seat while the avatar is flying. */
export type FlightCarrier = { start: number; from: Rect; dx: number; dy: number; trajectory: MotionTrajectory };
export function flightCarrier(from: Rect, to: Rect, duration: number, start: number, response = .36): FlightCarrier {
  return { start, from, dx: to.x - from.x + (to.width - from.width) / 2, dy: to.y - from.y + (to.height - from.height) / 2,
    trajectory: springTrajectory({ x: 0, v: 0 }, 1, duration, { response, damping: 1, overshoot: 0 }) };
}
export function flightCarrierSeat(carrier: FlightCarrier, time: number): Rect {
  const progress = trajectoryAt(carrier.trajectory, Math.max(0, time - carrier.start)).x;
  return { ...carrier.from, x: carrier.from.x + carrier.dx * progress, y: carrier.from.y + carrier.dy * progress };
}
export function carriedFlightSample(sample: FlightSample, carrier: FlightCarrier | undefined, time: number): FlightSample {
  if (!carrier) return sample;
  const progress = trajectoryAt(carrier.trajectory, Math.max(0, time - carrier.start)).x;
  return { ...sample, x: sample.x + carrier.dx * progress, y: sample.y + carrier.dy * progress };
}
