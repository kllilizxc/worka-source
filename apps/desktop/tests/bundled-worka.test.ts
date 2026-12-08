import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { resolve, relative, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { initializeInstance } from '../src/instance';
import { resumeBundledWorka } from '../src/bundled-worka';
import { directoryLinkType } from '../src/platform';

import { desktopTestRuntime } from './desktop-test-runtime';

const runtime = await desktopTestRuntime();
const bundledPackage = resolve(runtime, 'node_modules/@realiz3r/worka');
async function fixture(version = '0.0.1-preview.3') {
  const root = await mkdtemp(resolve(tmpdir(), 'worka-bundled-upgrade-'));
  const instance = await initializeInstance(root, runtime, resolve(root, 'workspace'));
  const manifest = await Bun.file(resolve(instance.profile, 'package.json')).json();
  manifest.dependencies = { '@realiz3r/worka': 'file:./old-worka.tgz', 'example-extension': '1.0.0' };
  const before = JSON.stringify(manifest, null, 2) + '\n';
  await writeFile(resolve(instance.profile, 'package.json'), before);
  const installed = resolve(instance.profile, 'node_modules/@realiz3r/worka');
  await rm(installed); await mkdir(installed);
  const bundled = await Bun.file(resolve(bundledPackage, 'package.json')).json();
  await writeFile(resolve(installed, 'package.json'), JSON.stringify({ ...bundled, version, peerDependencies: { '@deepseek-ai/dsh': '0.1.5-rc.2' } }));
  await writeFile(resolve(installed, 'local-code.txt'), 'preserved original code');
  await mkdir(resolve(instance.profile, 'node_modules/example-extension'));
  await writeFile(resolve(instance.profile, 'node_modules/example-extension/marker'), 'preserved extension');
  await mkdir(resolve(root, 'dsh/workbench'), { recursive: true });
  await writeFile(resolve(root, 'dsh/workbench/notes.bin'), Buffer.from([0, 1, 255]));
  return { root, instance, manifest, before, installed, bundled };
}

test('App upgrade replaces an older host-incompatible Worka overlay and preserves data and extensions', async () => {
  const f = await fixture();
  try {
    const lock = "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      '@realiz3r/worka': {specifier: 'file:./old-worka.tgz', version: 'file:./old-worka.tgz'}\n      example-extension: {specifier: '1.0.0', version: '1.0.0'}\n";
    await writeFile(resolve(f.instance.profile, 'pnpm-lock.yaml'), lock);
    await initializeInstance(f.root, runtime, f.instance.workspace);
    expect(await realpath(f.installed)).toBe(await realpath(bundledPackage));
    const selected = await Bun.file(resolve(f.instance.profile, 'package.json')).json();
    expect(selected.dependencies).toEqual({ 'example-extension': '1.0.0' });
    const updatedLock = await readFile(resolve(f.instance.profile, 'pnpm-lock.yaml'), 'utf8');
    expect(updatedLock).not.toContain('@realiz3r/worka'); expect(updatedLock).toContain('example-extension');
    const [id] = await readdir(resolve(f.root, 'worka-bundle-backups'));
    expect(await readFile(resolve(f.root, 'worka-bundle-backups', id!, 'package.json'), 'utf8')).toBe(f.before);
    expect(await readFile(resolve(f.root, 'worka-bundle-backups', id!, 'pnpm-lock.yaml'), 'utf8')).toBe(lock);
    expect(await readFile(resolve(f.root, 'worka-bundle-backups', id!, 'worka/local-code.txt'), 'utf8')).toBe('preserved original code');
    await initializeInstance(f.root, runtime, f.instance.workspace);
    expect(await readdir(resolve(f.root, 'worka-bundle-backups'))).toEqual([id!]);
    expect(await readFile(resolve(f.instance.profile, 'node_modules/example-extension/marker'), 'utf8')).toBe('preserved extension');
    expect(await readFile(resolve(f.root, 'dsh/workbench/notes.bin'))).toEqual(Buffer.from([0, 1, 255]));
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('a newer incompatible Worka is rejected without a downgrade or profile mutation', async () => {
  const f = await fixture('999.0.0');
  try {
    await expect(initializeInstance(f.root, runtime, f.instance.workspace)).rejects.toThrow('DSH');
    expect(await readFile(resolve(f.instance.profile, 'package.json'), 'utf8')).toBe(f.before);
    expect(await readFile(resolve(f.installed, 'local-code.txt'), 'utf8')).toBe('preserved original code');
    expect(await Bun.file(resolve(f.root, 'worka-bundle-transition.json')).exists()).toBe(false);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('an interrupted bundle switch resumes after moving the old package; later manifest edits are protected', async () => {
  const f = await fixture();
  try {
    const id = randomUUID(), selected = structuredClone(f.manifest); delete selected.dependencies['@realiz3r/worka'];
    const backup = resolve(f.root, 'worka-bundle-backups', id);
    await mkdir(backup, { recursive: true }); await writeFile(resolve(backup, 'package.json'), f.before);
    const state = { id, version: f.bundled.version, dataVersion: f.bundled.workaDesktop.dataVersion, source: f.installed, before: f.before, after: JSON.stringify(selected) };
    await writeFile(resolve(f.root, 'worka-bundle-transition.json'), JSON.stringify(state));
    await rename(f.installed, resolve(backup, 'worka'));
    await writeFile(resolve(f.instance.profile, 'package.json'), '{}');
    await expect(resumeBundledWorka(f.root, runtime)).rejects.toThrow('已被修改');
    await writeFile(resolve(f.instance.profile, 'package.json'), f.before);
    await initializeInstance(f.root, runtime, f.instance.workspace);
    expect(await realpath(f.installed)).toBe(await realpath(bundledPackage));
    expect(await readFile(resolve(backup, 'worka/local-code.txt'), 'utf8')).toBe('preserved original code');
    expect(await Bun.file(resolve(f.root, 'worka-bundle-transition.json')).exists()).toBe(false);
    expect(await readFile(resolve(f.root, 'dsh/workbench/notes.bin'))).toEqual(Buffer.from([0, 1, 255]));
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('a linked preview is superseded while both the original source and saved link remain usable', async () => {
  const f = await fixture();
  try {
    const source = resolve(f.root, 'dsh/workbench/updates/preview/package');
    await mkdir(dirname(source), { recursive: true }); await rename(f.installed, source);
    await symlink(process.platform === 'win32' ? source : relative(dirname(f.installed), source), f.installed, directoryLinkType);
    await initializeInstance(f.root, runtime, f.instance.workspace);
    const [id] = await readdir(resolve(f.root, 'worka-bundle-backups'));
    expect(await realpath(resolve(f.root, 'worka-bundle-backups', id!, 'worka'))).toBe(await realpath(source));
    expect(await readFile(resolve(source, 'local-code.txt'), 'utf8')).toBe('preserved original code');
    expect(await realpath(f.installed)).toBe(await realpath(bundledPackage));
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

// Filesystem recovery does not need a prepared DSH runtime. Keep real version
// validation, but give these tests only the package metadata it reads.
async function recoveryFixture() {
  const root = await mkdtemp(resolve(tmpdir(), 'worka-bundle-recovery-'));
  const runtime = resolve(root, 'runtime'), profile = resolve(root, 'dsh/profiles/web');
  const installed = resolve(profile, 'node_modules/@realiz3r/worka'), source = resolve(root, 'preview/package');
  const bundledPackage = resolve(runtime, 'node_modules/@realiz3r/worka');
  for (const path of [bundledPackage, dirname(installed), source, resolve(root, 'dsh/workbench')]) await mkdir(path, { recursive: true });
  await symlink(dirname(createRequire(import.meta.url).resolve('semver/package.json')), resolve(runtime, 'node_modules/semver'), directoryLinkType);
  const bundled = { name: '@realiz3r/worka', version: '1.0.1', workaDesktop: { protocolVersion: 1, dataVersion: 1 } };
  await writeFile(resolve(runtime, 'release.json'), JSON.stringify({ node: process.versions.node, dataVersion: 1 }));
  await writeFile(resolve(bundledPackage, 'package.json'), JSON.stringify(bundled));
  const manifest: { dependencies: Record<string, string> } = { dependencies: { '@realiz3r/worka': 'file:./old-worka.tgz', 'example-extension': '1.0.0' } };
  const before = JSON.stringify(manifest);
  await writeFile(resolve(profile, 'package.json'), before);
  await writeFile(resolve(source, 'local-code.txt'), 'preserved original code');
  await writeFile(resolve(root, 'dsh/workbench/notes.bin'), Buffer.from([0, 1, 255]));
  await symlink(process.platform === 'win32' ? source : relative(dirname(installed), source), installed, directoryLinkType);
  return { root, runtime, profile, installed, source, bundledPackage, bundled, manifest, before };
}

for (const phase of ['old-link-moved', 'backup-link-staged', 'bundle-link-published', 'manifest-written']) test(`a linked bundle switch resumes after ${phase} without replacing existing junctions`, async () => {
  const f = await recoveryFixture();
  try {
    const id = randomUUID(), selected = structuredClone(f.manifest); delete selected.dependencies['@realiz3r/worka'];
    const backup = resolve(f.root, 'worka-bundle-backups', id), journal = resolve(f.root, 'worka-bundle-transition.json');
    await mkdir(backup, { recursive: true });
    const state = { id, version: f.bundled.version, dataVersion: f.bundled.workaDesktop.dataVersion, source: await realpath(f.source), before: f.before, after: JSON.stringify(selected) };
    await writeFile(journal, JSON.stringify(state));
    const saved = resolve(backup, 'worka');
    await rename(f.installed, saved);
    if (phase !== 'old-link-moved') {
      const staged = resolve(backup, 'worka.tmp');
      await symlink(state.source, staged, directoryLinkType); await rm(saved);
      if (phase !== 'backup-link-staged') {
        await rename(staged, saved); await symlink(f.bundledPackage, f.installed, directoryLinkType);
        if (phase === 'manifest-written') await writeFile(resolve(f.profile, 'package.json'), state.after);
      }
    }
    await resumeBundledWorka(f.root, f.runtime);
    expect(await realpath(saved)).toBe(await realpath(f.source));
    expect(await realpath(f.installed)).toBe(await realpath(f.bundledPackage));
    expect(await readFile(resolve(f.source, 'local-code.txt'), 'utf8')).toBe('preserved original code');
    expect(await Bun.file(resolve(f.profile, 'package.json')).json()).toEqual(selected);
    expect(await Bun.file(journal).exists()).toBe(false);
    expect(await readFile(resolve(f.root, 'dsh/workbench/notes.bin'))).toEqual(Buffer.from([0, 1, 255]));
    await resumeBundledWorka(f.root, f.runtime);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('bundle recovery preserves a separately changed installed link', async () => {
  const f = await recoveryFixture();
  try {
    const id = randomUUID(), selected = structuredClone(f.manifest); delete selected.dependencies['@realiz3r/worka'];
    const backup = resolve(f.root, 'worka-bundle-backups', id), journal = resolve(f.root, 'worka-bundle-transition.json');
    await mkdir(backup, { recursive: true });
    await writeFile(journal, JSON.stringify({ id, version: f.bundled.version, dataVersion: 1, source: await realpath(f.source), before: f.before, after: JSON.stringify(selected) }));
    await rename(f.installed, resolve(backup, 'worka'));
    const changed = resolve(f.root, 'changed'); await mkdir(changed);
    await symlink(changed, f.installed, directoryLinkType);
    await expect(resumeBundledWorka(f.root, f.runtime)).rejects.toThrow('安装目录已被修改');
    expect(await realpath(f.installed)).toBe(await realpath(changed));
    expect(await Bun.file(journal).exists()).toBe(true);
    expect(await readFile(resolve(f.profile, 'package.json'), 'utf8')).toBe(f.before);
    expect(await readFile(resolve(f.source, 'local-code.txt'), 'utf8')).toBe('preserved original code');
  } finally { await rm(f.root, { recursive: true, force: true }); }
});


test('App upgrade rebinds retained transitive core packages to the bundled runtime', async () => {
  const root = await mkdtemp(resolve(tmpdir(), 'worka-core-upgrade-'));
  try {
    const instance = await initializeInstance(root, runtime, resolve(root, 'workspace'));
    const old = resolve(root, 'old-pi-ai'); await mkdir(old);
    await writeFile(resolve(old, 'package.json'), JSON.stringify({name:'@deepseek-ai/dsh-llm-pi-ai',version:'0.2.0-rc.2'}));
    const installed = resolve(instance.profile, 'node_modules/@deepseek-ai/dsh-llm-pi-ai');
    await symlink(old, installed, directoryLinkType);
    await initializeInstance(root, runtime, instance.workspace);
    expect(await realpath(installed)).toBe(await realpath(resolve(runtime,'node_modules/@deepseek-ai/dsh-llm-pi-ai')));
    expect(JSON.parse(await readFile(resolve(old,'package.json'),'utf8')).version).toBe('0.2.0-rc.2');
  } finally { await rm(root, {recursive:true,force:true}); }
});
