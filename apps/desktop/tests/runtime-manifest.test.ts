import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dir, '../../..');
const read = (path: string) => JSON.parse(readFileSync(resolve(root, path), 'utf8'));
test('desktop runtime lock and plugin require the same DSH generation', () => {
  const plugin = read('package.json');
  const runtime = read('apps/desktop/runtime/package.json');
  const lock = read('apps/desktop/runtime/package-lock.json');
  const version = plugin.peerDependencies['@deepseek-ai/dsh'];
  expect(runtime.dependencies['@deepseek-ai/dsh']).toBe(version);
  expect(lock.packages[''].dependencies).toEqual(runtime.dependencies);
  expect(lock.packages.worka.peerDependencies).toEqual(plugin.peerDependencies);
  // Explicit host services keep the generation pinned during strict installation;
  // provider/account/PTC plugins must not resolve a different host implicitly.
  for (const name of ['dsh-llm-deepseek', 'dsh-deepseek-account', 'dsh-ptc-runtime']) {
    const id = `@deepseek-ai/${name}`;
    expect(runtime.dependencies[id]).toBe(version);
    expect(lock.packages[`node_modules/${id}`]?.version).toBe(version);
  }
  for (const [name, expected] of Object.entries({ '@deepseek-ai/cordis': '4.0.5', '@deepseek-ai/cordis-plugin-group': '1.0.5',
    '@deepseek-ai/cordis-plugin-include': '1.0.10', '@deepseek-ai/cordis-plugin-loader': '1.0.6', '@deepseek-ai/schemastery': '3.18.5' })) {
    expect(lock.packages[`node_modules/${name}`]?.version).toBe(expected);
  }
  const hostPackages = Object.entries(lock.packages).filter(([path]) =>
    path.split('node_modules/').at(-1)?.startsWith('@deepseek-ai/dsh'));
  expect(hostPackages.length).toBeGreaterThan(100);
  for (const [path, entry] of hostPackages) {
    expect({ path, version: (entry as { version: string }).version }).toEqual({ path, version });
  }
});

test('Claude SDK stays pinned to the on-demand runtime when an overlay regenerates the lock', () => {
  const lock = read('apps/desktop/runtime/package-lock.json');
  const agents = read('apps/desktop/runtime/agents.json').agents as { provider: string; package: string; version: string }[];
  const claude = agents.find(agent => agent.provider === 'relay-claude');
  expect(claude).toBeDefined();
  const declared = lock.packages['node_modules/relay-dsh-plugin-claude'].dependencies['@anthropic-ai/claude-agent-sdk'];
  expect(declared).toBe(claude!.version);
  expect(lock.packages['node_modules/@anthropic-ai/claude-agent-sdk'].version).toBe(claude!.version);
  expect(lock.packages[`node_modules/${claude!.package}`].version).toBe(claude!.version);
});

test('both desktop targets follow the latest Codex release while keeping a consistent fallback launcher lock', () => {
  const runtime = read('apps/desktop/runtime/package.json');
  const { packages } = read('apps/desktop/runtime/package-lock.json');
  const launcher = packages['node_modules/@openai/codex'];
  expect(launcher.version).toBe(runtime.overrides['@openai/codex']);
  for (const file of ['agents.json', 'agents-win32-x64.json']) {
    const agent = read('apps/desktop/runtime/' + file).agents.find((item: { provider: string }) => item.provider === 'relay-codex');
    expect(agent).toMatchObject({ version: 'latest', releasePackage: '@openai/codex' });
    const platform = packages['node_modules/' + agent.package];
    expect(launcher.optionalDependencies[agent.package]).toBe('npm:@openai/codex@' + platform.version);
    expect(platform.integrity).toMatch(/^sha512-/);
  }
});
