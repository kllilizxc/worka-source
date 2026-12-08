import { expect, test } from 'bun:test';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { addRuntimeExtensions, applyRuntimePackages, stageRuntimePackages } from '../scripts/runtime-packages';

test('a copied runtime installs its fixed local archive without the builder directory', async () => {
  const home = await mkdtemp(resolve(tmpdir(), 'worka-runtime-archive-'));
  try {
    const source = resolve(home, 'builder/package'), runtime = resolve(home, 'runtime');
    await mkdir(source, { recursive: true }); await mkdir(runtime);
    await writeFile(resolve(source, 'package.json'), JSON.stringify({ name: 'worka-relocation-fixture', version: '1.0.0', main: 'index.js' }));
    await writeFile(resolve(source, 'index.js'), 'module.exports = "fixed archive";');
    const archive = resolve(home, 'builder/replacement.tgz');
    expect(await Bun.spawn(['tar', '-czf', archive, '-C', resolve(home, 'builder'), 'package'], { stdout: 'ignore', stderr: 'pipe' }).exited).toBe(0);
    const staged = await stageRuntimePackages({ 'worka-relocation-fixture': `file:${archive}` }, runtime);
    const manifest = applyRuntimePackages({ name: 'runtime-fixture', version: '1.0.0', dependencies: { 'worka-relocation-fixture': '1.0.0' } }, staged);
    await writeFile(resolve(runtime, 'package.json'), JSON.stringify(manifest));
    const moved = resolve(home, 'moved'); await cp(runtime, moved, { recursive: true });
    await rm(resolve(home, 'builder'), { recursive: true }); await rm(runtime, { recursive: true });
    const config = resolve(home, 'npmrc'), globalConfig = resolve(home, 'global-npmrc');
    await writeFile(config, ''); await writeFile(globalConfig, '');
    const child = Bun.spawn(['npm', 'install', '--offline', '--strict-peer-deps', '--ignore-scripts', '--no-audit', '--no-fund', '--cache', resolve(home, 'cache'), '--userconfig', config, '--globalconfig', globalConfig], { cwd: moved, stdout: 'pipe', stderr: 'pipe' });
    const errors = await new Response(child.stderr).text();
    expect({ code: await child.exited, errors }).toEqual({ code: 0, errors: '' });
    expect(JSON.parse(await readFile(resolve(moved, 'node_modules/worka-relocation-fixture/package.json'), 'utf8')).version).toBe('1.0.0');
    const lock = await readFile(resolve(moved, 'package-lock.json'), 'utf8');
    expect(lock).not.toContain(home);
    expect(await readFile(resolve(moved, 'node_modules/worka-relocation-fixture/index.js'), 'utf8')).toContain('fixed archive');
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('transitive local archives install after relocation and keep their peer constraints', async () => {
  const home = await mkdtemp(resolve(tmpdir(), 'worka-runtime-transitive-'));
  try {
    const builder = resolve(home, 'builder'), runtime = resolve(home, 'runtime');
    await mkdir(runtime); await mkdir(resolve(builder, 'child/package'), { recursive: true });
    await mkdir(resolve(builder, 'parent/package'), { recursive: true });
    await writeFile(resolve(builder, 'child/package/package.json'), JSON.stringify({ name: 'worka-child-fixture', version: '1.0.0', main: 'index.js' }));
    await writeFile(resolve(builder, 'child/package/index.js'), 'module.exports = "transitive archive";');
    const child = resolve(builder, 'child.tgz'), parent = resolve(builder, 'parent.tgz');
    expect(await Bun.spawn(['tar', '-czf', child, '-C', resolve(builder, 'child'), 'package']).exited).toBe(0);
    const peers = { 'worka-child-fixture': '1.0.0' };
    await writeFile(resolve(builder, 'parent/package/package.json'), JSON.stringify({ name: 'worka-parent-fixture', version: '1.0.0', main: 'index.js', dependencies: { 'worka-child-fixture': `file:${child}` }, peerDependencies: peers }));
    await writeFile(resolve(builder, 'parent/package/index.js'), 'module.exports = require("worka-child-fixture");');
    expect(await Bun.spawn(['tar', '-czf', parent, '-C', resolve(builder, 'parent'), 'package']).exited).toBe(0);
    const inputs = { 'worka-parent-fixture': `file:${parent}` };
    const staged = await stageRuntimePackages(inputs, runtime);
    expect(await stageRuntimePackages(inputs, resolve(home, 'repeat'))).toEqual(staged);
    await writeFile(resolve(runtime, 'package.json'), JSON.stringify({ name: 'runtime-fixture', version: '1.0.0', dependencies: staged }));
    const moved = resolve(home, 'moved'); await cp(runtime, moved, { recursive: true });
    await rm(builder, { recursive: true }); await rm(runtime, { recursive: true });
    const config = resolve(home, 'npmrc'), globalConfig = resolve(home, 'global-npmrc');
    await writeFile(config, ''); await writeFile(globalConfig, '');
    const install = Bun.spawn(['npm', 'install', '--offline', '--strict-peer-deps', '--ignore-scripts', '--no-audit', '--no-fund', '--cache', resolve(home, 'cache'), '--userconfig', config, '--globalconfig', globalConfig], { cwd: moved, stdout: 'pipe', stderr: 'pipe' });
    const errors = await new Response(install.stderr).text();
    expect({ code: await install.exited, errors }).toEqual({ code: 0, errors: '' });
    const installed = JSON.parse(await readFile(resolve(moved, 'node_modules/worka-parent-fixture/package.json'), 'utf8'));
    expect(installed.dependencies['worka-child-fixture']).toBe('1.0.0');
    expect(installed.bundleDependencies).toContain('worka-child-fixture');
    expect(installed.peerDependencies).toEqual(peers);
    expect(JSON.stringify(installed)).not.toContain(builder);
    expect(await readFile(resolve(moved, 'package-lock.json'), 'utf8')).not.toContain(builder);
    const result = Bun.spawn(['node', '-e', 'process.stdout.write(require("worka-parent-fixture"))'], { cwd: moved, stdout: 'pipe', stderr: 'pipe' });
    expect(await new Response(result.stdout).text()).toBe('transitive archive');
    expect(await result.exited).toBe(0);
  } finally { await rm(home, { recursive: true, force: true }); }
});


test('internal backend inputs cannot replace core packages or fetch arbitrary sources', () => {
  const manifest={dependencies:{host:'1.0.0'}};
  expect(addRuntimeExtensions(manifest,{'fixture-backend':'file:/tmp/reviewed.tgz'}).dependencies).toEqual({host:'1.0.0','fixture-backend':'file:/tmp/reviewed.tgz'});
  expect(()=>addRuntimeExtensions(manifest,{host:'file:/tmp/reviewed.tgz'})).toThrow();
  expect(()=>addRuntimeExtensions(manifest,{'../escape':'file:/tmp/reviewed.tgz'})).toThrow();
  expect(()=>addRuntimeExtensions(manifest,{'fixture-backend':'https://example.test/package.tgz'})).toThrow();
});
