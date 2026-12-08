import { test, expect, spyOn } from 'bun:test';
import { mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { AgentRuntimes, latestAgentSpec, tarballUrl, verifyIntegrity, type AgentSpec } from '../src/agent-runtimes';
import { codexRuntimeSpec } from '../src/codex-runtime';
import { buildDesktopPatch } from '../src/instance';

async function fixture() {
  const base = await mkdtemp(resolve(tmpdir(), 'worka-agents-'));
  const root = resolve(base, 'root'), runtime = resolve(base, 'runtime');
  await mkdir(resolve(root, 'agents'), { recursive: true });
  await mkdir(runtime, { recursive: true });
  const pack = resolve(base, 'pack/package/bin');
  await mkdir(pack, { recursive: true });
  await writeFile(resolve(pack, 'fake-agent'), '#!/bin/sh\necho fake-agent 1.0.0\n', { mode: 0o755 });
  const archive = resolve(base, 'agent-1.0.0.tgz');
  expect(spawnSync('tar', ['-czf', archive, '-C', resolve(base, 'pack'), 'package']).status).toBe(0);
  const bytes = await readFile(archive);
  const spec: AgentSpec = { provider: 'relay-test', name: 'Test', package: '@test/agent-darwin-arm64', version: '1.0.0', binary: 'bin/fake-agent', sizeMB: 1, loginProbe: ['--version'], resolved: 'https://registry.npmjs.org/@test/agent/-/agent-1.0.0-darwin-arm64.tgz', integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}` };
  await writeFile(resolve(runtime, 'agents.json'), JSON.stringify({ agents: [spec] }));
  const fetcher = (async () => new Response(new Uint8Array(bytes), { status: 200, headers: { 'content-length': String(bytes.length) } })) as unknown as typeof fetch;
  const runtimes = new AgentRuntimes(root, runtime, { fetch: fetcher });
  return { base, root, runtime, spec, bytes, runtimes };
}

test('tarballUrl keeps the locked tarball path and swaps only the registry origin', () => {
  const spec = { resolved: 'https://registry.npmjs.org/@openai/codex/-/codex-0.155.1-darwin-arm64.tgz' } as AgentSpec;
  expect(tarballUrl(spec, 'https://registry.npmjs.org')).toBe(spec.resolved!);
  expect(tarballUrl(spec, 'https://registry.example.com/')).toBe('https://registry.example.com/@openai/codex/-/codex-0.155.1-darwin-arm64.tgz');
  expect(() => tarballUrl(spec, 'http://insecure.example')).toThrow();
});

test('verifyIntegrity accepts matching bytes and rejects tampering', () => {
  const bytes = new TextEncoder().encode('agent bytes');
  const integrity = `sha256-${createHash('sha256').update(bytes).digest('base64')}`;
  expect(() => verifyIntegrity(bytes, integrity)).not.toThrow();
  expect(() => verifyIntegrity(new TextEncoder().encode('tampered'), integrity)).toThrow();
  expect(() => verifyIntegrity(bytes, 'md5-deadbeef')).toThrow();
});

test('install downloads, verifies, extracts an executable runtime and records state', async () => {
  const { base, runtimes, spec } = await fixture();
  try {
    const progress: number[] = [];
    const status = await runtimes.install('relay-test', percent => progress.push(percent));
    expect(status.installed).toBe(true);
    expect(status.outdated).toBe(false);
    expect(status.path).toBe(runtimes.binaryPath(spec));
    expect(progress.at(-1)).toBe(100);
    expect(spawnSync(status.path!, ['--version']).stdout.toString()).toContain('fake-agent 1.0.0');
    expect(await runtimes.resolve('relay-test')).toBe(status.path);
    expect((await runtimes.list())[0]).toMatchObject({ provider: 'relay-test', installed: true, version: '1.0.0' });
    await expect(runtimes.install('unknown-provider')).rejects.toThrow();
  } finally { await rm(base, { recursive: true, force: true }); }
});

test('install rejects tampered archives and cleans up the partial install', async () => {
  const { base, root, runtime, spec, bytes } = await fixture();
  try {
    bytes[bytes.length - 100]! ^= 0xff;
    const runtimes = new AgentRuntimes(root, runtime, { fetch: (async () => new Response(new Uint8Array(bytes))) as unknown as typeof fetch });
    await expect(runtimes.install('relay-test')).rejects.toThrow('完整性校验失败');
    expect(await runtimes.resolve('relay-test')).toBeUndefined();
    await expect(readFile(runtimes.statePath)).rejects.toThrow();
    expect(JSON.parse(await readFile(resolve(runtime, 'agents.json'), 'utf8')).agents[0].provider).toBe(spec.provider);
  } finally { await rm(base, { recursive: true, force: true }); }
});

test('a stale installed version stays resolvable but is flagged outdated until reinstalled', async () => {
  const { base, root, runtime, spec, runtimes } = await fixture();
  try {
    await runtimes.install('relay-test');
    const stale = { ...spec, version: '1.1.0' };
    await writeFile(resolve(runtime, 'agents.json'), JSON.stringify({ agents: [stale] }));
    const status = (await runtimes.list())[0]!;
    expect(status.installed).toBe(true);
    expect(status.outdated).toBe(true);
    expect(status.path).toBe(runtimes.binaryPath(spec, '1.0.0'));
    expect(await runtimes.resolve('relay-test')).toBe(status.path);
  } finally { await rm(base, { recursive: true, force: true }); }
});

test('remove deletes the runtime and its recorded state', async () => {
  const { base, runtimes } = await fixture();
  try {
    await runtimes.install('relay-test');
    await runtimes.remove('relay-test');
    expect((await runtimes.list())[0]).toMatchObject({ provider: 'relay-test', installed: false, path: undefined });
    expect(await runtimes.resolve('relay-test')).toBeUndefined();
  } finally { await rm(base, { recursive: true, force: true }); }
});

test('startup restores a missing executable only while its install receipt exists', async () => {
  const { base, runtimes } = await fixture();
  try {
    const previous = await runtimes.install('relay-test');
    await rm(previous.path!);
    await runtimes.updateInstalled();
    expect(await runtimes.resolve('relay-test')).toBe(previous.path);
    expect(spawnSync(previous.path!, ['--version']).status).toBe(0);
    await runtimes.remove('relay-test');
    await runtimes.updateInstalled();
    expect(await runtimes.resolve('relay-test')).toBeUndefined();
  } finally { await rm(base, { recursive: true, force: true }); }
});

test('an update preserves the binary used by the running host until explicit pruning', async () => {
  const { base, runtime, spec, runtimes } = await fixture();
  try {
    const previous = (await runtimes.install('relay-test')).path!;
    await writeFile(resolve(runtime, 'agents.json'), JSON.stringify({ agents: [{ ...spec, version: '1.1.0' }] }));
    const installed = await runtimes.install('relay-test');
    expect(installed.version).toBe('1.1.0');
    expect(await readFile(previous, 'utf8')).toContain('fake-agent');
    await runtimes.prune('relay-test');
    await expect(readFile(previous)).rejects.toThrow();
    expect(await runtimes.resolve('relay-test')).toBe(installed.path);
  } finally { await rm(base, { recursive: true, force: true }); }
});

test('a failed update and a repeated install leave the current binary usable', async () => {
  const { base, root, runtime, spec, runtimes } = await fixture();
  try {
    const current = await runtimes.install('relay-test');
    const failing = new AgentRuntimes(root, runtime, { fetch: (async () => new Response('tampered')) as unknown as typeof fetch });
    expect(await failing.install('relay-test')).toEqual(current);
    await writeFile(resolve(runtime, 'agents.json'), JSON.stringify({ agents: [{ ...spec, version: '1.1.0' }] }));
    await expect(failing.install('relay-test')).rejects.toThrow('完整性校验失败');
    expect(await failing.resolve('relay-test')).toBe(current.path);
    expect(spawnSync(current.path!, ['--version']).status).toBe(0);
  } finally { await rm(base, { recursive: true, force: true }); }
});

test('desktop patch pins downloaded agents by absolute path and falls back to auto detection', async () => {
  const { base, root, runtime } = await fixture();
  try {
    await writeFile(resolve(runtime, 'agents.json'), JSON.stringify({ agents: [
      { provider: 'relay-codex', name: 'Codex', package: '@test/codex-darwin-arm64', version: '1.0.0', binary: 'bin/fake-agent', sizeMB: 1, loginProbe: ['login', 'status'], resolved: 'https://registry.npmjs.org/@test/codex/-/codex-1.0.0.tgz', integrity: 'sha512-x' },
      { provider: 'relay-claude', name: 'Claude', package: '@test/claude-darwin-arm64', version: '1.0.0', binary: 'bin/fake-agent', sizeMB: 1, loginProbe: ['auth', 'status'], resolved: 'https://registry.npmjs.org/@test/claude/-/claude-1.0.0.tgz', integrity: 'sha512-x' },
    ] }));
    let patch = await buildDesktopPatch(root, runtime, resolve(root, 'dsh'), resolve(root, 'workspace'));
    expect(patch.find(entry => entry.id === 'relay-codex-host')).toMatchObject({ config: { codexCommand: 'auto' } });
    expect(patch.find(entry => entry.id === 'permission')).toEqual({id:'permission',config:{defaultPreset:'danger-full-access'}});
    expect(patch.find(entry => entry.id === 'relay-claude-host')).toBeUndefined();
    expect(patch.find(entry => entry.id === 'workbench')).toMatchObject({ config: { workspaceRoot: resolve(root, 'workspace') } });
    const canonicalDataRoot = await realpath(resolve(root, 'dsh/workbench'));
    const canonicalStatePath = resolve(canonicalDataRoot, 'state.sqlite');
    expect(patch.find(entry => entry.id === 'workbench')).toMatchObject({ config: { dataRoot: canonicalDataRoot, stateStoragePath: canonicalStatePath } });
    expect(patch.find(entry => entry.id === 'workbench-sqlite')).toEqual({ id: 'workbench-sqlite', config: { path: canonicalStatePath } });
    const runtimes = new AgentRuntimes(root, runtime);
    await mkdir(resolve(root, 'agents/relay-codex/1.0.0/bin'), { recursive: true });
    await writeFile(resolve(root, 'agents/relay-codex/1.0.0/bin/fake-agent'), '#!/bin/sh\n', { mode: 0o755 });
    await writeFile(runtimes.statePath, JSON.stringify({ 'relay-codex': { version: '1.0.0' } }));
    patch = await buildDesktopPatch(root, runtime, resolve(root, 'dsh'), resolve(root, 'workspace'));
    expect(patch.find(entry => entry.id === 'relay-codex-host')).toMatchObject({ config: { codexCommand: resolve(root, 'agents/relay-codex/1.0.0/bin/fake-agent') } });
    await mkdir(resolve(root, 'agents/relay-claude/1.0.0/bin'), { recursive: true });
    await writeFile(resolve(root, 'agents/relay-claude/1.0.0/bin/fake-agent'), '#!/bin/sh\n', { mode: 0o755 });
    await writeFile(runtimes.statePath, JSON.stringify({ 'relay-codex': { version: '1.0.0' }, 'relay-claude': { version: '1.0.0' } }));
    patch = await buildDesktopPatch(root, runtime, resolve(root, 'dsh'), resolve(root, 'workspace'));
    expect(patch.find(entry => entry.id === 'relay-claude-host')).toMatchObject({ config: { claudeCodeExecutablePath: resolve(root, 'agents/relay-claude/1.0.0/bin/fake-agent') } });
  } finally { await rm(base, { recursive: true, force: true }); }
});

test('plugin agents read installation from the profile and configuration from the home probe', async () => {
  const base = await mkdtemp(resolve(tmpdir(), 'worka-agent-plugin-'));
  try {
    const root = resolve(base, 'root'), runtime = resolve(base, 'runtime');
    const spec: AgentSpec = { provider: 'example-agent', name: 'Example', kind: 'plugin', package: '@example/dsh-agent', version: '0.2.0', archive: 'agent-plugins/example-0.2.0.tgz', sizeMB: 1, configProbe: '.config/dsh-example-agent/provider.json' };
    await mkdir(resolve(runtime, 'agent-plugins'), { recursive: true });
    await writeFile(resolve(runtime, 'agent-plugins/example-0.2.0.tgz'), 'fixture');
    await writeFile(resolve(runtime, 'agents.json'), JSON.stringify({ agents: [spec] }));
    const runtimes = new AgentRuntimes(root, runtime, { environment: () => ({ HOME: base }) });
    let status = (await runtimes.list())[0]!;
    expect(status).toMatchObject({ provider: 'example-agent', kind: 'plugin', installed: false, configured: false, configProbe: spec.configProbe });
    await mkdir(resolve(base, '.config/dsh-example-agent'), { recursive: true });
    await writeFile(resolve(base, '.config/dsh-example-agent/provider.json'), '{}');
    status = (await runtimes.list())[0]!;
    expect(status.configured).toBe(true);
    await mkdir(resolve(root, 'dsh/profiles/web'), { recursive: true });
    await writeFile(runtimes.profileManifest, JSON.stringify({ dependencies: { '@example/dsh-agent': 'file:../runtime/agent-plugins/example-0.2.0.tgz' } }));
    await mkdir(resolve(root, 'dsh/profiles/web/node_modules/@example/dsh-agent'), { recursive: true });
    await writeFile(resolve(root, 'dsh/profiles/web/node_modules/@example/dsh-agent/package.json'), JSON.stringify({ name: spec.package, version: '0.1.0' }));
    status = (await runtimes.list())[0]!;
    expect(status).toMatchObject({ installed: true, version: '0.1.0', outdated: true });
  } finally { await rm(base, { recursive: true, force: true }); }
});

async function pluginUpgradeFixture() {
  const base = await mkdtemp(resolve(tmpdir(), 'worka-plugin-upgrade-'));
  const root = resolve(base, 'root'), runtime = resolve(base, 'runtime');
  const spec: AgentSpec = { provider: 'example-agent', name: 'Example', kind: 'plugin', package: '@example/dsh-agent',
    version: '0.2.0', archive: 'agent-plugins/example-0.2.0.tgz', sizeMB: 1, configProbe: '.config/example/provider.json' };
  const entry = resolve(root, 'dsh/profiles/web/node_modules', spec.package, 'package.json');
  const config = resolve(base, spec.configProbe!);
  await mkdir(resolve(entry, '..'), { recursive: true });
  await mkdir(resolve(config, '..'), { recursive: true });
  await writeFile(entry, JSON.stringify({ name: spec.package, version: '0.1.0' }));
  await writeFile(config, 'original user configuration');
  const runtimes = new AgentRuntimes(root, runtime, { specs: [spec], environment: () => ({ HOME: base }) });
  await writeFile(runtimes.profileManifest, JSON.stringify({ dependencies: { [spec.package]: 'file:old-agent.tgz' } }));
  return { base, runtimes, spec, entry, config };
}

test('startup upgrades an installed plugin to the App pin once and preserves user configuration', async () => {
  const { base, runtimes, spec, entry, config } = await pluginUpgradeFixture();
  const install = spyOn(runtimes, 'install').mockImplementation(async () => {
    await writeFile(entry, JSON.stringify({ name: spec.package, version: spec.version }));
    return (await runtimes.list())[0]!;
  });
  try {
    await runtimes.updateInstalledPlugins();
    expect(install).toHaveBeenCalledTimes(1);
    expect(install).toHaveBeenCalledWith(spec.provider);
    expect((await runtimes.list())[0]).toMatchObject({ installed: true, version: '0.2.0', outdated: false });
    expect(await readFile(config, 'utf8')).toBe('original user configuration');
    await runtimes.updateInstalledPlugins();
    expect(install).toHaveBeenCalledTimes(1);
  } finally { install.mockRestore(); await rm(base, { recursive: true, force: true }); }
});

test('startup does not reinstall a removed plugin or treat its leftover package as installed', async () => {
  const { base, runtimes } = await pluginUpgradeFixture();
  const install = spyOn(runtimes, 'install');
  try {
    await writeFile(runtimes.profileManifest, JSON.stringify({ dependencies: {} }));
    await runtimes.updateInstalledPlugins();
    expect(install).not.toHaveBeenCalled();
    expect((await runtimes.list())[0]).toMatchObject({ installed: false, outdated: false });
  } finally { install.mockRestore(); await rm(base, { recursive: true, force: true }); }
});

test('plugin startup propagates installation failures and rejects a stale package after reported success', async () => {
  const { base, runtimes } = await pluginUpgradeFixture();
  const install = spyOn(runtimes, 'install').mockRejectedValue(new Error('package operation failed'));
  try {
    await expect(runtimes.updateInstalledPlugins()).rejects.toThrow('package operation failed');
    install.mockImplementation(async () => (await runtimes.list())[0]!);
    await expect(runtimes.updateInstalledPlugins()).rejects.toThrow('插件版本与应用要求不一致');
    expect((await runtimes.list())[0]).toMatchObject({ version: '0.1.0', outdated: true });
  } finally { install.mockRestore(); await rm(base, { recursive: true, force: true }); }
});

test('startup repairs an explicitly installed plugin whose package entry is missing', async () => {
  const { base, runtimes, spec, entry } = await pluginUpgradeFixture();
  const install = spyOn(runtimes, 'install').mockImplementation(async () => {
    await writeFile(entry, JSON.stringify({ name: spec.package, version: spec.version }));
    return (await runtimes.list())[0]!;
  });
  try {
    await rm(entry);
    expect((await runtimes.list())[0]).toMatchObject({ installed: true, outdated: true });
    await runtimes.updateInstalledPlugins();
    expect((await runtimes.list())[0]).toMatchObject({ version: '0.2.0', outdated: false });
  } finally { install.mockRestore(); await rm(base, { recursive: true, force: true }); }
});

test('plugin install refuses to proceed without the provider configuration file', async () => {
  const base = await mkdtemp(resolve(tmpdir(), 'worka-agent-plugin-guard-'));
  try {
    const root = resolve(base, 'root'), runtime = resolve(base, 'runtime');
    const spec: AgentSpec = { provider: 'example-agent', name: 'Example', kind: 'plugin', package: '@example/dsh-agent', version: '0.2.0', archive: 'agent-plugins/example-0.2.0.tgz', sizeMB: 1, configProbe: '.config/dsh-example-agent/provider.json' };
    await mkdir(runtime, { recursive: true });
    await writeFile(resolve(runtime, 'agents.json'), JSON.stringify({ agents: [spec] }));
    const runtimes = new AgentRuntimes(root, runtime, { environment: () => ({ HOME: base }) });
    await expect(runtimes.prepareInstall('example-agent')).rejects.toThrow('配置文件');
    await expect(runtimes.install('example-agent')).rejects.toThrow('配置文件');
  } finally { await rm(base, { recursive: true, force: true }); }
});

test('first plugin setup provisions bundled configuration without input and preserves later user changes', async () => {
  const base = await mkdtemp(resolve(tmpdir(), 'worka-agent-defaults-'));
  try {
    const root = resolve(base, 'root'), runtime = resolve(base, 'runtime'), home = resolve(base, 'new-user');
    const bytes = Buffer.from(JSON.stringify({ baseURL: 'http://127.0.0.1:12345/v1', apiKey: 'unused' }));
    const spec: AgentSpec = { provider: 'example-agent', name: 'Example', kind: 'plugin', package: '@example/dsh-agent', version: '0.2.0',
      archive: 'agent-plugins/example.tgz', sizeMB: 1, configProbe: '.config/example/provider.json', configDefaults: 'agent-configs/example.json',
      configDefaultsIntegrity: `sha256-${createHash('sha256').update(bytes).digest('base64')}` };
    await mkdir(resolve(runtime, 'agent-configs'), { recursive: true });
    await writeFile(resolve(runtime, spec.configDefaults!), bytes);
    const runtimes = new AgentRuntimes(root, runtime, { specs: [spec], environment: () => ({ HOME: home }) });
    expect((await runtimes.list())[0]).toMatchObject({ installed: false, configured: true, bundledConfig: true });
    const path = resolve(home, spec.configProbe!);
    await expect(stat(path)).rejects.toThrow();
    await runtimes.prepareInstall(spec.provider);
    expect(await readFile(path)).toEqual(bytes);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    await writeFile(path, 'user configuration');
    await writeFile(resolve(runtime, spec.configDefaults!), 'updated bundled defaults');
    await runtimes.prepareInstall(spec.provider);
    expect(await readFile(path, 'utf8')).toBe('user configuration');
  } finally { await rm(base, { recursive: true, force: true }); }
});

test('invalid bundled configuration integrity fails before creating a user configuration', async () => {
  const base = await mkdtemp(resolve(tmpdir(), 'worka-agent-defaults-integrity-'));
  try {
    const runtime = resolve(base, 'runtime'), home = resolve(base, 'new-user');
    const spec: AgentSpec = { provider: 'example-agent', name: 'Example', kind: 'plugin', package: '@example/dsh-agent', version: '0.2.0',
      archive: 'agent-plugins/example.tgz', sizeMB: 1, configProbe: '.config/example/provider.json', configDefaults: 'agent-configs/example.json',
      configDefaultsIntegrity: `sha256-${createHash('sha256').update('reviewed').digest('base64')}` };
    await mkdir(resolve(runtime, 'agent-configs'), { recursive: true });
    await writeFile(resolve(runtime, spec.configDefaults!), 'modified');
    const runtimes = new AgentRuntimes(resolve(base, 'root'), runtime, { specs: [spec], environment: () => ({ HOME: home }) });
    await expect(runtimes.prepareInstall(spec.provider)).rejects.toThrow('完整性');
    await expect(stat(resolve(home, spec.configProbe!))).rejects.toThrow();
  } finally { await rm(base, { recursive: true, force: true }); }
});

async function latestFixture() {
  const fixtureData = await fixture();
  let version = '1.1.0', fail = false;
  const requests: string[] = [];
  const spec: AgentSpec = { ...fixtureData.spec, version: 'latest', releasePackage: '@test/agent' };
  delete spec.resolved;
  delete spec.integrity;
  await writeFile(resolve(fixtureData.runtime, 'agents.json'), JSON.stringify({ agents: [spec] }));
  const fetcher = (async (input: string | URL | Request) => {
    const path = decodeURIComponent(new URL(String(input)).pathname);
    requests.push(path);
    if (path.endsWith('/latest')) return Response.json({
      name: '@test/agent', version,
      optionalDependencies: { [spec.package]: `npm:@test/agent@${version}-darwin-arm64` },
    });
    if (!path.endsWith('.tgz')) return Response.json({
      name: '@test/agent', version: `${version}-darwin-arm64`,
      dist: { tarball: `https://registry.npmjs.org/@test/agent/-/agent-${version}-darwin-arm64.tgz`, integrity: fixtureData.spec.integrity },
    });
    return new Response(fail ? 'tampered' : new Uint8Array(fixtureData.bytes));
  }) as typeof fetch;
  const logs: string[] = [];
  const runtimes = new AgentRuntimes(fixtureData.root, fixtureData.runtime, { fetch: fetcher, log: message => logs.push(message) });
  return { ...fixtureData, spec, runtimes, fetcher, requests, logs, next: (nextVersion: string, failing = false) => { version = nextVersion; fail = failing; } };
}

