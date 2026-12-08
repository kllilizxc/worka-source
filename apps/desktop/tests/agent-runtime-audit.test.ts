import { expect, test } from 'bun:test';
import { copyFile, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { writePackagingFixture } from '../connection-client/packaging-fixture.ts';
import { tunnelSpec } from '../scripts/optional-tunnel.mjs';

const spec = { provider: 'relay-test', package: '@test/agent-darwin-arm64', resolved: 'https://registry.npmjs.org/@test/agent/-/agent-1.0.0.tgz', integrity: 'sha512-fixture' };
const require = createRequire(import.meta.url);
async function fixture(platform: 'darwin' | 'win32' = 'darwin') {
  const root = await mkdtemp(resolve(tmpdir(), 'worka-agent-audit-'));
  const suffix = platform === 'win32' ? '.exe' : '';
  const cmdSuffix = platform === 'win32' ? '.cmd' : '';
  for (const path of ['BUN-LICENSE.md', `bin/bun${suffix}`, 'bin/node-preload.cjs', 'bin/pkg-cli.mjs', `bin/node${cmdSuffix}`, `bin/dsh${cmdSuffix}`, `bin/pnpm${cmdSuffix}`, `bin/npm${cmdSuffix}`, `bin/npx${cmdSuffix}`, 'node_modules/@deepseek-ai/dsh/lib/bin.js', 'node_modules/@openai/codex/bin/codex.js', 'node_modules/semver/index.js', 'node_modules/yaml/index.js']) {
    await mkdir(dirname(resolve(root, path)), { recursive: true });
    await writeFile(resolve(root, path), path === 'bin/node' ? '#!/bin/sh\nELECTRON_RUN_AS_NODE=1\n' : 'fixture');
  }
  await writeFile(resolve(root, 'node_modules/semver/package.json'), JSON.stringify({ name: 'semver', main: 'index.js' }));
  await writeFile(resolve(root, 'node_modules/yaml/package.json'), JSON.stringify({ name: 'yaml', main: 'index.js' }));
  // Byte-layout fixture, never a compiled client or an execution smoke test.
  await writePackagingFixture(root, { platform, arch: platform === 'win32' ? 'x64' : 'arm64' });
  const worka = resolve(root, 'node_modules/@realiz3r/worka');
  const wechat = resolve(worka, 'dist/providers/wechat/runtime');
  await mkdir(wechat, { recursive: true });
  await writeFile(resolve(worka, 'package.json'), JSON.stringify({ name: '@realiz3r/worka', version: '0.0.0' }));
  await writeFile(resolve(wechat, 'NOTICE'), 'non-executable fixture');
  const archive = 'wechat-runtime-darwin-arm64.tar.gz';
  const packed = spawnSync('tar', ['-czf', resolve(wechat, archive), '-C', wechat, 'NOTICE']);
  if (packed.status !== 0) throw new Error('Failed to create runtime audit fixture');
  await writeFile(resolve(wechat, 'release.json'), JSON.stringify({ version: '0.0.0', platform: 'darwin', arch: 'arm64', archive,
    sha256: createHash('sha256').update(await readFile(resolve(wechat, archive))).digest('hex') }));
  const optionalBinaries = [await tunnelSpec(root)];
  await writeFile(resolve(root, 'agents.json'), JSON.stringify({ agents: [spec], optionalBinaries }));
  return { root, optionalBinaries, run: (...args: string[]) => spawnSync(process.execPath, [resolve(import.meta.dir, '../scripts/audit-release.mjs'), root, ...args], { encoding: 'utf8' }) };
}

test('Windows afterPack enforces the edition audit before returning the tree to the archiver', async () => {
  const { root } = await fixture('win32');
  const staging = await mkdtemp(resolve(tmpdir(), 'worka-after-pack-'));
  try {
    const repo = resolve(import.meta.dir, '../../..'), projectDir = resolve(staging, 'apps/desktop');
    const appOutDir = resolve(staging, 'win-unpacked');
    await copyFile(process.execPath, resolve(root, 'bin/bun'));
    const dsh = resolve(root, 'node_modules/@deepseek-ai/dsh');
    await writeFile(resolve(dsh, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.1-rc.5' }));
    await writeFile(resolve(dsh, 'lib/bin.js'), 'export {};\n');
    for (const name of ['record-worker.js', 'record-worker-runtime.js', 'execution-worker.js', 'execution-worker-runtime.js', 'worker.js', 'connection-worker.js'])
      await writeFile(resolve(root, 'node_modules/@realiz3r/worka/dist', name), 'export {};\n');
    await mkdir(projectDir, { recursive: true });
    await symlink(root, resolve(projectDir, '.runtime'), 'junction');
    for (const name of ['scripts', 'providers']) await symlink(resolve(repo, name), resolve(staging, name), 'junction');
    const hook = resolve(import.meta.dir, '../scripts/after-pack.cjs');
    const context = { appOutDir, electronPlatformName: 'win32', packager: { projectDir, appInfo: {} } };
    const run = (edition = '') => spawnSync(process.execPath, ['-e',
      'require(process.argv[1])(JSON.parse(process.argv[2])).catch(error => { console.error(error); process.exitCode = 1; })',
      hook, JSON.stringify(context)], { encoding: 'utf8', env: { ...process.env, WORKA_APP_EDITION: edition } });
    const metadata = resolve(root, 'release.json'), release = JSON.parse(await readFile(metadata, 'utf8'));
    await writeFile(metadata, JSON.stringify({ ...release, edition: 'internal' }));
    await writeFile(resolve(root, 'github-auth.json'), '{}');
    const internal = run();
    expect(internal.status, internal.stderr).toBe(0);
    expect(internal.stdout).toContain('PACKAGED_RESOURCES_AUDIT_OK');
    expect(run('external').stderr).toContain('edition differs');
    await writeFile(metadata, JSON.stringify({ ...release, edition: 'external' }));
    const invalid = run('external');
    expect(invalid.status).not.toBe(0);
    expect(invalid.stderr).toContain('Private GitHub configuration');
  } finally {
    await rm(staging, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test('packaged Windows accepts pinned WeChat metadata without the Mac archive and rejects restoring it', async () => {
  const { root, run } = await fixture('win32');
  const archive = resolve(root, 'node_modules/@realiz3r/worka/dist/providers/wechat/runtime/wechat-runtime-darwin-arm64.tar.gz');
  try {
    await rm(archive);
    const accepted = run();
    expect(accepted.status, accepted.stderr).toBe(0);
    await writeFile(archive, 'off-platform runtime');
    expect(run().stderr).toContain('must not ship on win32/x64');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('release audit requires bundled configuration and an agent archive admitted by DSH', async () => {
  const { root, optionalBinaries, run } = await fixture();
  try {
    await mkdir(resolve(root, 'agent-plugins'));
    const source = resolve(root, 'plugin-fixture/package');
    await mkdir(source, { recursive: true });
    await writeFile(resolve(source, 'package.json'), JSON.stringify({ name: '@test/example-agent', version: '1.0.0' }));
    const packed = spawnSync('tar', ['-czf', resolve(root, 'agent-plugins/example.tgz'), '-C', dirname(source), 'package']);
    if (packed.status !== 0) throw new Error('Failed to create agent plugin fixture');
    await rm(dirname(source), { recursive: true });
    await writeFile(resolve(root, 'agents.json'), JSON.stringify({ agents: [{
      kind: 'plugin', package: '@test/example-agent', version: '1.0.0', archive: 'agent-plugins/example.tgz', configProbe: '.config/example/provider.json',
    }], optionalBinaries }));
    const result = run('--internal');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('configuration must be bundled');
    await mkdir(resolve(root, 'agent-configs'));
    await writeFile(resolve(root, 'agent-configs/example.json'), '{}');
    const manifest = JSON.parse(await readFile(resolve(root, 'agents.json'), 'utf8'));
    manifest.agents[0].configDefaults = 'agent-configs/example.json';
    await writeFile(resolve(root, 'agents.json'), JSON.stringify(manifest));
    // Use the real validator without placing an external symlink in the audited tree.
    const boot = resolve(root, 'node_modules/@deepseek-ai/dsh-app-boot');
    await mkdir(boot, { recursive: true });
    await writeFile(resolve(boot, 'package.json'), JSON.stringify({ type: 'module', exports: './index.js' }));
    await writeFile(resolve(boot, 'index.js'), `export { evaluatePluginCompatibility, getDshRuntimeVersion } from ${JSON.stringify(pathToFileURL(require.resolve('@deepseek-ai/dsh-app-boot')).href)};`);
    expect(run('--internal').status).toBe(0);
    await mkdir(source, { recursive: true });
    await writeFile(resolve(source, 'package.json'), JSON.stringify({ name: '@test/example-agent', version: '1.0.0',
      dsh: { bundle: { patch: 'patch.yml' } }, peerDependencies: { '@deepseek-ai/dsh-llm': '0.2.1-rc.2' } }));
    const incompatible = spawnSync('tar', ['-czf', resolve(root, 'agent-plugins/example.tgz'), '-C', dirname(source), 'package']);
    if (incompatible.status !== 0) throw new Error('Failed to create incompatible agent plugin fixture');
    await rm(dirname(source), { recursive: true });
    const rejected = run('--internal');
    expect(rejected.status).not.toBe(0);
    expect(rejected.stderr).toContain('DSH would reject its installation');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('release audit accepts pinned downloads without bundled native binaries', async () => {
  const { root, run } = await fixture();
  try { const result = run(); expect(result.status).toBe(0); expect(result.stdout).toContain('RELEASE_AUDIT_OK'); }
  finally { await rm(root, { recursive: true, force: true }); }
});

test('release audit rejects a native binary package accidentally retained in the app', async () => {
  const { root, run } = await fixture();
  try {
    await mkdir(resolve(root, 'node_modules', spec.package), { recursive: true });
    const result = run(); expect(result.status).not.toBe(0); expect(result.stderr).toContain('on-demand binary bundled');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('release audit requires integrity and the tarball URL for on-demand binaries', async () => {
  const { root, optionalBinaries, run } = await fixture();
  try {
    await writeFile(resolve(root, 'agents.json'), JSON.stringify({ agents: [{ ...spec, integrity: undefined }], optionalBinaries }));
    const result = run(); expect(result.status).not.toBe(0); expect(result.stderr).toContain('missing pinned download');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('release audit accepts Codex latest with integrity resolved at download time', async () => {
  const { root, optionalBinaries, run } = await fixture();
  try {
    await writeFile(resolve(root, 'agents.json'), JSON.stringify({ agents: [{ provider: 'relay-codex', package: '@openai/codex-darwin-arm64', releasePackage: '@openai/codex', version: 'latest' }], optionalBinaries }));
    expect(run().status).toBe(0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('release audit accepts an optional connection client only with its exact download manifest', async () => {
  const { root, run } = await fixture();
  try {
    await rm(resolve(root, 'bin/worka-tunnel'));
    expect(run().status).toBe(0);
    await writeFile(resolve(root, 'agents.json'), JSON.stringify({ agents: [spec], optionalBinaries: [] }));
    const result = run(); expect(result.status).not.toBe(0); expect(result.stderr).toContain('Optional tunnel manifest mismatch');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('release audit binds connection client integrity to the release manifest', async () => {
  const { root, run } = await fixture();
  try {
    const path = resolve(root, 'release.json'), release = JSON.parse(await readFile(path, 'utf8'));
    release.connectionClient.sha256 = '0'.repeat(64);
    await writeFile(path, JSON.stringify(release));
    const result = run(); expect(result.status).not.toBe(0); expect(result.stderr).toContain('Connection client: Invalid tunnel receipt');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('release audit excludes the separately deployed relay server', async () => {
  const { root, run } = await fixture();
  try {
    await writeFile(resolve(root, 'bin/worka-relay'), 'server fixture');
    const result = run(); expect(result.status).not.toBe(0); expect(result.stderr).toContain('relay server/source must not ship');
  } finally { await rm(root, { recursive: true, force: true }); }
});


test('internal update hosts are scoped while paths and other content remain audited', async () => {
  const { root, run } = await fixture();
  const path = resolve(root, 'node_modules/@realiz3r/worka/package.json');
  const manifest = { name: '@realiz3r/worka', workaUpdates: {
    registry: 'https://sk-desktop-test.example.test/npm',
    github: 'https://sk-desktop-test.example.test',
    workaRepository: 'git@sk-desktop-test.example.test:team/repo',
  } };
  try {
    await writeFile(path, JSON.stringify(manifest));
    expect(run('--internal').status).toBe(0);
    expect(run().stderr).toContain('developer/private content');
    await writeFile(path, JSON.stringify({ ...manifest, description: 'sk-desktop-test' }));
    expect(run('--internal').stderr).toContain('developer/private content');
    await writeFile(path, JSON.stringify({ ...manifest, workaUpdates: { ...manifest.workaUpdates, registry: 'https://forge.example.test/sk-desktop-test' } }));
    expect(run('--internal').stderr).toContain('developer/private content');
    await writeFile(path, JSON.stringify({ ...manifest, workaUpdates: { ...manifest.workaUpdates, workaRepository: 'git@forge.example.test:team/sk-desktop-test' } }));
    expect(run('--internal').stderr).toContain('developer/private content');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('release audit rejects private host patterns without relying on a specific company domain', async () => {
  const { root, run } = await fixture();
  const path = resolve(root, 'node_modules/@realiz3r/worka/package.json');
  try {
    for (const host of ['dev.corp.example.test', 'code.pie.example.test', 'npm.example.test']) {
      await writeFile(path, JSON.stringify({ name: '@realiz3r/worka', description: `https://${host}/resource` }));
      expect(run().stderr).toContain('developer/private content');
    }
    await writeFile(path, JSON.stringify({ name: '@realiz3r/worka', description: 'https://registry.npmjs.org/package Pie.parser.LangiumParser' }));
    expect(run().status).toBe(0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('public release audit accepts on-demand remote plugins and rejects invalid or pre-bundled ones', async () => {
  const { root, optionalBinaries, run } = await fixture();
  const remotePlugin = {
    provider: 'antigravity-acp', name: 'Antigravity', kind: 'plugin', package: 'dsh-bundle-antigravity-host', version: '0.1.53', sizeMB: 1,
    resolved: 'https://registry.npmjs.org/dsh-bundle-antigravity-host/-/dsh-bundle-antigravity-host-0.1.53.tgz',
    integrity: 'sha512-I9yDZneDILvV4cM1KubuuetTi6aIjEpOgdO3MGAST1nDf3OHwTFL0bye7xf2EhCu0a2HosQXmmpdlpPkhI/eIA==',
    settingsSection: 'antigravity-acp',
  };
  try {
    await writeFile(resolve(root, 'agents.json'), JSON.stringify({ agents: [spec, remotePlugin], optionalBinaries }));
    expect(run().status).toBe(0);

    await writeFile(resolve(root, 'agents.json'), JSON.stringify({ agents: [spec, { ...remotePlugin, integrity: undefined }], optionalBinaries }));
    expect(run().stderr).toContain('missing pinned download for antigravity-acp');

    await writeFile(resolve(root, 'agents.json'), JSON.stringify({ agents: [spec, { ...remotePlugin, configDefaults: 'agent-configs/x.json' }], optionalBinaries }));
    expect(run().stderr).toContain('Private agent configuration');

    await writeFile(resolve(root, 'agents.json'), JSON.stringify({ agents: [spec, remotePlugin], optionalBinaries }));
    await mkdir(resolve(root, 'node_modules', remotePlugin.package), { recursive: true });
    expect(run().stderr).toContain('on-demand plugin bundled for antigravity-acp');
  } finally { await rm(root, { recursive: true, force: true }); }
});
