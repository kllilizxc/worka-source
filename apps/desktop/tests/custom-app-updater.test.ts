import { expect, spyOn, test } from 'bun:test';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import { mkdtemp, rm, readFile, writeFile, mkdir, symlink, readdir, open, lstat, readlink, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { CustomAppUpdater, parseSignedRuntimeManifest, parseSignedUpdate, updateFetch } from '../src/custom-app-updater';
import { activateVersionedRuntime, buildRuntimeFileManifest, cloneVerifiedRuntimeFile, computeElectronShellSha256, diffRuntimeManifest, pruneVersionedRuntimes, resolveActiveRuntime, rollbackVersionedRuntime, stageDifferentialRuntime, type RuntimeManifest } from '../src/versioned-runtime';
import { writeSignedRuntimeManifest } from '../../../scripts/release/custom-update.mjs';
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const key = publicKey.export({type:'spki',format:'pem'}).toString();
const data = Buffer.from('synthetic application archive');
const manifest = {version:'1.2.0',edition:'internal',arch:'arm64',tag:'v1.2.0',asset:'Worka-1.2.0-arm64.zip',sha512:createHash('sha512').update(data).digest('base64'),size:data.length} as const;
function envelope(value: unknown) { const payload=Buffer.from(JSON.stringify(value)); return Buffer.from(JSON.stringify({payload:payload.toString('base64'),signature:sign(null,payload,privateKey).toString('base64')})); }
const source={provider:'github' as const,host:'github.com',owner:'worka',repo:'test',requiresAuth:true as const,mode:'custom' as const,publicKey:key};
const base='https://api.github.com/repos/worka/test/releases';
test('signed update binds edition, architecture, tag, exact bytes and payload', () => {
 expect(parseSignedUpdate(envelope(manifest),key,'internal','1.2.0')).toEqual(manifest);
 for (const invalid of [{...manifest,edition:'external'},{...manifest,arch:'x64'},{...manifest,tag:'v1.3.0'},{...manifest,asset:'../evil.zip'},{...manifest,size:0}]) expect(() => parseSignedUpdate(envelope(invalid),key,'internal','1.2.0')).toThrow();
 const forged=JSON.parse(envelope(manifest).toString()); forged.payload=Buffer.from(JSON.stringify({...manifest,size:1})).toString('base64');
 expect(() => parseSignedUpdate(Buffer.from(JSON.stringify(forged)),key,'internal','1.2.0')).toThrow();
});
test('redirects cannot carry token to foreign origin and insecure redirects fail', async () => {
 const seen: Array<{url:string;auth:unknown}>=[];
 const fake=async (url:URL | RequestInfo, init?:RequestInit) => { const u=String(url);seen.push({url:u,auth:(init?.headers as Record<string,string>).authorization});return u.startsWith(base)?new Response(null,{status:302,headers:{location:'https://assets.example.test/file'}}):new Response('ok'); };
 await updateFetch(new URL(base), 'https://api.github.com','secret','application/octet-stream',fake as typeof fetch);
 expect(seen.map(item=>item.auth)).toEqual(['Bearer secret',undefined]);
 await expect(updateFetch(new URL(base),'https://api.github.com','secret',undefined,(async()=>new Response(null,{status:302,headers:{location:'http://assets.example.test/file'}})) as unknown as typeof fetch)).rejects.toThrow();
});
test('pinned release downloads only signed asset, rejects tampering and preserves old installation', async () => {
 const dir=await mkdtemp(join(tmpdir(),'worka-custom-test-')); let broken=false, installed = Buffer.alloc(0);
 const assets=[{name:'worka-update-manifest.json',url:`${base}/assets/1`,size:100},{name:manifest.asset,url:`${base}/assets/2`,size:data.length}];
 const fake=async (url:URL | RequestInfo) => { switch (String(url)) { case `${base}/tags/v1.2.0`:return Response.json({draft:false,prerelease:false,tag_name:'v1.2.0',assets});case `${base}/assets/1`:return new Response(envelope(manifest));case `${base}/assets/2`:return new Response(broken?Buffer.alloc(data.length):data);default:throw new Error('unexpected request');} };
 const timeout=AbortSignal.timeout; const limits:number[]=[]; AbortSignal.timeout=(ms:number)=>{limits.push(ms);return timeout(ms);};
 try { const make=()=>new CustomAppUpdater(source,'1.2.0','1.0.0','internal','secret',dir,async (archive)=>{const bytes=await readFile(archive); return async ()=>{installed=bytes;};},fake as typeof fetch);
 const updater=make(); expect((await updater.checkForUpdates()).isUpdateAvailable).toBe(true); await updater.downloadUpdate(); await updater.quitAndInstall(); expect(installed).toEqual(data); expect(limits).toEqual([60_000,60_000,2*60*60_000]);
 broken=true; const tampered=make();await tampered.checkForUpdates();await expect(tampered.downloadUpdate()).rejects.toThrow();await expect(tampered.quitAndInstall()).rejects.toThrow();
 } finally { AbortSignal.timeout=timeout; await rm(dir,{recursive:true,force:true}); }
});
test('public custom updates ignore stored tokens during discovery and signed archive downloads', async () => {
 const directory=await mkdtemp(join(tmpdir(),'worka-public-custom-'));
 const {requiresAuth: _private, ...publicSource}=source;
 const publicManifest={...manifest,edition:'external' as const};
 const assets=[{name:'worka-update-manifest.json',url:`${base}/assets/1`,size:100},{name:manifest.asset,url:`${base}/assets/2`,size:data.length},{name:'latest-mac.yml',url:`${base}/assets/3`,size:100}];
 const requests:string[]=[]; let installed=Buffer.alloc(0);
 const fake=async(url:URL|RequestInfo,init?:RequestInit)=>{
  expect(new Headers(init?.headers).has('authorization')).toBe(false); requests.push(String(url));
  switch(String(url)) {
   case `${base}/latest`: case `${base}/tags/v1.2.0`:return Response.json({draft:false,prerelease:false,tag_name:'v1.2.0',assets});
   case `${base}/assets/1`:return new Response(envelope(publicManifest));
   case `${base}/assets/2`:return new Response(data);
   case `${base}/assets/3`:return new Response('version: 1.2.0\nstagingPercentage: 100\n');
   default:throw new Error('unexpected request');
  }
 };
 const make=(version?:string)=>new CustomAppUpdater(publicSource,version,'1.0.0','external','stale-token',directory,async archive=>{
  const bytes=await readFile(archive);return async()=>{installed=bytes;};
 },fake as typeof fetch);
 try {
  expect((await make().checkForUpdates()).isUpdateAvailable).toBe(true);
  const pinned=make('1.2.0');await pinned.checkForUpdates();await pinned.downloadUpdate();await pinned.quitAndInstall();
  expect(installed).toEqual(data);
  expect(requests).toEqual([`${base}/latest`,`${base}/assets/1`,`${base}/assets/3`,`${base}/tags/v1.2.0`,`${base}/assets/1`,`${base}/assets/2`]);
 } finally {await rm(directory,{recursive:true,force:true});}
});
test('discovery honors staged rollout across checks while pinned rounds continue', async () => {
 const root=await mkdtemp(join(tmpdir(),'worka-staging-test-')); let percentage: unknown=0;
 const assets=[{name:'worka-update-manifest.json',url:`${base}/assets/1`,size:100},{name:manifest.asset,url:`${base}/assets/2`,size:data.length},{name:'latest-mac.yml',url:`${base}/assets/3`,size:100}];
 const fake=async (url:URL | RequestInfo) => { switch (String(url)) { case `${base}/latest`:case `${base}/tags/v1.2.0`:return Response.json({draft:false,prerelease:false,tag_name:'v1.2.0',assets});case `${base}/assets/1`:return new Response(envelope(manifest));case `${base}/assets/3`:return new Response(`version: 1.2.0\nstagingPercentage: ${percentage}\n`);default:throw new Error('unexpected request');} };
 const make=(pinned?:string)=>new CustomAppUpdater(source,pinned,'1.0.0','internal','secret',join(root,'downloads'),async()=>async()=>{},fake as typeof fetch);
 try {
  await writeFile(join(root,'app-update-staging-id'),'00000000-0000-4000-8000-000080000000');
  expect((await make().checkForUpdates()).isUpdateAvailable).toBe(false);
  expect((await make('1.2.0').checkForUpdates()).isUpdateAvailable).toBe(true);
  percentage=50; expect((await make().checkForUpdates()).isUpdateAvailable).toBe(false);
  percentage=51; expect((await make().checkForUpdates()).isUpdateAvailable).toBe(true);
  percentage=100; expect((await make().checkForUpdates()).isUpdateAvailable).toBe(true);
  percentage=101; await expect(make().checkForUpdates()).rejects.toThrow();
  await rm(join(root,'app-update-staging-id')); percentage=50;
  const [a,b]=await Promise.all([make().checkForUpdates(),make().checkForUpdates()]);
  expect(a.isUpdateAvailable).toBe(b.isUpdateAvailable);
  expect((await make().checkForUpdates()).isUpdateAvailable).toBe(a.isUpdateAvailable);
 } finally { await rm(root,{recursive:true,force:true}); }
});

test('differential runtime update downloads only changed files, clones unchanged files, retains at most previous version and rolls back cleanly', async () => {
 const root = await mkdtemp(join(tmpdir(), 'worka-diff-runtime-test-'));
 try {
  const app = join(root, 'Worka.app');
  const bundled = join(app, 'Contents/Resources/runtime');
  await mkdir(join(bundled, 'node_modules/@realiz3r/worka/dist'), { recursive: true });
  await mkdir(join(bundled, 'node_modules/.bin'), { recursive: true });
  await mkdir(join(app, 'Contents/MacOS'), { recursive: true });
  await writeFile(join(app, 'Contents/MacOS/Worka'), 'shell');
  const shellSha = await computeElectronShellSha256(app);
  await writeFile(join(bundled, 'release.json'), JSON.stringify({ version: '1.0.0', edition: 'internal', platform: 'darwin', arch: 'arm64', shellSha256: shellSha }));
  const unchangedContent = Buffer.from('unchanged heavy library payload');
  await writeFile(join(bundled, 'node_modules/heavy.js'), unchangedContent);
  await writeFile(join(bundled, 'node_modules/@realiz3r/worka/dist/index.js'), 'export const v = "1.0.0";');
  await symlink('../@realiz3r/worka/dist/index.js', join(bundled, 'node_modules/.bin/worka'));

  // Build target runtime v1.1.0 where only release.json and dist/index.js changed.
  const target110 = join(root, 'published-1.1.0');
  await mkdir(join(target110, 'node_modules/@realiz3r/worka/dist'), { recursive: true });
  await mkdir(join(target110, 'node_modules/.bin'), { recursive: true });
  const release110 = Buffer.from(JSON.stringify({ version: '1.1.0', edition: 'internal', platform: 'darwin', arch: 'arm64', shellSha256: shellSha }));
  const dist110 = Buffer.from('export const v = "1.1.0";');
  await writeFile(join(target110, 'release.json'), release110);
  await writeFile(join(target110, 'node_modules/heavy.js'), unchangedContent);
  await writeFile(join(target110, 'node_modules/@realiz3r/worka/dist/index.js'), dist110);
  await symlink('../@realiz3r/worka/dist/index.js', join(target110, 'node_modules/.bin/worka'));

  const rm110 = await buildRuntimeFileManifest(target110, { shellSha256: shellSha });
  const signedRm110 = await writeSignedRuntimeManifest({
   directory: root,
   manifest: rm110,
   publicKey: key,
   signingKeys: { key: privateKey, publicObject: publicKey },
  });
  const rmBytes110 = await readFile(signedRm110.path);
  expect(parseSignedRuntimeManifest(rmBytes110, key, 'internal', '1.1.0')).toEqual(rm110);

  const releaseSha = createHash('sha256').update(release110).digest('hex');
  const distSha = createHash('sha256').update(dist110).digest('hex');
  const heavySha = createHash('sha256').update(unchangedContent).digest('hex');
  const updateManifest110 = {
   ...manifest,
   version: '1.1.0',
   tag: 'v1.1.0',
   asset: 'Worka-1.1.0-arm64.zip',
   shellSha256: shellSha,
   runtimeManifest: { asset: signedRm110.asset, sha512: signedRm110.sha512, size: signedRm110.size },
  };
  const fetchedUrls: string[] = [];
  let corruptChangedFile = false;
  const assets110 = [
   { name: 'worka-update-manifest.json', url: `${base}/assets/10`, size: envelope(updateManifest110).byteLength },
   { name: updateManifest110.asset, url: `${base}/assets/11`, size: data.length },
   { name: 'worka-runtime-manifest.json', url: `${base}/assets/12`, size: rmBytes110.byteLength },
   { name: `runtime-${releaseSha}`, url: `${base}/assets/13`, size: release110.byteLength },
   { name: `runtime-${distSha}`, url: `${base}/assets/14`, size: dist110.byteLength },
   { name: `runtime-${heavySha}`, url: `${base}/assets/15`, size: unchangedContent.byteLength },
  ];
  const fakeFetch = async (url: URL | RequestInfo) => {
   const u = String(url);
   fetchedUrls.push(u);
   switch (u) {
    case `${base}/tags/v1.1.0`: return Response.json({ draft: false, prerelease: false, tag_name: 'v1.1.0', assets: assets110 });
    case `${base}/assets/10`: return new Response(envelope(updateManifest110));
    case `${base}/assets/12`: return new Response(rmBytes110);
    case `${base}/assets/13`: return new Response(release110);
    case `${base}/assets/14`: return new Response(corruptChangedFile ? Buffer.alloc(dist110.byteLength) : dist110);
    case `${base}/assets/11`: throw new Error('Full ZIP should not be fetched when shellSha256 matches');
    case `${base}/assets/15`: throw new Error('Unchanged file should be cloned locally, not fetched');
    default: throw new Error(`Unexpected URL: ${u}`);
   }
  };

  // 1. Tampered/interrupted differential file download fails and leaves no partial staging.
  corruptChangedFile = true;
  const badUpdater = new CustomAppUpdater(
   source, '1.1.0', '1.0.0', 'internal', 'secret', join(root, 'downloads'),
   async () => { throw new Error('should not call full prepareInstall'); },
   fakeFetch as typeof fetch,
   { root, currentRuntime: bundled, currentShellSha256: shellSha, prepareRuntimeInstall: async () => async () => {} },
  );
  await badUpdater.checkForUpdates();
  await expect(badUpdater.downloadUpdate()).rejects.toThrow();
  expect((await resolveActiveRuntime(root, bundled)).version).toBe('1.0.0');

  // 2. Valid differential download fetches ONLY changed files and clones unchanged files.
  corruptChangedFile = false;
  fetchedUrls.length = 0;
  const goodUpdater = new CustomAppUpdater(
   source, '1.1.0', '1.0.0', 'internal', 'secret', join(root, 'downloads'),
   async () => { throw new Error('should not call full prepareInstall'); },
   fakeFetch as typeof fetch,
   {
    root,
    currentRuntime: bundled,
    currentShellSha256: shellSha,
    prepareRuntimeInstall: async runtimePath => async () => {
     await activateVersionedRuntime(root, '1.1.0', null);
     expect(runtimePath).toBe(join(root, 'runtimes/1.1.0'));
    },
   },
  );
  await goodUpdater.checkForUpdates();
  await goodUpdater.downloadUpdate();
  await goodUpdater.quitAndInstall();
  expect(fetchedUrls).toEqual([
   `${base}/tags/v1.1.0`,
   `${base}/assets/10`,
   `${base}/assets/12`,
   `${base}/assets/14`,
   `${base}/assets/13`,
  ]);
  expect((await resolveActiveRuntime(root, bundled)).version).toBe('1.1.0');
  await writeFile(join(app, 'Contents/MacOS/Worka'), 'modified shell');
  // Shell identity is cached for this process while the lifecycle lock is held.
  expect((await resolveActiveRuntime(root, bundled)).version).toBe('1.1.0');
  await writeFile(join(app, 'Contents/MacOS/Worka'), 'shell');
  expect((await resolveActiveRuntime(root, bundled)).version).toBe('1.1.0');
  expect(await readFile(join(root, 'runtimes/current/node_modules/heavy.js'), 'utf8')).toBe(unchangedContent.toString('utf8'));
  expect(await readFile(join(root, 'runtimes/current/node_modules/.bin/worka'), 'utf8')).toBe('export const v = "1.1.0";');

  // 3. Upgrade to 1.2.0 and 1.3.0: keeps at most current and previous; rolling back 1.3.0 restores 1.2.0.
  for (const nextVer of ['1.2.0', '1.3.0']) {
   const vDir = join(root, 'runtimes', nextVer);
   await mkdir(vDir, { recursive: true });
   await writeFile(join(vDir, 'release.json'), JSON.stringify({ version: nextVer, edition: 'internal', platform: 'darwin', arch: 'arm64' }));
   await writeFile(join(vDir, '.worka-shell-sha256'), shellSha);
   await activateVersionedRuntime(root, nextVer, nextVer === '1.2.0' ? '1.1.0' : '1.2.0');
  }
  // Activation retains rollback material until the caller confirms startup.
  expect(await readdir(join(root, 'runtimes'))).toContain('1.1.0');
  await pruneVersionedRuntimes(root);
  expect((await readdir(join(root, 'runtimes'))).sort()).toEqual(['1.2.0', '1.3.0', 'current', 'previous']);
  expect((await resolveActiveRuntime(root, bundled)).version).toBe('1.3.0');
  await rollbackVersionedRuntime(root, '1.3.0');
  expect((await resolveActiveRuntime(root, bundled)).version).toBe('1.2.0');
  expect((await readdir(join(root, 'runtimes'))).sort()).toEqual(['1.2.0', 'current']);

  // 4. When shellSha256 changes, falls back to full App ZIP download.
  let fullArchiveUsed = false;
  const shellChangedUpdater = new CustomAppUpdater(
   source, '1.1.0', '1.0.0', 'internal', 'secret', join(root, 'downloads'),
   async () => async () => { fullArchiveUsed = true; },
   (async (url: URL | RequestInfo) => {
    const u = String(url);
    if (u === `${base}/assets/11`) return new Response(data);
    return fakeFetch(url);
   }) as typeof fetch,
   { root, currentRuntime: bundled, currentShellSha256: 'b'.repeat(64), prepareRuntimeInstall: async () => async () => {} },
  );
  await shellChangedUpdater.checkForUpdates();
  await shellChangedUpdater.downloadUpdate();
  await shellChangedUpdater.quitAndInstall();
  expect(fullArchiveUsed).toBe(true);

  // 5. pruneVersionedRuntimes protects pending update target versions and live .staging-* directories, and failed helper handshake does not switch runtimes/current.
  await mkdir(join(root, 'runtimes/1.4.0'), { recursive: true });
  await writeFile(join(root, 'runtimes/1.4.0/release.json'), JSON.stringify({ version: '1.4.0', edition: 'internal', platform: 'darwin', arch: 'arm64', shellSha256: shellSha }));
  await writeFile(join(root, 'app-update.json'), JSON.stringify({ intent: { id: '00000000-0000-4000-8000-000000000001', version: '1.4.0', status: 'ready' } }));
  const liveStaging = join(root, 'runtimes/.staging-1.5.0-live');
  const deadStaging = join(root, 'runtimes/.staging-1.5.0-dead');
  await mkdir(liveStaging, { recursive: true });
  await mkdir(deadStaging, { recursive: true });
  await writeFile(join(liveStaging, '.staging-lock.json'), JSON.stringify({ pid: process.pid, version: '1.5.0' }));
  await writeFile(join(deadStaging, '.staging-lock.json'), JSON.stringify({ pid: 999999, version: '1.5.0' }));
  await pruneVersionedRuntimes(root);
  const afterPrune = (await readdir(join(root, 'runtimes'))).sort();
  expect(afterPrune).toContain('1.4.0');
  expect(afterPrune).toContain('.staging-1.5.0-live');
  expect(afterPrune).not.toContain('.staging-1.5.0-dead');
  expect((await resolveActiveRuntime(root, bundled)).version).toBe('1.2.0');
 } finally {
  await rm(root, { recursive: true, force: true });
 }
});

test.skipIf(process.platform !== 'darwin')('runtime installation leaves the signed App and current pointer untouched when helper handshake fails', async () => {
 const root = await mkdtemp(join(tmpdir(), 'worka-runtime-helper-test-'));
 try {
  const { prepareDifferentialRuntimeInstall } = await import('../src/custom-app-installer');
  const { realpath, chmod } = await import('node:fs/promises');
  const { execFileSync } = await import('node:child_process');
  const appBase = await realpath(root);
  const fakeApp = join(appBase, 'test-install/Worka.app');
  await mkdir(join(fakeApp, 'Contents/MacOS'), { recursive: true });
  await mkdir(join(fakeApp, 'Contents/Resources/runtime'), { recursive: true });
  await writeFile(join(fakeApp, 'Contents/MacOS/Worka'), '#!/bin/sh\nexit 0\n');
  await chmod(join(fakeApp, 'Contents/MacOS/Worka'), 0o755);
  await writeFile(join(fakeApp, 'Contents/Info.plist'), '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>CFBundleExecutable</key><string>Worka</string><key>CFBundleIdentifier</key><string>org.worka.desktop</string><key>CFBundleShortVersionString</key><string>1.0.0</string><key>CFBundleVersion</key><string>1.0.0</string></dict></plist>');
  execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', '--timestamp=none', fakeApp]);
  const shellSha = await computeElectronShellSha256(fakeApp), bundled = join(fakeApp, 'Contents/Resources/runtime');
  for (const version of ['1.2.0', '1.4.0']) {
   const runtime = join(appBase, 'runtimes', version); await mkdir(runtime, { recursive: true });
   await writeFile(join(runtime, 'release.json'), JSON.stringify({ version, edition: 'internal', platform: 'darwin', arch: 'arm64' }));
   await writeFile(join(runtime, '.worka-shell-sha256'), shellSha);
  }
  await activateVersionedRuntime(appBase, '1.2.0', null);
  const badHelper = join(appBase, 'bad-helper.cjs');
  const dummySwap = join(appBase, 'dummy-swap');
  await writeFile(badHelper, 'process.exit(1);\n');
  await writeFile(dummySwap, '#!/bin/sh\nexit 0\n');
  await chmod(dummySwap, 0o755);
  const prepared140 = await prepareDifferentialRuntimeInstall({
   runtimePath: join(appBase, 'runtimes/1.4.0'),
   manifest: { ...manifest, version: '1.4.0', tag: 'v1.4.0' },
   target: fakeApp,
   root: appBase,
   helper: badHelper,
   swap: dummySwap,
   node: process.execPath,
   pid: process.pid,
   currentVersion: '1.2.0', currentRuntime: join(appBase, 'runtimes/1.2.0'),
  });
  expect((await resolveActiveRuntime(appBase, bundled)).version).toBe('1.2.0');
  await expect(prepared140.launch()).rejects.toThrow();
  expect((await resolveActiveRuntime(appBase, bundled)).version).toBe('1.2.0');
 } finally {
  await rm(root, { recursive: true, force: true });
 }
});

test('a server ignoring a differential Range falls back to the verified full archive', async () => {
 const root = await mkdtemp(join(tmpdir(), 'worka-range-fallback-'));
 try {
  const bundled = join(root, 'bundled'); await mkdir(bundled);
  const release = Buffer.from(JSON.stringify({ version: '1.2.0', edition: 'internal' }));
  const shellSha256 = 'a'.repeat(64);
  const signed = { ...manifest, shellSha256, files: [{ path: 'release.json', size: release.length, sha256: createHash('sha256').update(release).digest('hex'), zipOffset: 0, zipSize: 4, zipCompression: 8 }] };
  const assets = [{ name: 'worka-update-manifest.json', url: `${base}/assets/1`, size: 100 }, { name: signed.asset, url: `${base}/assets/2`, size: data.length }];
  const ranges: Array<string | undefined> = []; let installed = false;
  const fake = async (url: URL | RequestInfo, init?: RequestInit) => {
   switch (String(url)) {
    case `${base}/tags/v1.2.0`: return Response.json({ draft: false, prerelease: false, tag_name: 'v1.2.0', assets });
    case `${base}/assets/1`: return new Response(envelope(signed));
    case `${base}/assets/2`: ranges.push((init?.headers as Record<string, string>).range); return new Response(data);
    default: throw new Error('unexpected request');
   }
  };
  const updater = new CustomAppUpdater(source, '1.2.0', '1.0.0', 'internal', 'secret', join(root, 'downloads'), async archive => {
   expect(await readFile(archive)).toEqual(data); return async () => { installed = true; };
  }, fake as typeof fetch, { root, currentRuntime: bundled, currentShellSha256: shellSha256, prepareRuntimeInstall: async () => { throw new Error('differential must not install'); } });
  await updater.checkForUpdates(); await updater.downloadUpdate(); await updater.quitAndInstall();
  expect(ranges).toEqual(['bytes=0-3', undefined]); expect(installed).toBe(true);
 } finally { await rm(root, { recursive: true, force: true }); }
});


test('differential update accepts a deflated empty file', async () => {
 const root = await mkdtemp(join(tmpdir(), 'worka-empty-range-'));
 try {
  const bundled = join(root, 'bundled'); await mkdir(bundled);
  const release = Buffer.from(JSON.stringify({ version: '1.2.0', edition: 'internal' }));
  const packedRelease = deflateRawSync(release), packedEmpty = deflateRawSync(Buffer.alloc(0));
  const archive = Buffer.concat([packedRelease, packedEmpty]); const shellSha256 = 'a'.repeat(64);
  const file = (path: string, bytes: Buffer, zipOffset: number, zipSize: number) => ({ path, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), zipOffset, zipSize, zipCompression: 8 });
  const signed = { ...manifest, size: archive.length, sha512: createHash('sha512').update(archive).digest('base64'), shellSha256, files: [file('release.json', release, 0, packedRelease.length), file('empty.txt', Buffer.alloc(0), packedRelease.length, packedEmpty.length)] };
  const assets = [{ name: 'worka-update-manifest.json', url: `${base}/assets/1`, size: 100 }, { name: signed.asset, url: `${base}/assets/2`, size: archive.length }];
  const fake = async (url: URL | RequestInfo, init?: RequestInit) => {
   switch (String(url)) {
    case `${base}/tags/v1.2.0`: return Response.json({ draft: false, prerelease: false, tag_name: 'v1.2.0', assets });
    case `${base}/assets/1`: return new Response(envelope(signed));
    case `${base}/assets/2`: { const match = /^bytes=(\d+)-(\d+)$/.exec((init?.headers as Record<string, string>).range)!; return new Response(archive.subarray(+match[1]!, +match[2]! + 1), { status: 206, headers: { 'content-range': `bytes ${match[1]}-${match[2]}/${archive.length}` } }); }
    default: throw new Error('unexpected request');
   }
  };
  let staged = '';
  const updater = new CustomAppUpdater(source, '1.2.0', '1.0.0', 'internal', 'secret', join(root, 'downloads'), async () => { throw new Error('full archive must not be used'); }, fake as typeof fetch, { root, currentRuntime: bundled, currentShellSha256: shellSha256, prepareRuntimeInstall: async runtime => { staged = runtime; return async () => {}; } });
  await updater.checkForUpdates(); await updater.downloadUpdate();
  expect(await readFile(join(staged, 'empty.txt'))).toEqual(Buffer.alloc(0));
 } finally { await rm(root, { recursive: true, force: true }); }
});


