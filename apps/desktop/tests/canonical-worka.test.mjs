import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { assertCanonicalWorka, canonicalizeWorkaCopy, planCanonicalWorka, WORKA_PACKAGE_PATH } from '../scripts/canonical-worka.mjs';
const roots = [];
const windows = process.platform === 'win32';
const macLinks = { skip: windows ? 'Mac relative-link preservation; Windows distributions materialize links.' : false };
const dirLink = (target, path) => symlink(windows ? resolve(dirname(path), target) : target, path, windows ? 'junction' : 'dir');
afterEach(async () => { for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true }); });
async function file(path, bytes) { await mkdir(dirname(path), { recursive: true }); await writeFile(path, bytes); }
async function fixture() {
  const root = await realpath(await mkdtemp(resolve(tmpdir(), 'worka-canonical-'))); roots.push(root);
  const source = resolve(root, 'source'), target = resolve(root, 'target');
  await file(resolve(source, 'worka/package.json'), JSON.stringify({ name: '@realiz3r/worka', version: '1.0.0', main: 'index.cjs' }));
  await file(resolve(source, 'worka/index.cjs'), "module.exports = require('shared');");
  await file(resolve(source, 'worka/LICENSE'), 'license');
  await file(resolve(source, 'node_modules/shared/package.json'), JSON.stringify({ name: 'shared', main: 'index.cjs' }));
  await file(resolve(source, 'node_modules/shared/index.cjs'), 'module.exports = { shared: true };');
  await mkdir(dirname(resolve(source, WORKA_PACKAGE_PATH)), { recursive: true });
  await dirLink('../../worka', resolve(source, WORKA_PACKAGE_PATH));
  return { root, source, target };
}
async function copy(source, target, dereference) {
  dereference ||= windows;
  const plan = await planCanonicalWorka(source);
  await cp(source, target, { recursive: true, dereference, verbatimSymlinks: !dereference,
    filter: path => !dereference || resolve(path) !== plan?.alias });
  const result = plan ? await canonicalizeWorkaCopy(target) : undefined;
  await assertCanonicalWorka(target);
  return result;
}
async function regularBytes(path) {
  let bytes = 0;
  for (const name of await readdir(path)) {
    const full = resolve(path, name), entry = await lstat(full);
    if (entry.isDirectory()) bytes += await regularBytes(full);
    else if (entry.isFile()) bytes += entry.size;
  }
  return bytes;
}

test('Windows materialization carries one physical package and preserves normal module resolution', async () => {
  const { source, target, root } = await fixture();
  const before = await regularBytes(source);
  const old = resolve(root, 'old-copy');
  await cp(source, old, { recursive: true, dereference: true });
  const workaBytes = await regularBytes(resolve(old, 'worka'));
  await copy(source, target, true);
  await assert.rejects(lstat(resolve(target, 'worka')), { code: 'ENOENT' });
  assert.equal((await lstat(resolve(target, WORKA_PACKAGE_PATH))).isSymbolicLink(), false);
  const require = createRequire(resolve(target, 'package.json'));
  assert.equal(require('@realiz3r/worka'), require('shared'));
  assert.equal(await regularBytes(old) - await regularBytes(target), workaBytes);
  assert.equal(await regularBytes(source), before);
  assert.equal(await realpath(resolve(source, WORKA_PACKAGE_PATH)), resolve(source, 'worka'));
});

test('Mac relocation rewrites relative links both inside and outside Worka', macLinks, async () => {
  const { source, target } = await fixture();
  await mkdir(resolve(source, 'worka/node_modules'));
  await symlink('../../node_modules/shared', resolve(source, 'worka/node_modules/shared'));
  await symlink('worka/LICENSE', resolve(source, 'license-link'));
  await symlink('license-link', resolve(source, 'license-chain'));
  await symlink('LICENSE', resolve(source, 'worka/local-link'));
  const result = await copy(source, target, false);
  assert.equal(result.rewrittenLinks, 2);
  assert.equal(await realpath(resolve(target, WORKA_PACKAGE_PATH, 'node_modules/shared')), resolve(target, 'node_modules/shared'));
  assert.equal(await readFile(resolve(target, 'license-chain'), 'utf8'), 'license');
  assert.equal(await readFile(resolve(target, WORKA_PACKAGE_PATH, 'local-link'), 'utf8'), 'license');
  assert.equal(createRequire(resolve(target, WORKA_PACKAGE_PATH, 'package.json'))('shared').shared, true);
});

test('canonical-only trees remain canonical; no fallback staging directory is created', async () => {
  const { source, target, root } = await fixture();
  await copy(source, target, false);
  assert.equal(await planCanonicalWorka(target), undefined);
  const second = resolve(root, 'second');
  await copy(target, second, false);
  assert.deepEqual(await assertCanonicalWorka(second), await assertCanonicalWorka(target));
  await assert.rejects(lstat(resolve(second, 'worka')), { code: 'ENOENT' });
});

