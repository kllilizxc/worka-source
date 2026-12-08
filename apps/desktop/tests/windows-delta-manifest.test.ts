import { afterEach, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { inventoryWindowsInstallation, writeWindowsDeltaRelease } from '../../../scripts/release/windows-delta';
import { normalizeWindowsUpdatePath, parseSignedWindowsDelta, validateWindowsDelta, windowsDeltaManifestName, windowsDeltaPayloadName, type WindowsDeltaManifest } from '../src/windows-delta-manifest';

const directories: string[] = [];
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });
const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'worka-win-delta-')); directories.push(root);
  const pair = generateKeyPairSync('ed25519'), publicKey = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const before = join(root, 'old install'), after = join(root, 'new install'), packaged = join(root, 'packaged'), output = join(root, 'output');
  async function put(directory: string, path: string, content: string | Buffer) { const target = join(directory, path); await mkdir(dirname(target), { recursive: true }); await writeFile(target, content); }
  const common: Record<string, string> = {
    'Worka.exe': 'stable recovery executable', 'Worka-runtime.exe': 'electron',
    'resources/app.asar': 'app', 'Uninstall Worka.exe': 'final NSIS uninstaller',
    'resources/installer-7zip/LICENSE.txt': 'license', 'resources/installer-7zip/COPYING': 'copying',
    'resources/shared.js': 'unchanged',
  };
  for (const [directory, version] of [[before, '1.2.3'], [after, '1.2.4']] as const) {
    for (const [path, bytes] of Object.entries(common)) await put(directory, path, bytes);
    await put(directory, 'resources/runtime/release.json', JSON.stringify({ version, edition: 'external', platform: 'win32', arch: 'x64', backupFormat: 2 }));
    await put(directory, 'resources/runtime/app-updates.json', JSON.stringify({ provider: 'github', host: 'github.com', owner: 'fixture', repo: 'releases', windowsDeltaPublicKey: publicKey }));
    await put(directory, '.worka-install.ini', '\ufeff[Worka]\r\nFormat=1\r\nTarget=' + directory + '\r\nInstallKey=Software\\11111111-1111-1111-1111-111111111111\r\nUninstallKey=Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\11111111-1111-1111-1111-111111111111\r\nUninstaller=Uninstall Worka.exe\r\nVersion=' + version + '\r\nEdition=external\r\n');
  }
  await put(before, 'obsolete.js', 'remove this'); await put(before, 'changed.js', 'old');
  await put(after, 'new.js', 'added file'); await put(after, 'changed.js', 'new bytes');
  await cp(after, packaged, { recursive: true });
  for (const path of ['.worka-install.ini', 'Uninstall Worka.exe', 'resources/installer-7zip']) await rm(join(packaged, path), { recursive: true, force: true });
  const options = { baselineDirectory: before, targetDirectory: after, packagedDirectory: packaged, directory: output,
    version: '1.2.4', edition: 'external' as const, publicKey, signingKeys: { key: pair.privateKey, publicObject: pair.publicKey } };
  const signed = (manifest: WindowsDeltaManifest) => {
    const payload = Buffer.from(JSON.stringify(manifest));
    return Buffer.from(JSON.stringify({ payload: payload.toString('base64'), signature: sign(null, payload, pair.privateKey).toString('base64') }));
  };
  return { root, before, after, packaged, output, publicKey, options, put, signed };
}

test('real-installed inventories generate a signed exact diff and a contiguous verified payload', async () => {
  const f = await fixture(), { manifest, files } = await writeWindowsDeltaRelease(f.options);
  expect(files.map(file => file.slice(f.output.length + 1))).toEqual([
    windowsDeltaPayloadName('1.2.3', '1.2.4', 'external'), windowsDeltaManifestName('1.2.3', '1.2.4', 'external'),
  ]);
  const parsed = parseSignedWindowsDelta(await readFile(files[1]!), f.publicKey, { baselineVersion: '1.2.3', version: '1.2.4', edition: 'external' });
  expect(parsed).toEqual(manifest);
  expect(manifest.files.some(file => file.path === 'Uninstall Worka.exe')).toBe(true);
  expect(manifest.files.some(file => file.path.startsWith('.worka-'))).toBe(false);
  expect(manifest.operations.map(operation => operation.path)).toEqual(['changed.js', 'new.js', 'obsolete.js', 'resources/runtime/release.json']);
  const bytes = await readFile(files[0]!);
  expect(sha256(bytes)).toBe(manifest.payload.sha256); expect(bytes.length).toBe(manifest.payload.size);
  for (const operation of manifest.operations) if (operation.sha256) {
    const content = bytes.subarray(operation.offset!, operation.offset! + operation.size);
    expect(sha256(content)).toBe(operation.sha256);
    expect(content).toEqual(await readFile(join(f.after, operation.path)));
  }
  const again = await writeWindowsDeltaRelease(f.options);
  expect(again.manifest).toEqual(manifest);
});

