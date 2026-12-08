import { afterEach, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { commitWindowsUpdate as commitNative, prepareWindowsDeltaInstall, verifyWindowsDeltaBaseline, WindowsDeltaUnavailable } from '../src/windows-app-installer';
import { windowsDeltaPayloadName, type WindowsDeltaManifest } from '../src/windows-delta-manifest';
import { commitUpdateRound, readUpdateCommit } from '../../../src/updates/app-round';
import { runtimeNodeExecutable } from '../src/platform';

const roots: string[] = [];
const commitWindowsUpdate = (options: Parameters<typeof commitNative>[0]) => commitNative(options, commitUpdateRound);
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
async function put(root: string, path: string, value: string | Buffer) { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), value); }
async function fixture() {
  const temporary = await mkdtemp(join(tmpdir(), 'worka-win-stage-')); roots.push(temporary);
  const installDir = join(temporary, 'custom installation'), root = join(temporary, 'profile'), stagedFiles = join(temporary, 'download');
  await mkdir(root); await mkdir(stagedFiles);
  const before: Record<string, string> = {
    'Worka.exe': 'stable launcher', 'Worka-runtime.exe': 'old runtime', 'Uninstall Worka.exe': 'uninstaller',
    'resources/app.asar': 'app', 'resources/installer-7zip/LICENSE.txt': 'license', 'resources/installer-7zip/COPYING': 'copying',
    'resources/runtime/release.json': JSON.stringify({ version: '1.0.0', edition: 'external' }), 'remove.txt': 'old',
  };
  const after = { ...before, 'Worka-runtime.exe': 'new runtime', 'new.txt': 'added',
    'resources/runtime/release.json': JSON.stringify({ version: '1.0.1', edition: 'external' }) };
  delete (after as Record<string, string>)['remove.txt'];
  for (const [path, value] of Object.entries(before)) await put(installDir, path, value);
  await put(installDir, '.worka-install.ini', '[Worka]\r\nFormat=1\r\nTarget=' + installDir + '\r\n');
  const files = (values: Record<string, string>) => Object.entries(values).map(([path, value]) => ({ path, sha256: hash(value), size: Buffer.byteLength(value) }));
  let offset = 0;
  const operations: WindowsDeltaManifest['operations'] = [];
  for (const path of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    const old = before[path], next = (after as Record<string, string>)[path];
    if (old === next) continue;
    operations.push({ path, oldSha256: old === undefined ? null : hash(old), sha256: next === undefined ? null : hash(next),
      size: next === undefined ? 0 : Buffer.byteLength(next), ...(next === undefined ? {} : { offset }) });
    if (next !== undefined) { await put(stagedFiles, path, next); offset += Buffer.byteLength(next); }
  }
  const manifest: WindowsDeltaManifest = { format: 1, platform: 'win32', arch: 'x64', edition: 'external', baselineVersion: '1.0.0', version: '1.0.1', tag: 'v1.0.1', backupFormat: 2,
    launcher: files(before).find(file => file.path === 'Worka.exe')!, baselineFiles: files(before), files: files(after), operations,
    payload: { asset: windowsDeltaPayloadName('1.0.0', '1.0.1', 'external'), sha256: hash('payload'), size: offset } };
  const roundId = randomUUID(), options = { installDir, root, stagedFiles, manifest, roundId, parentPid: process.pid };
  return { ...options, options, temporary, before, after };
}

test('prepares verified files on the installation volume without mutating installed files or profile', async () => {
  const f = await fixture(); await put(f.root, 'draft.txt', 'unsaved draft');
  await verifyWindowsDeltaBaseline(f.options);
  const prepared = await prepareWindowsDeltaInstall(f.options);
  expect(prepared.transaction).toBe(join(f.installDir + '.worka-delta', f.roundId));
  expect(JSON.parse(await readFile(join(prepared.transaction, 'state.json'), 'utf8')).state).toBe('prepared');
  for (const [path, value] of Object.entries(f.before)) expect(await readFile(join(f.installDir, path), 'utf8')).toBe(value);
  for (const operation of f.manifest.operations) if (operation.sha256)
    expect(hash(await readFile(join(prepared.transaction, 'candidate', operation.path), 'utf8'))).toBe(operation.sha256);
  expect(await readFile(join(f.root, 'draft.txt'), 'utf8')).toBe('unsaved draft');
  await expect(prepareWindowsDeltaInstall(f.options)).rejects.toThrow();
});

