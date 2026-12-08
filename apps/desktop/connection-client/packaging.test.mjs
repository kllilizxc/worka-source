import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { chmod, cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { auditConnectionClient, clientSource, productionEnvironment, readBinaryBuildInfo, sha256, verifyClientSource, verifyMachO } from '../scripts/prepare-connection-client.ts';
import { writePackagingFixture } from './packaging-fixture.ts';

async function fixture(run) {
  const root = await mkdtemp(resolve(tmpdir(), 'worka-connection-audit-'));
  try { return await run(root, await writePackagingFixture(root)); }
  finally { await rm(root, { recursive: true, force: true }); }
}

test('imported client sources, module pin and MIT license match exact blob hashes', async () => {
  const source = await verifyClientSource();
  assert.equal(source.upstream.revision, '7d13cc77ae8a489cae5f1d86d86091d27764fee2');
});

test('production environment forbids test transport, inherited tags and Go experiments', () => {
  for (const env of [{ TUNWG_TEST_LOCALHOST: 'true' }, { TUNWG_TEST_LOCALHOST: 'false' }, { GOFLAGS: '-tags=worka_local_test' }, { GOEXPERIMENT: 'anything' }]) {
    assert.throws(() => productionEnvironment(env), /forbidden|Unset/);
  }
  const env = productionEnvironment({ GOOS: 'linux', GOARCH: 'amd64', GOARM64: 'v9.0', CGO_ENABLED: '1', GOWORK: '/tmp/go.work', GOTOOLCHAIN: 'auto' });
  assert.equal(env.GOOS, 'darwin'); assert.equal(env.GOARCH, 'arm64'); assert.equal(env.CGO_ENABLED, '0');
  assert.equal(env.GOWORK, 'off'); assert.equal(env.GOENV, 'off'); assert.equal(env.GOTOOLCHAIN, 'local');
  assert.equal(env.GOARM64, 'v8.0'); assert.equal(env.GOTELEMETRY, 'off');
});

test('source audit rejects changed imports and accidentally added test transport', async () => {
  const root = await mkdtemp(resolve(tmpdir(), 'worka-connection-source-'));
  try {
    await cp(clientSource, root, { recursive: true });
    await writeFile(resolve(root, 'cmd/worka-tunnel/localtest.go'), '//go:build worka_local_test\n');
    await assert.rejects(verifyClientSource(root), /Only the pinned production/);
    await rm(resolve(root, 'cmd/worka-tunnel/localtest.go'));
    await writeFile(resolve(root, 'go.mod'), 'module modified\n');
    await assert.rejects(verifyClientSource(root), /integrity mismatch: go.mod/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('byte-layout fixture exercises read-only audit, not executable validation', () => fixture(async root => {
  const receipt = await auditConnectionClient(root);
  assert.equal(receipt.platform, 'darwin'); assert.equal(receipt.arch, 'arm64');
}));

test('audit rejects missing binary, receipt, notice or provenance', async () => {
  for (const missing of ['bin/worka-tunnel', 'connection-client.json', 'connection-client/source-lock.json', 'connection-client/carrier-provenance.json', 'connection-client/licenses/github.com_tiann_tunwg-LICENSE']) {
    await fixture(async root => {
      await rm(resolve(root, missing));
      await assert.rejects(auditConnectionClient(root), /ENOENT/);
    });
  }
});

test('audit binds artifact hash and embedded build settings to its receipt', async () => {
  await fixture(async root => {
    const path = resolve(root, 'bin/worka-tunnel'), bytes = await readFile(path); bytes[30] = 1;
    await writeFile(path, bytes);
    await assert.rejects(auditConnectionClient(root), /integrity mismatch/);
  });
  await fixture(async (root, receipt) => {
    receipt.build.tags = ['worka_local_test'];
    await writeFile(resolve(root, 'connection-client.json'), JSON.stringify(receipt));
    await assert.rejects(auditConnectionClient(root), /Non-production/);
  });
  await fixture(async (root, receipt) => {
    const path = resolve(root, 'bin/worka-tunnel');
    const bytes = Buffer.from((await readFile(path)).toString('latin1').replace('GOARCH=arm64', 'GOARCH=amd64'), 'latin1');
    receipt.sha256 = sha256(bytes); await writeFile(path, bytes);
    const proofPath=resolve(root,'connection-client/carrier-provenance.json');const proof=JSON.parse(await readFile(proofPath,'utf8'));proof.binarySha256=receipt.sha256;await writeFile(proofPath,JSON.stringify(proof));
    await writeFile(resolve(root, 'connection-client.json'), JSON.stringify(receipt));
    await assert.rejects(auditConnectionClient(root), /Missing connection client build setting: GOARCH/);
  });
});

test('audit rejects wrong architecture, missing Go metadata, mode and symlinks', async () => {
  assert.throws(() => verifyMachO(Buffer.from('#!/bin/sh\nexit 0\n')), /Mach-O/);
  assert.throws(() => readBinaryBuildInfo(Buffer.alloc(64)), /Go build information/);
  await fixture(async root => {
    const path = resolve(root, 'bin/worka-tunnel'), bytes = await readFile(path);
    bytes.writeUInt32LE(0x01000007, 4); await writeFile(path, bytes);
    await assert.rejects(auditConnectionClient(root), /Mach-O/);
  });
  await fixture(async root => {
    await chmod(resolve(root, 'bin/worka-tunnel'), 0o644);
    await assert.rejects(auditConnectionClient(root), /not executable/);
  });
  await fixture(async root => {
    const path = resolve(root, 'bin/worka-tunnel');
    await cp(path, resolve(root, 'other')); await rm(path); await symlink('../other', path);
    await assert.rejects(auditConnectionClient(root), /regular file/);
  });
});

test('audit rejects extra packaged connection source and missing dependency notices', async () => {
  await fixture(async root => {
    await writeFile(resolve(root, 'connection-client/localtest.go'), 'never ship');
    await assert.rejects(auditConnectionClient(root), /Unexpected connection/);
  });
  await fixture(async (root, receipt) => {
    receipt.licenses = receipt.licenses.filter(item => item.module !== 'github.com/tiann/tunwg');
    await writeFile(resolve(root, 'connection-client.json'), JSON.stringify(receipt));
    await assert.rejects(auditConnectionClient(root), /Missing connection client licenses/);
  });
});

test('autocrlf checkout preserves the pinned client source hashes', async () => {
  const root = await mkdtemp(resolve(tmpdir(), 'worka-client-line-endings-'));
  try {
    await cp(resolve(clientSource, '../../..', '.gitattributes'), resolve(root, '.gitattributes'));
    const copied = resolve(root, 'apps/desktop/connection-client');
    await cp(clientSource, copied, { recursive: true });
    const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=true', ...args], { cwd: root, stdio: 'pipe' });
    git('init', '--quiet'); git('add', '.gitattributes', 'apps');
    await rm(copied, { recursive: true }); git('checkout-index', '--all');
    assert.equal((await verifyClientSource(copied)).upstream.revision, '7d13cc77ae8a489cae5f1d86d86091d27764fee2');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('audit binds framed carrier source evidence and rejects a legacy compiler graph', async()=>{
  await fixture(async root=>{
    const path=resolve(root,'connection-client/carrier-provenance.json');
    const proof=JSON.parse(await readFile(path,'utf8'));proof.carrier.overlaySha256['relay_framed.go']='0'.repeat(64);
    await writeFile(path,JSON.stringify(proof));
    await assert.rejects(auditConnectionClient(root),/carrier provenance integrity/);
  });
  await fixture(async(root,receipt)=>{
    const path=resolve(root,'bin/worka-tunnel'), proofPath=resolve(root,'connection-client/carrier-provenance.json');
    const bytes=Buffer.from((await readFile(path)).toString('latin1').replace('./.worka-carrier-upstream','./.other-carrier-upstream'),'latin1');
    receipt.sha256=sha256(bytes);await writeFile(path,bytes);
    const proof=JSON.parse(await readFile(proofPath,'utf8'));proof.binarySha256=receipt.sha256;
    await writeFile(proofPath,JSON.stringify(proof));await writeFile(resolve(root,'connection-client.json'),JSON.stringify(receipt));
    await assert.rejects(auditConnectionClient(root),/pinned Go source/);
  });
});

test('optional client audit retains receipt and source checks and rejects a bundled executable', () => fixture(async (root, receipt) => {
  await assert.rejects(auditConnectionClient(root, undefined, undefined, {optionalBinary:true}), /must not be bundled/);
  await rm(resolve(root, 'bin/worka-tunnel'));
  assert.equal((await auditConnectionClient(root, undefined, undefined, {optionalBinary:true})).sha256, receipt.sha256);
  receipt.sourceLockSha256 = '0'.repeat(64);
  await writeFile(resolve(root, 'connection-client.json'), JSON.stringify(receipt));
  await assert.rejects(auditConnectionClient(root, undefined, undefined, {optionalBinary:true}), /integrity mismatch/);
}));
