import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createHash, createPublicKey } from 'node:crypto';
import { load as loadYaml, dump as dumpYaml } from 'js-yaml';
import { assertAppSigning } from '../../../scripts/release/app-signing.mjs';
import { verifyDmgSignature } from './verify-dmg-signature.mjs';
import { assertCanonicalWorka, WORKA_PACKAGE_PATH } from './canonical-worka.mjs';

const execute = promisify(execFile);

export async function verifyUpdateArtifacts(directory, version, artifacts, edition) {
  const metadata = resolve(directory, 'latest-mac.yml');
  const files = [...new Set([...artifacts.filter(path => /\.(?:zip|dmg)(?:\.blockmap)?$/.test(path)).map(path => resolve(path)), metadata])];
  if (files.some(path => relative(directory, path).startsWith('..') || relative(directory, path).includes('/'))) throw new Error('App 更新制品位于输出目录之外。');
  const info = loadYaml(await readFile(metadata, 'utf8'));
  if (info?.version !== version || !Array.isArray(info.files) || !info.files.some(file => file.url.endsWith('.zip'))) throw new Error('App 更新清单版本或 ZIP 制品不匹配。');
  if (edition && info.workaEdition !== edition) throw new Error('App 更新清单版本类型不匹配。');
  for (const file of info.files) {
    const path = resolve(directory, file.url);
    if (!files.includes(path) || relative(directory, path) !== file.url) throw new Error('App 更新清单引用了本轮以外的制品。');
    if (createHash('sha512').update(await readFile(path)).digest('base64') !== file.sha512) throw new Error('App 更新清单完整性校验失败。');
  }
  return files;
}

