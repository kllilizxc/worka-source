import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { packageMacos, verifyUpdateArtifacts } from '../scripts/package-macos.mjs';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { copyRuntimePayload } from '../scripts/runtime-payload.mjs';
import afterPack from '../scripts/after-pack.cjs';
import { load as loadYaml } from 'js-yaml';
import plist from 'plist';

test('hardened desktop and helper signatures permit audio input while retaining Electron runtime entitlements', async () => {
  const project = new URL('../', import.meta.url);
  const config = JSON.parse(await readFile(new URL('package.json', project), 'utf8')).build.mac;
  assert.equal(config.entitlements, config.entitlementsInherit);
  const entitlements=plist.parse(await readFile(new URL(config.entitlements, project),'utf8'));
  for(const name of ['com.apple.security.cs.allow-jit','com.apple.security.cs.allow-unsigned-executable-memory','com.apple.security.cs.disable-library-validation','com.apple.security.device.audio-input']) assert.equal(entitlements[name],true);
  assert.equal(entitlements['com.apple.security.device.camera'],undefined);
  assert.match(config.extendInfo.NSMicrophoneUsageDescription,/microphone/i);
});

async function fixture(t, { identity = null, artifacts, beforeBuild, beforeRun, edition = 'external', afterBuild, afterMount } = {}) {
  const projectDir = await mkdtemp(join(tmpdir(), 'worka-package-test-'));
  t.after(() => rm(projectDir, { recursive: true, force: true }));
  await writeFile(join(projectDir, 'package.json'), JSON.stringify({
    build: { productName: 'Test App', directories: { output: 'custom output' }, mac: { identity } },
  }));
  const appPath = join(projectDir, 'custom output/mac-arm64/Test App.app');
  const dmgPath = join(projectDir, 'actual builder artifact.dmg');
  const runtime = join(projectDir, '.runtime');
  await mkdir(join(runtime, 'worka/dist'), {recursive: true});
  await writeFile(join(runtime, 'worka/package.json'), JSON.stringify({name: '@realiz3r/worka', version: '1.2.0'}));
  await writeFile(join(runtime, 'release.json'), JSON.stringify({edition}));
  await writeFile(join(runtime, 'agents.json'), JSON.stringify({agents: edition === 'internal' ? [{kind: 'plugin', archive: 'agent-plugins/fixture.tgz'}] : []}));
  if (edition === 'internal') {
    await mkdir(join(runtime, 'agent-plugins'));
    await writeFile(join(runtime, 'agent-plugins/fixture.tgz'), 'plugin fixture');
    await writeFile(join(runtime, 'worka/dist/market.json'), JSON.stringify({catalogUrl: 'https://git.example.test/api/v3/repos/team/market/contents/catalog.jsonl?ref=main'}));
    await writeFile(join(runtime, 'worka/dist/internal-release.json'), JSON.stringify({edition}));
    const auth = JSON.stringify({hosts: [{origin: 'https://git.example.test', clientId: 'fixture', archiveOrigins: []}]});
    await writeFile(join(runtime, 'worka/dist/github-auth.json'), auth);
    await writeFile(join(runtime, 'github-auth.json'), auth);
  }
  const calls = [];
  const options = {
    projectDir, platform: 'darwin', environment: {},
    build: async options => {
      calls.push({ type: 'build', options });
      await beforeBuild?.(options);
      if (options.mac[0] === 'dir') {
        await copyRuntimePayload(runtime, join(appPath, 'Contents/Resources/runtime'));
        await afterPack.configureAppUpdater(runtime, join(appPath, 'Contents/Resources'), 'test-app-updater');
      }
      await afterBuild?.(options, appPath);
      return options.mac[0] === 'dir' ? [] : (artifacts ?? [dmgPath, `${dmgPath}.blockmap`]);
    },
    run: async (command, args) => {
      calls.push({ type: 'run', command, args });
      await beforeRun?.(command, args);
      if (args[0] === 'attach') {
        const mountedApp = join(args[4], 'Test App.app');
        await cp(appPath, mountedApp, {recursive: true});
        await afterMount?.(mountedApp);
      }
      if (args[0] === 'detach') await rm(join(args[1], 'Test App.app'), {recursive: true, force: true});
    },
  };
  return {
    options, calls, appPath, dmgPath,
    mountPoint: () => calls.find(call => call.args?.[0] === 'attach')?.args[4],
  };
}

