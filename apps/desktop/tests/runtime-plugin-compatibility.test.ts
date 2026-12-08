import { expect, test } from 'bun:test';
import { mkdtemp, mkdir, readFile, writeFile, symlink, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { assertRuntimePluginCompatibility, assertAgentPluginCompatibility } from '../scripts/runtime-plugin-compatibility.mjs';
import { execFileSync } from 'node:child_process';

const require = createRequire(import.meta.url);
test('on-demand archives reject old DSH peers and mismatched manifest versions before shipping', async () => {
  const root = await mkdtemp(resolve(tmpdir(), 'worka-agent-admission-'));
  try {
    const modules = resolve(root, 'node_modules/@deepseek-ai');
    await mkdir(modules, { recursive: true });
    await symlink(dirname(require.resolve('@deepseek-ai/dsh-app-boot/package.json')), resolve(modules, 'dsh-app-boot'));
    await writeFile(resolve(root, 'package.json'), '{}');
    const { getDshRuntimeVersion } = await import('@deepseek-ai/dsh-app-boot');
    const version = getDshRuntimeVersion();
    const agent = { package: '@test/on-demand', version: '1.0.0' };
    const plugin = { name: agent.package, version: agent.version, dsh: { bundle: { patch: 'patch.yml' } },
      peerDependencies: { '@deepseek-ai/dsh-llm': '0.2.1-rc.2' } };
    await mkdir(resolve(root, 'package'));
    const archive = resolve(root, 'agent.tgz');
    const pack = async (value: unknown) => {
      await writeFile(resolve(root, 'package/package.json'), JSON.stringify(value));
      execFileSync('tar', ['-czf', archive, '-C', root, 'package']);
    };
    await pack(plugin);
    await expect(assertAgentPluginCompatibility(root, agent, archive)).rejects.toThrow('DSH would reject its installation');
    await pack({ ...plugin, peerDependencies: { '@deepseek-ai/dsh-llm': version } });
    await assertAgentPluginCompatibility(root, agent, archive);
    await expect(assertAgentPluginCompatibility(root, { ...agent, version: '2.0.0' }, archive)).rejects.toThrow('does not match');
  } finally { await rm(root, { recursive: true, force: true }); }
});
test('both editions lock Relay packages admitted by their pinned DSH runtime', async () => {
  const lock = JSON.parse(await readFile(new URL('../runtime/package-lock.json', import.meta.url), 'utf8'));
  const { evaluatePluginCompatibility } = await import('@deepseek-ai/dsh-app-boot');
  const version = lock.packages['node_modules/@deepseek-ai/dsh-app-boot'].version;
  for (const name of ['relay-dsh-plugin-codex', 'relay-dsh-plugin-claude']) {
    expect(evaluatePluginCompatibility({ ...lock.packages[`node_modules/${name}`], name }, {}, version)).toBeUndefined();
  }
});

test('packaging uses DSH startup admission, including optional peers that npm can install', async () => {
  const root = await mkdtemp(resolve(tmpdir(), 'worka-plugin-admission-'));
  try {
    const modules = resolve(root, 'node_modules');
    await mkdir(resolve(modules, '@deepseek-ai'), { recursive: true });
    await symlink(dirname(require.resolve('@deepseek-ai/dsh-app-boot/package.json')), resolve(modules, '@deepseek-ai/dsh-app-boot'));
    await mkdir(resolve(modules, 'fixture-relay'));
    await writeFile(resolve(root, 'package.json'), JSON.stringify({ dependencies: { 'fixture-relay': '1.0.0' } }));
    const { getDshRuntimeVersion } = await import('@deepseek-ai/dsh-app-boot');
    const version = getDshRuntimeVersion();
    const path = resolve(modules, 'fixture-relay/package.json');
    const plugin = { name: 'fixture-relay', version: '1.0.0', dsh: { bundle: { patch: 'patch.yml' } },
      peerDependencies: { '@deepseek-ai/dsh-llm': '0.0.1' }, peerDependenciesMeta: { '@deepseek-ai/dsh-llm': { optional: true } } };
    await writeFile(path, JSON.stringify(plugin));
    await expect(assertRuntimePluginCompatibility(root)).rejects.toThrow('DSH would skip this plugin');
    await writeFile(path, JSON.stringify({ ...plugin, engines: { dsh: version } }));
    expect(await assertRuntimePluginCompatibility(root)).toEqual({ runtimeVersion: version, plugins: [{ name: 'fixture-relay', version: '1.0.0' }] });
  } finally { await rm(root, { recursive: true, force: true }); }
});