test('activation from the bundled runtime clears a stale previous link before rollback', async () => {
 const root = await mkdtemp(join(tmpdir(), 'worka-bundled-rollback-'));
 try {
  const runtimes = join(root, 'runtimes');
  await mkdir(join(runtimes, '0.9.0'), { recursive: true });
  await mkdir(join(runtimes, '1.2.0'), { recursive: true });
  await mkdir(join(runtimes, '1.0.0'), { recursive: true }); // stale directory has the bundled version
  await symlink('0.9.0', join(runtimes, 'previous'));
  await activateVersionedRuntime(root, '1.2.0', null);
  expect(await readdir(runtimes)).not.toContain('previous');
  expect(await rollbackVersionedRuntime(root, '1.2.0')).toBeUndefined();
  expect(await readdir(runtimes)).not.toContain('current');
 } finally { await rm(root, { recursive: true, force: true }); }
});

test('differential ranges coalesce, resolve one redirect, stream and limit concurrency', async () => {
 const root = await mkdtemp(join(tmpdir(), 'worka-parallel-ranges-'));
 try {
  const bundled = join(root, 'bundled'); await mkdir(bundled);
  const release = Buffer.from(JSON.stringify({ version: '1.2.0', edition: 'internal' }));
  const content = [release, Buffer.from('adjacent'), ...Array.from({length: 7}, (_, i) => Buffer.from(`file-${i}`))];
  const chunks: Buffer[] = [], files: any[] = []; let offset = 0;
  for (let i = 0; i < content.length; i++) {
   if (i > 1) { chunks.push(Buffer.alloc(5000)); offset += 5000; }
   const bytes = content[i]!; files.push({path: i ? `file-${i}` : 'release.json', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), zipOffset: offset, zipSize: bytes.length, zipCompression: 0});
   chunks.push(bytes); offset += bytes.length;
  }
  const archive = Buffer.concat(chunks), shellSha256 = 'a'.repeat(64);
  const signed = {...manifest, size: archive.length, sha512: createHash('sha512').update(archive).digest('base64'), shellSha256, files};
  const assets = [{name:'worka-update-manifest.json',url:`${base}/assets/1`,size:100},{name:signed.asset,url:`${base}/assets/2`,size:archive.length}];
  let redirects = 0, active = 0, maxActive = 0; const ranges: string[] = [];
  const fake = async (url: URL | RequestInfo, init?: RequestInit) => {
   const headers = init?.headers as Record<string,string>;
   switch (String(url)) {
    case `${base}/tags/v1.2.0`: return Response.json({draft:false,prerelease:false,tag_name:'v1.2.0',assets});
    case `${base}/assets/1`: return new Response(envelope(signed));
    case `${base}/assets/2`: redirects++; expect(headers.authorization).toBe('Bearer secret'); return new Response(null,{status:302,headers:{location:'https://assets.example.test/archive'}});
    case 'https://assets.example.test/archive': {
     expect(headers.authorization).toBeUndefined(); ranges.push(headers.range!);
     const match = /^bytes=(\d+)-(\d+)$/.exec(headers.range!)!, start = +match[1]!, end = +match[2]!;
     active++; maxActive = Math.max(active,maxActive);
     const stream = new ReadableStream({start(controller) {setTimeout(() => {controller.enqueue(archive.subarray(start,end+1)); controller.close(); active--;},15);}});
     return new Response(stream,{status:206,headers:{'content-range':`bytes ${start}-${end}/${archive.length}`}});
    }
    default: throw new Error(`unexpected ${url}`);
   }
  };
  let staged='';
  const updater = new CustomAppUpdater(source,'1.2.0','1.0.0','internal','secret',join(root,'downloads'),async()=>{throw new Error('full download');},fake as typeof fetch,{root,currentRuntime:bundled,currentShellSha256:shellSha256,prepareRuntimeInstall:async runtime=>{staged=runtime;return async()=>{};}});
  await updater.checkForUpdates(); await updater.downloadUpdate();
  expect(redirects).toBe(1); expect(ranges).toHaveLength(8);
  expect(ranges[0]).toBe(`bytes=0-${release.length + content[1]!.length - 1}`);
  expect(maxActive).toBeGreaterThan(1); expect(maxActive).toBeLessThanOrEqual(4);
  for (let i=1;i<content.length;i++) expect(await readFile(join(staged,`file-${i}`))).toEqual(content[i]!);
 } finally { await rm(root,{recursive:true,force:true}); }
});

