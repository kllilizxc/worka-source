import { expect, test } from 'bun:test';
import { waitForPersonaHost, waitForPersonaPortRelease } from './persona-readiness';

test('shutdown waits for the listener to disappear and never assumes a persistent holder stopped', async () => {
  let checks = 0, sleeps = 0;
  await waitForPersonaPortRelease(4386, () => ++checks < 3, async () => { sleeps++; }, 4);
  expect(sleeps).toBe(2);
  await expect(waitForPersonaPortRelease(4386, () => true, async () => {}, 2)).rejects.toThrow('Port 4386 remained in use');
});

test('startup survives a long build, and exits on cancellation or process failure', async () => {
  const signal = new AbortController();
  let checks = 0;
  await waitForPersonaHost(() => true, async () => ++checks > 240, async () => {}, signal.signal);
  expect(checks).toBe(241);
  await expect(waitForPersonaHost(() => false, async () => false, async () => {}, signal.signal)).rejects.toThrow('Host exited');
  signal.abort();
  await expect(waitForPersonaHost(() => true, async () => false, async () => {}, signal.signal)).rejects.toThrow('cancelled');
  const duringCheck = new AbortController();
  await expect(waitForPersonaHost(() => true, async () => { duringCheck.abort(); return true; }, async () => {}, duringCheck.signal)).rejects.toThrow('cancelled');
});
