import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink, realpath, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve, relative } from 'node:path';
import { copyRuntimePayload, deduplicateRuntimeDependencies, installedArchiveInputs, measureTree } from '../scripts/runtime-payload.mjs';

const roots = [];
const windows = process.platform === 'win32';
const macLinks = { skip: windows ? 'Relative file-link preservation is a macOS payload contract; Windows materializes junctions.' : false };
const directoryLink = (target, path) => symlink(windows ? resolve(dirname(path), target) : target, path, windows ? 'junction' : 'dir');
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() {
  const root = await realpath(await mkdtemp(resolve(tmpdir(), 'worka-payload-')));
  roots.push(root);
  const source = resolve(root, 'source'), target = resolve(root, 'target');
  await mkdir(source);
  return { root, source, target };
}
async function file(path, value) { await mkdir(dirname(path), { recursive: true }); await writeFile(path, value); }
async function manifest(path, value) { await file(path, JSON.stringify(value)); }
async function pkg(root, location, name, options = {}) {
  const path = resolve(root, location);
  const { code = `module.exports = { name: '${name}' };`, ...extra } = options;
  await manifest(resolve(path, 'package.json'), { name, version: '1.0.0', main: 'index.cjs', ...extra });
  await file(resolve(path, 'index.cjs'), code);
  await file(resolve(path, 'LICENSE'), 'A required license.\n');
  return path;
}
async function archive(root, { installed = true, optional = false, version = '1.0.0', name = 'plugin', path = 'packages/plugin.tgz' } = {}) {
  const bytes = Buffer.from('locked archive bytes');
  await file(resolve(root, path), bytes);
  if (installed) await pkg(root, `node_modules/${name}`, name, { version });
  await manifest(resolve(root, 'package-lock.json'), { lockfileVersion: 3, packages: {
    [`node_modules/${name}`]: { version: '1.0.0', resolved: `file:./${path}`, optional,
      integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}` },
  } });
  return bytes.length;
}
const missing = path => assert.rejects(lstat(path), { code: 'ENOENT' });

test('omits only installed exact archives; keeps preparation inputs, licenses and editable files', async () => {
  const { source, target } = await fixture();
  const bytes = await archive(source);
  await manifest(resolve(source, 'worka/package.json'), { name: '@realiz3r/worka' });
  await file(resolve(source, 'worka/sdk/types/index.d.ts'), 'export declare const x: string;');
  await file(resolve(source, 'worka/templates/note/view.tsx'), 'export default () => null;');
  const result = await copyRuntimePayload(source, target);
  assert.equal(result.archives.length, 1);
  assert.equal(result.removedFileBytes, bytes);
  await missing(resolve(target, 'packages'));
  assert.equal((await readFile(resolve(source, 'packages/plugin.tgz'))).length, bytes);
  assert.match(await readFile(resolve(target, 'node_modules/plugin/LICENSE'), 'utf8'), /required license/);
  assert.match(await readFile(resolve(target, 'node_modules/@realiz3r/worka/sdk/types/index.d.ts'), 'utf8'), /declare/);
  assert.match(await readFile(resolve(target, 'node_modules/@realiz3r/worka/templates/note/view.tsx'), 'utf8'), /default/);
});

test('retains offline on-demand archives even when they also appear in the lock', async () => {
  const { source, target } = await fixture();
  await archive(source);
  await manifest(resolve(source, 'agents.json'), { agents: [{ archive: 'packages/plugin.tgz' }] });
  await file(resolve(source, 'agent-plugins/offline.tgz'), 'offline');
  const result = await copyRuntimePayload(source, target);
  assert.equal(result.archives.length, 0);
  assert.equal(await readFile(resolve(target, 'agent-plugins/offline.tgz'), 'utf8'), 'offline');
  await lstat(resolve(target, 'packages/plugin.tgz'));
});

test('retains unknown archives and uninstalled optional packages', async () => {
  const { source, target } = await fixture();
  await archive(source, { installed: false, optional: true });
  await file(resolve(source, 'packages/unknown.tgz'), 'unknown');
  assert.deepEqual(await installedArchiveInputs(source), []);
  await copyRuntimePayload(source, target);
  await lstat(resolve(target, 'packages/plugin.tgz'));
  await lstat(resolve(target, 'packages/unknown.tgz'));
});

test('retains archives without an integrity receipt or with a different installed version', async () => {
  const { source } = await fixture();
  await archive(source, { version: '2.0.0' });
  assert.deepEqual(await installedArchiveInputs(source), []);
  await pkg(source, 'node_modules/plugin', 'plugin');
  const lock = JSON.parse(await readFile(resolve(source, 'package-lock.json'), 'utf8'));
  delete lock.packages['node_modules/plugin'].integrity;
  await manifest(resolve(source, 'package-lock.json'), lock);
  assert.deepEqual(await installedArchiveInputs(source), []);
});

test('fails on modified build archives instead of concealing an integrity mismatch', async () => {
  const { source, target } = await fixture();
  await archive(source);
  await file(resolve(source, 'packages/plugin.tgz'), 'changed');
  await assert.rejects(copyRuntimePayload(source, target), /changed after installation/);
  await missing(target);
});

test('retains a tarball referenced by a live relative link', macLinks, async () => {
  const { source, target } = await fixture();
  await archive(source);
  await symlink('packages/plugin.tgz', resolve(source, 'live.tgz'));
  const result = await copyRuntimePayload(source, target);
  assert.equal(result.archives.length, 0);
  assert.equal((await readFile(resolve(target, 'live.tgz'))).toString(), 'locked archive bytes');
});

test('deduplicates identical nested leaves without changing runtime resolution or licenses', async () => {
  const { source, target } = await fixture();
  await pkg(source, 'node_modules/shared', 'shared');
  await pkg(source, 'node_modules/parent', 'parent', { dependencies: { shared: '1.0.0' }, code: "module.exports = require('shared');" });
  await pkg(source, 'node_modules/parent/node_modules/shared', 'shared');
  const result = await copyRuntimePayload(source, target, { dereference: true });
  assert.equal(result.dependencies.length, 1);
  assert.ok(result.removedFileBytes > 0);
  await missing(resolve(target, 'node_modules/parent/node_modules/shared'));
  const require = createRequire(resolve(target, 'package.json'));
  assert.equal(require('parent'), require('shared'));
  await lstat(resolve(target, 'node_modules/shared/LICENSE'));
  await lstat(resolve(source, 'node_modules/parent/node_modules/shared/LICENSE'));
});

test('does not deduplicate modified packages even if name and version match', async () => {
  const { source } = await fixture();
  await pkg(source, 'node_modules/shared', 'shared');
  await pkg(source, 'node_modules/parent/node_modules/shared', 'shared', { code: 'module.exports = 2;' });
  assert.deepEqual(await deduplicateRuntimeDependencies(source), []);
});

test('does not change a nested package bound to a different peer', async () => {
  const { source } = await fixture();
  await pkg(source, 'node_modules/react', 'react', { version: '1.0.0' });
  await pkg(source, 'node_modules/parent/node_modules/react', 'react', { version: '2.0.0' });
  await pkg(source, 'node_modules/shared', 'shared', { peerDependencies: { react: '*' } });
  await pkg(source, 'node_modules/parent/node_modules/shared', 'shared', { peerDependencies: { react: '*' } });
  assert.deepEqual(await deduplicateRuntimeDependencies(source), []);
});

test('does not flatten private nested dependencies', async () => {
  const { source } = await fixture();
  await pkg(source, 'node_modules/shared', 'shared');
  await pkg(source, 'node_modules/parent/node_modules/shared', 'shared');
  await pkg(source, 'node_modules/parent/node_modules/shared/node_modules/private', 'private');
  assert.deepEqual(await deduplicateRuntimeDependencies(source), []);
});

test('uses the nearest ancestor, not a matching package hidden behind a different version', async () => {
  const { source } = await fixture();
  await pkg(source, 'node_modules/shared', 'shared');
  await pkg(source, 'node_modules/parent/node_modules/shared', 'shared', { version: '2.0.0' });
  await pkg(source, 'node_modules/parent/node_modules/child/node_modules/shared', 'shared');
  assert.deepEqual(await deduplicateRuntimeDependencies(source), []);
});

test('supports scoped packages and Worka local dependency roots', async () => {
  const { source, target } = await fixture();
  await pkg(source, 'node_modules/@scope/shared', '@scope/shared');
  await manifest(resolve(source, 'worka/package.json'), { name: '@realiz3r/worka' });
  await pkg(source, 'worka/node_modules/@scope/shared', '@scope/shared');
  const result = await copyRuntimePayload(source, target);
  assert.equal(result.dependencies.length, 1);
  assert.equal(createRequire(resolve(target, 'node_modules/@realiz3r/worka/package.json')).resolve('@scope/shared'), resolve(target, 'node_modules/@scope/shared/index.cjs'));
});

test('keeps different package types intact', async () => {
  const { source } = await fixture();
  await pkg(source, 'node_modules/shared', 'shared');
  await pkg(source, 'node_modules/parent/node_modules/shared', 'shared', { type: 'module' });
  assert.deepEqual(await deduplicateRuntimeDependencies(source), []);
});

test('retains internal aliases and aliases of aliases without claiming file-byte savings', macLinks, async () => {
  const { source, target } = await fixture();
  await pkg(source, 'node_modules/shared', 'shared');
  await pkg(source, 'node_modules/parent', 'parent');
  await mkdir(resolve(source, 'node_modules/parent/node_modules'));
  await directoryLink('../../shared', resolve(source, 'node_modules/parent/node_modules/shared'));
  await directoryLink('node_modules/parent/node_modules/shared', resolve(source, 'alias'));
  const result = await copyRuntimePayload(source, target);
  assert.equal(result.dependencies.length, 0);
  assert.equal(result.removedFileBytes, 0); // A link is not a second physical package.
  await lstat(resolve(target, 'node_modules/shared/package.json'));
  assert.equal(await realpath(resolve(target, 'alias')), resolve(target, 'node_modules/shared'));
});

test('rejects external links and directory cycles before copying', async () => {
  const a = await fixture();
  await file(resolve(a.root, 'secret/data'), 'must not ship');
  await directoryLink('../secret', resolve(a.source, 'external'));
  await assert.rejects(copyRuntimePayload(a.source, a.target, { dereference: true }), /External runtime link/);
  await missing(a.target);
  const b = await fixture();
  await directoryLink('.', resolve(b.source, 'loop'));
  await assert.rejects(copyRuntimePayload(b.source, b.target, { dereference: true }), /Cyclic runtime link/);
});

test('rejects source overlap, existing contents and destination aliases into the source', async () => {
  const { root, source, target } = await fixture();
  await assert.rejects(copyRuntimePayload(source, resolve(source, 'child')), /must not overlap/);
  await file(resolve(target, 'keep'), 'untouched');
  await assert.rejects(copyRuntimePayload(source, target), /must be empty/);
  assert.equal(await readFile(resolve(target, 'keep'), 'utf8'), 'untouched');
  await directoryLink(source, resolve(root, 'alias'));
  await assert.rejects(copyRuntimePayload(source, resolve(root, 'alias/new')), /must not overlap/);
});

test('measurement distinguishes file bytes from links and never follows links', async () => {
  const { source } = await fixture();
  await file(resolve(source, 'a/data'), '12345');
  await file(resolve(source, 'node_modules/example/index.js'), '1234');
  await file(resolve(source, 'node_modules/@scope/example/index.js'), '123');
  await directoryLink('a', resolve(source, 'alias'));
  const measured = await measureTree(source);
  assert.equal(measured.fileBytes, 12);
  assert.equal(measured.files, 3);
  assert.equal(measured.links, 1);
  assert.equal(measured.groups.a, 5);
  assert.deepEqual(measured.packages['node_modules/example'], { bytes: 4, files: 1 });
  assert.deepEqual(measured.packages['node_modules/@scope/example'], { bytes: 3, files: 1 });
});

test('repeated packaging is deterministic and leaves the frozen preparation tree unchanged', async () => {
  const { root, source, target } = await fixture();
  await archive(source);
  const before = await measureTree(source);
  const first = await copyRuntimePayload(source, target);
  const second = await copyRuntimePayload(source, resolve(root, 'second'));
  assert.deepEqual(first, second);
  assert.deepEqual(await measureTree(source), before);
});


test('keeps packages with executable shims and targets of other live links', async () => {
  const { source } = await fixture();
  await pkg(source, 'node_modules/tool', 'tool', { bin: { tool: 'index.cjs' } });
  await pkg(source, 'node_modules/parent/node_modules/tool', 'tool', { bin: { tool: 'index.cjs' } });
  await pkg(source, 'node_modules/shared', 'shared');
  await pkg(source, 'node_modules/parent/node_modules/shared', 'shared');
  await directoryLink('node_modules/parent/node_modules/shared', resolve(source, 'keep'));
  assert.deepEqual(await deduplicateRuntimeDependencies(source), []);
  assert.match(await readFile(resolve(source, 'keep/index.cjs'), 'utf8'), /shared/);
});

test('will not use an outside dependency as evidence for deduplication', async () => {
  const { root, source } = await fixture();
  const outside = await pkg(root, 'outside', 'peer');
  await mkdir(resolve(source, 'node_modules'), { recursive: true });
  await directoryLink(outside, resolve(source, 'node_modules/peer'));
  await pkg(source, 'node_modules/shared', 'shared', { peerDependencies: { peer: '*' } });
  await pkg(source, 'node_modules/parent/node_modules/shared', 'shared', { peerDependencies: { peer: '*' } });
  assert.deepEqual(await deduplicateRuntimeDependencies(source), []);
});


test('removes legacy standalone Node, npm, and pnpm trees while leaving non-package directories untouched', async () => {
  const { source, target } = await fixture();
  await pkg(source, 'node_modules/semver', 'semver');
  await pkg(source, 'connection-client', 'connection-client');
  await pkg(source, 'connection-client/node_modules/semver', 'semver');
  await file(resolve(source, 'bin/node'), 'standalone node');
  await file(resolve(source, 'NODE-LICENSE'), 'node license');
  await pkg(source, 'npm', 'npm');
  await pkg(source, 'node_modules/pnpm', 'pnpm');
  const result = await copyRuntimePayload(source, target);
  assert.equal(result.dependencies.length, 0);
  await lstat(resolve(target, 'connection-client/node_modules/semver/package.json'));
  await missing(resolve(target, 'bin/node'));
  await missing(resolve(target, 'NODE-LICENSE'));
  await missing(resolve(target, 'npm'));
  await missing(resolve(target, 'node_modules/pnpm'));
});


test('materializes internal directory junctions into a portable tree without carrying build-machine paths', async () => {
  const { source, target } = await fixture();
  const canonical = await pkg(source, 'worka', '@realiz3r/worka');
  await mkdir(resolve(source, 'node_modules/@realiz3r'), { recursive: true });
  await directoryLink(canonical, resolve(source, 'node_modules/@realiz3r/worka'));
  const result = await copyRuntimePayload(source, target, { dereference: true });
  assert.equal(result.runtime.links, 0);
  await missing(resolve(target, 'worka'));
  assert.ok(result.avoidedWorkaFileBytes > 0);
  assert.equal((await lstat(resolve(target, 'node_modules/@realiz3r/worka'))).isSymbolicLink(), false);
  assert.equal(await readFile(resolve(target, 'node_modules/@realiz3r/worka/LICENSE'), 'utf8'), 'A required license.\n');
  assert.equal((await lstat(resolve(source, 'node_modules/@realiz3r/worka'))).isSymbolicLink(), true);
});


test('keeps archives reachable through a directory alias, not only direct file links', async () => {
  const { source, target } = await fixture();
  await archive(source);
  await directoryLink('packages', resolve(source, 'live-archives'));
  const result = await copyRuntimePayload(source, target, { dereference: windows });
  assert.equal(result.archives.length, 0);
  assert.equal(await readFile(resolve(target, 'live-archives/plugin.tgz'), 'utf8'), 'locked archive bytes');
});

test('never removes third-party bundleDependencies or breaks a workaPrebuilt packagePaths inventory', async () => {
  const { source, target } = await fixture();
  await pkg(source, 'node_modules/relay-dsh-plugin-session-import', 'relay-dsh-plugin-session-import');
  await pkg(source, 'node_modules/dedupable-leaf', 'dedupable-leaf');
  await pkg(source, 'node_modules/relay-dsh-plugin-claude', 'relay-dsh-plugin-claude', {
    dependencies: { 'relay-dsh-plugin-session-import': '1.0.0', 'dedupable-leaf': '1.0.0' },
    bundleDependencies: ['relay-dsh-plugin-session-import'],
  });
  await pkg(source, 'node_modules/relay-dsh-plugin-claude/node_modules/relay-dsh-plugin-session-import', 'relay-dsh-plugin-session-import');
  await pkg(source, 'node_modules/relay-dsh-plugin-claude/node_modules/dedupable-leaf', 'dedupable-leaf');

  await pkg(source, 'node_modules/prebuilt-note', 'prebuilt-note', {
    dependencies: { 'dedupable-leaf': '1.0.0' },
    bundleDependencies: ['dedupable-leaf'],
    workaPrebuilt: {
      schemaVersion: 1,
      packages: 1,
      packagePaths: ['node_modules/dedupable-leaf'],
    },
  });
  await pkg(source, 'node_modules/prebuilt-note/node_modules/dedupable-leaf', 'dedupable-leaf');

  const result = await copyRuntimePayload(source, target, { dereference: true });
  assert.deepEqual(result.dependencies.map(item => item.path), [
    'node_modules/relay-dsh-plugin-claude/node_modules/dedupable-leaf',
  ]);
  await lstat(resolve(target, 'node_modules/relay-dsh-plugin-claude/node_modules/relay-dsh-plugin-session-import/package.json'));
  await lstat(resolve(target, 'node_modules/prebuilt-note/node_modules/dedupable-leaf/package.json'));
  await missing(resolve(target, 'node_modules/relay-dsh-plugin-claude/node_modules/dedupable-leaf'));
});

test('rewrites the shipped package-lock.json to match the canonicalized and deduplicated tree', async () => {
  const { source, target } = await fixture();
  await archive(source);
  await pkg(source, 'node_modules/shared', 'shared');
  await manifest(resolve(source, 'worka/package.json'), { name: '@realiz3r/worka', version: '1.2.3' });
  await pkg(source, 'worka/node_modules/shared', 'shared');
  await pkg(source, 'worka/node_modules/unique-only', 'unique-only');
  await mkdir(resolve(source, 'node_modules/@realiz3r'), { recursive: true });
  await directoryLink('../../worka', resolve(source, 'node_modules/@realiz3r/worka'));
  const lock = JSON.parse(await readFile(resolve(source, 'package-lock.json'), 'utf8'));
  lock.packages[''] = { name: 'rt', version: '1.2.3', dependencies: { '@realiz3r/worka': 'file:./worka', plugin: 'file:./packages/plugin.tgz' } };
  lock.packages['node_modules/@realiz3r/worka'] = { resolved: 'worka', link: true };
  lock.packages.worka = { name: '@realiz3r/worka', version: '1.2.3' };
  lock.packages['worka/node_modules/shared'] = { version: '1.0.0' };
  lock.packages['worka/node_modules/unique-only'] = { version: '1.0.0' };
  await manifest(resolve(source, 'package-lock.json'), lock);

  await copyRuntimePayload(source, target);
  const shipped = JSON.parse(await readFile(resolve(target, 'package-lock.json'), 'utf8'));
  assert.equal(shipped.packages.worka, undefined);
  assert.equal(shipped.packages['node_modules/@realiz3r/worka'].link, undefined);
  assert.equal(shipped.packages['node_modules/@realiz3r/worka'].version, '1.2.3');
  assert.equal(shipped.packages[''].dependencies['@realiz3r/worka'], '1.2.3');
  assert.equal(shipped.packages[''].dependencies.plugin, '1.0.0');
  assert.equal(shipped.packages['node_modules/plugin'].resolved, undefined);
  assert.equal(shipped.packages['worka/node_modules/shared'], undefined);
  assert.equal(shipped.packages['node_modules/@realiz3r/worka/node_modules/shared'], undefined);
  assert.deepEqual(shipped.packages['node_modules/@realiz3r/worka/node_modules/unique-only'], { version: '1.0.0' });
});

test('prunes non-authoring declarations, .ts sources, .md/test/docs/examples, off-platform packages, and sharp-wasm32 while keeping authoring types and licenses', async () => {
  const { source, target } = await fixture();
  await file(resolve(source, 'release.json'), JSON.stringify({ version: '1.0.0', platform: 'darwin', arch: 'arm64', edition: 'external' }));
  await manifest(resolve(source, 'worka/package.json'), { name: '@realiz3r/worka', version: '1.0.0' });
  await file(resolve(source, 'worka/sdk/runtime/types/index.d.ts'), 'export type Note = string;');
  await file(resolve(source, 'worka/templates/starter-note/view.tsx'), 'export default () => null;');
  await file(resolve(source, 'worka/AUTHORING.md'), '# Authoring');

  // Authoring type package: keep .d.ts, strip .ts source and non-license .md
  await pkg(source, 'node_modules/@types/react', '@types/react');
  await file(resolve(source, 'node_modules/@types/react/index.d.ts'), 'export namespace React {}');
  await file(resolve(source, 'node_modules/@types/react/README.md'), 'remove me');

  // The full note UI graph includes public and transitive declarations.
  for (const name of ['@adobe/spectrum-types', '@spectrum-icons/workflow', '@react-types/shared', '@internationalized/date', '@mermaid-js/parser', 'react-aria', 'react-stately', 'mermaid', 'type-fest', '@types/d3']) {
    await pkg(source, `node_modules/${name}`, name);
    await file(resolve(source, 'node_modules', name, 'index.d.ts'), `export type ${name.replace(/[^A-Za-z]/g, '')} = string;`);
  }

  // Non-authoring package: strip .d.ts, .ts, .map, README.md, and test/docs/examples dirs; keep .js and LICENSE/NOTICE
  await pkg(source, 'node_modules/openai', 'openai');
  await file(resolve(source, 'node_modules/openai/index.d.ts'), 'export class OpenAI {}');
  await file(resolve(source, 'node_modules/openai/src/client.ts'), 'export class Client {}');
  await file(resolve(source, 'node_modules/openai/index.cjs.map'), '{}');
  await file(resolve(source, 'node_modules/openai/README.md'), '# OpenAI');
  await file(resolve(source, 'node_modules/openai/NOTICE.md'), 'Notice kept');
  await file(resolve(source, 'node_modules/openai/test/spec.js'), 'test');
  await file(resolve(source, 'node_modules/openai/docs/guide.md'), 'docs');
  await file(resolve(source, 'node_modules/openai/examples/demo.js'), 'example');

  // Public library paths are consumed by note builds and dynamic diagrams.
  for (const [name, path] of [['mermaid', 'dist/mermaid.esm.min.mjs'], ['mermaid', 'dist/chunks/mermaid.esm/diagram.mjs'], ['elkjs', 'lib/elk.bundled.js'], ['elkjs', 'lib/elk-worker.js'], ['maplibre-gl', 'dist/maplibre-gl-dev.mjs'], ['cytoscape', 'dist/cytoscape.umd.js'], ['lucide-react', 'dynamic.d.ts']]) {
    const packageDir = resolve(source, 'node_modules', name);
    if (!await lstat(packageDir).catch(() => undefined)) await pkg(source, `node_modules/${name}`, name);
    await file(resolve(packageDir, path), 'required');
  }

  await file(resolve(source, 'node_modules/lucide-react/dynamic.d.ts'), '/** <img src="data:image/svg+xml;base64,AAAA" /> */\nexport declare const icon: string;');
  await file(resolve(source, 'node_modules/mermaid/dist/mermaid.js'), 'Unminified public UMD entry');
  await file(resolve(source, 'node_modules/mermaid/dist/mermaid.min.js'), 'minified');
  await file(resolve(source, 'node_modules/elkjs/lib/elk-worker.min.js'), 'min');
  await file(resolve(source, 'node_modules/mermaid/dist/mermaid.esm.mjs'), 'Unminified ESM');
  await file(resolve(source, 'node_modules/mermaid/dist/mermaid.esm.min.mjs'), 'min');
  for (const path of ['cytoscape.cjs.js', 'cytoscape.umd.js', 'cytoscape.esm.mjs']) await file(resolve(source, 'node_modules/cytoscape/dist', path), 'Unminified');
  await file(resolve(source, 'node_modules/cytoscape/dist/cytoscape.min.js'), 'min');
  await file(resolve(source, 'node_modules/cytoscape/dist/cytoscape.esm.min.mjs'), 'min');
  await file(resolve(source, 'node_modules/openai/.yarn/plugins/build.cjs'), 'development tool');
  await file(resolve(source, 'node_modules/openai/.github/workflows/ci.yml'), 'development workflow');
  await file(resolve(source, 'node_modules/@types/react/index.spec.d.ts'), 'test declarations');
  for (const arch of ['x64', 'arm64']) await file(resolve(source, `node_modules/node-pty/third_party/conpty/win10-${arch}/OpenConsole.exe`), arch);

  // DSH agent preset skills .md must be preserved
  await pkg(source, 'node_modules/@deepseek-ai/dsh-agent-preset', '@deepseek-ai/dsh-agent-preset');
  await file(resolve(source, 'node_modules/@deepseek-ai/dsh-agent-preset/skills/agent-experience/SKILL.md'), '# Skill');
  await file(resolve(source, 'node_modules/@deepseek-ai/dsh-agent-preset/README.md'), '# Remove');

  // Off-platform packages and prebuilds
  await pkg(source, 'node_modules/@deepseek-ai/dsh-win32-process', '@deepseek-ai/dsh-win32-process');
  await pkg(source, 'node_modules/linux-only', 'linux-only', { os: ['linux'] });
  await pkg(source, 'node_modules/node-pty', 'node-pty');
  await file(resolve(source, 'node_modules/node-pty/prebuilds/darwin-arm64/pty.node'), 'native');
  await file(resolve(source, 'node_modules/node-pty/prebuilds/win32-x64/conpty.pdb'), 'win-pdb');

  // Sharp native vs wasm32
  await pkg(source, 'node_modules/@img/sharp-darwin-arm64', '@img/sharp-darwin-arm64', { os: ['darwin'], cpu: ['arm64'] });
  await pkg(source, 'node_modules/@img/sharp-wasm32', '@img/sharp-wasm32');

  const result = await copyRuntimePayload(source, target);
  assert.ok(result.pruned.removedBytes > 0);
  assert.ok(result.pruned.removedFiles > 0);

  // Kept authoring & runtime files
  await lstat(resolve(target, 'node_modules/@realiz3r/worka/sdk/runtime/types/index.d.ts'));
  await lstat(resolve(target, 'node_modules/@realiz3r/worka/templates/starter-note/view.tsx'));
  await lstat(resolve(target, 'node_modules/@realiz3r/worka/AUTHORING.md'));
  await lstat(resolve(target, 'node_modules/@types/react/index.d.ts'));
  for (const name of ['@adobe/spectrum-types', '@spectrum-icons/workflow', '@react-types/shared', '@internationalized/date', '@mermaid-js/parser', 'react-aria', 'react-stately', 'mermaid', 'type-fest', '@types/d3'])
    await lstat(resolve(target, 'node_modules', name, 'index.d.ts'));

  await lstat(resolve(target, 'node_modules/openai/index.cjs'));
  await lstat(resolve(target, 'node_modules/openai/LICENSE'));
  await lstat(resolve(target, 'node_modules/openai/NOTICE.md'));
  await lstat(resolve(target, 'node_modules/@deepseek-ai/dsh-agent-preset/skills/agent-experience/SKILL.md'));
  await lstat(resolve(target, 'node_modules/node-pty/prebuilds/darwin-arm64/pty.node'));
  await lstat(resolve(target, 'node_modules/@img/sharp-darwin-arm64/index.cjs'));

  for (const [name, path] of [['mermaid', 'dist/mermaid.esm.min.mjs'], ['mermaid', 'dist/chunks/mermaid.esm/diagram.mjs'], ['elkjs', 'lib/elk.bundled.js'], ['elkjs', 'lib/elk-worker.js'], ['maplibre-gl', 'dist/maplibre-gl-dev.mjs'], ['cytoscape', 'dist/cytoscape.umd.js'], ['lucide-react', 'dynamic.d.ts']])
    await lstat(resolve(target, 'node_modules', name, path));
  const lucideTypes = await readFile(resolve(target, 'node_modules/lucide-react/dynamic.d.ts'), 'utf8');
  assert.ok(!lucideTypes.includes('base64'));
  assert.ok(lucideTypes.includes('export declare const icon: string;'));
  assert.equal(await readFile(resolve(target, 'node_modules/mermaid/dist/mermaid.js'), 'utf8'), 'minified');
  assert.equal(await readFile(resolve(target, 'node_modules/elkjs/lib/elk-worker.js'), 'utf8'), 'min');
  assert.equal(await readFile(resolve(target, 'node_modules/mermaid/dist/mermaid.esm.mjs'), 'utf8'), 'min');
  for (const path of ['cytoscape.cjs.js', 'cytoscape.umd.js']) assert.equal(await readFile(resolve(target, 'node_modules/cytoscape/dist', path), 'utf8'), 'min');
  assert.equal(await readFile(resolve(target, 'node_modules/cytoscape/dist/cytoscape.esm.mjs'), 'utf8'), 'min');

  // Removed files and packages
  await missing(resolve(target, 'node_modules/@types/react/README.md'));
  await missing(resolve(target, 'node_modules/@types/react/index.spec.d.ts'));
  await missing(resolve(target, 'node_modules/openai/.yarn'));
  await missing(resolve(target, 'node_modules/openai/.github'));
  await missing(resolve(target, 'node_modules/node-pty/third_party/conpty'));
  await missing(resolve(target, 'node_modules/openai/index.d.ts'));
  await missing(resolve(target, 'node_modules/openai/src/client.ts'));
  await missing(resolve(target, 'node_modules/openai/index.cjs.map'));
  await missing(resolve(target, 'node_modules/openai/README.md'));
  await missing(resolve(target, 'node_modules/openai/test'));
  await missing(resolve(target, 'node_modules/openai/docs'));
  await missing(resolve(target, 'node_modules/openai/examples'));
  await missing(resolve(target, 'node_modules/@deepseek-ai/dsh-agent-preset/README.md'));
  await missing(resolve(target, 'node_modules/@deepseek-ai/dsh-win32-process'));
  await missing(resolve(target, 'node_modules/linux-only'));
  await missing(resolve(target, 'node_modules/node-pty/prebuilds/win32-x64'));
  await missing(resolve(target, 'node_modules/@img/sharp-wasm32'));
});

test('omits the Mac-only WeChat runtime from Windows while preserving its release metadata', async () => {
  const { source, target } = await fixture();
  await file(resolve(source, 'release.json'), JSON.stringify({ version: '1.0.0', platform: 'win32', arch: 'x64', edition: 'external' }));
  await manifest(resolve(source, 'worka/package.json'), { name: '@realiz3r/worka', version: '1.0.0' });
  await file(resolve(source, 'worka/dist/providers/wechat/runtime/release.json'), JSON.stringify({ platform: 'darwin', arch: 'arm64' }));
  await file(resolve(source, 'worka/dist/providers/wechat/runtime/wechat-runtime-darwin-arm64.tar.gz'), 'Mac-only runtime');
  for (const arch of ['x64', 'arm64']) await file(resolve(source, `node_modules/node-pty/third_party/conpty/win10-${arch}/OpenConsole.exe`), arch);
  const result = await copyRuntimePayload(source, target, { dereference: true });
  assert.equal(result.pruned.removedBytes, Buffer.byteLength('Mac-only runtime') + Buffer.byteLength('arm64'));
  await missing(resolve(target, 'node_modules/@realiz3r/worka/dist/providers/wechat/runtime/wechat-runtime-darwin-arm64.tar.gz'));
  await lstat(resolve(target, 'node_modules/@realiz3r/worka/dist/providers/wechat/runtime/release.json'));
  await lstat(resolve(target, 'node_modules/node-pty/third_party/conpty/win10-x64/OpenConsole.exe'));
  await missing(resolve(target, 'node_modules/node-pty/third_party/conpty/win10-arm64'));
});

test('fails fast when optional-package hook targets have an unexpected upstream layout', async () => {
  const { root } = await fixture();
  const runtime = resolve(root, 'runtime');
  await file(resolve(runtime, 'release.json'), JSON.stringify({ version: '1.0.0', platform: 'darwin', arch: 'arm64', edition: 'external' }));
  await file(resolve(runtime, 'node_modules/@deepseek-ai/libreoffice-kit/lib/index.js'), 'export const unexpected = true;\n');
  const { pruneRuntimePayload } = await import('../scripts/runtime-payload.mjs');
  await assert.rejects(pruneRuntimePayload(runtime), /Optional-package seam mismatch/);
});