test('baseline mismatches permit full fallback, staged integrity failures stop before a plan is retained', async () => {
  const f = await fixture(); await put(f.installDir, 'resources/app.asar', 'locally modified');
  await expect(verifyWindowsDeltaBaseline(f.options)).rejects.toBeInstanceOf(WindowsDeltaUnavailable);
  await put(f.installDir, 'resources/app.asar', f.before['resources/app.asar']!);
  await put(f.stagedFiles, 'new.txt', 'tampered');
  await expect(prepareWindowsDeltaInstall(f.options)).rejects.not.toBeInstanceOf(WindowsDeltaUnavailable);
  await expect(readFile(join(f.installDir + '.worka-delta', f.roundId, 'state.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(join(f.installDir, 'Worka-runtime.exe'), 'utf8')).toBe('old runtime');
});

test('pre-download applicability rejects extra files and occupied additions', async () => {
  const f = await fixture(); await put(f.installDir, 'foreign.dll', 'foreign');
  await expect(verifyWindowsDeltaBaseline(f.options)).rejects.toBeInstanceOf(WindowsDeltaUnavailable);
  await rm(join(f.installDir, 'foreign.dll')); await mkdir(join(f.installDir, 'new.txt'));
  await expect(verifyWindowsDeltaBaseline(f.options)).rejects.toBeInstanceOf(WindowsDeltaUnavailable);
});

test('junction and symlink sources cannot be used to widen update file access', async () => {
  const f = await fixture(), external = join(f.temporary, 'external'); await mkdir(external); await put(external, 'release.json', f.after['resources/runtime/release.json']);
  await rm(join(f.stagedFiles, 'resources/runtime'), { recursive: true });
  await symlink(external, join(f.stagedFiles, 'resources/runtime'), process.platform === 'win32' ? 'junction' : 'dir');
  await expect(prepareWindowsDeltaInstall(f.options)).rejects.toThrow('reparse');
  await expect(prepareWindowsDeltaInstall({ ...f.options, root: join(f.installDir, 'user-data') })).rejects.toThrow('overlaps');
});

test('native commit requires exact first-launch transaction identity and shares the data recovery receipt', async () => {
  const f = await fixture(), prepared = await prepareWindowsDeltaInstall(f.options);
  await expect(commitWindowsUpdate(f.options)).rejects.toThrow('transaction');
  const statePath = join(prepared.transaction, 'state.json'), state = JSON.parse(await readFile(statePath, 'utf8'));
  await put(f.installDir, 'resources/runtime/release.json', f.after['resources/runtime/release.json']);
  await writeFile(statePath, JSON.stringify({ ...state, state: 'started' }));
  await put(f.installDir + '.worka-setup', 'owner.ini', '[Worka]\r\nCommitted=1\r\nRoundId=\r\n');
  await commitWindowsUpdate(f.options); await commitWindowsUpdate(f.options);
  expect(await readUpdateCommit(f.root, f.roundId)).toMatchObject({ roundId: f.roundId, version: '1.0.1', edition: 'external' });
  await writeFile(statePath, JSON.stringify({ ...state, state: 'started', root: f.temporary }));
  await expect(commitWindowsUpdate(f.options)).rejects.toThrow('transaction');
});

test('a verified legacy first upgrade can commit without inventing a native transaction', async () => {
  const f = await fixture();
  await put(f.installDir, 'resources/runtime/release.json', f.after['resources/runtime/release.json']);
  const journal = { kind: 'app', roundId: f.roundId, started: true, plan: { version: '1.0.1', edition: 'external' } };
  await put(f.root, 'worka-maintenance.json', JSON.stringify(journal));
  await expect(commitWindowsUpdate(f.options)).rejects.toThrow('missing');
  await commitWindowsUpdate({ ...f.options, allowLegacy: true });
  expect(await readUpdateCommit(f.root, f.roundId)).toMatchObject({ version: '1.0.1' });
  await put(f.root, 'worka-maintenance.json', JSON.stringify({ ...journal, commitFormat: 1 }));
  await expect(commitWindowsUpdate({ ...f.options, allowLegacy: true })).rejects.toThrow('Legacy');
});

test('same-round full fallback takes ownership over inert delta staging', async () => {
  const f = await fixture(); await prepareWindowsDeltaInstall(f.options);
  await expect(prepareWindowsDeltaInstall(f.options)).rejects.toBeInstanceOf(WindowsDeltaUnavailable);
  await put(f.installDir, 'resources/runtime/release.json', f.after['resources/runtime/release.json']);
  await put(f.installDir + '.worka-setup', 'owner.ini', '[Worka]\r\nRoundId=' + f.roundId + '\r\nTarget=' + f.installDir
    + '\r\nDataRoot=' + f.root + '\r\nVersion=1.0.1\r\nEdition=external\r\n');
  await commitWindowsUpdate(f.options);
  expect(await readUpdateCommit(f.root, f.roundId)).toMatchObject({ version: '1.0.1' });
});

test('full installer commits only its accepted round and installed version', async () => {
  const f = await fixture(), setup = f.installDir + '.worka-setup'; await mkdir(setup);
  await put(f.installDir, 'resources/runtime/release.json', f.after['resources/runtime/release.json']);
  const owner = '[Worka]\r\nRoundId=' + f.roundId + '\r\nTarget=' + f.installDir + '\r\nDataRoot=' + f.root + '\r\nVersion=1.0.1\r\nEdition=external\r\n';
  await writeFile(join(setup, 'owner.ini'), Buffer.from('\ufeff' + owner, 'utf16le'));
  await commitWindowsUpdate(f.options);
  expect(await readUpdateCommit(f.root, f.roundId)).toMatchObject({ version: '1.0.1' });
  await writeFile(join(setup, 'owner.ini'), owner.replace('Version=1.0.1', 'Version=1.0.2'));
  await expect(commitWindowsUpdate(f.options)).rejects.toThrow('full update');
});

test('packaged Windows Node lookup never selects the stable launcher when Electron is present', async () => {
  const f = await fixture();
  expect(runtimeNodeExecutable(join(f.installDir, 'resources/runtime'), 'win32', '/missing')).toBe(join(f.installDir, 'Worka-runtime.exe'));
  await rm(join(f.installDir, 'Worka-runtime.exe'));
  expect(runtimeNodeExecutable(join(f.installDir, 'resources/runtime'), 'win32', '/missing')).toBe(join(f.installDir, 'Worka.exe'));
});