test('seals the completed App, packages those bytes and verifies this build\'s mounted DMG', async t => {
  const f = await fixture(t);
  assert.deepEqual(await packageMacos(f.options), { appPath: f.appPath, dmgPath: f.dmgPath });
  const mountPoint = f.mountPoint();
  assert.deepEqual(f.calls, [
    { type: 'build', options: { projectDir: f.options.projectDir, arm64: true, publish: 'never', mac: ['dir'] } },
    { type: 'run', command: '/usr/bin/codesign', args: ['--force', '--deep', '--sign', '-', '--timestamp=none', f.appPath] },
    { type: 'run', command: '/usr/bin/codesign', args: ['--verify', '--deep', '--strict', '--verbose=2', f.appPath] },
    { type: 'build', options: { projectDir: f.options.projectDir, arm64: true, publish: 'never', mac: ['dmg'], prepackaged: f.appPath } },
    { type: 'run', command: '/usr/bin/hdiutil', args: ['verify', f.dmgPath] },
    { type: 'run', command: '/usr/bin/hdiutil', args: ['attach', '-readonly', '-nobrowse', '-mountpoint', mountPoint, f.dmgPath] },
    { type: 'run', command: '/usr/bin/codesign', args: ['--verify', '--deep', '--strict', '--verbose=2', join(mountPoint, 'Test App.app')] },
    { type: 'run', command: '/usr/bin/hdiutil', args: ['detach', mountPoint] },
  ]);
  await assert.rejects(stat(mountPoint), { code: 'ENOENT' });
});

test('a configured signing identity is never overwritten by ad-hoc signing', async t => {
  const f = await fixture(t, { identity: 'Developer ID Application: Test' });
  await packageMacos(f.options);
  assert.equal(f.calls.filter(call => call.args?.includes('--sign')).length, 0);
  assert.equal(f.calls.filter(call => call.args?.includes('--strict')).length, 2);
});

test('an absent identity also keeps the normal builder signing path', async t => {
  const f = await fixture(t);
  const manifest = JSON.parse(await readFile(join(f.options.projectDir, 'package.json'), 'utf8'));
  delete manifest.build.mac.identity;
  await writeFile(join(f.options.projectDir, 'package.json'), JSON.stringify(manifest));
  await packageMacos(f.options);
  assert.equal(f.calls.filter(call => call.args?.includes('--sign')).length, 0);
});

test('rejects non-macOS execution before building or executing commands', async t => {
  const f = await fixture(t);
  await assert.rejects(packageMacos({ ...f.options, platform: 'linux' }), /require macOS/);
  assert.equal(f.calls.length, 0);
});

for (const failure of ['dir', '--force', '--verify', 'dmg', 'verify']) {
  test(`a ${failure} failure prevents all later packaging steps`, async t => {
    const problem = new Error(`failed ${failure}`);
    const f = await fixture(t, {
      beforeBuild: options => { if (options.mac[0] === failure) throw problem; },
      beforeRun: (_command, args) => { if (args[0] === failure) throw problem; },
    });
    await assert.rejects(packageMacos(f.options), error => error === problem);
    assert.equal(f.calls.at(-1).options?.mac[0] ?? f.calls.at(-1).args[0], failure);
    assert.equal(f.mountPoint(), undefined);
  });
}

for (const artifacts of [[], ['/tmp/one.dmg', '/tmp/two.dmg'], ['/tmp/old.dmg.blockmap']]) {
  test(`requires exactly one DMG from the current build (${artifacts.length} artifacts)`, async t => {
    const f = await fixture(t, { artifacts });
    await assert.rejects(packageMacos(f.options), /Expected one DMG from this build/);
    assert.equal(f.calls.some(call => call.command === '/usr/bin/hdiutil'), false);
  });
}

