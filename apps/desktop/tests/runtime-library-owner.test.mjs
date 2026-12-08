import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { assertDesktopCompatibility, DesktopCompatibilityError } from '../../../src/updates/desktop-compatibility.ts';
import { resumeBundledWorka, selectBundledWorka } from '../src/bundled-worka.ts';
import { Maintenance } from '../src/maintenance.ts';

const require = createRequire(import.meta.url);
const semverSource = dirname(require.resolve('semver/package.json'));
const roots = [];
const WORKA = '@realiz3r/worka';
const linkType = process.platform === 'win32' ? 'junction' : 'dir';
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function json(path, value) { await mkdir(dirname(path), { recursive: true }); await writeFile(path, JSON.stringify(value)); }
async function readJson(path) { return JSON.parse(await readFile(path, 'utf8')); }
async function library(path, code) {
  await json(resolve(path, 'package.json'), { name: path.split(/[\\/]/).at(-1), version: '1.0.0', main: 'index.cjs' });
  await writeFile(resolve(path, 'index.cjs'), code);
}
async function fixture({ poisonNpm = false, version = '1.2.3' } = {}) {
  const root = await realpath(await mkdtemp(resolve(tmpdir(), 'worka-library-owner-'))); roots.push(root);
  const runtime = resolve(root, 'runtime'), data = resolve(root, 'data'), worka = resolve(runtime, 'node_modules', WORKA);
  const profile = resolve(data, 'dsh/profiles/web');
  const manifest = { name: WORKA, version, type: 'module', workaDesktop: { protocolVersion: 1, dataVersion: 1 },
    engines: { node: '>=24.0.0' }, dependencies: { semver: '^7', yaml: '^2' }, peerDependencies: { '@deepseek-ai/dsh': '^1.0.0' } };
  await json(resolve(runtime, 'release.json'), { version, node: '24.14.1', dataVersion: 1, edition: 'external' });
  await json(resolve(worka, 'package.json'), manifest);
  await json(resolve(runtime, 'node_modules/@deepseek-ai/dsh/package.json'), { name: '@deepseek-ai/dsh', version: '1.0.2' });
  await cp(semverSource, resolve(worka, 'node_modules/semver'), { recursive: true });
  // A binding fixture, not a YAML-parser acceptance test. JSON is valid YAML;
  // this fixture makes it observable which distribution supplied the parser.
  await library(resolve(worka, 'node_modules/yaml'), 'exports.parse = JSON.parse; exports.stringify = value => JSON.stringify(value);');
  if (poisonNpm) {
    for (const name of ['semver', 'yaml']) await library(resolve(runtime, 'npm/node_modules', name), `throw Error('npm-private-${name}-loaded');`);
  }
  await mkdir(profile, { recursive: true });
  return { root, runtime, data, profile, worka, manifest };
}
async function previous(f, version = '1.0.0') {
  const directory = resolve(f.root, 'previous');
  await json(resolve(directory, 'package.json'), { ...f.manifest, version });
  await writeFile(resolve(directory, 'user-source.txt'), 'keep previous package');
  await mkdir(resolve(f.profile, 'node_modules/@realiz3r'), { recursive: true });
  await symlink(directory, resolve(f.profile, 'node_modules', WORKA), linkType);
  const profile = { dependencies: { [WORKA]: 'file:' + directory, unrelated: '1.0.0' } };
  await json(resolve(f.profile, 'package.json'), profile);
  return { directory, profile };
}
const component = expected => error => error instanceof DesktopCompatibilityError && error.component === expected;

test('compatibility resolves declared nested Worka dependencies when npm is absent', async () => {
  const f = await fixture();
  await assert.rejects(lstat(resolve(f.runtime, 'npm')), { code: 'ENOENT' });
  await assertDesktopCompatibility(f.manifest, f.runtime);
});

test('npm-private versions cannot shadow the declared Worka semver library', async () => {
  const f = await fixture({ poisonNpm: true });
  await assertDesktopCompatibility(f.manifest, f.runtime);
});

test('rejects an invalid Worka version after resolver relocation', async () => {
  const f = await fixture();
  await assert.rejects(assertDesktopCompatibility({ ...f.manifest, version: 'invalid' }, f.runtime), component('node'));
});

test('retains the Node engine compatibility check', async () => {
  const f = await fixture();
  await assert.rejects(assertDesktopCompatibility({ ...f.manifest, engines: { node: '>=25' } }, f.runtime), component('node'));
});

