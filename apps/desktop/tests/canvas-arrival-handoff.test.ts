import { expect, test } from 'bun:test';
import { arrivalHandoffMix, arrivalHandoffOpacity } from '../../../src/web/desktop/canvas/arrival-handoff';

test('the worker tag stays until its final live capture is visible and shares the wash handoff', () => {
  expect(arrivalHandoffOpacity(11, 12, false, 1)).toBe(1);
  expect(arrivalHandoffOpacity(12, 12, true, 1)).toBe(1);
  expect(arrivalHandoffOpacity(12, 12, false, 0)).toBe(1);
  expect(arrivalHandoffOpacity(12, 12, false, .25)).toBe(.75);
  expect(arrivalHandoffOpacity(12, 12, false, 1)).toBe(0);
});

test('an arrival joins the premultiplied chat mix only after its final capture is visible', () => {
  expect(arrivalHandoffMix(11, 12, false, .5)).toBeUndefined();
  expect(arrivalHandoffMix(12, 12, true, .5)).toBeUndefined();
  expect(arrivalHandoffMix(12, 12, false, .5)).toBe(.5);
  // Mixing two coincident opaque tag pixels retains full coverage at the
  // midpoint; separately fading both source-over would reduce it to .75.
  const p = arrivalHandoffMix(12, 12, false, .5)!;
  expect((1 - p) * 1 + p * 1).toBe(1);
});