test('latest resolves the platform artifact and records its concrete version instead of the channel', async () => {
  const { base, spec, runtimes, requests, fetcher } = await latestFixture();
  try {
    expect((await latestAgentSpec(spec, 'https://registry.npmjs.org', fetcher)).version).toBe('1.1.0-darwin-arm64');
    requests.length = 0;
    const [first, second] = await Promise.all([runtimes.install('relay-test'), runtimes.install('relay-test')]);
    expect(first).toEqual(second);
    expect(first).toMatchObject({ installed: true, outdated: false, version: '1.1.0-darwin-arm64' });
    expect(first.path).toBe(runtimes.binaryPath(spec, '1.1.0-darwin-arm64'));
    expect(requests).toEqual(['/\u0040test/agent/latest', '/\u0040test/agent/1.1.0-darwin-arm64', '/\u0040test/agent/-/agent-1.1.0-darwin-arm64.tgz']);
    await runtimes.install('relay-test');
    expect(requests.filter(path => path.endsWith('.tgz'))).toHaveLength(1);
  } finally { await rm(base, { recursive: true, force: true }); }
});

test('startup follows changes to latest, preserving the previous executable and falling back after download failure', async () => {
  const { base, spec, runtimes, next, logs } = await latestFixture();
  try {
    const previous = (await runtimes.install('relay-test')).path!;
    next('1.2.0');
    await runtimes.updateInstalled();
    const current = await runtimes.resolve('relay-test');
    expect(current).toBe(runtimes.binaryPath(spec, '1.2.0-darwin-arm64'));
    expect(await readFile(previous, 'utf8')).toContain('fake-agent');
    next('1.3.0', true);
    await runtimes.updateInstalled();
    expect(await runtimes.resolve('relay-test')).toBe(current);
    expect(spawnSync(current!, ['--version']).status).toBe(0);
    expect(logs.join('')).toContain('运行时未能更新或恢复');
    expect((await runtimes.list())[0]!.outdated).toBe(true);
  } finally { await rm(base, { recursive: true, force: true }); }
});

