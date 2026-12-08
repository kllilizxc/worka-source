import { expect, test } from 'bun:test';
import { ChatSwitchFrame } from '../../../src/web/desktop/canvas/chat-switch-frame';

test('an interrupted switch carries the last displayed pixels after its live texture is repainted', () => {
  const texture = { pixels: 'outgoing' }, released: string[] = [];
  let snapshots = 0;
  const frame = new ChatSwitchFrame<typeof texture, { pixels: string }>(source => { snapshots++; return { pixels: source.pixels }; }, picture => released.push(picture.pixels));
  frame.displayed(texture);
  frame.preserve();
  texture.pixels = 'updated content';
  frame.preserve();
  const carried = frame.take();
  expect(carried?.pixels).toBe('outgoing');
  expect(snapshots).toBe(1);
  expect(released).toEqual([]); // ownership moved to the interrupted transition
  frame.clear();
  expect(released).toEqual([]);
});

test('a newly displayed frame releases an unneeded frozen predecessor exactly once', () => {
  const source = { pixels: 'old' }, released: string[] = [];
  const frame = new ChatSwitchFrame<typeof source, { pixels: string }>(value => ({ pixels: value.pixels }), picture => released.push(picture.pixels));
  frame.displayed(source);
  frame.preserve();
  source.pixels = 'new';
  frame.displayed(source);
  expect(released).toEqual(['old']);
  expect(frame.take()?.pixels).toBe('new');
  frame.clear();
  expect(released).toEqual(['old']);
});
