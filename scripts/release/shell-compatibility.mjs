import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createReadStream, constants } from 'node:fs';
import { copyFile, lstat, mkdtemp, readFile, readdir, readlink, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { computeElectronShellSha256 } from './shell-hash.mjs';

const run = promisify(execFile);
const asar = createRequire(resolve(import.meta.dirname, '../../apps/desktop/package.json'))('@electron/asar');
const newer = (oldVersion, nextVersion) => { const a=oldVersion.split('.').map(Number), b=nextVersion.split('.').map(Number); for(let i=0;i<3;i++) if(a[i]!==b[i]) return b[i]>a[i]; return false; };
const same = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
}
async function hashFile(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
async function shellFiles(root) {
  const result = new Map();
  async function walk(dir, rel = '') {
    for (const name of (await readdir(dir)).sort()) {
      const path = join(dir, name), child = rel ? `${rel}/${name}` : name;
      if (child === 'Contents/Resources/runtime' || child === 'Contents/_CodeSignature') continue;
      const info = await lstat(path);
      if (info.isDirectory()) { result.set(child, 'directory'); await walk(path, child); }
      else if (info.isSymbolicLink()) result.set(child, `link:${await readlink(path)}`);
      else if (info.isFile()) result.set(child, `file:${info.mode & 0o111 ? '755' : '644'}`);
      else throw new Error('Unsupported shell file');
    }
  }
  await walk(root); return result;
}
function normalizeAsarHeader(value, path = '') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === 'offset' || path === 'package.json' && (key === 'size' || key === 'integrity')) continue;
    if (key === 'files') out.files = Object.fromEntries(Object.entries(item).map(([name, node]) => [name, normalizeAsarHeader(node, path ? `${path}/${name}` : name)]));
    else out[key] = normalizeAsarHeader(item, path);
  }
  return out;
}
function equivalentAsar(left, right, oldVersion, newVersion) {
  const oldHeader = asar.getRawHeader(left).header, newHeader = asar.getRawHeader(right).header;
  if (!same(normalizeAsarHeader(oldHeader), normalizeAsarHeader(newHeader))) return false;
  const oldEntries = asar.listPackage(left).sort(), newEntries = asar.listPackage(right).sort();
  if (!same(oldEntries, newEntries)) return false;
  for (const raw of oldEntries) {
    const name = raw.replace(/^\//, ''), info = asar.statFile(left, name);
    if (info.files || info.link) continue;
    const a = asar.extractFile(left, name), b = asar.extractFile(right, name);
    if (name === 'package.json') {
      const oldPackage = JSON.parse(a.toString('utf8')), nextPackage = JSON.parse(b.toString('utf8'));
      if (oldPackage.version !== oldVersion || nextPackage.version !== newVersion) return false;
      delete oldPackage.version; delete nextPackage.version;
      if (!same(oldPackage, nextPackage)) return false;
    } else if (!a.equals(b)) return false;
  }
  return true;
}
async function normalizedPlist(path, version, archive) {
  const { stdout } = await run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path]);
  const value = JSON.parse(stdout), integrity = value.ElectronAsarIntegrity?.['Resources/app.asar'];
  const actualHash = createHash('sha256').update(asar.getRawHeader(archive).headerString).digest('hex');
  if (value.CFBundleVersion !== version || value.CFBundleShortVersionString !== version || integrity?.algorithm !== 'SHA256' || integrity.hash !== actualHash) throw new Error('Invalid shell version or ASAR integrity');
  delete value.CFBundleVersion; delete value.CFBundleShortVersionString;
  delete integrity.hash;
  return value;
}
async function signingProfile(path) {
  const details = await run('/usr/bin/codesign', ['-d', '-v', '-v', '-v', '-v', path]);
  const lines = details.stderr.split('\n');
  const selected = lines.filter(line => /^(?:Identifier|TeamIdentifier|Authority|Runtime Version|PlatformIdentifier)=/.test(line));
  const flags = lines.find(line => line.startsWith('CodeDirectory '))?.match(/\bflags=([^\s]+)/)?.[1];
  if (!flags || !selected.some(line => line.startsWith('Identifier='))) throw new Error('Missing code-signing identity');
  const entitlements = await run('/usr/bin/codesign', ['-d', '--entitlements', ':-', path]);
  const requirements = await run('/usr/bin/codesign', ['-d', '-r-', path]);
  const requirement = requirements.stdout.replace(/cdhash H"[a-f\d]+"/gi, 'cdhash');
  if (!requirement.includes('designated =>')) throw new Error('Missing designated signing requirement');
  return { flags, selected, entitlements: entitlements.stdout, requirement };
}
async function sameExecutable(left, right) {
  if (!same(await signingProfile(left), await signingProfile(right))) return false;
  const directory = await mkdtemp(join(tmpdir(), 'worka-shell-compare-'));
  try {
    const a = join(directory, 'old'), b = join(directory, 'new');
    await copyFile(left, a, constants.COPYFILE_CLONE); await copyFile(right, b, constants.COPYFILE_CLONE);
    await run('/usr/bin/codesign', ['--remove-signature', a]); await run('/usr/bin/codesign', ['--remove-signature', b]);
    return await hashFile(a) === await hashFile(b);
  } finally { await rm(directory, { recursive: true, force: true }); }
}

