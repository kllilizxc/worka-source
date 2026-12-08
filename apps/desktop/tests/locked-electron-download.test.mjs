import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { lockedElectronDownload } from '../scripts/locked-electron-download.mjs';

const version = '44.4.3';
const checksums = {
  [`electron-v${version}-darwin-arm64.zip`]: 'a'.repeat(64),
  [`electron-v${version}-win32-x64.zip`]: 'b'.repeat(64),
};
async function fixture(t, { pin = version, installed = version, hashes = checksums } = {}) {
  const directory = await mkdtemp(resolve(tmpdir(), 'locked-electron-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(resolve(directory, 'node_modules/electron'), { recursive: true });
  await writeFile(resolve(directory, 'package.json'), JSON.stringify({ devDependencies: { electron: pin } }));
  await writeFile(resolve(directory, 'node_modules/electron/package.json'), JSON.stringify({ name: 'electron', version: installed }));
  await writeFile(resolve(directory, 'node_modules/electron/checksums.json'), JSON.stringify(hashes));
  return directory;
}

test('uses the installed pinned checksums for both release targets without disabling validation', async t => {
  const directory = await fixture(t);
  for (const [platform, arch] of [['darwin', 'arm64'], ['win32', 'x64']])
    assert.deepEqual(await lockedElectronDownload(directory, { platform, arch }), { force: false, checksums });
});

test('rejects ranges and an installed version that differs from the desktop pin', async t => {
  for (const pin of ['^44.4.3', '~44.4.3', 'latest', 'file:../electron'])
    await assert.rejects(lockedElectronDownload(await fixture(t, { pin })), /exact Electron version pin/);
  await assert.rejects(lockedElectronDownload(await fixture(t, { installed: '44.4.2' })), /does not match the desktop pin/);
});

test('rejects invalid checksum maps and missing target archives', async t => {
  for (const hashes of [null, [], {}, { archive: 123 }, { archive: 'wrong' }, { '../archive.zip': 'a'.repeat(64) }])
    await assert.rejects(lockedElectronDownload(await fixture(t, { hashes })), /checksums are invalid/);
  const directory = await fixture(t, { hashes: { 'electron-api.json': 'a'.repeat(64) } });
  await assert.rejects(lockedElectronDownload(directory, { platform: 'darwin', arch: 'arm64' }), /do not contain electron-v44\.4\.3-darwin-arm64\.zip/);
});

test('the pinned builder passes checksums through its real framework and download conversions', async t => {
  const desktop = resolve(import.meta.dirname, '..');
  const require = createRequire(resolve(desktop, 'package.json'));
  const builderRequire = createRequire(require.resolve('app-builder-lib/package.json'));
  const manifest = JSON.parse(await readFile(resolve(desktop, 'package.json'), 'utf8'));
  const lock = JSON.parse(await readFile(resolve(desktop, 'package-lock.json'), 'utf8'));
  assert.equal(builderRequire('./package.json').version, manifest.devDependencies['electron-builder']);
  assert.equal(builderRequire('@electron/get/package.json').version,
    lock.packages['node_modules/app-builder-lib/node_modules/@electron/get'].version);
  const get = builderRequire('@electron/get');
  const { createElectronFrameworkSupport } = builderRequire('./out/electron/ElectronFramework.js');
  const stop = new Error('intercept the actual download without network or extraction');
  let received;
  t.mock.method(get, 'downloadArtifact', async options => { received = options; throw stop; });
  const directory = await fixture(t);
  for (const [platform, arch] of [['darwin', 'arm64'], ['win32', 'x64']]) {
    const electronDownload = await lockedElectronDownload(directory, { platform, arch });
    for (const discriminator of [true, false]) {
      received = undefined;
      const config = { electronVersion: version, electronDownload: discriminator ? electronDownload : { checksums: electronDownload.checksums } };
      const packager = { config, projectDir: directory, appInfo: { type: 'module' }, info: { getWorkspaceRoot: async () => directory } };
      const framework = await createElectronFrameworkSupport(config, packager);
      await assert.rejects(framework.prepareApplicationStageDirectory({
        packager, platformName: platform, arch, version, appOutDir: resolve(directory, 'output'),
      }), error => error === stop);
      assert.equal(received.artifactName, 'electron');
      assert.equal(received.version, version);
      assert.equal(received.platform, platform);
      assert.equal(received.arch, arch);
      if (discriminator) {
        assert.deepEqual(received.checksums, checksums);
        assert.equal(received.force, false);
        assert.notEqual(received.unsafelyDisableChecksums, true);
      } else {
        // Control: the same actual pipeline drops a checksums-only legacy config.
        assert.equal(received.checksums, undefined);
      }
    }
  }
});