test('detaches and removes the temporary mountpoint after mounted App verification fails', async t => {
  const problem = new Error('mounted App signature invalid');
  const f = await fixture(t, {
    beforeRun: (_command, args) => {
      if (args[0] === '--verify' && args.at(-1) !== f.appPath) throw problem;
    },
  });
  await assert.rejects(packageMacos(f.options), error => error === problem);
  assert.deepEqual(f.calls.at(-1).args, ['detach', f.mountPoint()]);
  await assert.rejects(stat(f.mountPoint()), { code: 'ENOENT' });
});

test('attempts detach even after attach reports a failure', async t => {
  const problem = new Error('attach failed after partial mount');
  const f = await fixture(t, {
    beforeRun: (_command, args) => { if (args[0] === 'attach') throw problem; },
  });
  await assert.rejects(packageMacos(f.options), error => error === problem);
  assert.deepEqual(f.calls.at(-1).args, ['detach', f.mountPoint()]);
  await assert.rejects(stat(f.mountPoint()), { code: 'ENOENT' });
});

test('preserves both attach and detach errors while cleaning an empty mountpoint', async t => {
  const attachError = new Error('attach failed');
  const detachError = new Error('detach failed');
  const f = await fixture(t, {
    beforeRun: (_command, args) => {
      if (args[0] === 'attach') throw attachError;
      if (args[0] === 'detach') throw detachError;
    },
  });
  await assert.rejects(packageMacos(f.options), error => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [attachError, detachError]);
    return true;
  });
  await assert.rejects(stat(f.mountPoint()), { code: 'ENOENT' });
});

test('a failed detach fails packaging and never recursively removes mounted contents', async t => {
  const detachError = new Error('volume busy');
  const f = await fixture(t, {
    beforeRun: async (_command, args) => {
      if (args[0] === 'attach') {
        t.after(() => rm(args[4], { recursive: true, force: true })); // Mock directory, never mounted.
        await writeFile(join(args[4], 'retained.txt'), 'keep these bytes');
      }
      if (args[0] === 'detach') throw detachError;
    },
  });
  await assert.rejects(packageMacos(f.options), error => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors[0], detachError);
    assert.equal(error.errors[1].code, 'ENOTEMPTY');
    return true;
  });
  assert.equal(await readFile(join(f.mountPoint(), 'retained.txt'), 'utf8'), 'keep these bytes');
});


for (const location of ['App', 'DMG']) for (const file of ['node_modules/@realiz3r/worka/dist/market.json', 'node_modules/@realiz3r/worka/dist/github-auth.json', 'github-auth.json', 'agent-plugins/fixture.tgz']) {
  test(`rejects missing internal ${file} in the actual ${location}`, async t => {
    const remove = app => rm(join(app, 'Contents/Resources/runtime', file));
    const f = await fixture(t, {edition: 'internal',
      ...(location === 'App' ? {afterBuild: (options, app) => options.mac[0] === 'dir' && remove(app)} : {afterMount: remove}),
    });
    await assert.rejects(packageMacos(f.options));
    if (location === 'DMG') {
      assert.deepEqual(f.calls.at(-1).args, ['detach', f.mountPoint()]);
      await assert.rejects(stat(f.mountPoint()), {code: 'ENOENT'});
    }
  });
}

test('rejects a changed market URL in the mounted DMG even when signature verification succeeds', async t => {
  const f = await fixture(t, {edition: 'internal', afterMount: app => writeFile(join(app, 'Contents/Resources/runtime/node_modules/@realiz3r/worka/dist/market.json'), JSON.stringify({catalogUrl: 'https://git.example.test/api/v3/repos/team/other/contents/catalog.jsonl?ref=main'}))});
  await assert.rejects(packageMacos(f.options), /differ/);
  await assert.rejects(stat(f.mountPoint()), {code: 'ENOENT'});
});

test('rejects private configuration left in an external prepared runtime before building', async t => {
  const f = await fixture(t);
  await writeFile(join(f.options.projectDir, '.runtime/worka/dist/market.json'), '{}');
  await assert.rejects(packageMacos(f.options), /External runtime/);
  assert.equal(f.calls.length, 0);
});

