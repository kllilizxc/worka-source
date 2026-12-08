import { expect, test } from 'bun:test';
import { TransitionCarry } from '../../../src/web/desktop/canvas/chat-transition';

test('an interrupted transition retains its displayed picture until its replacement takes ownership', () => {
  const released: string[] = [], carry = new TransitionCarry<string>(value => released.push(value));
  carry.replace('visible-mix');
  carry.reserve('first'); carry.reserve('replacement');
  carry.cancel('first');
  expect(carry.current).toBe('visible-mix');
  expect(carry.take()).toBe('visible-mix');
  carry.cancel('replacement');
  expect(released).toEqual([]);
});

test('abandoned and replaced transition snapshots are released exactly once', () => {
  const released: string[] = [], carry = new TransitionCarry<string>(value => released.push(value));
  carry.replace('first-mix'); carry.reserve('first');
  carry.replace('second-mix'); carry.reserve('second');
  carry.cancel('first');
  expect(carry.current).toBe('second-mix');
  carry.cancel('second'); carry.cancel('second'); carry.clear();
  expect(released).toEqual(['first-mix', 'second-mix']);
});
