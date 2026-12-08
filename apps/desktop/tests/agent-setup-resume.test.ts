import { expect, test } from 'bun:test';
import { AgentSetupResume } from '../src/agent-setup-resume';

test('a replacement renderer waits for installation then resumes the selected provider once', async () => {
  const state = new AgentSetupResume();
  let finish!: () => void;
  const install = state.run('example-provider', () => new Promise<void>(resolve => { finish = resolve; }));
  const resume = state.take();
  expect(() => state.run('other', async () => {})).toThrow();
  finish();
  await install;
  expect(await resume).toEqual({ provider: 'example-provider' });
  expect(await state.take()).toBeUndefined();
});

test('installation errors survive host recovery without reopening a generic crash dialog', async () => {
  const state = new AgentSetupResume();
  await expect(state.run('example-provider', async () => { throw Error('read-only runtime'); })).rejects.toThrow();
  expect(await state.take()).toEqual({ provider: 'example-provider', error: 'read-only runtime' });
});