for (const failure of ['offset', 'hash', 'inflate', 'cancel'] as const) test(`differential ${failure} corruption stops the accepted round without full fallback`, async () => {
 const root = await mkdtemp(join(tmpdir(), 'worka-invalid-range-'));
 try {
  const bundled=join(root,'bundled'); await mkdir(bundled);
  const bytes=Buffer.from(JSON.stringify({version:'1.2.0',edition:'internal'}));
  const shellSha256='a'.repeat(64), zipSize=failure==='inflate'?4:bytes.length, archive=Buffer.alloc(bytes.length+10);
  const signed={...manifest,size:archive.length,sha512:createHash('sha512').update(archive).digest('base64'),shellSha256,files:[{path:'release.json',size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),zipOffset:0,zipSize,zipCompression:failure==='inflate'?8:0}]};
  const assets=[{name:'worka-update-manifest.json',url:`${base}/assets/1`,size:100},{name:signed.asset,url:`${base}/assets/2`,size:archive.length}];
  let usedFull=false, requests=0;
  const fake=async(url:URL|RequestInfo,init?:RequestInit)=>{
   switch(String(url)) {
    case `${base}/tags/v1.2.0`: return Response.json({draft:false,prerelease:false,tag_name:'v1.2.0',assets});
    case `${base}/assets/1`: return new Response(envelope(signed));
    case `${base}/assets/2`: {
     const range=(init?.headers as Record<string,string>).range; requests++;
     if(!range) return new Response(archive);
     const wrongRange=failure==='offset'||failure==='cancel';
     const body=failure==='cancel'?new ReadableStream({cancel(){throw new Error('Response cancellation failed');}}):Buffer.alloc(zipSize);
     return new Response(body,{status:206,headers:{'content-range':`bytes ${wrongRange?1:0}-${wrongRange?zipSize:zipSize-1}/${archive.length}`}});
    }
    default:throw new Error('unexpected request');
   }
  };
  const updater=new CustomAppUpdater(source,'1.2.0','1.0.0','internal','secret',join(root,'downloads'),async()=>{usedFull=true;return async()=>{};},fake as typeof fetch,{root,currentRuntime:bundled,currentShellSha256:shellSha256,prepareRuntimeInstall:async()=>{throw new Error('unexpected differential');}});
  await updater.checkForUpdates();await expect(updater.downloadUpdate()).rejects.toThrow('更新签名或制品校验失败');
  expect(requests).toBe(1);expect(usedFull).toBe(false);
  expect((await readdir(join(root,'runtimes'))).some(path=>path.startsWith('.staging-'))).toBe(false);
 } finally {await rm(root,{recursive:true,force:true});}
});