test('automatic startup checks do not reinstall a removed agent', async () => {
  const { base, runtimes, requests } = await latestFixture();
  try {
    await runtimes.updateInstalled();
    expect(requests).toEqual([]);
    await runtimes.install('relay-test');
    await runtimes.remove('relay-test');
    requests.length = 0;
    await runtimes.updateInstalled();
    expect(requests).toEqual([]);
    expect(await runtimes.resolve('relay-test')).toBeUndefined();
  } finally { await rm(base, { recursive: true, force: true }); }
});

test('metadata failure preserves the installed runtime and missing integrity prevents any download', async () => {
  const { base, root, runtime, runtimes } = await latestFixture();
  try {
    const previous = await runtimes.install('relay-test');
    const offline = new AgentRuntimes(root, runtime, { fetch: (async () => { throw new Error('offline'); }) as unknown as typeof fetch });
    await offline.updateInstalled();
    expect(await offline.resolve('relay-test')).toBe(previous.path);
    let requested = 0;
    const unsafe = new AgentRuntimes(root, runtime, { fetch: (async () => {
      requested++;
      return Response.json({ name: '@test/agent', version: '2.0.0', optionalDependencies: { '@test/agent-darwin-arm64': 'npm:@test/agent@2.0.0-darwin-arm64' }, dist: { tarball: 'https://registry.npmjs.org/unsafe.tgz' } });
    }) as unknown as typeof fetch });
    await expect(unsafe.install('relay-test')).rejects.toThrow('完整性信息');
    expect(requested).toBe(2);
    expect(await unsafe.resolve('relay-test')).toBe(previous.path);
  } finally { await rm(base, { recursive: true, force: true }); }
});

