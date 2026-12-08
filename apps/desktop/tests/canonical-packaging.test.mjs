import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { packageMacos, releaseInputs } from '../scripts/package-macos.mjs';
import { packageWindows } from '../scripts/package-windows.mjs';
import { copyRuntimePayload } from '../scripts/runtime-payload.mjs';
import { assertCanonicalWorka, WORKA_PACKAGE_PATH } from '../scripts/canonical-worka.mjs';

// Native builder/signing/mount operations are recorded fixtures. File copying,
// canonicalization, edition comparisons and publishing inventories are real.
async function file(path, value) { await mkdir(dirname(path), { recursive: true }); await writeFile(path, value); }
async function fixture(t, platform, { edition = 'external', mutateApp, mutateMount } = {}) {
  const projectDir = await mkdtemp(join(tmpdir(), 'worka-canonical-package-'));
  t.after(() => rm(projectDir, { recursive: true, force: true }));
  const source = join(projectDir, '.runtime'), output = join(projectDir, 'output');
  const appPath = join(output, platform === 'darwin' ? 'mac-arm64/Worka.app' : 'win-unpacked');
  const resourcePath = app => join(app, platform === 'darwin' ? 'Contents/Resources/runtime' : 'resources/runtime');
  const runtime = resourcePath(appPath), calls = [];
  await file(join(projectDir, 'package.json'), JSON.stringify({ version: '1.2.3', build: { productName: 'Worka', directories: { output: 'output' }, mac: { identity: null } } }));
  await file(join(source, 'release.json'), JSON.stringify({ version: '1.2.3', edition, platform, arch: platform === 'darwin' ? 'arm64' : 'x64' }));
  await file(join(source, 'worka/package.json'), JSON.stringify({ name: '@realiz3r/worka', version: '1.2.3' }));
  await file(join(source, 'worka/dist/plugin.js'), 'export const version = "1.2.3";');
  await file(join(source, 'worka/LICENSE'), 'retained license');
  await mkdir(dirname(join(source, WORKA_PACKAGE_PATH)), { recursive: true });
  await symlink(process.platform === 'win32' ? join(source, 'worka') : '../../worka', join(source, WORKA_PACKAGE_PATH), process.platform === 'win32' ? 'junction' : 'dir');
  await file(join(source, 'agents.json'), JSON.stringify({ agents: [] }));
  if (edition === 'internal') {
    const auth = { hosts: [{ origin: 'https://example.test', clientId: 'fixture' }] };
    await file(join(source, 'worka/dist/market.json'), JSON.stringify({ catalogUrl: 'https://example.test/catalog.json' }));
    await file(join(source, 'worka/dist/internal-release.json'), JSON.stringify({ edition }));
    for (const path of ['worka/dist/github-auth.json', 'github-auth.json']) await file(join(source, path), JSON.stringify(auth));
    await file(join(source, 'agent-plugins/offline.tgz'), 'offline fixture');
    await file(join(source, 'agent-configs/defaults.json'), '{}');
    await file(join(source, 'agents.json'), JSON.stringify({ agents: [{ kind: 'plugin', archive: 'agent-plugins/offline.tgz', configDefaults: 'agent-configs/defaults.json' }] }));
  }
  const dmgPath = join(output, 'Worka-1.2.3.dmg');
  const options = { projectDir, platform, environment: {}, nativeUpdates: false,
    build: async options => {
      calls.push({ type: 'build', options });
      if (platform === 'win32' || options.mac?.[0] === 'dir') {
        await copyRuntimePayload(source, runtime, { dereference: platform === 'win32' || process.platform === 'win32' });
        await mutateApp?.(runtime);
      }
      if (platform === 'darwin') {
        if (options.mac[0] === 'dir') return [];
        await file(dmgPath, 'DMG fixture, not a native image');
        return [dmgPath];
      }
      await file(join(appPath, 'Worka.exe'), 'MZ fixture, not executable');
      const prefix = `Worka-1.2.3-${edition}-win-x64`;
      const files = [join(output, prefix + '.exe'), join(output, prefix + '.zip')];
      await file(files[0], 'MZ fixture, not an installer');
      await file(files[1], 'ZIP fixture, not an archive');
      return files;
    },
    run: async (command, args) => {
      calls.push({ type: 'run', command, args });
      if (args[0] === 'attach') {
        const mounted = join(args[4], 'Worka.app');
        await cp(appPath, mounted, { recursive: true });
        await mutateMount?.(resourcePath(mounted));
      }
      if (args[0] === 'detach') {
        for (const name of await readdir(args[1])) await rm(join(args[1], name), { recursive: true });
      }
    },
  };
  return { projectDir, source, output, appPath, runtime, calls, options };
}