test('retains the data generation compatibility check', async () => {
  const f = await fixture();
  await assert.rejects(assertDesktopCompatibility({ ...f.manifest, workaDesktop: { protocolVersion: 1, dataVersion: 2 } }, f.runtime), component('protocol'));
});

test('retains the protocol compatibility check', async () => {
  const f = await fixture();
  await assert.rejects(assertDesktopCompatibility({ ...f.manifest, workaDesktop: { protocolVersion: 2, dataVersion: 1 } }, f.runtime), component('protocol'));
});

test('retains the shared DSH peer version check', async () => {
  const f = await fixture();
  await assert.rejects(assertDesktopCompatibility({ ...f.manifest, peerDependencies: { '@deepseek-ai/dsh': '^2.0.0' } }, f.runtime), component('host'));
});

test('missing shared DSH peer files are not treated as compatible', async () => {
  const f = await fixture();
  await rm(resolve(f.runtime, 'node_modules/@deepseek-ai/dsh'), { recursive: true });
  await assert.rejects(assertDesktopCompatibility(f.manifest, f.runtime), { code: 'ENOENT' });
});

test('declared nested libraries take precedence over an unrelated hoisted version', async () => {
  const f = await fixture();
  await library(resolve(f.runtime, 'node_modules/semver'), "throw Error('unrelated-hoisted-semver');");
  await assertDesktopCompatibility(f.manifest, f.runtime);
});

test('ordinary hoisted declared libraries still resolve', async () => {
  const f = await fixture();
  await cp(resolve(f.worka, 'node_modules/semver'), resolve(f.runtime, 'node_modules/semver'), { recursive: true });
  await rm(resolve(f.worka, 'node_modules/semver'), { recursive: true });
  await assertDesktopCompatibility(f.manifest, f.runtime);
});

test('selects bundled Worka without npm, retaining the old package and unrelated dependencies', async () => {
  const f = await fixture(), old = await previous(f);
  const selected = await selectBundledWorka(f.data, f.runtime, old.profile);
  assert.deepEqual(selected.dependencies, { unrelated: '1.0.0' });
  assert.equal(await realpath(resolve(f.profile, 'node_modules', WORKA)), f.worka);
  assert.equal(await readFile(resolve(old.directory, 'user-source.txt'), 'utf8'), 'keep previous package');
  const backups = await readdir(resolve(f.data, 'worka-bundle-backups'));
  assert.equal(backups.length, 1);
  assert.equal(await realpath(resolve(f.data, 'worka-bundle-backups', backups[0], 'worka')), old.directory);
  await assert.rejects(lstat(resolve(f.data, 'worka-bundle-transition.json')), { code: 'ENOENT' });
});

test('bundle selection and lock rewriting ignore npm-private semver and yaml', async () => {
  const f = await fixture({ poisonNpm: true }), old = await previous(f);
  const lock = { importers: { '.': { dependencies: { [WORKA]: { version: 'file:previous' }, unrelated: { version: '1.0.0' } } } }, packages: { preserved: {} } };
  await json(resolve(f.profile, 'pnpm-lock.yaml'), lock);
  await selectBundledWorka(f.data, f.runtime, old.profile);
  const actual = await readJson(resolve(f.profile, 'pnpm-lock.yaml'));
  assert.deepEqual(actual.importers['.'].dependencies, { unrelated: { version: '1.0.0' } });
  assert.deepEqual(actual.packages, lock.packages);
  const [id] = await readdir(resolve(f.data, 'worka-bundle-backups'));
  assert.deepEqual(await readJson(resolve(f.data, 'worka-bundle-backups', id, 'pnpm-lock.yaml')), lock);
});

test('a newer compatible user Worka remains selected instead of being downgraded', async () => {
  const f = await fixture(), old = await previous(f, '2.0.0');
  const selected = await selectBundledWorka(f.data, f.runtime, old.profile);
  assert.deepEqual(selected, old.profile);
  assert.equal(await realpath(resolve(f.profile, 'node_modules', WORKA)), old.directory);
  await assert.rejects(lstat(resolve(f.data, 'worka-bundle-backups')), { code: 'ENOENT' });
});

test('no profile override is a no-op even without installed runtime libraries', async () => {
  const f = await fixture();
  await rm(resolve(f.worka, 'node_modules'), { recursive: true });
  const manifest = { dependencies: { unrelated: '1.0.0' } };
  assert.equal(await selectBundledWorka(f.data, f.runtime, manifest), manifest);
});