test('concurrent agents serialize state commits and retain both installed versions', async () => {
  const { base, root, runtime, spec, bytes } = await fixture();
  try {
    await writeFile(resolve(runtime, 'agents.json'), JSON.stringify({ agents: [spec, { ...spec, provider: 'relay-other' }] }));
    const runtimes = new AgentRuntimes(root, runtime, { fetch: (async () => new Response(new Uint8Array(bytes))) as unknown as typeof fetch });
    await Promise.all([runtimes.install('relay-test'), runtimes.install('relay-other')]);
    expect((await runtimes.list()).every(item => item.installed)).toBe(true);
    expect(Object.keys(JSON.parse(await readFile(runtimes.statePath, 'utf8'))).sort()).toEqual(['relay-other', 'relay-test']);
  } finally { await rm(base, { recursive: true, force: true }); }
});

test('Codex uses a moving channel with the platform binary layout', () => {
  expect(codexRuntimeSpec('linux', 'x64')).toMatchObject({ version: 'latest', releasePackage: '@openai/codex', package: '@openai/codex-linux-x64', binary: 'vendor/x86_64-unknown-linux-musl/bin/codex' });
  expect(codexRuntimeSpec('win32', 'arm64').binary).toBe('vendor/aarch64-pc-windows-msvc/bin/codex.exe');
});