test('refuses a second physical Worka instead of choosing one silently', async () => {
  const { source } = await fixture();
  await rm(resolve(source, WORKA_PACKAGE_PATH));
  await file(resolve(source, WORKA_PACKAGE_PATH, 'package.json'), '{"name":"@realiz3r/worka","version":"other"}');
  await assert.rejects(planCanonicalWorka(source), /conflicting physical/);
});

test('refuses an alias to another internal package or to an external path', async () => {
  const { source, root } = await fixture();
  await rm(resolve(source, WORKA_PACKAGE_PATH));
  await dirLink('../shared', resolve(source, WORKA_PACKAGE_PATH));
  await assert.rejects(planCanonicalWorka(source));
  await rm(resolve(source, WORKA_PACKAGE_PATH));
  await file(resolve(root, 'outside/package.json'), '{"name":"@realiz3r/worka"}');
  await dirLink(resolve(root, 'outside'), resolve(source, WORKA_PACKAGE_PATH));
  await assert.rejects(planCanonicalWorka(source), /conflicting physical/);
});

test('rejects the wrong package identity before any copy mutation', async () => {
  const { source, target } = await fixture();
  await file(resolve(source, 'worka/package.json'), '{"name":"another-package"}');
  await assert.rejects(copy(source, target, false), /wrong identity/);
  await assert.rejects(lstat(target), { code: 'ENOENT' });
});

test('rejects linked canonical parent directories', async () => {
  const { source, root } = await fixture();
  await rm(resolve(source, 'node_modules/@realiz3r'), { recursive: true });
  await mkdir(resolve(root, 'scope'));
  await dirLink(resolve(root, 'scope'), resolve(source, 'node_modules/@realiz3r'));
  await assert.rejects(planCanonicalWorka(source), /parents must be real/);
});

test('rejects unsafe copied links before relocating Worka', macLinks, async () => {
  const { source, target, root } = await fixture();
  const plan = await planCanonicalWorka(source);
  await cp(source, target, { recursive: true, verbatimSymlinks: true, filter: p => p !== plan.alias });
  await file(resolve(root, 'outside'), 'private');
  await symlink('../../outside', resolve(target, 'worka/outside'));
  await assert.rejects(canonicalizeWorkaCopy(target), /external or absolute/);
  await lstat(resolve(target, 'worka/package.json'));
  await assert.rejects(lstat(resolve(target, WORKA_PACKAGE_PATH)), { code: 'ENOENT' });
});

test('final assertion rejects leftover legacy paths and linked canonical packages', async () => {
  const { source, target } = await fixture();
  await assert.rejects(assertCanonicalWorka(source), /second Worka staging/);
  await copy(source, target, false);
  await dirLink(WORKA_PACKAGE_PATH, resolve(target, 'worka'));
  await assert.rejects(assertCanonicalWorka(target), /second Worka staging/);
});

test('standalone valid staged Worka can be relocated without inventing package contents', async () => {
  const { source, target } = await fixture();
  await rm(resolve(source, WORKA_PACKAGE_PATH));
  await copy(source, target, false);
  assert.equal(await readFile(resolve(target, WORKA_PACKAGE_PATH, 'LICENSE'), 'utf8'), 'license');
});

test('a generic non-Worka fixture has no relocation plan', async () => {
  const root = await realpath(await mkdtemp(resolve(tmpdir(), 'worka-canonical-'))); roots.push(root);
  assert.equal(await planCanonicalWorka(root), undefined);
  assert.equal(await canonicalizeWorkaCopy(root), undefined);
  await assert.rejects(assertCanonicalWorka(root), /requires one real/);
});


test('relocation cannot add a shadow dependency ancestor to Worka resolution', async () => {
  const { source, target } = await fixture();
  await file(resolve(source, 'node_modules/@realiz3r/node_modules/shared/package.json'), '{"name":"shared","main":"index.cjs"}');
  await file(resolve(source, 'node_modules/@realiz3r/node_modules/shared/index.cjs'), 'module.exports = "wrong instance";');
  assert.equal(createRequire(resolve(source, 'worka/package.json'))('shared').shared, true);
  await assert.rejects(copy(source, target, true), /shadow dependency tree/);
  await assert.rejects(lstat(target), { code: 'ENOENT' });
});


test('Mac links through the package alias stay valid while the alias becomes a real directory', macLinks, async () => {
  const { source, target } = await fixture();
  await symlink(WORKA_PACKAGE_PATH + '/LICENSE', resolve(source, 'package-license'));
  await symlink('package-license', resolve(source, 'package-license-chain'));
  await copy(source, target, false);
  assert.equal(await readFile(resolve(target, 'package-license-chain'), 'utf8'), 'license');
  assert.equal((await lstat(resolve(target, WORKA_PACKAGE_PATH))).isSymbolicLink(), false);
  await assert.rejects(lstat(resolve(target, 'worka')), { code: 'ENOENT' });
});