// Snapshot only edition inputs; compare their actual bytes in both App and mounted DMG.
export async function releaseInputs(runtime, workaRoot = resolve(runtime, WORKA_PACKAGE_PATH)) {
  const files = new Map();
  async function read(path, optional = false) {
    let value;
    try { value = await readFile(path.startsWith('worka/') ? resolve(workaRoot, path.slice('worka/'.length)) : resolve(runtime, path)); }
    catch (error) { if (!optional || error.code !== 'ENOENT') throw error; }
    files.set(path, value);
    return value && JSON.parse(value.toString('utf8'));
  }
  const release = await read('release.json'), agents = (await read('agents.json')).agents;
  if (typeof release?.dependencyLockSha256 === 'string') {
    const lockBytes = await readFile(resolve(runtime, 'package-lock.json')).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (lockBytes) {
      const actualLockSha = createHash('sha256').update(lockBytes).digest('hex');
      if (release.dependencyLockSha256 !== actualLockSha) throw new Error('Runtime release.json dependencyLockSha256 does not match package-lock.json.');
      files.set('release.json', Buffer.from(JSON.stringify({ ...release, dependencyLockSha256: 'verified' })));
    }
  }
  await read('worka/package.json');
  await read('update-defaults.json', true);
  const updates = await read('app-updates.json', true);
  if (updates && (updates.provider !== 'github' || !/^[a-z\d.-]+(?::\d+)?$/i.test(updates.host ?? '')
    || !/^[\w.-]+$/.test(updates.owner ?? '') || !/^[\w.-]+$/.test(updates.repo ?? '')
    || updates.requiresAuth !== undefined && updates.requiresAuth !== true
    || updates.mode !== undefined && updates.mode !== 'custom'
    || updates.mode === 'custom' && (typeof updates.publicKey !== 'string' || !updates.publicKey.startsWith('-----BEGIN PUBLIC KEY-----\n'))
    || updates.mode !== 'custom' && updates.publicKey !== undefined
    || updates.windowsDeltaPublicKey !== undefined && (release.platform !== 'win32' || updates.mode === 'custom' || typeof updates.windowsDeltaPublicKey !== 'string' || !updates.windowsDeltaPublicKey.startsWith('-----BEGIN PUBLIC KEY-----\n'))
    || Object.keys(updates).some(key => !['provider', 'host', 'owner', 'repo', 'requiresAuth', 'mode', 'publicKey', 'windowsDeltaPublicKey'].includes(key)))) throw new Error('Invalid App update source for this edition.');
  for (const [label, pem] of [['custom App update', updates?.publicKey], ['Windows delta update', updates?.windowsDeltaPublicKey]]) {
    if (!pem) continue;
    try { if (createPublicKey(pem).asymmetricKeyType !== 'ed25519') throw new Error(); }
    catch { throw new Error(`Invalid ${label} public key.`); }
  }
  if (!['internal', 'external'].includes(release.edition)) throw new Error('Runtime edition is missing; prepare again with an explicit edition.');
  const market = await read('worka/dist/market.json', true);
  const auth = await read('worka/dist/github-auth.json', true);
  const runtimeAuth = await read('github-auth.json', true);
  const marker = await read('worka/dist/internal-release.json', true);
  await read('official-desktop-edition.json', true);
  await read('extensions.json', true);
  const plugins = agents.filter(agent => agent.kind === 'plugin');
  const bundledPlugins = plugins.filter(agent => agent.archive !== undefined);
  const remotePlugins = plugins.filter(agent => agent.archive === undefined);
  if (release.edition === 'internal') {
    if (!market || !auth || !runtimeAuth || marker?.edition !== 'internal' || !bundledPlugins.length
      || !auth.hosts?.some(host => host.origin === new URL(market.catalogUrl).origin)
      || !files.get('github-auth.json').equals(files.get('worka/dist/github-auth.json'))) throw new Error('Internal runtime requires matching market, GitHub authorization and agent plugins.');
  } else if (['worka/dist/market.json', 'worka/dist/github-auth.json', 'github-auth.json', 'worka/dist/internal-release.json', 'official-desktop-edition.json', 'extensions.json'].some(path => files.get(path) !== undefined) || bundledPlugins.length
    || (await readdir(resolve(runtime, 'agent-plugins')).catch(error => { if (error.code !== 'ENOENT') throw error; return []; })).length) {
    throw new Error('External runtime contains private edition inputs.');
  }
  if (release.edition === 'external' && (await readdir(resolve(runtime, 'agent-configs')).catch(error => { if (error.code !== 'ENOENT') throw error; return []; })).length) {
    throw new Error('External runtime contains private agent configuration.');
  }
  for (const agent of bundledPlugins) {
    if (agent.configProbe && !agent.configDefaults) throw new Error('Agent plugin configuration must be bundled; prepare again with configDefaults.');
    if (typeof agent.archive !== 'string' || !agent.archive.startsWith('agent-plugins/') || isAbsolute(agent.archive)
      || relative('agent-plugins', agent.archive).startsWith('..')) throw new Error('Invalid agent plugin archive path.');
    files.set(agent.archive, await readFile(resolve(runtime, agent.archive)));
    if (agent.configDefaults !== undefined) {
      if (typeof agent.configDefaults !== 'string' || !agent.configDefaults.startsWith('agent-configs/') || isAbsolute(agent.configDefaults)
        || relative('agent-configs', agent.configDefaults).startsWith('..')) throw new Error('Invalid agent default configuration path.');
      files.set(agent.configDefaults, await readFile(resolve(runtime, agent.configDefaults)));
    }
  }
  for (const agent of remotePlugins) {
    if (agent.configDefaults !== undefined || agent.configProbe !== undefined) {
      throw new Error('On-demand remote plugin cannot bundle private configuration.');
    }
    const validHttps = typeof agent.resolved === 'string' && (() => { try { return new URL(agent.resolved).protocol === 'https:'; } catch { return false; } })();
    const validIntegrity = typeof agent.integrity === 'string' && /^sha(?:256|512)-[A-Za-z0-9+/]+=*$/.test(agent.integrity);
    if (!validHttps || !validIntegrity) throw new Error('On-demand remote plugin requires a pinned HTTPS download URL and integrity.');
  }
  return files;
}

