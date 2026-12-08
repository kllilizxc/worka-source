import { test, expect } from 'bun:test';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Maintenance } from '../src/maintenance';
import { assertDesktopCompatibility } from '../../../src/updates/desktop-compatibility';
import { desktopTestRuntime } from './desktop-test-runtime';

const runtime = await desktopTestRuntime();

test('compatibility rejects protocol, data, Node and host peer mismatch before installation', async () => {
  const manifest = JSON.parse(await readFile(resolve(runtime,'node_modules/@realiz3r/worka/package.json'),'utf8'));
  await assertDesktopCompatibility(manifest,runtime);
  for(const changed of [{workaDesktop:undefined},{workaDesktop:{protocolVersion:2,dataVersion:1}},{workaDesktop:{protocolVersion:1,dataVersion:2}},{engines:{node:'>=99'}},{peerDependencies:{'@deepseek-ai/dsh':'>=99'}}]) await expect(assertDesktopCompatibility({...manifest,...changed},runtime)).rejects.toThrow();
});

test('fresh instances use their own writable workspace and retain an existing directory selection', async () => {
  const root = await mkdtemp(resolve(tmpdir(), 'worka-instance-workspace-'));
  try {
    const { initializeInstance } = await import('../src/instance');
    const fresh = await initializeInstance(root, runtime);
    expect(fresh.workspace).toBe(resolve(root, 'workspace'));
    await writeFile(resolve(fresh.workspace, 'probe'), 'writable');
    const selected = resolve(root, 'selected workspace');
    await writeFile(resolve(root, 'preferences.json'), JSON.stringify({ workspace: selected }));
    const restored = await initializeInstance(root, runtime);
    expect(restored.workspace).toBe(selected);
    await writeFile(resolve(restored.workspace, 'probe'), 'selected');
    expect(await readFile(resolve(fresh.workspace, 'probe'), 'utf8')).toBe('writable');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('instance restart selects the bundled Worka while preserving user dependencies and protecting host overrides',async()=>{
  const root=await mkdtemp(resolve(tmpdir(),'worka-instance-update-'));
  try {
    const {initializeInstance}=await import('../src/instance');
    const instance=await initializeInstance(root,runtime,resolve(root,'工作目录 空格'));
    const manifestPath=resolve(instance.profile,'package.json'), installed=resolve(instance.profile,'node_modules/@realiz3r/worka');
    const manifest=JSON.parse(await readFile(manifestPath,'utf8'));
    manifest.dependencies={'@realiz3r/worka':'file:../../workbench/update.tgz'};
    await writeFile(manifestPath,JSON.stringify(manifest));
    await rm(installed,{force:true});await mkdir(installed);
    const worka=JSON.parse(await readFile(resolve(runtime,'node_modules/@realiz3r/worka/package.json'),'utf8'));
    await writeFile(resolve(installed,'package.json'),JSON.stringify({...worka,version:'0.2.10'}));
    // A package's ordinary dependency is not a host peer and must not be replaced.
    const dependency=resolve(instance.profile,'node_modules/semver');
    // Build a profile-owned package without writing through bundled symlinks.
    await rm(dependency,{force:true});
    await mkdir(dependency,{recursive:true});await writeFile(resolve(dependency,'marker'),'owned by pnpm');
    await initializeInstance(root,runtime,resolve(root,'another default'));
    expect(JSON.parse(await readFile(resolve(installed,'package.json'),'utf8')).version).toBe(worka.version);
    expect(await readFile(resolve(dependency,'marker'),'utf8')).toBe('owned by pnpm');
    manifest.dependencies['@deepseek-ai/dsh']='0.1.5-rc.2';await writeFile(manifestPath,JSON.stringify(manifest));
    await expect(initializeInstance(root,runtime,resolve(root,'workspace'))).rejects.toThrow('覆盖了应用内置组件');
  } finally {await rm(root,{recursive:true,force:true});}
});
