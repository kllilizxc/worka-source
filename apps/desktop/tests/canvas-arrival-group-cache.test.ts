import { expect, test } from 'bun:test';
import { ArrivalGroupCache } from '../../../src/web/desktop/canvas/arrival-group-cache';

test('reuses an unchanged handoff but redraws when a picture, backdrop or geometry changes', () => {
  const cache = new ArrivalGroupCache<object>();
  const source = {}, backdropTexture = {}, previous = {}, backdrop = {}, viewport = { width: 800, height: 600, dpr: 2 };
  let renders = 0;
  const render = () => { renders++; return {}; };
  const group = (picture: object, background: object, x: number) => cache.group('previous', viewport, [picture, background], [
    { texture: source, mask: backdropTexture, rect: { x, y: 10 }, opacity: 1 },
  ], render);

  const initial = group(previous, backdrop, 5);
  expect(group(previous, backdrop, 5)).toBe(initial);
  // A fresh picture record can contain an upload into the very same texture.
  const refreshedPicture = {};
  expect(group(refreshedPicture, backdrop, 5)).not.toBe(initial);
  const refreshedBackdrop = {};
  group(refreshedPicture, refreshedBackdrop, 5);
  group(refreshedPicture, refreshedBackdrop, 6);
  expect(renders).toBe(4);
});

test('draw textures and resized targets are never reused after their owners release them', () => {
  const cache = new ArrivalGroupCache<object>(), picture = {}, viewport = { width: 800, height: 600, dpr: 2 };
  const firstSource = {}, secondSource = {}, released = new Set<object>();
  const render = () => ({});
  const get = (source: object) => cache.group('next', viewport, [picture], [{ texture: source }], render);
  const first = get(firstSource);
  expect(get(firstSource)).toBe(first);
  const changed = get(secondSource);
  expect(changed).not.toBe(first);

  // The compositor, not the cache, owns the group target and disposes it on resize.
  cache.clear();
  released.add(changed);
  viewport.width = 900;
  const resized = get(secondSource);
  expect(released.has(resized)).toBe(false);
  expect(resized).not.toBe(changed);
});

test('a failed redraw invalidates a target that may have been partly overwritten', () => {
  const cache = new ArrivalGroupCache<object>(), viewport = {}, picture = {}, changed = {};
  const original = cache.group('previous', viewport, [picture], [], () => ({}));
  expect(() => cache.group('previous', viewport, [changed], [], () => { throw Error('draw failed'); })).toThrow('draw failed');
  expect(cache.group('previous', viewport, [picture], [], () => ({}))).not.toBe(original);
});

test('clearing before any in-place source upload prevents reuse even if the upload fails', () => {
  const cache = new ArrivalGroupCache<object>(), viewport = {}, picture = {}, source = {};
  const draw = () => [{ texture: source }];
  const old = cache.group('next', viewport, [picture], draw(), () => ({}));
  // Chat or backdrop uploads can mutate an existing GL texture before a new
  // picture record is installed. The old mix must not survive a failure.
  cache.clear();
  const redrawn = cache.group('next', viewport, [picture], draw(), () => ({}));
  expect(redrawn).not.toBe(old);
});