test('signed runtime symlinks cannot hide ancestor aliases, cycles or escape through another link', async () => {
 const root=await mkdtemp(join(tmpdir(),'worka-runtime-links-'));
 try {
  const release=Buffer.from(JSON.stringify({version:'1.2.0',edition:'internal'}));
  const file={path:'release.json',size:release.length,sha256:createHash('sha256').update(release).digest('hex')};
  const identity={format:1 as const,version:'1.2.0',edition:'internal' as const,arch:'arm64' as const,tag:'v1.2.0',shellSha256:'a'.repeat(64)};
  const invalid=[
   [{path:'a',link:'.'},{path:'a/b',link:'..'}],
   [{path:'a',link:'.'},{path:'b',link:'a/..'}],
   [{path:'A',link:'.'},{path:'a/child',size:0,sha256:createHash('sha256').update('').digest('hex')}],
   [{path:'a',link:'b'},{path:'b',link:'a'}],
   [{path:'a',link:'/outside'}],
   [{path:'.staging-lock.json',link:'release.json'}],
   [{path:'.STAGING-LOCK.JSON',link:'release.json'}],
  ];
  for(const files of invalid) {
   const runtime={...identity,files:[file,...files]} as RuntimeManifest;
   expect(()=>parseSignedRuntimeManifest(envelope(runtime),key,'internal','1.2.0')).toThrow();
   let fetched=false;
   await expect(stageDifferentialRuntime({root,currentRuntime:join(root,'old'),manifest:runtime,fetchChangedFiles:async()=>{fetched=true;}})).rejects.toThrow();
   expect(fetched).toBe(false);
  }
  expect(await readdir(root)).toEqual([]);
 } finally {await rm(root,{recursive:true,force:true});}
});

