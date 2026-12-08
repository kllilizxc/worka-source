import { expect, test } from 'bun:test';
import { nativeStockAgent } from '../scripts/native-stock-agent';
import mac from '../runtime/agents.json';
import windows from '../runtime/agents-win32-x64.json';
import type { AgentSpec } from '../src/agent-runtimes';
import { assertRuntimeLock, runtimeLockDifferences, assertRuntimeBinaryLock } from '../scripts/runtime-lock';

function fixture() {
  const plugin = { version: '0.3.0', dependencies: { qrcode: '1.5.4', zod: '4.6.1' }, peerDependencies: { host: '2.0.0' }, peerDependenciesMeta: { host: { optional: true } } };
  const runtime = { dependencies: { worka: 'file:./worka', host: '2.0.0' } };
  const lock = { packages: { '': structuredClone(runtime), worka: structuredClone(plugin), 'node_modules/qrcode': { version: '1.5.4' }, 'node_modules/zod': { version: '4.6.1' } } };
  return { plugin, runtime, lock };
}
test('a matching local Worka snapshot and exact dependency graph pass without installing anything', () => {
  const { plugin, runtime, lock } = fixture();
  expect(runtimeLockDifferences(plugin, runtime, lock)).toEqual([]);
  expect(() => assertRuntimeLock(plugin, runtime, lock)).not.toThrow();
});
test('stale Worka file-link version, dependencies and peers stop preparation explicitly', () => {
  const { plugin, runtime, lock } = fixture(); lock.packages.worka.version = '0.2.12'; delete (lock.packages.worka.dependencies as any).qrcode; lock.packages.worka.peerDependencies.host = '1.0.0';
  expect(runtimeLockDifferences(plugin, runtime, lock)).toEqual(['Worka version', 'Worka dependencies', 'Worka peerDependencies']);
  expect(() => assertRuntimeLock(plugin, runtime, lock)).toThrow('strict peer');
});
test('editing only snapshot metadata cannot hide a missing or wrong resolved package', () => {
  const { plugin, runtime, lock } = fixture(); delete (lock.packages as any)['node_modules/qrcode']; lock.packages['node_modules/zod'].version = '4.6.5';
  expect(runtimeLockDifferences(plugin, runtime, lock)).toEqual(['resolved qrcode@1.5.4', 'resolved zod@4.6.1']);
});

test('nested optional peer metadata remains part of the frozen snapshot', () => {
  const { plugin, runtime, lock } = fixture(); lock.packages.worka.peerDependenciesMeta.host.optional = false;
  expect(runtimeLockDifferences(plugin, runtime, lock)).toEqual(['Worka peerDependenciesMeta']);
});

test('runtime binary lock binds versions and exact official archive digests', async () => {
  const lock = await Bun.file(new URL('../runtime/binaries.json', import.meta.url)).json();
  expect(lock.bun).toEqual({ version: '1.4.4', sha256: 'c240d7f0ccb90c263a849fcdb09b7ee62630d921348ed6aafda86b9d577bc510' });
  expect(() => assertRuntimeBinaryLock(lock, structuredClone(lock))).not.toThrow();
  for (const name of ['bun'] as const) {
    const wrongVersion = structuredClone(lock); wrongVersion[name].version = '0.0.0';
    expect(() => assertRuntimeBinaryLock(lock, wrongVersion)).toThrow(`Runtime binary lock mismatch (${name})`);
    const wrongBytes = structuredClone(lock); wrongBytes[name].sha256 = '0'.repeat(64);
    expect(() => assertRuntimeBinaryLock(lock, wrongBytes)).toThrow(`Runtime binary lock mismatch (${name})`);
  }
});

test('the checked-in desktop snapshot retains the shared sandbox-policy peer', async () => {
  const plugin = await Bun.file(new URL('../../../package.json', import.meta.url)).json();
  const runtime = await Bun.file(new URL('../runtime/package.json', import.meta.url)).json();
  const lock = await Bun.file(new URL('../runtime/package-lock.json', import.meta.url)).json();
  expect(runtimeLockDifferences(plugin, runtime, lock)).toEqual([]);
  expect(lock.packages['node_modules/@deepseek-ai/dsh-sandbox-policy'].version)
    .toBe(plugin.peerDependencies['@deepseek-ai/dsh-sandbox-policy']);
});