/** Return the exact installed-shell hash only when its executable code, signing
 * identity and resources match the new App. Version-only plist and ASAR metadata
 * are allowed to differ; any other uncertainty falls back to a full update. */
export async function compatibleInstalledShell(baseApp, candidateApp) {
  if (process.platform !== 'darwin') return undefined;
  const base = resolve(baseApp), candidate = resolve(candidateApp);
  try {
    if (base === candidate) return undefined;
    await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', base], { timeout: 120_000 });
    await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', candidate], { timeout: 120_000 });
    const runtime = app => join(app, 'Contents/Resources/runtime');
    const [oldRelease, nextRelease, oldSource, nextSource] = await Promise.all([
      readFile(join(runtime(base), 'release.json'), 'utf8').then(JSON.parse), readFile(join(runtime(candidate), 'release.json'), 'utf8').then(JSON.parse),
      readFile(join(runtime(base), 'app-updates.json'), 'utf8').then(JSON.parse), readFile(join(runtime(candidate), 'app-updates.json'), 'utf8').then(JSON.parse),
    ]);
    if (!/^\d+\.\d+\.\d+$/.test(oldRelease.version) || !/^\d+\.\d+\.\d+$/.test(nextRelease.version)
      || !newer(oldRelease.version, nextRelease.version) || oldRelease.edition !== nextRelease.edition || oldRelease.platform !== nextRelease.platform
      || oldRelease.arch !== nextRelease.arch || !same(oldSource, nextSource)) return undefined;
    const before = await computeElectronShellSha256(base), candidateBefore = await computeElectronShellSha256(candidate);
    const oldFiles = await shellFiles(base), nextFiles = await shellFiles(candidate);
    if (!same([...oldFiles], [...nextFiles])) return undefined;
    for (const [path, type] of oldFiles) {
      if (!type.startsWith('file:')) continue;
      const a = join(base, path), b = join(candidate, path);
      if (path === 'Contents/Info.plist') { if (!same(await normalizedPlist(a, oldRelease.version, join(base, 'Contents/Resources/app.asar')), await normalizedPlist(b, nextRelease.version, join(candidate, 'Contents/Resources/app.asar')))) return undefined; }
      else if (path === 'Contents/Resources/app.asar') { if (!equivalentAsar(a, b, oldRelease.version, nextRelease.version)) return undefined; }
      else if (path === 'Contents/MacOS/Worka') { if (!await sameExecutable(a, b)) return undefined; }
      else if (await hashFile(a) !== await hashFile(b)) return undefined;
    }
    return before === await computeElectronShellSha256(base) && candidateBefore === await computeElectronShellSha256(candidate) ? before : undefined;
  } catch { return undefined; }
}