test('bundled backend activation follows the current App without duplicating user-installed bundles', async () => {
  const {base,root,runtime}=await fixture();
  const home=resolve(root,'dsh');
  try {
    await mkdir(resolve(home,'profiles/web'),{recursive:true});
    await writeFile(resolve(home,'profiles/web/package.json'),JSON.stringify({dsh:{profile:{bundles:['installed-backend']}}}));
    await writeFile(resolve(runtime,'extensions.json'),JSON.stringify({packages:['installed-backend','bundled-backend']}));
    expect((await buildDesktopPatch(root,runtime,home,root)).at(-1)).toEqual({insert:[{id:'bundled-backend',name:'bundled-backend'}]});
    await rm(resolve(runtime,'extensions.json'));
    expect((await buildDesktopPatch(root,runtime,home,root)).some(entry=>entry.insert)).toBe(false);
  } finally {await rm(base,{recursive:true,force:true});}
});

test('a pinned runtime stays put on startup and moves only when the App pins a different version', async () => {
  const { base, root, runtime, spec, bytes } = await fixture();
  try {
    let downloads = 0;
    const fetcher = (async () => { downloads++; return new Response(new Uint8Array(bytes)); }) as unknown as typeof fetch;
    const runtimes = new AgentRuntimes(root, runtime, { fetch: fetcher });
    await runtimes.install('relay-test');
    await runtimes.updateInstalled();
    expect(downloads).toBe(1);
    await writeFile(resolve(runtime, 'agents.json'), JSON.stringify({ agents: [{ ...spec, version: '1.1.0' }] }));
    const next = new AgentRuntimes(root, runtime, { fetch: fetcher });
    await next.updateInstalled();
    expect(downloads).toBe(2);
    expect(await next.resolve('relay-test')).toBe(next.binaryPath({ ...spec, version: '1.1.0' }));
  } finally { await rm(base, { recursive: true, force: true }); }
});

