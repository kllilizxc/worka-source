import { open, readFile, rm, writeFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { dump as dumpYaml, load as loadYaml } from 'js-yaml';
import { resolve, relative, basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sha256File } from '../../../scripts/lib/sha256-file.ts';
import { windowsInstallerOptions } from './windows-installer.mjs';
import { releaseInputs } from './package-macos.mjs';
import { assertCanonicalWorka } from './canonical-worka.mjs';

export function windowsUpdateMetadata(version, edition, installerName, sha512, size) {
  if (!/^\d+\.\d+\.\d+$/.test(version) || !['external', 'internal'].includes(edition)
    || !/^Worka-[\w.-]+\.exe$/.test(installerName) || !/^[A-Za-z0-9+/]{86}==$/.test(sha512)
    || !Number.isSafeInteger(size) || size < 1) throw new Error('Invalid Windows update metadata inputs');
  return { version, files: [{ url: installerName, sha512, size }], path: installerName, sha512,
    workaEdition: edition, stagingPercentage: 100 };
}

async function checkPeHeader(path) {
  const file = await open(path, 'r');
  try {
    const header = Buffer.alloc(2);
    const { bytesRead } = await file.read(header);
    if (bytesRead !== 2 || header[0] !== 0x4d || header[1] !== 0x5a) {
      throw new Error('Windows executable or installer is missing its PE header: ' + basename(path));
    }
  } finally {
    await file.close();
  }
}

export async function packageWindows({ projectDir = resolve(import.meta.dirname, '..'), platform = process.platform,
  nativeUpdates = process.env.WORKA_WINDOWS_UPDATER === '1', build } = {}) {
  if (platform !== 'win32') throw new Error('Windows packaging requires native Windows x64; run outside WSL.');
  const manifest = JSON.parse(await readFile(resolve(projectDir, 'package.json'), 'utf8'));
  const runtime = resolve(projectDir, '.runtime');
  const expected = await releaseInputs(runtime, resolve(runtime, 'worka'));
  const release = JSON.parse(expected.get('release.json'));
  if (release.platform !== 'win32' || release.arch !== 'x64') throw new Error('Prepare a win32/x64 runtime before Windows packaging.');
  const sourceBytes = expected.get('app-updates.json');
  const source = sourceBytes ? JSON.parse(sourceBytes.toString('utf8')) : undefined;
  if (source && (!nativeUpdates || source.mode === 'custom')) {
    throw new Error('Windows App updates require an explicit native NSIS release source.');
  }
  const output = resolve(projectDir, manifest.build.directories.output);
  const inventory = resolve(output, 'windows-artifacts.json');
  await rm(inventory, { force: true });
  const prefix = `${manifest.build.productName}-${manifest.version}-${release.edition}-win-x64`;
  build ??= (await import('electron-builder')).build;
  const artifacts = await build({ ...windowsInstallerOptions(), projectDir, win: ['nsis', 'zip'], x64: true, publish: 'never',
    config: { publish: null, artifactName: `${prefix}.${'${ext}'}` } });
  const files = [...new Set(artifacts.map(path => resolve(projectDir, path)))];
  if (!files.includes(resolve(output, prefix + '.exe')) || !files.includes(resolve(output, prefix + '.zip'))
    || files.some(path => relative(output, path) !== basename(path) || ![prefix + '.exe', prefix + '.zip', prefix + '.exe.blockmap'].includes(basename(path)))) {
    throw new Error('Expected this build’s Windows installer and ZIP in the output directory.');
  }
  for (const path of files) {
    const info = await stat(path);
    if (!info.isFile() || !info.size) throw new Error('Empty Windows artifact: ' + path);
  }
  const appPath = resolve(output, 'win-unpacked');
  const packagedRuntime = resolve(appPath, 'resources/runtime');
  // The installed tree has one Worka package. Compare it against the staging
  // input before emitting updater metadata or the publishing inventory.
  await assertCanonicalWorka(packagedRuntime);
  const actual = await releaseInputs(packagedRuntime);
  if (actual.size !== expected.size || [...expected].some(([path, value]) => value
    ? !value.equals(actual.get(path) ?? Buffer.alloc(0)) : actual.get(path) !== undefined)) throw new Error('Packaged Windows edition inputs differ from the prepared runtime.');
  await checkPeHeader(resolve(appPath, `${manifest.build.productName}.exe`));
  await checkPeHeader(resolve(output, prefix + '.exe'));
  if (source) {
    const installed = loadYaml(await readFile(resolve(appPath, 'resources/app-update.yml'), 'utf8'));
    const { requiresAuth: _requiresAuth, windowsDeltaPublicKey: _windowsDeltaPublicKey, ...feed } = source;
    if (!installed?.updaterCacheDirName || Object.entries(feed).some(([key, value]) => installed[key] !== value)) {
      throw new Error('Packaged Windows updater source does not match the prepared runtime.');
    }
    const installer = resolve(output, prefix + '.exe');
    const hash = createHash('sha512');
    let size = 0;
    for await (const chunk of createReadStream(installer)) { hash.update(chunk); size += chunk.length; }
    const metadata = windowsUpdateMetadata(manifest.version, release.edition, basename(installer),
      hash.digest('base64'), size);
    const manifestPath = resolve(output, 'latest.yml');
    await writeFile(manifestPath, dumpYaml(metadata));
    files.push(manifestPath);
  }
  const hashes = await Promise.all(files.map(async path => ({ file: basename(path), sha256: await sha256File(path) })));
  await writeFile(inventory, JSON.stringify({ version: manifest.version, edition: release.edition, platform: 'win32', arch: 'x64', files: hashes }, null, 2) + '\n');
  return { appPath, files };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  packageWindows().then(({ files }) => console.log('Windows artifacts:', ...files)).catch(error => { console.error(error); process.exitCode = 1; });
}
