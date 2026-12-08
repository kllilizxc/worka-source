import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { packageWindows } from '../scripts/package-windows.mjs';
import { copyWindowsRuntime } from '../scripts/windows-runtime-links.ts';
import { auditReleasePayload } from '../../../scripts/release-audit.mjs';

async function fixture(t, { mutate, artifacts, fail, edition = 'external' } = {}) {
  const projectDir = await mkdtemp(join(tmpdir(), 'worka-windows-package-'));
  t.after(() => rm(projectDir, { recursive: true, force: true }));
  const output = join(projectDir, 'output'), runtime = join(projectDir, '.runtime');
  await mkdir(join(runtime, 'worka/dist'), { recursive: true });
  await mkdir(join(runtime, 'node_modules/@realiz3r'), { recursive: true });
  await writeFile(join(runtime, 'worka/package.json'), '{"name":"@realiz3r/worka","version":"1.2.3"}');
  await symlink(join(runtime, 'worka'), join(runtime, 'node_modules/@realiz3r/worka'), process.platform === 'win32' ? 'junction' : 'dir');
  await mkdir(output);
  await writeFile(join(projectDir, 'package.json'), JSON.stringify({ version: '1.2.3', build: { productName: 'Worka', directories: { output: 'output' } } }));
  await writeFile(join(runtime, 'release.json'), JSON.stringify({ edition, platform: 'win32', arch: 'x64' }));
  await writeFile(join(runtime, 'agents.json'), '{"agents":[]}');
  const prefix = `Worka-1.2.3-${edition}-win-x64`;
  const files = [join(output, prefix + '.exe'), join(output, prefix + '.zip')];
  const calls = [];
  const options = { projectDir, platform: 'win32', build: async value => {
    calls.push(value); if (fail) throw new Error('builder failed');
    await copyWindowsRuntime(runtime, join(output, 'win-unpacked/resources/runtime'));
    const source = await readFile(join(runtime, 'app-updates.json'), 'utf8').then(JSON.parse, () => undefined);
    if (source) {
      const { requiresAuth: _requiresAuth, windowsDeltaPublicKey: _windowsDeltaPublicKey, ...feed } = source;
      await writeFile(join(output, 'win-unpacked/resources/app-update.yml'),
        JSON.stringify({ ...feed, updaterCacheDirName: 'worka-updater' }));
    }
    await writeFile(join(output, 'win-unpacked/Worka.exe'), 'MZ fixture, not executable');
    await writeFile(files[0], 'MZ installer fixture, not executable');
    await writeFile(files[1], 'ZIP fixture, not executable');
    await mutate?.(join(output, 'win-unpacked/resources/runtime'));
    return artifacts ?? files;
  } };
  return { options, output, runtime, calls, files };
}

test('Windows packaging returns this build’s installer, ZIP and verified hashes', async t => {
  const f = await fixture(t), result = await packageWindows(f.options);
  assert.deepEqual(result.files, f.files);
  assert.deepEqual(f.calls[0].win, ['nsis', 'zip']); assert.equal(f.calls[0].x64, true);
  assert.equal(f.calls[0].publish, 'never');
  assert.equal(f.calls[0].config.publish, null);
  const inventory = JSON.parse(await readFile(join(f.output, 'windows-artifacts.json'), 'utf8'));
  assert.equal(inventory.platform, 'win32'); assert.equal(inventory.files.length, 2);
  for (const [i, file] of f.files.entries()) {
    assert.equal(inventory.files[i].sha256, createHash('sha256').update(await readFile(file)).digest('hex'));
  }
});

test('Windows packaging rejects a truncated installer before writing its inventory', async t => {
  const f = await fixture(t, { mutate: () => writeFile(f.files[0], 'M') });
  await assert.rejects(packageWindows(f.options), /missing its PE header/);
  await assert.rejects(readFile(join(f.output, 'windows-artifacts.json')), /ENOENT/);
});

test('Windows packaging fails before building on WSL or with a macOS runtime', async t => {
  const f = await fixture(t);
  await assert.rejects(packageWindows({ ...f.options, platform: 'linux' }), /native Windows/);
  await writeFile(join(f.runtime, 'release.json'), JSON.stringify({ edition: 'external', platform: 'darwin', arch: 'arm64' }));
  await assert.rejects(packageWindows(f.options), /win32\/x64 runtime/);
  assert.equal(f.calls.length, 0);
});

test('Windows packaging rejects changed edition inputs and stale/missing output', async t => {
  const changed = await fixture(t, { mutate: runtime => writeFile(join(runtime, 'release.json'), '{"edition":"internal"}') });
  await assert.rejects(packageWindows(changed.options), /Internal runtime|edition inputs/);
  const missing = await fixture(t, { artifacts: [] });
  await assert.rejects(packageWindows(missing.options), /Expected this build/);
  const failed = await fixture(t, { fail: true });
  await writeFile(join(failed.output, 'windows-artifacts.json'), '{"stale":true}');
  await assert.rejects(packageWindows(failed.options), /builder failed/);
  await assert.rejects(readFile(join(failed.output, 'windows-artifacts.json')), /ENOENT/);
});

test('Windows preview rejects an unsupported macOS auto-update source', async t => {
  const f = await fixture(t);
  await writeFile(join(f.runtime, 'app-updates.json'), JSON.stringify({ provider: 'github', host: 'github.com', owner: 'example', repo: 'worka' }));
  await assert.rejects(packageWindows(f.options), /explicit native NSIS release source/);
  assert.equal(f.calls.length, 0);
});


