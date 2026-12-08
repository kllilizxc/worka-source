import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { auditConnectionClient, clientSource, installConnectionClientBundle, productionEnvironment, verifyPE } from '../scripts/prepare-connection-client.ts';
import { writePackagingFixture } from './packaging-fixture.ts';

test('Windows client audit and handoff bind PE architecture, source, Go settings and target', async t => {
  const root = await mkdtemp(join(tmpdir(), 'worka-win-client-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = { platform: 'win32', arch: 'x64' };
  const source = join(root, 'source'), installed = join(root, 'installed');
  const receipt = await writePackagingFixture(source, target);
  assert.equal((await auditConnectionClient(source)).binary, 'bin/worka-tunnel.exe');
  await installConnectionClientBundle(source, installed, target);
  assert.equal((await auditConnectionClient(installed)).sha256, receipt.sha256);
  await assert.rejects(auditConnectionClient(source, clientSource, { platform: 'darwin', arch: 'arm64' }), /target mismatch/);
  const bytes = await readFile(join(source, receipt.binary));
  bytes.writeUInt16LE(0xaa64, 68);
  assert.throws(() => verifyPE(bytes), /win32\/x64 PE/);
  await writeFile(join(source, receipt.binary), bytes);
  await assert.rejects(auditConnectionClient(source), /win32\/x64 PE/);
});

test('Windows production environment selects a baseline x64 binary', () => {
  const env = productionEnvironment({ GOOS: 'linux', GOARCH: 'arm64', GOAMD64: 'v4', GOARM64: 'v9.0' }, { platform: 'win32', arch: 'x64' });
  assert.equal(env.GOOS, 'windows'); assert.equal(env.GOARCH, 'amd64');
  assert.equal(env.GOAMD64, 'v1'); assert.equal(env.GOARM64, ''); assert.equal(env.CGO_ENABLED, '0');
});