test('resumes a persisted transition without an npm distribution', async () => {
  const f = await fixture(), old = await previous(f);
  const before = await readFile(resolve(f.profile, 'package.json'), 'utf8');
  const after = JSON.stringify({ dependencies: { unrelated: '1.0.0' } });
  const id = randomUUID();
  await mkdir(resolve(f.data, 'worka-bundle-backups', id), { recursive: true });
  await json(resolve(f.data, 'worka-bundle-transition.json'), { id, version: '1.2.3', dataVersion: 1, source: old.directory, before, after });
  await resumeBundledWorka(f.data, f.runtime);
  assert.equal(await readFile(resolve(f.profile, 'package.json'), 'utf8'), after);
  assert.equal(await realpath(resolve(f.profile, 'node_modules', WORKA)), f.worka);
  assert.equal(await realpath(resolve(f.data, 'worka-bundle-backups', id, 'worka')), old.directory);
});

test('resume still rejects a concurrently modified profile and retains its receipt', async () => {
  const f = await fixture(), old = await previous(f);
  const id = randomUUID(), journal = resolve(f.data, 'worka-bundle-transition.json');
  await json(journal, { id, version: '1.2.3', dataVersion: 1, source: old.directory, before: '{}', after: '{"dependencies":{}}' });
  await assert.rejects(resumeBundledWorka(f.data, f.runtime), /切换期间安装清单/);
  assert.equal(await realpath(resolve(f.profile, 'node_modules', WORKA)), old.directory);
  assert.equal((await readJson(journal)).id, id);
});


test('App update preparation uses the Worka YAML library and preserves recovery material', async () => {
  const f = await fixture({ poisonNpm: true }), old = await previous(f);
  const dataRoot = resolve(f.data, 'dsh/workbench');
  await mkdir(dataRoot, { recursive: true });
  await writeFile(resolve(dataRoot, 'business.json'), '{"keep":true}');
  const lock = { importers: { '.': { dependencies: { [WORKA]: { version: 'file:previous' }, unrelated: { version: '1.0.0' } } } } };
  await json(resolve(f.profile, 'pnpm-lock.yaml'), lock);
  const maintenance = new Maintenance(f.data, f.runtime, () => ({}), () => {});
  const id = randomUUID();
  await maintenance.prepareApp(id, '1.2.3');
  const journal = await readJson(maintenance.journal);
  assert.equal(journal.roundId, id);
  assert.equal(journal.started, false);
  assert.deepEqual(await readJson(resolve(journal.plan.backup, 'profile/package.json')), old.profile);
  assert.deepEqual(await readJson(resolve(journal.plan.backup, 'profile/pnpm-lock.yaml')), lock);
  assert.equal(await readFile(resolve(journal.plan.backup, 'data/business.json'), 'utf8'), '{"keep":true}');
  assert.deepEqual((await readJson(resolve(f.profile, 'pnpm-lock.yaml'))).importers['.'].dependencies, { unrelated: { version: '1.0.0' } });
  assert.equal(await realpath(resolve(f.profile, 'node_modules', WORKA)), f.worka);
});

test('App update preparation does not require npm or a profile lockfile', async () => {
  const f = await fixture(); await previous(f);
  await mkdir(resolve(f.data, 'dsh/workbench'), { recursive: true });
  const maintenance = new Maintenance(f.data, f.runtime, () => ({}), () => {});
  await maintenance.prepareApp(randomUUID(), '1.2.3');
  assert.deepEqual((await readJson(resolve(f.profile, 'package.json'))).dependencies, { unrelated: '1.0.0' });
  assert.equal(await realpath(resolve(f.profile, 'node_modules', WORKA)), f.worka);
  await assert.rejects(lstat(resolve(f.runtime, 'npm')), { code: 'ENOENT' });
});

test('an invalid lock still fails while retaining the original profile backup', async () => {
  const f = await fixture(), old = await previous(f);
  await mkdir(resolve(f.data, 'dsh/workbench'), { recursive: true });
  await writeFile(resolve(f.profile, 'pnpm-lock.yaml'), 'invalid binding fixture');
  const maintenance = new Maintenance(f.data, f.runtime, () => ({}), () => {});
  await assert.rejects(maintenance.prepareApp(randomUUID(), '1.2.3'), SyntaxError);
  const journal = await readJson(maintenance.journal);
  assert.deepEqual(await readJson(resolve(journal.plan.backup, 'profile/package.json')), old.profile);
  assert.equal(await readFile(resolve(journal.plan.backup, 'profile/pnpm-lock.yaml'), 'utf8'), 'invalid binding fixture');
});