test('rejects preparation without an explicit edition before building', async t => {
  const f = await fixture(t);
  await writeFile(join(f.options.projectDir, '.runtime/release.json'), '{}');
  await assert.rejects(packageMacos(f.options), /edition is missing/);
  assert.equal(f.calls.length, 0);
});

test('accepts matching complete internal inputs through App and DMG verification', async t => {
  const f = await fixture(t, {edition: 'internal'});
  await packageMacos(f.options);
});

test('rejects an old internal runtime that requires the recipient to supply plugin configuration', async t => {
  const f = await fixture(t, {edition: 'internal'});
  const manifest = join(f.options.projectDir, '.runtime/agents.json');
  const agents = JSON.parse(await readFile(manifest, 'utf8'));
  agents.agents[0].configProbe = '.config/example/provider.json';
  await writeFile(manifest, JSON.stringify(agents));
  await assert.rejects(packageMacos(f.options), /configuration must be bundled/);
  assert.equal(f.calls.length, 0);
});

test('binds bundled agent defaults to the verified App and DMG bytes', async t => {
  const f = await fixture(t, {edition: 'internal', afterMount: async app => {
    await writeFile(join(app, 'Contents/Resources/runtime/agent-configs/example.json'), '{"modified":true}');
  }});
  const runtime = join(f.options.projectDir, '.runtime');
  await mkdir(join(runtime, 'agent-configs'));
  await writeFile(join(runtime, 'agent-configs/example.json'), '{}');
  await writeFile(join(runtime, 'agents.json'), JSON.stringify({ agents: [{kind: 'plugin', archive: 'agent-plugins/fixture.tgz', configDefaults: 'agent-configs/example.json'}] }));
  await assert.rejects(packageMacos(f.options), /edition inputs differ/);
});

test('rejects leftover agent defaults in an external runtime', async t => {
  const f = await fixture(t);
  await mkdir(join(f.options.projectDir, '.runtime/agent-configs'));
  await writeFile(join(f.options.projectDir, '.runtime/agent-configs/example.json'), '{}');
  await assert.rejects(packageMacos(f.options), /private agent configuration/);
  assert.equal(f.calls.length, 0);
});

test('accepts an external runtime with an on-demand remote plugin while rejecting bundled plugin archives', async t => {
  const f = await fixture(t);
  const manifestPath = join(f.options.projectDir, '.runtime/agents.json');
  await writeFile(manifestPath, JSON.stringify({
    agents: [{
      provider: 'antigravity-acp', name: 'Antigravity', kind: 'plugin', package: 'dsh-bundle-antigravity-host', version: '0.1.53', sizeMB: 1,
      resolved: 'https://registry.npmjs.org/dsh-bundle-antigravity-host/-/dsh-bundle-antigravity-host-0.1.53.tgz',
      integrity: 'sha512-I9yDZneDILvV4cM1KubuuetTi6aIjEpOgdO3MGAST1nDf3OHwTFL0bye7xf2EhCu0a2HosQXmmpdlpPkhI/eIA==',
    }],
  }));
  await packageMacos(f.options);

  await writeFile(manifestPath, JSON.stringify({
    agents: [{ kind: 'plugin', archive: 'agent-plugins/fixture.tgz' }],
  }));
  await assert.rejects(packageMacos(f.options), /private edition inputs/);
});

test('auto-update metadata binds this version and the actual ZIP bytes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'worka-update-artifacts-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const zip = join(root, 'Worka-1.2.0-arm64-mac.zip'), metadata = join(root, 'latest-mac.yml');
  await writeFile(zip, 'fixed signed app zip');
  const digest = createHash('sha512').update(await readFile(zip)).digest('base64');
  await writeFile(metadata, `version: 1.2.0\nfiles:\n  - url: Worka-1.2.0-arm64-mac.zip\n    sha512: ${digest}\n`);
  assert.deepEqual(await verifyUpdateArtifacts(root, '1.2.0', [zip]), [zip, metadata]);
  await assert.rejects(verifyUpdateArtifacts(root, '1.3.0', [zip]), /版本/);
  await writeFile(zip, 'modified zip');
  await assert.rejects(verifyUpdateArtifacts(root, '1.2.0', [zip]), /完整性/);
  await writeFile(metadata, `version: 1.2.0\nfiles:\n  - url: ../other.zip\n    sha512: ${digest}\n`);
  await assert.rejects(verifyUpdateArtifacts(root, '1.2.0', [zip]), /本轮以外/);
});