test('explicit Windows release produces matching latest.yml and checksums', async t => {
  const f = await fixture(t);
  const windowsDeltaPublicKey = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const source = { provider: 'github', host: 'github.com', owner: 'example', repo: 'worka', windowsDeltaPublicKey };
  await writeFile(join(f.runtime, 'app-updates.json'), JSON.stringify(source));
  const result = await packageWindows({ ...f.options, nativeUpdates: true });
  const update = join(f.output, 'latest.yml');
  assert.ok(result.files.includes(update));
  const content = await readFile(update, 'utf8');
  const installer = await readFile(f.files[0]);
  const expected = createHash('sha512').update(installer).digest('base64');
  assert.match(content, /version: 1\.2\.3/);
  assert.match(content, /workaEdition: external/);
  assert.ok(content.includes(expected));
  const inventory = JSON.parse(await readFile(join(f.output, 'windows-artifacts.json'), 'utf8'));
  assert.equal(inventory.files.length, 3);
  assert.equal(inventory.files.at(-1).sha256, createHash('sha256').update(content).digest('hex'));
});

test('Windows packages the final internal configuration and manifest through the live Worka link', async t => {
  const f = await fixture(t, { edition: 'internal' });
  const market = { catalogUrl: 'https://example.test/api/v3/repos/example/market/contents/catalog-v4.jsonl' };
  const auth = { hosts: [{ origin: 'https://example.test', clientId: 'fixture', archiveOrigins: [] }] };
  await writeFile(join(f.runtime, 'worka/dist/market.json'), JSON.stringify(market));
  for (const path of ['github-auth.json', 'worka/dist/github-auth.json']) await writeFile(join(f.runtime, path), JSON.stringify(auth));
  await writeFile(join(f.runtime, 'worka/dist/internal-release.json'), '{"edition":"internal"}');
  await mkdir(join(f.runtime, 'agent-plugins'));
  await writeFile(join(f.runtime, 'agent-plugins/provider.tgz'), 'archive fixture');
  await writeFile(join(f.runtime, 'agents.json'), JSON.stringify({ agents: [{ kind: 'plugin', archive: 'agent-plugins/provider.tgz' }] }));
  const manifest = { name: '@realiz3r/worka', version: '1.2.3', workaUpdates: { registry: 'https://example.test/npm/' } };
  await writeFile(join(f.runtime, 'worka/package.json'), JSON.stringify(manifest));
  const { appPath } = await packageWindows(f.options);
  const loaded = join(appPath, 'resources/runtime/node_modules/@realiz3r/worka');
  assert.deepEqual(JSON.parse(await readFile(join(loaded, 'dist/market.json'), 'utf8')), market);
  assert.deepEqual(JSON.parse(await readFile(join(loaded, 'dist/github-auth.json'), 'utf8')), auth);
  assert.deepEqual(JSON.parse(await readFile(join(loaded, 'package.json'), 'utf8')), manifest);
  assert.equal((await lstat(loaded)).isSymbolicLink(), false);
  await assert.rejects(lstat(join(appPath, 'resources/runtime/worka')), { code: 'ENOENT' });
  assert.equal((await lstat(join(f.runtime, 'node_modules/@realiz3r/worka'))).isSymbolicLink(), true);
});

test('Windows rejects stale edition inputs in the package actually loaded by the profile', async t => {
  const staleManifest = await fixture(t, { mutate: runtime => writeFile(join(runtime, 'node_modules/@realiz3r/worka/package.json'), '{"name":"@realiz3r/worka","version":"old"}') });
  await assert.rejects(packageWindows(staleManifest.options), /edition inputs/);
  const leakedMarket = await fixture(t, { mutate: runtime => writeFile(join(runtime, 'node_modules/@realiz3r/worka/dist/market.json'), '{"catalogUrl":"https://example.test/internal"}') });
  await assert.rejects(packageWindows(leakedMarket.options), /External runtime contains private/);
});

test('only prepared Windows audits permit contained absolute links; packaged output stays portable', async t => {
  const f = await fixture(t);
  const prepared = { allowDependencies: true, preparedWindowsRuntime: true };
  await auditReleasePayload(f.runtime, prepared);
  await assert.rejects(auditReleasePayload(f.runtime, { allowDependencies: true }), /external symlink/);
  const packaged = join(f.output, 'portable-runtime');
  await copyWindowsRuntime(f.runtime, packaged);
  await auditReleasePayload(packaged, { allowDependencies: true });
  await symlink(join(packaged, 'node_modules/@realiz3r/worka'), join(packaged, 'absolute-link'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(auditReleasePayload(packaged, { allowDependencies: true }), /external symlink/);
  await writeFile(join(f.runtime, 'release.json'), '{"platform":"darwin","arch":"arm64"}');
  await assert.rejects(auditReleasePayload(f.runtime, prepared), /win32\/x64 runtime/);
  await writeFile(join(f.runtime, 'release.json'), '{"platform":"win32","arch":"x64"}');
  await symlink(f.output, join(f.runtime, 'outside'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(auditReleasePayload(f.runtime, prepared), /external symlink/);
  await assert.rejects(copyWindowsRuntime(f.runtime, join(f.output, 'rejected')), /External runtime link/);
});
