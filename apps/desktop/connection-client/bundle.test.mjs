import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { auditConnectionClient, installConnectionClientBundle, prepareConnectionClient, sha256 } from '../scripts/prepare-connection-client.ts';
import { bundleOptions } from '../scripts/connection-client-bundle.ts';
import { writePackagingFixture } from './packaging-fixture.ts';

const cli = resolve(import.meta.dirname, '../scripts/connection-client-bundle.ts');
async function fixture(run) {
  const root = await mkdtemp(resolve(tmpdir(), 'worka-connection-bundle-'));
  try {
    const source = resolve(root, 'source'), destination = resolve(root, 'destination');
    const receipt = await writePackagingFixture(source);
    return await run({ root, source, destination, receipt });
  } finally { await rm(root, { recursive: true, force: true }); }
}
async function changeFixture(source, receipt) {
  // Vary unused fixture header bytes; this remains a non-executable audit fixture.
  const path = resolve(source, receipt.binary), bytes = await readFile(path);
  bytes[30] = 1;
  await writeFile(path, bytes);
  receipt.sha256 = sha256(bytes);
  const proofPath=resolve(source,'connection-client/carrier-provenance.json');const proof=JSON.parse(await readFile(proofPath,'utf8'));proof.binarySha256=receipt.sha256;await writeFile(proofPath,JSON.stringify(proof));
  await writeFile(resolve(source, 'connection-client.json'), JSON.stringify(receipt));
}

test('bundle CLI exports an allowlisted audit bundle and installs without Go', () => fixture(async ({ root, source, destination }) => {
  await writeFile(resolve(source, 'bin/worka-relay'), 'must not ship');
  await writeFile(resolve(source, 'credentials.json'), 'synthetic unrelated fixture');
  const bundle = resolve(root, 'bundle');
  const run = args => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8',
    env: { ...process.env, WORKA_GO_BINARY: resolve(root, 'compiler-does-not-exist') } });
  const exported = run(['export', '--from', source, '--to', bundle]);
  assert.equal(exported.status, 0, exported.stderr);
  assert.deepEqual((await readdir(bundle)).sort(), ['bin', 'connection-client', 'connection-client.json']);
  assert.deepEqual(await readdir(resolve(bundle, 'bin')), ['worka-tunnel']);
  await mkdir(destination);
  await writeFile(resolve(destination, 'unrelated-runtime-resource'), 'preserve me');
  const installed = run(['install', '--from', bundle, '--to', destination]);
  assert.equal(installed.status, 0, installed.stderr);
  const result = JSON.parse(installed.stdout);
  assert.equal(result.remoteConnectionBinary, resolve(destination, 'bin/worka-tunnel'));
  assert.equal(result.platform, 'darwin'); assert.equal(result.arch, 'arm64');
  assert.equal(result.sha256, JSON.parse(exported.stdout).sha256);
  assert.equal(await readFile(resolve(destination, 'unrelated-runtime-resource'), 'utf8'), 'preserve me');
  const audited = run(['audit', '--from', destination]);
  assert.equal(audited.status, 0, audited.stderr);
  assert.equal(JSON.parse(audited.stdout).sha256, result.sha256);
}));

test('prebuilt preparation bypasses the compiler but never falls back for a bad bundle', () => fixture(async ({ source, destination, receipt }) => {
  const oldGo = process.env.WORKA_GO_BINARY;
  process.env.WORKA_GO_BINARY = '/no-such-compiler';
  try {
    const prepared = await prepareConnectionClient(destination, { bundle: source });
    assert.equal(prepared.sha256, receipt.sha256);
    await writeFile(resolve(source, 'connection-client/source-lock.json'), '{}');
    await assert.rejects(prepareConnectionClient(destination, { bundle: source }), /Packaged connection source lock mismatch/);
    assert.equal((await auditConnectionClient(destination)).sha256, prepared.sha256);
    assert.equal((await readdir(destination)).includes('.connection-install'), false);
  } finally {
    if (oldGo === undefined) delete process.env.WORKA_GO_BINARY; else process.env.WORKA_GO_BINARY = oldGo;
  }
}));

test('bundle import preserves the existing client when replacement cannot be published', { skip: process.getuid?.() === 0 }, () => fixture(async ({ source, destination, receipt }) => {
  await installConnectionClientBundle(source, destination);
  const oldHash = receipt.sha256;
  await changeFixture(source, receipt);
  await chmod(resolve(destination, 'bin'), 0o500);
  try {
    await assert.rejects(installConnectionClientBundle(source, destination), { code: 'EACCES' });
    assert.equal((await auditConnectionClient(destination)).sha256, oldHash);
    assert.equal((await readdir(destination)).includes('.connection-install'), false);
  } finally { await chmod(resolve(destination, 'bin'), 0o755); }
  assert.equal((await installConnectionClientBundle(source, destination)).sha256, receipt.sha256);
}));

test('bundle import refuses a symlinked binary directory and an interrupted installation', () => fixture(async ({ root, source, destination }) => {
  const outside = resolve(root, 'outside');
  await mkdir(outside); await mkdir(destination);
  await symlink(outside, resolve(destination, 'bin'));
  await assert.rejects(installConnectionClientBundle(source, destination), /Expected real directory/);
  assert.deepEqual(await readdir(outside), []);
  await rm(resolve(destination, 'bin'));
  await mkdir(resolve(destination, '.connection-install'));
  await writeFile(resolve(destination, '.connection-install/previous-receipt'), 'preserve recovery evidence');
  await assert.rejects(installConnectionClientBundle(source, destination), /active or interrupted/);
  assert.equal(await readFile(resolve(destination, '.connection-install/previous-receipt'), 'utf8'), 'preserve recovery evidence');
}));

test('bundle CLI rejects URLs, missing paths and ambiguous flags without installation', () => {
  for (const args of [[], ['export', '--from', '/source'], ['install', '--from', 'https://example.test/client', '--to', '/output'],
    ['audit', '--from', '/source', '--to', '/output'], ['audit', '--from', '/source', '--from', '/other'],
    ['install', '--from', '/source', '--to', 'file:///output'], ['audit', '--from', '']]) {
    assert.throws(() => bundleOptions(args), /Usage|local filesystem|Duplicate/);
  }
});
