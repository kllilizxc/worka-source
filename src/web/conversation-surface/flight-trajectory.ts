import { unit } from '../surface-motion';
import type { NoteTagLaunch } from '../note-surface-motion';

export type FlightPoint = { x: number; y: number };
export type FlightSample = FlightPoint & { vx: number; vy: number; scale: number; vs: number; age: number };
export type FlightProfile = { lift: FlightPoint; swell: number; duration: number };
export const FLIGHT_SAMPLE_MS = 1000 / 120;

/** The arc and swell are fixed at takeoff so a retarget preserves the same flight. */
export function flightProfile(source: FlightPoint, destination: FlightPoint, viewportWidth: number): FlightProfile {
  const dx = destination.x - source.x, dy = destination.y - source.y, distance = Math.hypot(dx, dy) || 1;
  let nx = -dy / distance, ny = dx / distance;
  if (ny > 0) { nx = -nx; ny = -ny; }
  if (Math.abs(dy) > Math.abs(dx) * 1.6) { nx = Math.sign(viewportWidth / 2 - source.x) || 1; ny = -0.2; }
  const bow = Math.min(72, distance * 0.14);
  // Give a long cross-screen flight time to travel instead of accelerating
  // towards a distant spring target and spending its remaining time settling.
  const duration = Math.min(440, Math.max(260, (distance + 300) / 3));
  return { lift: { x: nx * bow, y: ny * bow }, swell: distance > 80 ? 0.24 : 0.08, duration };
}

/** Samples match the browser flight clock, including the card-carried launch. */
export function flightSamples(source: FlightSample, destination: FlightPoint, profile: FlightProfile, launch?: NoteTagLaunch): FlightSample[] {
  const samples = launch?.points.map(point => ({ ...point, scale: 1, vs: 0, age: 0 })) ?? [source];
  source = samples.at(-1)!;
  const dx = destination.x - source.x, dy = destination.y - source.y;
  const remaining = profile.duration - source.age * 1000;
  const frames = Math.max(1, Math.round(Math.max(remaining, Math.hypot(dx, dy) / 4) / FLIGHT_SAMPLE_MS));
  const seconds = frames * FLIGHT_SAMPLE_MS / 1000;
  const fresh = !launch && !source.age && !source.vx && !source.vy;
  const vx = fresh ? (0.2 * dx + 6 * profile.lift.x) / seconds : source.vx;
  const vy = fresh ? (0.2 * dy + 6 * profile.lift.y) / seconds : source.vy;
  const vs = source.age ? source.vs : 8 * profile.swell / seconds;
  // One path through the current pose/velocity and the actual destination,
  // with zero terminal velocity and acceleration. A corrected seat continues
  // from its sampled tangent; there is no separate takeoff/landing simulation.
  for (let i = 1; i <= frames; i++) {
    const t = i / frames, rest = 1 - t, rest2 = rest * rest, rest3 = rest2 * rest;
    const left = (1 + 3 * t) * rest3, carry = seconds * t * rest3;
    const speed = 12 * t * rest2 / seconds, tangent = (1 - 4 * t) * rest2;
    samples.push({
      x: destination.x - dx * left + vx * carry, vx: dx * speed + vx * tangent,
      y: destination.y - dy * left + vy * carry, vy: dy * speed + vy * tangent,
      scale: 1 + (source.scale - 1) * left + vs * carry, vs: (1 - source.scale) * speed + vs * tangent,
      age: source.age + t * seconds,
    });
  }
  return samples;
}

export function flightSampleAt(samples: FlightSample[], elapsed: number): FlightSample {
  const position = Math.max(0, Math.min(samples.length - 1, elapsed / FLIGHT_SAMPLE_MS)), index = Math.floor(position);
  const a = samples[index]!, b = samples[Math.min(index + 1, samples.length - 1)]!;
  const mix = (key: keyof FlightSample) => a[key] + (b[key] - a[key]) * (position - index);
  return { x: mix('x'), y: mix('y'), vx: mix('vx'), vy: mix('vy'), scale: mix('scale'), vs: mix('vs'), age: mix('age') };
}

/** Trail orientation remains continuous across the -π/π boundary. */
export function trailPose(sample: FlightSample, angle: number) {
  const speed = Math.hypot(sample.vx, sample.vy);
  if (speed > .1) {
    const direction = Math.atan2(sample.vy, sample.vx);
    angle += Math.atan2(Math.sin(direction - angle), Math.cos(direction - angle));
  }
  const stretch = unit(speed / 1800);
  return { angle, stretch, height: .75 + .25 * stretch, opacity: unit(stretch / .12) };
}

/** Only the flight whose visible identity was replaced can supply an exit pose. */
export function exitFlightSample(flight: { id: string; samples: FlightSample[]; start: number } | undefined, owner: string | undefined, time: number) {
  return owner && flight?.id === owner ? flightSampleAt(flight.samples, time - flight.start) : undefined;
}