test('an auto-update build requires a real signing identity before building', async t => {
  const f = await fixture(t);
  await writeFile(join(f.options.projectDir, '.runtime/app-updates.json'), JSON.stringify({provider: 'github', host: 'git.example.test', owner: 'team', repo: 'worka'}));
  await assert.rejects(packageMacos(f.options), /Developer ID/);
  assert.equal(f.calls.length, 0);
});

test('an auto-update build cannot silently skip notarization or accept partial credentials', async t => {
  const f = await fixture(t, {identity: 'Developer ID Application: Test'});
  await writeFile(join(f.options.projectDir, '.runtime/app-updates.json'), JSON.stringify({provider: 'github', host: 'git.example.test', owner: 'team', repo: 'worka'}));
  await assert.rejects(packageMacos(f.options), /公证凭据/);
  f.options.environment = {APPLE_ID: 'fixture@example.test', APPLE_KEYCHAIN_PROFILE: 'test-profile'};
  await assert.rejects(packageMacos(f.options), /APPLE_APP_SPECIFIC_PASSWORD/);
  assert.equal(f.calls.length, 0);
});

test('internal GitHub.com update sources still require notarization credentials', async t => {
  const f = await fixture(t, {edition: 'internal', identity: 'Developer ID Application: Test'});
  await writeFile(join(f.options.projectDir, '.runtime/app-updates.json'), JSON.stringify({provider: 'github', host: 'github.com', owner: 'team', repo: 'worka'}));
  await assert.rejects(packageMacos(f.options), /公证凭据/);
  assert.equal(f.calls.length, 0);
});

test('signed update packaging produces verified ZIP metadata and a fresh artifact inventory', async t => {
  const f = await fixture(t, {identity: 'Developer ID Application: Test'});
  f.options.environment = {APPLE_KEYCHAIN_PROFILE: 'test-profile'};
  const source = {provider: 'github', host: 'git.example.test', owner: 'team', repo: 'worka', requiresAuth: true};
  const {requiresAuth, ...feed} = source;
  await writeFile(join(f.options.projectDir, '.runtime/app-updates.json'), JSON.stringify(source));
  const manifestPath = join(f.options.projectDir, 'package.json'), manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.version = '1.2.0'; await writeFile(manifestPath, JSON.stringify(manifest));
  const output = join(f.options.projectDir, 'custom output'), zip = join(output, 'Test-App-1.2.0.zip'), dmg = join(output, 'Test-App-1.2.0.dmg');
  const build = f.options.build;
  f.options.build = async options => {
    await build(options);
    if (!options.mac.includes('zip')) return [];
    await writeFile(zip, 'signed app ZIP'); await writeFile(dmg, 'signed app DMG');
    const hash = createHash('sha512').update(await readFile(zip)).digest('base64');
    await writeFile(join(output, 'latest-mac.yml'), `version: 1.2.0\nfiles:\n  - url: Test-App-1.2.0.zip\n    sha512: ${hash}\n`);
    return [dmg, zip];
  };
  const run = f.options.run;
  f.options.run = async (command, args) => {
    if (command === '/usr/bin/ditto') { await cp(f.appPath, join(args[3], 'Test App.app'), {recursive: true}); return; }
    return run(command, args);
  };
  await packageMacos(f.options);
  assert.deepEqual(JSON.parse(await readFile(join(output, 'app-update-artifacts.json'), 'utf8')), {
    version: '1.2.0', files: ['Test-App-1.2.0.dmg', 'Test-App-1.2.0.zip', 'latest-mac.yml'],
  });
  const calls = f.calls.filter(call => call.type === 'build');
  assert.deepEqual(calls[1].options.mac, ['dmg', 'zip']);
  assert.equal(calls[0].options.config.forceCodeSigning, true);
  assert.equal(calls[0].options.config.mac.notarize, true);
  assert.deepEqual(calls[0].options.config.publish, [feed]);
  assert.deepEqual(loadYaml(await readFile(join(f.appPath, 'Contents/Resources/app-update.yml'), 'utf8')), {...feed, updaterCacheDirName: 'test-app-updater'});
  assert.equal(JSON.parse(await readFile(join(f.appPath, 'Contents/Resources/runtime/app-updates.json'), 'utf8')).requiresAuth, true);
  assert.equal(loadYaml(await readFile(join(output, 'latest-mac.yml'), 'utf8')).workaEdition, 'external');
  assert.equal(loadYaml(await readFile(join(output, 'latest-mac.yml'), 'utf8')).stagingPercentage, 10);
});