test('staging checks actual symlink parents and nested link resolution before publishing',async()=>{
 const root=await mkdtemp(join(tmpdir(),'worka-runtime-physical-links-'));
 try {
  const outside=join(root,'outside');await mkdir(outside);await writeFile(join(outside,'sentinel'),'untouched');
  const bytes=Buffer.from(JSON.stringify({version:'1.2.0',edition:'internal'}));
  for(const attack of ['parent','nested','cycle']) {
   const directory=join(root,attack);await mkdir(directory);
   const link=attack==='parent'?{path:'alias/child/link',link:'../../release.json'}:{path:'link',link:attack==='nested'?'alias/../not-created':'alias'};
   const runtime:RuntimeManifest={format:1,version:'1.2.0',edition:'internal',arch:'arm64',tag:'v1.2.0',shellSha256:'a'.repeat(64),
    files:[{path:'release.json',size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')},link]};
   await expect(stageDifferentialRuntime({root:directory,currentRuntime:join(directory,'old'),manifest:runtime,fetchChangedFiles:async(_entries,staging)=>{
    await writeFile(join(staging,'release.json'),bytes);
    // Model actual filesystem aliases or a changed staging parent. The extra
    // link is deliberately absent from the signed inventory's lexical graph.
    await symlink(attack==='parent'?outside:attack==='nested'?'.':'link',join(staging,'alias'));
   }})).rejects.toThrow('Invalid signed runtime contents');
   expect(await readdir(join(directory,'runtimes'))).toEqual([]);
   expect(await readdir(outside)).toEqual(['sentinel']);
  }
 }finally{await rm(root,{recursive:true,force:true});}
});

test.skipIf(process.platform==='win32')('runtime publication and activation wait for directory persistence',async()=>{
 const root=await mkdtemp(join(tmpdir(),'worka-runtime-durable-'));
 const publishing=Promise.withResolvers<void>(),allowPublication=Promise.withResolvers<void>();
 const activating=Promise.withResolvers<void>(),allowActivation=Promise.withResolvers<void>();
 let restore:(()=>void)|undefined,stageJob:Promise<unknown>|undefined,activationJob:Promise<void>|undefined;
 try {
  const runtimes=join(root,'runtimes');await mkdir(runtimes);
  const directoryInfo=await lstat(runtimes),probe=await open(join(root,'probe'),'wx');
  const prototype=Object.getPrototypeOf(probe),original=prototype.sync as (this:FileHandle)=>Promise<void>;
  await probe.close();let stagingInfo:Awaited<ReturnType<typeof lstat>>|undefined,stagingFlushed=false,phase='staging';
  const intercepted=spyOn(prototype,'sync').mockImplementation(async function(this:FileHandle){
   const info=await this.stat();
   if(stagingInfo && info.dev===stagingInfo.dev && info.ino===stagingInfo.ino) stagingFlushed=true;
   if(info.dev===directoryInfo.dev && info.ino===directoryInfo.ino) {
    if(phase==='staging' && (await readdir(runtimes)).includes('1.2.0')) {
     publishing.resolve();await allowPublication.promise;
    } else if(phase==='activation' && await readlink(join(runtimes,'current')).catch(()=>undefined)==='1.2.0') {
     activating.resolve();await allowActivation.promise;
    }
   }
   await original.call(this);
  });
  restore=()=>intercepted.mockRestore();
  const bytes=Buffer.from(JSON.stringify({version:'1.2.0',edition:'internal'}));
  const runtime:RuntimeManifest={format:1,version:'1.2.0',edition:'internal',arch:'arm64',tag:'v1.2.0',shellSha256:'a'.repeat(64),
   files:[{path:'release.json',size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')}]};
  let published=false,activated=false;
  stageJob=stageDifferentialRuntime({root,currentRuntime:join(root,'old'),manifest:runtime,fetchChangedFiles:async(_entries,staging)=>{
   stagingInfo=await lstat(staging);await writeFile(join(staging,'release.json'),bytes);
  }}).then(value=>{published=true;return value;});
  await Promise.race([publishing.promise,stageJob.then(()=>{throw new Error('Runtime returned before publishing directory sync');})]);
  expect(stagingFlushed).toBe(true);expect(published).toBe(false);
  allowPublication.resolve();await stageJob;expect(published).toBe(true);
  phase='activation';activationJob=activateVersionedRuntime(root,'1.2.0',null).then(()=>{activated=true;});
  await Promise.race([activating.promise,activationJob.then(()=>{throw new Error('Activation returned before pointer directory sync');})]);expect(activated).toBe(false);
  allowActivation.resolve();await activationJob;expect(activated).toBe(true);
 }finally{
  allowPublication.resolve();allowActivation.resolve();
  await Promise.allSettled([stageJob,activationJob].filter(Boolean));restore?.();await rm(root,{recursive:true,force:true});
 }
});

test('a file changed between baseline hashing and APFS clone is rejected before publication', async () => {
 const root=await mkdtemp(join(tmpdir(),'worka-runtime-clone-'));
 try {
  const current=join(root,'old'), staged=join(root,'staged');await mkdir(current);await mkdir(staged);
  const bytes=Buffer.from('original bytes'), entry={path:'same.js',size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
  await writeFile(join(current,entry.path),bytes);
  const runtime:RuntimeManifest={format:1,version:'1.2.0',edition:'internal',arch:'arm64',tag:'v1.2.0',shellSha256:'a'.repeat(64),files:[entry]};
  expect((await diffRuntimeManifest(current,runtime)).unchanged).toEqual([entry]);
  await writeFile(join(current,entry.path),Buffer.alloc(bytes.length,0x78));
  await expect(cloneVerifiedRuntimeFile(join(current,entry.path),join(staged,entry.path),entry)).rejects.toThrow('Invalid signed runtime contents');
 } finally {await rm(root,{recursive:true,force:true});}
});

for(const failure of ['bounds','overlap','stored-size','partial','standalone-size'] as const) test(`invalid signed runtime ${failure} cannot trigger a full download`,async()=>{
 const root=await mkdtemp(join(tmpdir(),'worka-runtime-metadata-'));
 try {
  const bundled=join(root,'bundled');await mkdir(bundled);
  const bytes=Buffer.from(JSON.stringify({version:'1.2.0',edition:'internal'})),sha=createHash('sha256').update(bytes).digest('hex');
  const archiveSize=bytes.length*2+16;
  const entry={path:'release.json',size:bytes.length,sha256:sha,zipOffset:failure==='bounds'?archiveSize:0,zipSize:failure==='stored-size'?4:bytes.length,zipCompression:failure==='partial'?undefined:0};
  const signed={...manifest,size:archiveSize,shellSha256:'a'.repeat(64),files:[entry,...(failure==='overlap'?[{...entry,path:'second.js'}]:[])]};
  // A matching local file must not hide invalid signed metadata.
  if(failure==='bounds') await writeFile(join(bundled,'release.json'),bytes);
  const assets=[{name:'worka-update-manifest.json',url:`${base}/assets/1`,size:100},{name:manifest.asset,url:`${base}/assets/2`,size:archiveSize},
   ...(failure==='standalone-size'?[{name:`runtime-${sha}`,url:`${base}/assets/3`,size:bytes.length+1}]:[])];
  const calls:string[]=[];
  const fake=async(url:URL|RequestInfo)=>{calls.push(String(url));switch(String(url)){
   case `${base}/tags/v1.2.0`:return Response.json({draft:false,prerelease:false,tag_name:'v1.2.0',assets});
   case `${base}/assets/1`:return new Response(envelope(signed));
   default:throw Error('No payload should be downloaded');
  }};
  const updater=new CustomAppUpdater(source,'1.2.0','1.0.0','internal','secret',join(root,'downloads'),async()=>{throw Error('No full fallback');},fake as typeof fetch,
   {root,currentRuntime:bundled,currentShellSha256:'a'.repeat(64),prepareRuntimeInstall:async()=>async()=>{}});
  await expect((async()=>{await updater.checkForUpdates();await updater.downloadUpdate();})()).rejects.toThrow('更新签名或制品校验失败');
  expect(calls).toEqual([`${base}/tags/v1.2.0`,`${base}/assets/1`]);
 }finally{await rm(root,{recursive:true,force:true});}
});

test('concurrent network failure cannot hide corruption from another runtime download', async () => {
 const root=await mkdtemp(join(tmpdir(),'worka-runtime-concurrent-failure-'));
 try {
  const bundled=join(root,'bundled');await mkdir(bundled);
  const bytes=Buffer.from(JSON.stringify({version:'1.2.0',edition:'internal'})),other=Buffer.from('other file');
  const file=(path:string,content:Buffer,asset:string)=>({path,size:content.length,sha256:createHash('sha256').update(content).digest('hex'),asset});
  const signed={...manifest,shellSha256:'a'.repeat(64),files:[file('release.json',bytes,'runtime-release'),file('other.js',other,'runtime-other')]};
  const assets=[{name:'worka-update-manifest.json',url:`${base}/assets/1`,size:100},{name:manifest.asset,url:`${base}/assets/2`,size:data.length},
   {name:'runtime-release',url:`${base}/assets/3`,size:bytes.length},{name:'runtime-other',url:`${base}/assets/4`,size:other.length}];
  const networkFailed=Promise.withResolvers<void>();let usedFull=false;
  const fake=async(url:URL|RequestInfo)=>{switch(String(url)){
   case `${base}/tags/v1.2.0`:return Response.json({draft:false,prerelease:false,tag_name:'v1.2.0',assets});
   case `${base}/assets/1`:return new Response(envelope(signed));
   case `${base}/assets/2`:usedFull=true;return new Response(data);
   case `${base}/assets/3`:return new Response(new ReadableStream({async start(controller){await networkFailed.promise;controller.enqueue(Buffer.alloc(bytes.length));controller.close();}}));
   case `${base}/assets/4`:networkFailed.resolve();throw new Error('Network unavailable');
   default:throw Error('Unexpected download');
  }};
  const updater=new CustomAppUpdater(source,'1.2.0','1.0.0','internal','secret',join(root,'downloads'),async()=>async()=>{},fake as typeof fetch,
   {root,currentRuntime:bundled,currentShellSha256:'a'.repeat(64),prepareRuntimeInstall:async()=>async()=>{}});
  await updater.checkForUpdates();await expect(updater.downloadUpdate()).rejects.toThrow('更新签名或制品校验失败');
  expect(usedFull).toBe(false);
 }finally{await rm(root,{recursive:true,force:true});}
});

test('older runtime manifests and changed shells keep the signed full fallback with timing reasons',async()=>{
 const root=await mkdtemp(join(tmpdir(),'worka-runtime-compatible-fallback-'));
 try {
  for(const reason of ['runtime-manifest-missing','shell-changed','runtime-unavailable']) {
   const directory=join(root,reason),bundled=join(directory,'bundled');await mkdir(bundled,{recursive:true});
   const bytes=Buffer.from(JSON.stringify({version:'1.2.0',edition:'internal'}));
   const signed=reason==='runtime-manifest-missing'?manifest:{...manifest,shellSha256:'a'.repeat(64),files:[{path:'release.json',size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')}]};
   const assets=[{name:'worka-update-manifest.json',url:`${base}/assets/1`,size:100},{name:manifest.asset,url:`${base}/assets/2`,size:data.length}];
   const fake=async(url:URL|RequestInfo)=>{switch(String(url)){
    case `${base}/tags/v1.2.0`:return Response.json({draft:false,prerelease:false,tag_name:'v1.2.0',assets});
    case `${base}/assets/1`:return new Response(envelope(signed));
    case `${base}/assets/2`:return new Response(data);
    default:throw Error('Unexpected download');
   }};
   const events:Array<{stage:string;reason:unknown}>=[];let installed=false;
   const updater=new CustomAppUpdater(source,'1.2.0','1.0.0','internal','secret',join(directory,'downloads'),async archive=>{
    expect(await readFile(archive)).toEqual(data);return async()=>{installed=true;};
   },fake as typeof fetch,{root:directory,currentRuntime:bundled,currentShellSha256:(reason==='shell-changed'?'b':'a').repeat(64),prepareRuntimeInstall:async()=>{throw Error('Unexpected runtime install');}},
   {roundId:'00000000-0000-4000-8000-000000000001',fromVersion:'1.0.0',targetVersion:'1.2.0',edition:'internal',record:async(stage,details)=>{events.push({stage,reason:details?.reason});}});
   await updater.checkForUpdates();await updater.downloadUpdate();await updater.quitAndInstall();
   expect(installed).toBe(true);expect(events.find(event=>event.stage==='fallback')?.reason).toBe(reason);
   expect(events.filter(event=>event.stage.startsWith('fallback-download')).map(event=>event.stage)).toEqual(['fallback-download-started','fallback-download-finished']);
  }
 }finally{await rm(root,{recursive:true,force:true});}
});
