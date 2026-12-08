import assert from 'node:assert/strict';
import { stat } from 'node:fs/promises';
import test from 'node:test';
import { verifyDmgSignature } from '../scripts/verify-dmg-signature.mjs';

test('standalone signature verification uses a private read-only mount and cleans up', async () => {
  const calls = [];
  await verifyDmgSignature('/tmp/fixture.dmg', 'Worka.app', { platform: 'darwin', run: async (command, args) => { calls.push({ command, args }); } });
  const mount = calls[0].args[4];
  assert.deepEqual(calls, [
    { command: '/usr/bin/hdiutil', args: ['attach', '-readonly', '-nobrowse', '-mountpoint', mount, '/tmp/fixture.dmg'] },
    { command: '/usr/bin/codesign', args: ['--verify', '--deep', '--strict', '--verbose=2', `${mount}/Worka.app`] },
    { command: '/usr/bin/hdiutil', args: ['detach', mount] },
  ]);
  await assert.rejects(stat(mount), { code: 'ENOENT' });
});
test('standalone verifier retains the verification and detach errors', async () => {
  const failure = new Error('Invalid signature'), cleanup = new Error('Detach failed');
  await assert.rejects(verifyDmgSignature('/tmp/fixture.dmg', 'Worka.app', { platform: 'darwin', run: async (_command, args) => {
    if (args[0] === '--verify') throw failure;
    if (args[0] === 'detach') throw cleanup;
  } }), error => error instanceof AggregateError && error.errors.includes(failure) && error.errors.includes(cleanup));
});
test('standalone verifier rejects non-macOS execution and escaping bundle names before mounting', async () => {
  await assert.rejects(verifyDmgSignature('/tmp/fixture.dmg', 'Worka.app', { platform: 'linux' }), /requires macOS/);
  for (const name of ['..', '.', '../Other.app', '']) await assert.rejects(verifyDmgSignature('/tmp/fixture.dmg', name, { platform: 'darwin' }), /bundle filename/);
});