test('a signed App missing its on-disk updater cache configuration cannot be distributed', async t => {
  const f = await fixture(t, {identity: 'Developer ID Application: Test', afterBuild: async (options, app) => {
    if (options.mac[0] === 'dir') await rm(join(app, 'Contents/Resources/app-update.yml'));
  }});
  f.options.environment = {APPLE_KEYCHAIN_PROFILE: 'test-profile'};
  await writeFile(join(f.options.projectDir, '.runtime/app-updates.json'), JSON.stringify({provider: 'github', host: 'git.example.test', owner: 'team', repo: 'worka'}));
  await assert.rejects(packageMacos(f.options), {code: 'ENOENT'});
  assert.equal(f.calls.filter(call => call.type === 'build').length, 1);
});

test('custom updater packaging requires an explicit opt-in and seals an ad-hoc signed ZIP', async t => {
  const f = await fixture(t);
  const publicKey = generateKeyPairSync('ed25519').publicKey.export({type:'spki',format:'pem'}).toString();
  const source = {provider:'github', host:'git.example.test', owner:'team', repo:'worka', mode:'custom', publicKey};
  await writeFile(join(f.options.projectDir, '.runtime/app-updates.json'), JSON.stringify(source));
  await assert.rejects(packageMacos(f.options), /显式/);
  assert.equal(f.calls.length, 0);
  f.options.environment = {WORKA_CUSTOM_UPDATER:'1'};
  const manifestPath = join(f.options.projectDir, 'package.json'), manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.version = '1.2.0'; await writeFile(manifestPath, JSON.stringify(manifest));
  const output = join(f.options.projectDir, 'custom output'), zip = join(output, 'Test-App-1.2.0.zip'), dmg = join(output, 'Test-App-1.2.0.dmg');
  const build = f.options.build;
  f.options.build = async options => {
    await build(options);
    if (!options.mac.includes('zip')) return [];
    await writeFile(zip, 'fixture ZIP'); await writeFile(dmg, 'fixture DMG');
    const hash = createHash('sha512').update(await readFile(zip)).digest('base64');
    await writeFile(join(output, 'latest-mac.yml'), `version: 1.2.0\nfiles:\n  - url: Test-App-1.2.0.zip\n    sha512: ${hash}\n`);
    return [dmg, zip];
  };
  const run = f.options.run;
  f.options.run = async (command,args) => { if (command === '/usr/bin/ditto') { await cp(f.appPath,join(args[3],'Test App.app'),{recursive:true}); return; } return run(command,args); };
  await packageMacos(f.options);
  assert.equal(f.calls.filter(call => call.args?.includes('--sign')).length, 1);
  assert.equal(f.calls.find(call=>call.type==='build').options.config.mac.notarize, false);
  await assert.rejects(stat(join(f.appPath,'Contents/Resources/app-update.yml')), {code:'ENOENT'});
  assert.deepEqual(JSON.parse(await readFile(join(f.appPath,'Contents/Resources/runtime/app-updates.json'),'utf8')), source);
});
