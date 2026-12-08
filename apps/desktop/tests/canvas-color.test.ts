import { expect, test } from 'bun:test';
import { parseColor } from '../../../src/web/desktop/canvas/color';
import { parseShadow } from '../../../src/web/desktop/canvas/host';

test.each([
  ['color(display-p3 0.3 0.4 0.5 / 0.4)', [0.2713, 0.4036, 0.5098, 0.4]],
  ['color(a98-rgb 0.3 0.4 0.5 / 0.4)', [0.2372, 0.4006, 0.5079, 0.4]],
  ['color(rec2020 0.3 0.4 0.5 / 0.4)', [0.2583, 0.4623, 0.5576, 0.4]],
  ['color(rec2020 .5 .5 .5)', [0.5466, 0.5466, 0.5466, 1]],
  ['color(prophoto-rgb 0.3 0.4 0.5 / 0.4)', [0.0612, 0.4953, 0.5867, 0.4]],
  ['color(srgb-linear .25 .25 .25 / 50%)', [0.5371, 0.5371, 0.5371, 0.5]],
  ['rgba(255, 128, 0, 0.1)', [1, 128 / 255, 0, 0.1]],
] as const)('converts computed %s to sRGB without treating the space name as a channel', (value, expected) => {
  const actual = parseColor(value);
  for (let index = 0; index < 4; index++) expect(actual[index]).toBeCloseTo(expected[index]!, 3);
});

test.each([
  // CSS Color 4's Lab example is rgb(76% 62% 3%).
  ['lab(66.927% 4.873 68.622 / .4)', [.76, .62, .03, .4]],
  ['lch(66.93% 68.79 85.94 / .4)', [.76, .62, .03, .4]],
  // The Oklab/OkLCh coordinates of sRGB red.
  ['oklab(0.62795536 0.22486306 0.12584630 / 50%)', [1, 0, 0, .5]],
  ['oklch(62.795536% 0.25768331 29.233885 / 50%)', [1, 0, 0, .5]],
] as const)('converts %s rather than treating its perceptual components as RGB', (value, expected) => {
  const actual = parseColor(value);
  for (let index = 0; index < 4; index++) expect(actual[index]).toBeCloseTo(expected[index]!, 2);
});

test('perceptual percentages, hue units, missing components and clipped endpoints agree', () => {
  const same = (a: string, b: string) => {
    const first = parseColor(a), second = parseColor(b);
    for (let index = 0; index < 4; index++) expect(first[index]).toBeCloseTo(second[index]!, 5);
  };
  same('oklab(60% 0% 25%)', 'oklch(.6 .1 .25turn)');
  same('lch(50% 10% 100grad / 40%)', 'lab(50 0 15 / .4)');
  same('oklch(.6 0 none)', 'oklab(.6 none none)');
  expect(parseColor('oklab(.6 0 0 / none)')[3]).toBe(0);
  expect(parseColor('color(srgb .1 .2 .3 / none)')[3]).toBe(0);
  expect(parseColor('oklab(.6 0 0 / 120%)')[3]).toBe(1);
  expect(parseColor('lab(0 100 100)')).toEqual([0, 0, 0, 1]);
  expect(parseColor('oklch(1 .4 30)')).toEqual([1, 1, 1, 1]);
});

test('shadow colors in perceptual spaces remain visible and keep their geometry', () => {
  const shadows = parseShadow('oklch(62.795536% 0.25768331 29.233885 / 50%) 1px 2px 3px -4px, lab(66.927% 4.873 68.622 / .4) 0px 5px 6px 0px');
  expect(shadows).toHaveLength(2);
  expect(shadows[0]).toMatchObject({ x: 1, y: 2, blur: 3, spread: -4 });
  expect(shadows[0]!.color[0]).toBeCloseTo(1, 2);
  expect(shadows[0]!.color[3]).toBe(.5);
  expect(shadows[1]!.color[0]).toBeCloseTo(.76, 2);
  expect(shadows[1]!.color[3]).toBe(.4);
});
