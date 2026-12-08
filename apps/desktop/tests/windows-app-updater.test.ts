import { afterEach, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { AppUpdateUserError, type AppUpdateContext, type AppUpdater } from '../src/app-updates';
import { WindowsAppUpdater } from '../src/windows-app-updater';
import { WindowsDeltaUnavailable } from '../src/windows-app-installer';
import { windowsDeltaManifestName, windowsDeltaPayloadName, type WindowsDeltaFile, type WindowsDeltaManifest, type WindowsDeltaOperation } from '../src/windows-delta-manifest';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const sha = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex');
const id = '12345678-1234-1234-1234-123456789abc';
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'worka-win-download-')); roots.push(root);
  const install = join(root, 'installed app'), data = join(root, 'profile');
  await mkdir(install); await mkdir(data);
  const keys = generateKeyPairSync('ed25519'), publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const source = { provider: 'github' as const, host: 'github.com', owner: 'fixture', repo: 'releases', windowsDeltaPublicKey: publicKey };
  const old: Record<string, string> = { 'Worka.exe': 'stable', 'Worka-runtime.exe': 'electron', 'Uninstall Worka.exe': 'uninstaller',
    'resources/app.asar': 'old app', 'resources/installer-7zip/LICENSE.txt': 'license', 'resources/installer-7zip/COPYING': 'copying',
    'resources/runtime/release.json': JSON.stringify({ version: '1.0.0', edition: 'external', platform: 'win32', arch: 'x64', backupFormat: 2 }),
    'resources/runtime/app-updates.json': JSON.stringify(source), 'obsolete.js': 'obsolete' };
  const next = { ...old, 'resources/app.asar': 'new app', 'new.js': 'new file', 'resources/runtime/release.json': JSON.stringify({ version: '1.1.0', edition: 'external', platform: 'win32', arch: 'x64', backupFormat: 2 }) };
  delete (next as Record<string, string>)['obsolete.js'];
  const files = (value: Record<string, string>): WindowsDeltaFile[] => Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([path, bytes]) => ({ path, size: Buffer.byteLength(bytes), sha256: sha(bytes) }));
  const baselineFiles = files(old), targetFiles = files(next), operations: WindowsDeltaOperation[] = [], chunks: Buffer[] = [];
  let offset = 0;
  for (const path of [...new Set([...Object.keys(old), ...Object.keys(next)])].sort()) {
    const before = old[path], after = (next as Record<string, string>)[path]; if (before === after) continue;
    const bytes = after === undefined ? undefined : Buffer.from(after);
    operations.push({ path, oldSha256: before === undefined ? null : sha(before), sha256: bytes ? sha(bytes) : null, size: bytes?.length ?? 0, ...(bytes ? { offset } : {}) });
    if (bytes) { chunks.push(bytes); offset += bytes.length; }
  }
  const payload = Buffer.concat(chunks);
  const manifest: WindowsDeltaManifest = { format: 1, platform: 'win32', arch: 'x64', edition: 'external', baselineVersion: '1.0.0', version: '1.1.0', tag: 'v1.1.0', backupFormat: 2,
    launcher: baselineFiles.find(file => file.path === 'Worka.exe')!, baselineFiles, files: targetFiles, operations,
    payload: { asset: windowsDeltaPayloadName('1.0.0', '1.1.0', 'external'), size: payload.length, sha256: sha(payload) } };
  const signed = (value: WindowsDeltaManifest) => { const bytes = Buffer.from(JSON.stringify(value)); return Buffer.from(JSON.stringify({ payload: bytes.toString('base64'), signature: sign(null, bytes, keys.privateKey).toString('base64') })); };
  for (const [path, bytes] of Object.entries(old)) { await mkdir(dirname(join(install, path)), { recursive: true }); await writeFile(join(install, path), bytes); }
  await writeFile(join(install, '.worka-install.ini'), `[Worka]\nFormat=1\nTarget=${install}\nInstallKey=Software\\11111111-1111-1111-1111-111111111111\nUninstallKey=Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\11111111-1111-1111-1111-111111111111\nUninstaller=Uninstall Worka.exe\nVersion=1.0.0\nEdition=external\n`);
  const base = 'https://api.github.com/repos/fixture/releases/releases';
  const assets = [{ name: windowsDeltaManifestName('1.0.0', '1.1.0', 'external'), size: signed(manifest).length, url: base + '/assets/1' },
    { name: manifest.payload.asset, size: payload.length, url: base + '/assets/2' }];
  const events: Array<{ stage: string; details?: unknown; at?: number }> = [], requests: string[] = [], calls: string[] = [];
  const context: AppUpdateContext = { roundId: id, fromVersion: '1.0.0', targetVersion: '1.1.0', edition: 'external', record: async (stage, details, at) => { events.push({ stage, details, at }); } };
  class Native extends EventEmitter implements AppUpdater {
    autoDownload = true; autoInstallOnAppQuit = true; allowPrerelease = true;
    async checkForUpdates() { return { isUpdateAvailable: true, updateInfo: { version: '1.1.0', workaEdition: 'external' } }; }
    async downloadUpdate() { calls.push('full-download'); }
    quitAndInstall() { calls.push('full-install'); }
  }
  const native = new Native(); let manifestBytes = signed(manifest), payloadBytes = payload, failBaseline = false;
  const updater = new WindowsAppUpdater(native, source, context, { installDir: install, root: data,
    quit: () => { calls.push('quit'); },
    fetcher: (async (url: string | URL | Request, init?: RequestInit) => {
      expect((init?.headers as Record<string, string>)?.authorization).toBeUndefined(); requests.push(String(url));
      if (String(url) === base + '/tags/v1.1.0') return Response.json({ tag_name: 'v1.1.0', draft: false, prerelease: false, assets });
      if (String(url) === base + '/assets/1') return new Response(manifestBytes);
      if (String(url) === base + '/assets/2') return new Response(payloadBytes);
      throw new Error('Unexpected update request');
    }) as typeof fetch,
    prepareInstall: async options => {
      calls.push('prepare'); expect(options.roundId).toBe(id); expect(options.manifest.version).toBe('1.1.0');
      if (failBaseline) throw new WindowsDeltaUnavailable('changed fixture');
      for (const operation of manifest.operations) if (operation.sha256) expect(sha(await readFile(join(options.stagedFiles, operation.path)))).toBe(operation.sha256);
      expect(await readFile(join(install, 'resources/app.asar'), 'utf8')).toBe('old app');
      return { launch: async () => { calls.push('launch'); } };
    },
  }, 'must-not-be-sent');
  return { root, install, updater, native, manifest, assets, signed, payload, events, requests, calls,
    tamperManifest() { const value = JSON.parse(manifestBytes.toString()); value.signature = Buffer.alloc(64).toString('base64'); manifestBytes = Buffer.from(JSON.stringify(value)); },
    tamperPayload() { payloadBytes = Buffer.alloc(payload.length); }, mismatchBaseline() { failBaseline = true; } };
}

