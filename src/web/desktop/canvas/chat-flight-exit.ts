import { exitFlightSample, flightSampleAt, type FlightSample } from '../../conversation-surface/flight-trajectory';
import type { Point, Rect } from './scene';

type Flight = { id: string; samples: FlightSample[]; start: number };
const EXIT_SAMPLE_TIMEOUT = 750;

/** Preserve the last visible pose when a replacement reaches the worker before
 * the outgoing carrier's picture. Each sample belongs to one flight only. */
export class FlightExitSamples {
  private readonly saved = new Map<string, { sample: FlightSample; timer: ReturnType<typeof setTimeout> }>();
  remember(flight: Flight, time: number, displayed?: FlightSample) {
    this.forget(flight.id);
    const entry = { sample: displayed ?? flightSampleAt(flight.samples, time - flight.start), timer: setTimeout(() => this.forget(flight.id), EXIT_SAMPLE_TIMEOUT) };
    this.saved.set(flight.id, entry);
  }
  take(flight: Flight | undefined, owner: string | undefined, time: number) {
    const live = exitFlightSample(flight, owner, time);
    if (!owner) return;
    const saved = this.saved.get(owner)?.sample;
    this.forget(owner);
    return live ?? saved;
  }
  private forget(id: string) {
    const entry = this.saved.get(id);
    if (entry) { clearTimeout(entry.timer); this.saved.delete(id); }
  }
}

/** The outgoing carrier begins at exactly the position and swell of its flight. */
export function flightExitGeometry(rect: Rect, pivot: Point, sample: FlightSample) {
  const scaledPivot = { x: pivot.x * sample.scale, y: pivot.y * sample.scale };
  return { rect: { x: sample.x - scaledPivot.x, y: sample.y - scaledPivot.y, width: rect.width * sample.scale, height: rect.height * sample.scale }, pivot: scaledPivot };
}