test('Windows binary archives have an independent pinned lock', async () => {
  const lock = await Bun.file(new URL('../runtime/binaries-win32-x64.json', import.meta.url)).json();
  expect(lock.bun.version).toBe('1.4.4');
  expect(() => assertRuntimeBinaryLock(lock, structuredClone(lock))).not.toThrow();
  const mac = await Bun.file(new URL('../runtime/binaries.json', import.meta.url)).json();
  expect(() => assertRuntimeBinaryLock(lock, mac)).toThrow('Runtime binary lock mismatch');
});


test('Windows on-demand agents use Windows binaries from the pinned cross-platform lock', async () => {
  const {agents} = await Bun.file(new URL('../runtime/agents-win32-x64.json', import.meta.url)).json();
  const lock = await Bun.file(new URL('../runtime/package-lock.json', import.meta.url)).json();
  const binaries = agents.filter((agent: any) => (agent.kind ?? 'binary') === 'binary');
  const plugins = agents.filter((agent: any) => agent.kind === 'plugin');
  expect(binaries.map((agent: any) => agent.provider).sort()).toEqual(['relay-claude', 'relay-codex']);
  for (const agent of binaries) {
    const entry = lock.packages[`node_modules/${agent.package}`];
    if (agent.version === 'latest') expect(agent.releasePackage).toBe('@openai/codex');
    else expect(entry.version).toBe(agent.version);
    expect(entry.os).toContain('win32'); expect(entry.cpu).toContain('x64');
    expect(agent.binary).toMatch(/\.exe$/);
    expect(agent.package).not.toContain('darwin');
    expect(entry.integrity).toMatch(/^sha512-/);
  }
  expect(plugins.map((agent: any) => agent.provider)).toEqual(['antigravity-acp']);
  for (const plugin of plugins) {
    expect(new URL(plugin.resolved).protocol).toBe('https:');
    expect(plugin.integrity).toMatch(/^sha512-/);
    expect(plugin).toEqual((mac.agents as AgentSpec[]).find(item => item.provider === plugin.provider));
  }
});

test('one private manifest selects locked stock binaries for either native platform', async () => {
  const lock = await Bun.file(new URL('../runtime/package-lock.json', import.meta.url)).json();
  const macAgents = mac.agents as AgentSpec[];
  const windowsAgents = windows.agents as AgentSpec[];
  const privatePlugin: AgentSpec = { provider: 'extra', kind: 'plugin', package: 'test-addon', name: 'Extra', version: '1.0.0', sizeMB: 1, archive: 'agent-plugins/extra.tgz' };
  const customBinary: AgentSpec = { provider: 'custom', kind: 'binary', package: 'custom-client', name: 'Custom', version: '1.2.0', binary: 'client', sizeMB: 2 };
  for (const source of [macAgents, windowsAgents]) {
    const claude = source.find(item => item.provider === 'relay-claude')!;
    const codex = source.find(item => item.provider === 'relay-codex')!;
    const profile = [{ ...codex, version: 'latest' }, privatePlugin, { ...claude, version: '0.1.0' }, customBinary];
    for (const [platform, native] of [['darwin', macAgents], ['win32', windowsAgents]] as const) {
      const selected = profile.map(agent => nativeStockAgent(agent, platform));
      expect(selected).toEqual([
        native.find(item => item.provider === 'relay-codex')!,
        privatePlugin,
        native.find(item => item.provider === 'relay-claude')!,
        customBinary,
      ]);
      for (const agent of [selected[0], selected[2]]) {
        const entry = lock.packages['node_modules/' + agent.package];
        if (agent.version === 'latest') expect(agent.releasePackage).toBe('@openai/codex');
        else expect(entry.version).toBe(agent.version);
        expect(entry.os).toContain(platform);
      }
    }
  }
});

test('native binary overrides keep their behavior and foreign custom layouts fail explicitly', () => {
  const stock = (mac.agents as AgentSpec[]).find(item => item.provider === 'relay-codex')!;
  const custom = { ...stock, version: 'latest', releasePackage: 'my-release' };
  expect(nativeStockAgent(custom, 'darwin')).toBe(custom);
  expect(() => nativeStockAgent(custom, 'win32')).toThrow('Custom');
  expect(() => nativeStockAgent({ ...stock, version: 'invalid' }, 'win32')).toThrow('Invalid stock agent version');
});