test('signature and accepted identity failures cannot become an applicable delta', async () => {
  const f = await fixture(), { manifest, files } = await writeWindowsDeltaRelease(f.options), bytes = await readFile(files[1]!);
  for (const identity of [{ baselineVersion: '1.2.2' }, { version: '1.2.5' }, { edition: 'internal' as const }])
    expect(() => parseSignedWindowsDelta(bytes, f.publicKey, identity)).toThrow();
  const other = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
  expect(() => parseSignedWindowsDelta(bytes, other, {})).toThrow();
  const envelope = JSON.parse(bytes.toString()); envelope.payload = Buffer.from(JSON.stringify({ ...manifest, version: '1.2.5' })).toString('base64');
  expect(() => parseSignedWindowsDelta(Buffer.from(JSON.stringify(envelope)), f.publicKey, {})).toThrow();
  expect(() => parseSignedWindowsDelta(f.signed({ ...manifest, baselineVersion: manifest.version }), f.publicKey, {})).toThrow();
});

test('Windows paths reject traversal, drive/stream aliases, devices and hidden duplicate spellings', async () => {
  for (const path of ['', '../x', '/x', 'a//b', 'a/./b', 'a/../b', 'C:/x', 'a\\b', 'a:x', 'a.', 'a ', 'AUX', 'COM1.js', 'lpt².txt', 'a/CON.txt', 'a\u0000b', 'a?b', 'e\u0301.js'])
    expect(() => normalizeWindowsUpdatePath(path)).toThrow();
  expect(normalizeWindowsUpdatePath('resources/node_modules/@scope/pkg/.file.js')).toBe('resources/node_modules/@scope/pkg/.file.js');
  const f = await fixture(), { manifest } = await writeWindowsDeltaRelease(f.options);
  for (const mutate of [
    (m: WindowsDeltaManifest) => m.files.push({ ...m.files[0]!, path: m.files[0]!.path.toUpperCase() }),
    (m: WindowsDeltaManifest) => m.files.push({ path: 'resources', size: 0, sha256: sha256('') }),
    (m: WindowsDeltaManifest) => m.files.push({ path: '.worka-install.ini', size: 0, sha256: sha256('') }),
  ]) { const changed = structuredClone(manifest); mutate(changed); expect(() => validateWindowsDelta(changed)).toThrow(); }
});

test('signed operations cannot omit files, overlap payloads, invent old hashes or replace recovery', async () => {
  const f = await fixture(), { manifest } = await writeWindowsDeltaRelease(f.options);
  for (const mutate of [
    (m: WindowsDeltaManifest) => m.operations.pop(),
    (m: WindowsDeltaManifest) => { m.operations[1]!.offset = 0; },
    (m: WindowsDeltaManifest) => { m.operations[0]!.oldSha256 = null; },
    (m: WindowsDeltaManifest) => { m.operations[0]!.sha256 = sha256('evil'); },
    (m: WindowsDeltaManifest) => { m.payload.size++; },
    (m: WindowsDeltaManifest) => { m.launcher.sha256 = sha256('different launcher'); },
    (m: WindowsDeltaManifest) => m.operations.push({ path: 'Worka.exe', oldSha256: m.launcher.sha256, sha256: null, size: 0 }),
  ]) { const changed = structuredClone(manifest); mutate(changed); expect(() => parseSignedWindowsDelta(f.signed(changed), f.publicKey, {})).toThrow(); }
});

test('only final installed layouts with the same recovery entry and source can be signed', async () => {
  const f = await fixture();
  await expect(inventoryWindowsInstallation(f.packaged, f.publicKey)).rejects.toThrow();
  const uninstaller = join(f.after, 'Uninstall Worka.exe'), bytes = await readFile(uninstaller);
  await rm(uninstaller); await expect(writeWindowsDeltaRelease(f.options)).rejects.toThrow(); await writeFile(uninstaller, bytes);
  await f.put(f.after, 'Worka.exe', 'different recovery'); await expect(writeWindowsDeltaRelease(f.options)).rejects.toThrow();
  await f.put(f.after, 'Worka.exe', 'stable recovery executable');
  await f.put(f.packaged, 'changed.js', 'different package'); await expect(writeWindowsDeltaRelease(f.options)).rejects.toThrow('differs from the final package');
  await f.put(f.packaged, 'changed.js', 'new bytes');
  const sourcePath = join(f.after, 'resources/runtime/app-updates.json'), source = JSON.parse(await readFile(sourcePath, 'utf8'));
  await writeFile(sourcePath, JSON.stringify({ ...source, repo: 'different' }));
  await expect(writeWindowsDeltaRelease(f.options)).rejects.toThrow('release channel');
});

test('release inputs cannot smuggle links or extra local files into the signed package', async () => {
  const f = await fixture();
  await f.put(f.after, 'local-config.json', 'local only');
  await expect(writeWindowsDeltaRelease(f.options)).rejects.toThrow('unmanaged'); await rm(join(f.after, 'local-config.json'));
  await symlink(join(f.root, 'outside'), join(f.after, 'escape'));
  await expect(writeWindowsDeltaRelease(f.options)).rejects.toThrow('link');
});
