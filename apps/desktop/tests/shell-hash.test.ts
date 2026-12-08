import { test, expect } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { computeElectronShellSha256 as runtimeHash } from '../src/versioned-runtime';
import { computeElectronShellSha256 as releaseHash } from '../../../scripts/release/custom-update.mjs';

test('signed shell identity covers every bundle part while excluding the runtime', async () => {
 const root = await mkdtemp(join(tmpdir(), 'worka-shell-hash-'));
 try {
  const app = join(root, 'Worka.app'), contents = join(app, 'Contents');
  const files = [
   'MacOS/Worka', 'Frameworks/Electron Framework.framework/Versions/A/Electron Framework',
   'Frameworks/Worka Helper.app/Contents/MacOS/Worka Helper', 'Resources/app.asar',
   'Info.plist', 'Resources/en.lproj/locale.pak', '_CodeSignature/CodeResources',
   'Resources/app-update.yml',
  ];
  for (const file of [...files, 'Resources/runtime/release.json']) {
   await mkdir(dirname(join(contents, file)), { recursive: true });
   await writeFile(join(contents, file), `original ${file}`);
  }
  await symlink('A', join(contents, 'Frameworks/Electron Framework.framework/Versions/Current'));
  const baseline = await runtimeHash(app);
  expect(await releaseHash(app)).toBe(baseline);
  for (const file of files) {
   const path = join(contents, file), previous = await readFile(path);
   await writeFile(path, 'changed');
   expect(await runtimeHash(app)).not.toBe(baseline);
   await writeFile(path, previous);
  }
  await writeFile(join(contents, 'Resources/runtime/release.json'), 'changed runtime');
  expect(await runtimeHash(app)).toBe(baseline);
  await writeFile(join(contents, 'Resources/new-resource'), 'added');
  expect(await runtimeHash(app)).not.toBe(baseline);
  await rm(join(contents, 'Resources/new-resource'));
  await writeFile(join(app, 'extra'), 'outside Contents');
  expect(await runtimeHash(app)).not.toBe(baseline);
 } finally { await rm(root, { recursive: true, force: true }); }
});

test('release manifest binds the finalized shell and range-indexed runtime without a self-referential receipt', async () => {
 const { generateKeyPairSync } = await import('node:crypto');
 const { zipSync } = await import('fflate');
 const { writeCustomUpdateManifest } = await import('../../../scripts/release/custom-update.mjs');
 const { parseSignedRuntimeManifest, parseSignedUpdate } = await import('../src/custom-app-updater');
 const root = await mkdtemp(join(tmpdir(), 'worka-signed-shell-'));
 try {
  const app = join(root, 'Worka.app'), runtime = join(app, 'Contents/Resources/runtime');
  await mkdir(runtime, { recursive: true });
  await mkdir(join(app, 'Contents/MacOS'), { recursive: true });
  await writeFile(join(app, 'Contents/MacOS/Worka'), 'final signed executable');
  const release = JSON.stringify({ version: '1.2.3', edition: 'external', arch: 'arm64' });
  await writeFile(join(runtime, 'release.json'), release);
  const archive = join(root, 'Worka-1.2.3.zip');
  await writeFile(archive, zipSync({ 'Worka.app/Contents/Resources/runtime/release.json': new TextEncoder().encode(release) }));
  const pair = generateKeyPairSync('ed25519');
  const publicKey = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const envelope = await writeCustomUpdateManifest({ directory: root, version: '1.2.3', edition: 'external', archive, publicKey,
   signingKeys: { key: pair.privateKey, publicObject: pair.publicKey } });
  const signed = parseSignedUpdate(await readFile(envelope), publicKey, 'external', '1.2.3');
  const manifest = parseSignedRuntimeManifest(await readFile(join(root, 'worka-runtime-manifest.json')), publicKey, 'external', '1.2.3');
  expect(signed.shellSha256).toBe(await runtimeHash(app));
  expect(manifest.shellSha256).toBe(signed.shellSha256!);
  expect(manifest.files.find(file => file.path === 'release.json')?.zipOffset).toBeGreaterThan(0);
  expect(JSON.parse(await readFile(join(runtime, 'release.json'), 'utf8')).shellSha256).toBeUndefined();
 } finally { await rm(root, { recursive: true, force: true }); }
});


test('Electron and the release signer hash actual asar bytes identically', async () => {
 const root = await mkdtemp(join(tmpdir(), 'worka-shell-electron-'));
 try {
  const app=join(root,'Worka.app'), resources=join(app,'Contents/Resources'), source=join(root,'asar-source');
  await mkdir(resources,{recursive:true}); await mkdir(source);
  await writeFile(join(source,'package.json'), JSON.stringify({name:'shell-test',version:'1.0.0'}));
  await writeFile(join(source,'index.js'), 'export default 1;');
  const asar=createRequire(import.meta.url)('@electron/asar');
  const archive=join(resources,'app.asar'); await asar.createPackage(source,archive);
  const electron=process.platform==='win32' ? resolve(import.meta.dir,'../node_modules/electron/dist/electron.exe')
   : resolve(import.meta.dir,'../node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
  const moduleUrl=pathToFileURL(resolve(import.meta.dir,'../../../scripts/release/shell-hash.mjs')).href;
  const actual=()=>execFileSync(electron,['--input-type=module','-e',`import {computeElectronShellSha256} from ${JSON.stringify(moduleUrl)};console.log(await computeElectronShellSha256(process.argv[1]))`,app],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},encoding:'utf8'}).trim();
  const first=await releaseHash(app); expect(actual()).toBe(first);
  await writeFile(join(source,'index.js'), 'export default 2;');await asar.createPackage(source,archive);
  const second=await releaseHash(app); expect(second).not.toBe(first);expect(actual()).toBe(second);
 } finally { await rm(root,{recursive:true,force:true}); }
}, 30_000);

test('startup and update checks share one asynchronous shell hash per App path', async () => {
 const { memoizedElectronShellSha256 } = await import('../src/versioned-runtime');
 const root = await mkdtemp(join(tmpdir(), 'worka-shell-cache-'));
 try {
  const app = join(root, 'Worka.app'); await mkdir(app);
  await writeFile(join(app, 'shell'), 'first');
  const first = memoizedElectronShellSha256(app);
  expect(memoizedElectronShellSha256(app)).toBe(first);
  const value = await first;
  await writeFile(join(app, 'shell'), 'changed');
  expect(await memoizedElectronShellSha256(app)).toBe(value);
  expect(await runtimeHash(app)).not.toBe(value);
 } finally { await rm(root, { recursive: true, force: true }); }
});