test('public signed delta stages only the accepted files before quitting and preserves native pause controls', async () => {
  const f = await fixture();
  f.updater.autoDownload = false; f.updater.autoInstallOnAppQuit = false; f.updater.allowPrerelease = false;
  expect(f.native.autoInstallOnAppQuit).toBe(false);
  expect((await f.updater.checkForUpdates())?.updateInfo.version).toBe('1.1.0');
  await f.updater.downloadUpdate();
  expect(f.calls).toEqual(['prepare']); expect(f.updater.backupFormat).toBe(2); expect(f.updater.method).toBe('windows-delta');
  expect(f.events.findIndex(event => event.stage === 'download-complete')).toBeLessThan(f.events.findIndex(event => event.stage === 'files-staged'));
  await f.updater.quitAndInstall(); expect(f.calls).toEqual(['prepare', 'launch', 'quit']);
});
for (const kind of ['manifest', 'payload'] as const) test(`corrupt ${kind} stops the round without silently installing a full release`, async () => {
  const f = await fixture(); if (kind === 'manifest') f.tamperManifest(); else f.tamperPayload();
  await expect(f.updater.downloadUpdate()).rejects.toBeInstanceOf(AppUpdateUserError);
  expect(f.calls).toEqual([]); await expect(f.updater.quitAndInstall()).rejects.toThrow('not been staged');
  expect(await readFile(join(f.install, 'resources/app.asar'), 'utf8')).toBe('old app');
});
test('missing delta and inapplicable baseline retain the original accepted full target and round', async () => {
  for (const missing of [false, true]) {
    const f = await fixture(); if (missing) f.assets.splice(0); else f.mismatchBaseline();
    await f.updater.downloadUpdate(); expect(f.updater.method).toBe('windows-full'); expect(f.updater.backupFormat).toBeUndefined();
    expect(f.calls).toContain('full-download'); expect(f.events.filter(event => event.stage === 'fallback')).toHaveLength(1);
    await f.updater.quitAndInstall(); expect(f.calls.at(-1)).toBe('full-install');
    expect(f.requests.every(request => !request.includes('/latest'))).toBe(true);
  }
});
test('selected local payload starts timing before revalidation and skips network payload transfer', async () => {
  const f = await fixture(), directory = join(f.install + '.worka-downloads', id);
  await mkdir(directory, { recursive: true }); await writeFile(join(directory, 'payload.bin'), f.payload);
  await f.updater.downloadUpdate();
  expect(f.events.some(event => event.stage === 'cached-selected')).toBe(true);
  expect(f.requests.some(request => request.endsWith('/assets/2'))).toBe(false);
});

test('baseline mismatches and unrecognized installed files fall back before payload transfer', async () => {
  for (const file of ['resources/app.asar', 'unrecognized-user-file.txt']) {
    const f = await fixture(); await writeFile(join(f.install, file), 'changed outside the installer');
    await f.updater.downloadUpdate();
    expect(f.updater.method).toBe('windows-full');
    expect(f.calls).toEqual(['full-download']);
    expect(f.requests.some(request => request.endsWith('/assets/2'))).toBe(false);
    expect(f.events.some(event => event.stage === 'download-complete')).toBe(false);
  }
});