export async function packageMacos({
  projectDir = resolve(import.meta.dirname, '..'),
  platform = process.platform,
  build,
  run = execute,
  environment = process.env,
} = {}) {
  if (platform !== 'darwin') throw new Error('macOS packaging and signature verification require macOS.');
  const manifest = JSON.parse(await readFile(resolve(projectDir, 'package.json'), 'utf8'));
  build ??= (await import('electron-builder')).build;
  const options = { projectDir, arm64: true, publish: 'never' };
  const expectedInputs = await releaseInputs(resolve(projectDir, '.runtime'), resolve(projectDir, '.runtime/worka'));
  const edition = JSON.parse(expectedInputs.get('release.json')).edition;
  const source = await readFile(resolve(projectDir, '.runtime/app-updates.json'), 'utf8').then(JSON.parse, error => { if (error.code !== 'ENOENT') throw error; });
  const {requiresAuth: _requiresAuth, mode: _mode, publicKey: _publicKey, ...feed} = source ?? {};
  if (source) {
    if (source.mode === 'custom') {
      if (environment.WORKA_CUSTOM_UPDATER !== '1') throw new Error('自定义更新构建需要显式 WORKA_CUSTOM_UPDATER=1');
      options.config = { publish: [feed], mac: { identity: null, hardenedRuntime: false, notarize: false } };
    } else {
      const identity = assertAppSigning(environment.CSC_NAME ?? manifest.build.mac.identity, environment);
      options.config = { forceCodeSigning: true, publish: [feed], mac: { identity, hardenedRuntime: true, notarize: true } };
    }
  }
  const output = resolve(projectDir, manifest.build.directories.output);
  const inventory = resolve(output, 'app-update-artifacts.json');
  await rm(inventory, { force: true });
  if (source) await rm(resolve(output, 'latest-mac.yml'), { force: true });
  // Keep the existing Apple Silicon output layout, with names rooted in the manifest.
  const appName = `${manifest.build.productName}.app`;
  const appPath = resolve(projectDir, manifest.build.directories.output, 'mac-arm64', appName);
  const verify = app => run('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--verbose=2', app]);

  const verifyInputs = async app => {
    await assertCanonicalWorka(join(app, 'Contents/Resources/runtime'));
    const actual = await releaseInputs(join(app, 'Contents/Resources/runtime'));
    if (actual.size !== expectedInputs.size || [...expectedInputs].some(([path, value]) => value ? !value.equals(actual.get(path) ?? Buffer.alloc(0)) : actual.get(path) !== undefined)) throw new Error('Packaged App/DMG edition inputs differ from the prepared runtime.');
    if (source && source.mode !== 'custom') {
      const config = loadYaml(await readFile(join(app, 'Contents/Resources/app-update.yml'), 'utf8'));
      if (!config?.updaterCacheDirName || Object.keys(config).length !== Object.keys(feed).length + 1 || Object.entries(feed).some(([key, value]) => config[key] !== value)) throw new Error('Packaged App updater configuration differs from the prepared runtime.');
    }
  };

  // afterPack, Electron metadata and fuses must all be finished before resource sealing.
  await build({ ...options, mac: ['dir'] });
  await verifyInputs(appPath);
  if ((!source && manifest.build.mac.identity === null) || source?.mode === 'custom') {
    await run('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', '--timestamp=none', appPath]);
  }
  // A configured signing identity keeps electron-builder's normal signing path.
  await verify(appPath);
  // In the pinned electron-builder, prepackaged skips doPack/sign for the Mac target.
  const artifacts = await build({ ...options, mac: source ? ['dmg', 'zip'] : ['dmg'], prepackaged: appPath });
  const images = artifacts.filter(path => path.endsWith('.dmg'));
  if (images.length !== 1) throw new Error(`Expected one DMG from this build, received ${images.length}.`);
  const dmgPath = resolve(projectDir, images[0]);
  await run('/usr/bin/hdiutil', ['verify', dmgPath]);

  await verifyDmgSignature(dmgPath, appName, { platform, run, verifyInputs });
  if (source) {
    const archives = artifacts.filter(path => path.endsWith('.zip'));
    if (archives.length !== 1) throw new Error('App 自动更新需要本轮唯一的 ZIP 制品。');
    const zip = resolve(projectDir, archives[0]);
    const metadata = resolve(output, 'latest-mac.yml');
    await writeFile(metadata, dumpYaml({ ...loadYaml(await readFile(metadata, 'utf8')), workaEdition: edition, stagingPercentage: 10 }));
    const updateFiles = await verifyUpdateArtifacts(output, manifest.version, artifacts.map(path => resolve(projectDir, path)), edition);
    const unpack = await mkdtemp(join(tmpdir(), 'worka-update-zip-'));
    try {
      await run('/usr/bin/ditto', ['-x', '-k', zip, unpack]);
      await verify(join(unpack, appName));
      await verifyInputs(join(unpack, appName));
    } finally { await rm(unpack, { recursive: true, force: true }); }
    await writeFile(inventory, JSON.stringify({ version: manifest.version, files: updateFiles.map(path => relative(output, path)) }, null, 2) + '\n');
  }
  return { appPath, dmgPath };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  packageMacos().then(({ dmgPath }) => console.log(`Verified macOS App and DMG: ${dmgPath}`)).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
