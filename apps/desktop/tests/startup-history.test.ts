import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { initializeInstance } from '../src/instance';

// Exercise the real shell initialization and filesystem boundaries without
// downloading DSH, running a host, opening business stores or calling a model.
async function put(path: string, value: string | Uint8Array) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, value);
}
async function runtimeAt(directory: string, version: string) {
  const runtime = join(directory, version);
  await put(join(runtime, 'release.json'), JSON.stringify({ version, dataVersion: 1, node: process.versions.node }));
  const manifest = JSON.stringify({ name: '@realiz3r/worka', version, peerDependencies: {}, workaDesktop: { protocolVersion: 1, dataVersion: 1 } });
  for (const name of ['@realiz3r/worka', 'relay-dsh-plugin-codex', 'relay-dsh-plugin-claude', '@deepseek-ai/dsh']) {
    await put(join(runtime, 'node_modules', name, 'package.json'), name === '@realiz3r/worka' ? manifest : JSON.stringify({ name, version }));
  }
  // Only the external profile-creation boundary is a fixture; all Worka modules
  // (including bundle selection and AgentRuntimes) are the production modules.
  const boot = join(runtime, 'node_modules/@deepseek-ai/dsh-app-boot');
  await put(join(boot, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-app-boot', main: 'index.cjs' }));
  await put(join(boot, 'index.cjs'), `
const fs = require('node:fs'), path = require('node:path');
exports.PROFILE_TEMPLATES = { web: { bundles: [] } };
exports.initProfile = (profile, bundles) => {
  const manifest = path.join(profile, 'package.json');
  if (!fs.existsSync(manifest)) fs.writeFileSync(manifest, JSON.stringify({ dsh: { profile: { bundles } } }));
};
`);
  return runtime;
}
async function fixture(run: (f: { directory: string; root: string; runtime: string; files: Map<string, Buffer> }) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'worka-startup-history-'));
  try {
    const root = join(directory, 'profile'), runtime = await runtimeAt(directory, '0.3.31');
    const files = new Map([
      [join(root, 'dsh/workbench/state.sqlite'), Buffer.from([0, 255, 1, 127])],
      [join(root, 'dsh/sessions/fixture.jsonl'), Buffer.from('{"version":99,"futureField":{"preserve":true}}\n')],
    ]);
    for (const [path, bytes] of files) await put(path, bytes);
    await run({ directory, root, runtime, files });
    for (const [path, bytes] of files) assert.deepEqual(await readFile(path), bytes, path);
  } finally { await rm(directory, { recursive: true, force: true }); }
}
async function absent(path: string) { await assert.rejects(readFile(path), { code: 'ENOENT' }); }

for (const [name, history] of [
  ['missing', undefined],
  ['newer App', '{"version":"999.0.0","dataVersion":1}'],
  ['newer declared format', '{"version":"999.0.0","dataVersion":999}'],
  ['malformed JSON', '{interrupted historical receipt'],
  ['invalid shape', 'null'],
  ['older App', '{"version":"0.1.0","dataVersion":1}'],
] as const) test(`startup ignores ${name} installation history without replacing it`, () => fixture(async ({ root, runtime }) => {
  const receipt = join(root, 'release.json');
  if (history !== undefined) await put(receipt, history);
  for (let attempt = 0; attempt < 2; attempt++) {
    const instance = await initializeInstance(root, runtime);
    assert.equal(instance.release.version, '0.3.31');
    const patch = JSON.parse(await readFile(instance.patch, 'utf8'));
    assert.equal(patch.find((entry: { id?: string }) => entry.id === 'workbench-sqlite').config.path, join(await realpath(join(root, 'dsh/workbench')), 'state.sqlite'));
    assert.equal(await realpath(join(instance.profile, 'node_modules/@realiz3r/worka')), await realpath(join(runtime, 'node_modules/@realiz3r/worka')));
    if (history === undefined) await absent(receipt);
    else assert.equal(await readFile(receipt, 'utf8'), history);
  }
}));

test('switching newer to older to newer bundles does not stamp or rewrite business data', () => fixture(async ({ directory, root, runtime }) => {
  const newer = await runtimeAt(directory, '0.4.0');
  const preferences = { workspace: join(root, 'workspace'), futureOption: { retain: true } };
  await put(join(root, 'preferences.json'), JSON.stringify(preferences));
  for (const selected of [newer, runtime, newer]) {
    const instance = await initializeInstance(root, selected);
    assert.equal(await realpath(join(instance.profile, 'node_modules/@realiz3r/worka')), await realpath(join(selected, 'node_modules/@realiz3r/worka')));
    assert.deepEqual(JSON.parse(await readFile(join(root, 'preferences.json'), 'utf8')), preferences);
    await absent(join(root, 'release.json'));
  }
}));

test('failure after link initialization cannot mark data as upgraded or block an older bundle', () => fixture(async ({ directory, root, runtime }) => {
  const newer = await runtimeAt(directory, '0.4.0');
  const patch = join(root, 'desktop.patch.json');
  await mkdir(patch, { recursive: true });
  await assert.rejects(initializeInstance(root, newer));
  await absent(join(root, 'release.json'));
  await rm(patch, { recursive: true });
  await initializeInstance(root, runtime);
  await absent(join(root, 'release.json'));
}));

test('invalid current runtime metadata is still an error, not historical compatibility', () => fixture(async ({ root, runtime }) => {
  await put(join(runtime, 'release.json'), '{invalid current runtime');
  await assert.rejects(initializeInstance(root, runtime), SyntaxError);
  await absent(join(root, 'release.json'));
}));

test('core package overrides still fail without being silently replaced', () => fixture(async ({ root, runtime }) => {
  const path = join(root, 'dsh/profiles/web/package.json');
  const manifest = JSON.stringify({ dependencies: { '@deepseek-ai/dsh': '0.0.1' } });
  await put(path, manifest);
  await assert.rejects(initializeInstance(root, runtime), /覆盖了应用内置组件/);
  assert.equal(await readFile(path, 'utf8'), manifest);
  await absent(join(root, 'release.json'));
}));

for (const contract of [{ protocolVersion: 999, dataVersion: 1 }, { protocolVersion: 1, dataVersion: 999 }]) {
  test(`installed Worka package contract ${JSON.stringify(contract)} is still rejected`, () => fixture(async ({ root, runtime }) => {
    const profile = join(root, 'dsh/profiles/web');
    const manifest = JSON.stringify({ dependencies: { '@realiz3r/worka': 'file:./overlay' } });
    await put(join(profile, 'package.json'), manifest);
    const installed = join(profile, 'node_modules/@realiz3r/worka/package.json');
    const overlay = JSON.stringify({ name: '@realiz3r/worka', version: '999.0.0', workaDesktop: contract });
    await put(installed, overlay);
    await assert.rejects(initializeInstance(root, runtime), /当前桌面运行环境不兼容/);
    assert.equal(await readFile(installed, 'utf8'), overlay);
    assert.equal(await readFile(join(profile, 'package.json'), 'utf8'), manifest);
    await absent(join(root, 'release.json'));
  }));
}