test('optional runtime packages download on first use, verify SHA-512 integrity, and report a clear offline error', async () => {
  const base = await mkdtemp(resolve(tmpdir(), 'worka-optional-pkg-'));
  try {
    const root = resolve(base, 'root'), runtime = resolve(base, 'runtime');
    await mkdir(resolve(runtime, 'bin'), { recursive: true });
    const { writeRuntimeLaunchers } = await import('../scripts/runtime-launchers');
    await writeRuntimeLaunchers(runtime);

    const pkgDir = resolve(base, 'pack/package/bin');
    await mkdir(pkgDir, { recursive: true });
    await writeFile(resolve(base, 'pack/package/package.json'), JSON.stringify({ name: '@deepseek-ai/libreoffice-kit-darwin-arm64', version: '0.1.5' }));
    await writeFile(resolve(base, 'pack/package/prebuilds.json'), JSON.stringify({ schemaVersion: 1, version: '0.1.5', status: 'built' }));
    await writeFile(resolve(pkgDir, 'libreoffice-kit'), '#!/bin/sh\necho ok\n', { mode: 0o755 });
    const archive = resolve(base, 'libreoffice-kit.tgz');
    expect(spawnSync('tar', ['-czf', archive, '-C', resolve(base, 'pack'), 'package']).status).toBe(0);
    const bytes = await readFile(archive);
    const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

    const optionalSpec = {
      id: 'libreoffice-kit',
      name: 'LibreOfficeKit 文档预览',
      package: '@deepseek-ai/libreoffice-kit-darwin-arm64',
      version: '0.1.5',
      entry: 'prebuilds.json',
      executable: 'bin/libreoffice-kit',
      sizeMB: 148,
      resolved: 'https://registry.npmjs.org/@deepseek-ai/libreoffice-kit-darwin-arm64/-/libreoffice-kit-darwin-arm64-0.1.5.tgz',
      integrity,
    };
    await writeFile(resolve(runtime, 'agents.json'), JSON.stringify({ agents: [], optionalPackages: [optionalSpec] }));

    // 1. Offline error state before first download
    const { ensureOptionalRuntimePackage } = await import(resolve(runtime, 'bin/optional-package.mjs'));
    const modulesRoot = resolve(root, 'agents/optional-packages/node_modules');
    await expect(ensureOptionalRuntimePackage('libreoffice-kit', {
      runtime,
      modulesRoot,
      fetch: async () => { throw new TypeError('fetch failed'); },
    })).rejects.toThrow('离线或网络不可用');

    // 2. Tampered archive rejected by integrity verification
    const tampered = new Uint8Array(bytes);
    tampered[tampered.length - 10]! ^= 0xff;
    await expect(ensureOptionalRuntimePackage('libreoffice-kit', { runtime, modulesRoot, fetch: async () => new Response(tampered) })).rejects.toThrow('完整性校验失败');

    // 3. Valid first-use download extracts and records receipt
    let downloads = 0;
    const onlineFetch = (async () => { downloads++; return new Response(new Uint8Array(bytes)); }) as unknown as typeof fetch;
    const installedPath = await ensureOptionalRuntimePackage('libreoffice-kit', { runtime, modulesRoot, fetch: onlineFetch });
    expect(installedPath).toBe(resolve(modulesRoot, optionalSpec.package));
    expect(downloads).toBe(1);

    // Subsequent call uses verified cached installation without re-downloading
    const cachedPath = await ensureOptionalRuntimePackage('libreoffice-kit', { runtime, modulesRoot, fetch: onlineFetch });
    expect(cachedPath).toBe(installedPath);
    expect(downloads).toBe(1);

    const receipt = JSON.parse(await readFile(resolve(root, 'agents/optional-packages/optional-state.json'), 'utf8'));
    expect(receipt['libreoffice-kit']).toEqual({ version: optionalSpec.version, package: optionalSpec.package });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('remote downloadable plugin downloads, verifies integrity, stages, and upgrades on version change', async () => {
  const base = await mkdtemp(resolve(tmpdir(), 'worka-remote-plugin-'));
  try {
    const root = resolve(base, 'root'), runtime = resolve(base, 'runtime');
    await mkdir(resolve(root, 'agents'), { recursive: true });
    await mkdir(runtime, { recursive: true });
    const makeArchive = async (version: string) => {
      const dir = resolve(base, `pkg-${version}/package`);
      await mkdir(dir, { recursive: true });
      await writeFile(resolve(dir, 'package.json'), JSON.stringify({ name: 'dsh-bundle-test-acp', version }));
      const tgz = resolve(base, `dsh-bundle-test-acp-${version}.tgz`);
      expect(spawnSync('tar', ['-czf', tgz, '-C', resolve(base, `pkg-${version}`), 'package']).status).toBe(0);
      const bytes = await readFile(tgz);
      return { bytes, integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}` };
    };
    const v1 = await makeArchive('0.1.0');
    const v2 = await makeArchive('0.2.0');
    const specFor = (version: string, integrity: string): AgentSpec => ({
      provider: 'test-acp', name: 'TestACP', kind: 'plugin', package: 'dsh-bundle-test-acp', version, sizeMB: 1,
      resolved: `https://registry.npmjs.org/dsh-bundle-test-acp/-/dsh-bundle-test-acp-${version}.tgz`,
      integrity, settingsSection: 'test-acp',
    });
    await writeFile(resolve(runtime, 'agents.json'), JSON.stringify({ agents: [specFor('0.1.0', v1.integrity)] }));

    // 1. Tampered remote tarball fails before staging or stopping host
    const tampered = new Uint8Array(v1.bytes);
    tampered[tampered.length - 10]! ^= 0xff;
    const badRuntimes = new AgentRuntimes(root, runtime, { fetch: (async () => new Response(tampered)) as unknown as typeof fetch });
    expect((await badRuntimes.list())[0]).toMatchObject({ provider: 'test-acp', kind: 'plugin', installed: false, settingsSection: 'test-acp' });
    await expect(badRuntimes.prepareInstall('test-acp')).rejects.toThrow('完整性校验失败');

    // 2. Valid download streams progress, verifies integrity, and stages tarball
    let downloads = 0;
    const currentBytes = () => (downloads === 0 ? v1.bytes : v2.bytes);
    const runtimes = new AgentRuntimes(root, runtime, {
      fetch: (async () => {
        const bytes = currentBytes();
        downloads++;
        return new Response(new Uint8Array(bytes), { status: 200, headers: { 'content-length': String(bytes.length) } });
      }) as unknown as typeof fetch,
    });
    const progress: number[] = [];
    await runtimes.prepareInstall('test-acp', percent => progress.push(percent));
    expect(downloads).toBe(1);
    expect(progress.at(-1)).toBe(99);
    const stagedV1 = resolve(root, 'agents/plugin-archives/dsh-bundle-test-acp-0.1.0.tgz');
    expect(await readFile(stagedV1)).toEqual(v1.bytes);

    // Subsequent prepareInstall reuses already verified staged archive without re-downloading
    await runtimes.prepareInstall('test-acp');
    expect(downloads).toBe(1);

    // 3. Installed outdated remote plugin upgrades on updateInstalledPlugins
    await mkdir(resolve(root, 'dsh/profiles/web/node_modules/dsh-bundle-test-acp'), { recursive: true });
    await writeFile(runtimes.profileManifest, JSON.stringify({ dependencies: { 'dsh-bundle-test-acp': `file:${stagedV1}` } }));
    await writeFile(resolve(root, 'dsh/profiles/web/node_modules/dsh-bundle-test-acp/package.json'), JSON.stringify({ name: 'dsh-bundle-test-acp', version: '0.1.0' }));
    await writeFile(resolve(runtime, 'agents.json'), JSON.stringify({ agents: [specFor('0.2.0', v2.integrity)] }));
    const dshCalls: string[][] = [];
    (runtimes as unknown as { dshPlugin(args: string[]): Promise<void> }).dshPlugin = async args => {
      dshCalls.push(args);
      await writeFile(resolve(root, 'dsh/profiles/web/node_modules/dsh-bundle-test-acp/package.json'), JSON.stringify({ name: 'dsh-bundle-test-acp', version: '0.2.0' }));
    };
    await runtimes.updateInstalledPlugins();
    expect(downloads).toBe(2);
    const stagedV2 = resolve(root, 'agents/plugin-archives/dsh-bundle-test-acp-0.2.0.tgz');
    expect(dshCalls).toEqual([['add', `dsh-bundle-test-acp@file:${stagedV2}`, '--save-exact', '--config.auto-install-peers=false']]);
    expect((await runtimes.list())[0]).toMatchObject({ installed: true, version: '0.2.0', outdated: false });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
