import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runtimePluginIdentities } from '../scripts/verify-runtime-startup.mjs';

test('extracts nested and disabled plugin identities but skips Cordis built-ins', () => {
  const config = `- id: worka\n  name: '@realiz3r/worka'\n- id: group\n  name: cordis:group\n  config:\n    children:\n      - id: hidden\n        name: relay-provider/host\n        disabled: !!js 'true'\n      - id: tool\n        name: plugin-tool\n`;
  assert.deepEqual(runtimePluginIdentities(config), ['@realiz3r/worka', 'plugin-tool', 'relay-provider/host']);
  assert.throws(() => runtimePluginIdentities('- id: broken\n  name: invalid:plugin\n'), /Invalid plugin identity/);
  assert.throws(() => runtimePluginIdentities('- id: group\n  name: cordis:group\n'), /did not include/);
});