for (const platform of ['darwin', 'win32']) {
  const pack = platform === 'darwin' ? packageMacos : packageWindows;
  test(`${platform}: packaging verifies one physical Worka and leaves its staging input unchanged`, async t => {
    const f = await fixture(t, platform);
    await pack(f.options);
    await assertCanonicalWorka(f.runtime);
    await assert.rejects(lstat(join(f.runtime, 'worka')), { code: 'ENOENT' });
    assert.equal(await readFile(join(f.runtime, WORKA_PACKAGE_PATH, 'LICENSE'), 'utf8'), 'retained license');
    assert.equal((await lstat(join(f.source, WORKA_PACKAGE_PATH))).isSymbolicLink(), true);
    assert.equal(JSON.parse(await readFile(join(f.source, 'worka/package.json'), 'utf8')).version, '1.2.3');
    if (platform === 'win32') assert.equal(JSON.parse(await readFile(join(f.output, 'windows-artifacts.json'), 'utf8')).files.length, 2);
    else assert.ok(f.calls.some(call => call.args?.[0] === '--verify'));
  });
  test(`${platform}: a leftover legacy directory is rejected before distribution`, async t => {
    const f = await fixture(t, platform, { mutateApp: runtime => file(join(runtime, 'worka/package.json'), '{"name":"@realiz3r/worka"}') });
    await assert.rejects(pack(f.options), /second Worka staging/);
    if (platform === 'darwin') assert.equal(f.calls.filter(call => call.type === 'build').length, 1);
    else await assert.rejects(lstat(join(f.output, 'windows-artifacts.json')), { code: 'ENOENT' });
  });
  test(`${platform}: a changed canonical version is rejected rather than compared to the discarded copy`, async t => {
    const f = await fixture(t, platform, { mutateApp: runtime => file(join(runtime, WORKA_PACKAGE_PATH, 'package.json'), '{"name":"@realiz3r/worka","version":"old"}') });
    await assert.rejects(pack(f.options), /edition inputs differ/);
  });
  test(`${platform}: internal configuration and offline agent inputs survive relocation`, async t => {
    const f = await fixture(t, platform, { edition: 'internal' });
    await pack(f.options);
    assert.deepEqual(await releaseInputs(f.runtime), await releaseInputs(f.source, join(f.source, 'worka')));
    assert.equal(await readFile(join(f.runtime, 'agent-plugins/offline.tgz'), 'utf8'), 'offline fixture');
  });
  test(`${platform}: an external payload cannot hide private market configuration under node_modules`, async t => {
    const f = await fixture(t, platform, { mutateApp: runtime => file(join(runtime, WORKA_PACKAGE_PATH, 'dist/market.json'), '{"catalogUrl":"https://example.test/private"}') });
    await assert.rejects(pack(f.options), /External runtime contains private/);
  });
}

test('mounted DMG input changes fail verification and still detach the fixture mount', async t => {
  const f = await fixture(t, 'darwin', { edition: 'internal', mutateMount: runtime => file(join(runtime, WORKA_PACKAGE_PATH, 'dist/market.json'), '{"catalogUrl":"https://example.test/changed"}') });
  await assert.rejects(packageMacos(f.options), /edition inputs differ/);
  assert.equal(f.calls.at(-1).args[0], 'detach');
  await assert.rejects(lstat(f.calls.at(-1).args[1]), { code: 'ENOENT' });
});

test('release input reading requires the actual Worka manifest and never silently falls back to staging', async t => {
  const f = await fixture(t, 'win32');
  await rm(join(f.source, WORKA_PACKAGE_PATH));
  await assert.rejects(releaseInputs(f.source), { code: 'ENOENT' });
  const expected = await releaseInputs(f.source, join(f.source, 'worka'));
  assert.equal(JSON.parse(expected.get('worka/package.json')).name, '@realiz3r/worka');
});
