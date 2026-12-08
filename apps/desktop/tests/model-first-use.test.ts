import { expect, test } from 'bun:test';
import { shouldPromptForDesktopModel } from '../../../src/web/desktop-api';
import type { ModelSetupStatus } from '../../../src/web/desktop-api';

const ready = {
  modelSelected: true, deepseek: false, codex: true, claude: false, providers: {},
  defaultModel: { provider: 'relay-codex', model: 'gpt-6' },
  catalog: {
    routableProviders: ['relay-codex'],
    groups: [{ id: 'relay-codex', models: [{ id: 'gpt-6' }] }],
  },
} as unknown as ModelSetupStatus;

test('fresh local installation offers model choice before opening a conversation', () => {
  const firstUse = { ...ready, firstLocalModelSetupPending: true };
  expect(shouldPromptForDesktopModel(firstUse, false, false)).toBe(true);
  expect(shouldPromptForDesktopModel(firstUse, false, true)).toBe(true);
  // First install offers a choice even when an existing CLI can already route a model.
  expect(shouldPromptForDesktopModel(firstUse, true, false)).toBe(true);
});

test('an existing profile without a model is not interrupted until opening chat', () => {
  const unselected = { ...ready, modelSelected: false };
  expect(shouldPromptForDesktopModel(unselected, false, false)).toBe(false);
  expect(shouldPromptForDesktopModel(unselected, false, true)).toBe(false);
  expect(shouldPromptForDesktopModel(unselected, true, false)).toBe(true);
});

test('a configured local desktop does not reopen model setup without a chat request', () => {
  expect(shouldPromptForDesktopModel(ready, false, true)).toBe(false);
  expect(shouldPromptForDesktopModel(ready, true, true)).toBe(false);
  const lostRoute = { ...ready, codex: false };
  expect(shouldPromptForDesktopModel(lostRoute, false, true)).toBe(false);
  expect(shouldPromptForDesktopModel(lostRoute, true, true)).toBe(true);
});
