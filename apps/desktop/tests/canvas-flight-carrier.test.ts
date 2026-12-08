import { expect, test } from 'bun:test';
import { carriedFlightSample, flightCarrier } from '../../../src/web/desktop/canvas/chat-flight-carrier';

test('a flying identity follows the composer seat without changing its own trajectory', () => {
  const from = { x: 356, y: 640, width: 24, height: 24 }, to = { ...from, x: 156 };
  const carrier = flightCarrier(from, to, 520, 1000);
  const sample = { x: 250, y: 450, vx: 100, vy: 200, scale: 1.2, vs: .1, age: .1 };
  expect(carriedFlightSample(sample, carrier, 1000)).toEqual(sample);
  const during = carriedFlightSample(sample, carrier, 1100);
  expect(during.x).toBeLessThan(sample.x); expect(during.x).toBeGreaterThan(sample.x - 200);
  expect(during.vx).toBe(sample.vx); expect(during.scale).toBe(sample.scale);
  const after = carriedFlightSample(sample, carrier, 1520);
  expect(after.x).toBeCloseTo(sample.x - 200); expect(after.y).toBe(sample.y);
});
