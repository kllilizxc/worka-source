import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { copyFile, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, statfs } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { commitUpdateRound, readUpdateCommit } from '../../../src/updates/app-round';
import { normalizeWindowsUpdatePath, validateWindowsDelta, WINDOWS_INSTALL_METADATA, type WindowsDeltaManifest } from './windows-delta-manifest';

/** Worka.exe is deliberately independent of the Electron files being replaced. */
export function windowsLauncherExecutable(executable = process.execPath): string {
  const launcher = resolve(dirname(executable), 'Worka.exe');
  return existsSync(launcher) ? launcher : executable;
}
export interface WindowsInstallOptions {
  installDir: string;
  root: string;
  roundId: string;
  manifest: WindowsDeltaManifest;
  stagedFiles: string;
  parentPid: number;
}
const round = (id: string) => /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id);
/** Applicability failures can use the same accepted version's full installer. */
export class WindowsDeltaUnavailable extends Error {}
function contained(root: string, path: string) {
  const rel = relative(root, path);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}
async function plainAncestors(path: string) {
  for (let current = resolve(path);;) {
    const info = await lstat(current).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (info?.isSymbolicLink()) throw new Error('Windows update path contains a reparse point');
    const parent = dirname(current); if (parent === current) return; current = parent;
  }
}
async function hashFile(path: string) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest('hex');
}
async function writeDurable(path: string, value: unknown) {
  const temporary = path + '.tmp';
  const file = await open(temporary, 'wx', 0o600);
  try { await file.writeFile(JSON.stringify(value)); await file.sync(); } finally { await file.close(); }
  await rename(temporary, path);
}
async function installationIdentity(installDir: string, root: string, manifest: WindowsDeltaManifest) {
  if (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(installDir) || !/^[a-z]:[\\/]/i.test(root)))
    throw new WindowsDeltaUnavailable('Windows delta updates require local drive paths');
  if (root === installDir || contained(installDir, root) || contained(root, installDir)) throw new Error('Windows installation overlaps user data');
  await plainAncestors(installDir); await plainAncestors(root);
  if (!(await lstat(installDir)).isDirectory()) throw new Error('Invalid Windows installation');
  const [physicalInstall, physicalData] = await Promise.all([realpath(installDir), realpath(root)]);
  if (physicalInstall === physicalData || contained(physicalInstall, physicalData) || contained(physicalData, physicalInstall))
    throw new Error('Windows installation overlaps user data');
  const receiptPath = resolve(installDir, '.worka-install.ini'); await plainAncestors(receiptPath);
  const receipt = await readFile(receiptPath, 'utf8').catch(error => {
    if (error.code === 'ENOENT') throw new WindowsDeltaUnavailable('Windows installation needs the transition installer');
    throw error;
  });
  if (!/Format\s*=\s*1(?:\r?\n|$)/i.test(receipt.replaceAll('\0', ''))) throw new WindowsDeltaUnavailable('Windows installation needs the transition installer');
  const launcher = resolve(installDir, 'Worka.exe');
  await plainAncestors(launcher);
  if (await hashFile(launcher) !== manifest.launcher.sha256) throw new WindowsDeltaUnavailable('Windows recovery launcher differs from the signed baseline');
}

/** Determine applicability before downloading bytes. The native transaction
 * repeats the complete inventory with every writer stopped under its mutex. */
export async function verifyWindowsDeltaBaseline(options: Pick<WindowsInstallOptions, 'installDir' | 'root' | 'manifest'>): Promise<void> {
  const installDir = resolve(options.installDir), root = resolve(options.root), manifest = validateWindowsDelta(options.manifest);
  await installationIdentity(installDir, root, manifest);
  for (const file of manifest.baselineFiles) {
    const path = resolve(installDir, normalizeWindowsUpdatePath(file.path));
    await plainAncestors(path);
    const info = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (!info?.isFile() || info.size !== file.size || await hashFile(path) !== file.sha256)
      throw new WindowsDeltaUnavailable('Windows installation differs from the signed baseline');
  }
  const managed = new Set(manifest.baselineFiles.map(file => file.path.toUpperCase()));
  async function verifyMembership(directory: string, prefix = ''): Promise<void> {
    for (const item of await readdir(directory, { withFileTypes: true })) {
      const path = prefix + item.name, absolute = resolve(directory, item.name);
      if (item.isSymbolicLink()) throw new Error('Windows update path contains a reparse point');
      if (item.isDirectory()) await verifyMembership(absolute, path + '/');
      else if (!item.isFile()) throw new Error('Windows update contains an unsupported filesystem entry');
      else if (!WINDOWS_INSTALL_METADATA.has(path.toLowerCase()) && !managed.has(path.toUpperCase()))
        throw new WindowsDeltaUnavailable('Windows installation has unrecognized files');
    }
  }
  await verifyMembership(installDir);
  for (const operation of manifest.operations) if (operation.oldSha256 === null) {
    const occupied = await lstat(resolve(installDir, operation.path)).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (occupied) throw new WindowsDeltaUnavailable('Windows replacement path is occupied');
  }
}

/** Stage while the host can still run. No installed file or user data changes here. */
export async function prepareWindowsDeltaInstall(options: WindowsInstallOptions): Promise<{ launch(): Promise<void>; transaction: string }> {
  const { roundId, parentPid } = options, manifest = validateWindowsDelta(options.manifest);
  if (!round(roundId) || !Number.isSafeInteger(parentPid) || parentPid <= 0) throw new Error('Invalid Windows update round');
  const installDir = resolve(options.installDir), root = resolve(options.root), stagedFiles = resolve(options.stagedFiles);
  if (root === installDir || contained(installDir, root) || contained(root, installDir)) throw new Error('Windows installation overlaps user data');
  const transactionRoot = installDir + '.worka-delta', transaction = resolve(transactionRoot, roundId);
  for (const path of [installDir, root, stagedFiles, transactionRoot]) await plainAncestors(path);
  const existing = await readFile(resolve(transaction, 'state.json'), 'utf8').then(JSON.parse, error => { if (error.code !== 'ENOENT') throw error; });
  if (existing) {
    if (existing.format === 1 && existing.roundId === roundId && existing.installDir === installDir && existing.root === root
      && ['prepared', 'rolled-back'].includes(existing.state)) throw new WindowsDeltaUnavailable('This update round needs a full installer retry');
    throw new Error('A native Windows update transaction is already pending');
  }
  if (!(await lstat(installDir)).isDirectory() || !(await lstat(stagedFiles)).isDirectory()) throw new Error('Invalid Windows installation');
  await installationIdentity(installDir, root, manifest);
  const launcher = resolve(installDir, 'Worka.exe');
  const baseline = new Map(manifest.baselineFiles.map(file => [file.path, file]));
  // Check the affected old paths again after downloading; unchanged baseline
  // files are fully revalidated by native code inside the maintenance gate.
  for (const operation of manifest.operations) {
    const path = resolve(installDir, operation.path); await plainAncestors(path);
    const info = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (operation.oldSha256 === null) { if (info) throw new WindowsDeltaUnavailable('Windows replacement path is occupied'); }
    else if (!info?.isFile() || info.size !== baseline.get(operation.path)?.size || await hashFile(path) !== operation.oldSha256)
      throw new WindowsDeltaUnavailable('Windows installation differs from the signed baseline');
  }
  const required = manifest.operations.reduce((bytes, item) => bytes + item.size, 0);
  const filesystem = await statfs(installDir, { bigint: true });
  // Files being retired remain on this volume; budget their complete size as
  // well as staging and an operating margin even though rename usually needs no copy.
  const changedPaths = new Set(manifest.operations.map(item => item.path));
  const previous = manifest.baselineFiles.filter(file => changedPaths.has(file.path))
    .reduce((bytes, file) => bytes + file.size, 0);
  if (filesystem.bavail * filesystem.bsize < BigInt(required + previous) + 500n * 1024n * 1024n) throw new Error('Insufficient space for Windows update');
  await mkdir(transactionRoot, { recursive: true });
  // A second click cannot replace an existing plan or recover a live worker.
  await mkdir(transaction, { recursive: false, mode: 0o700 });
  try {
    const candidate = resolve(transaction, 'candidate'); await mkdir(candidate);
    for (const operation of manifest.operations) {
      if (operation.sha256 === null) continue;
      const path = normalizeWindowsUpdatePath(operation.path), source = resolve(stagedFiles, path), destination = resolve(candidate, path);
      await plainAncestors(source);
      const info = await lstat(source);
      if (!info.isFile() || info.size !== operation.size || await hashFile(source) !== operation.sha256) throw new Error('Invalid staged Windows file');
      await mkdir(dirname(destination), { recursive: true });
      await copyFile(source, destination);
      const written = await open(destination, 'r+'); try { await written.sync(); } finally { await written.close(); }
      if (await hashFile(destination) !== operation.sha256) throw new Error('Windows staging verification failed');
    }
    await writeDurable(resolve(transaction, 'plan.json'), { format: 1, roundId, installDir, root, parentPid, manifest });
    await writeDurable(resolve(transaction, 'state.json'), { format: 1, roundId, installDir, root,
      state: 'prepared', version: manifest.version, edition: manifest.edition });
  } catch (error) {
    await rm(transaction, { recursive: true, force: true });
    throw error;
  }
  let launched = false;
  return { transaction, launch: async () => {
    if (launched) return;
    launched = true;
    const child = spawn(launcher, ['--worka-apply', roundId], {
      cwd: dirname(installDir), detached: true, windowsHide: true, stdio: 'ignore',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined },
    });
    await new Promise<void>((done, reject) => { child.once('spawn', done); child.once('error', reject); });
    child.unref();
  } };
}

/** The shell calls this only after startup.verify. Native recovery, backup
 * recovery and business admission all consult the same durable decision. */
export async function commitWindowsUpdate(options: { installDir: string; root: string; roundId: string; allowLegacy?: boolean }, writeCommit?: typeof commitUpdateRound): Promise<void> {
  const { roundId } = options, installDir = resolve(options.installDir), root = resolve(options.root);
  if (!round(roundId)) throw new Error('Invalid Windows update round');
  for (const path of [installDir, root]) await plainAncestors(path);
  const release = JSON.parse(await readFile(resolve(installDir, 'resources/runtime/release.json'), 'utf8'));
  const deltaPath = resolve(installDir + '.worka-delta', roundId, 'state.json'), ownerPath = resolve(installDir + '.worka-setup', 'owner.ini');
  await plainAncestors(deltaPath); await plainAncestors(ownerPath);
  const delta = await readFile(deltaPath, 'utf8')
    .then(JSON.parse, error => { if (error.code !== 'ENOENT') throw error; });
  const fullOwner = await readFile(ownerPath).catch(error => { if (error.code !== 'ENOENT') throw error; });
  const text = !fullOwner ? '' : fullOwner[0] === 0xff && fullOwner[1] === 0xfe ? fullOwner.subarray(2).toString('utf16le') : fullOwner.toString('utf8');
  const section = /(?:^|\r?\n)\[Worka\]\r?\n([\s\S]*?)(?=\r?\n\[|$)/i.exec(text.replace(/^\ufeff/, ''))?.[1] ?? '';
  const get = (key: string) => new RegExp(`^${key}=(.*)$`, 'mi').exec(section)?.[1]?.trim();
  const fullRound = get('RoundId');
  if (fullRound && fullRound !== roundId) throw new Error('A different Windows full update is pending');
  if (delta && fullRound !== roundId) {
    if (delta.roundId !== roundId || resolve(delta.installDir) !== installDir || resolve(delta.root) !== root
      || delta.state !== 'started' || delta.version !== release.version || delta.edition !== release.edition)
      throw new Error('Windows candidate does not match its transaction');
  } else if (fullRound === roundId) {
    // Full NSIS owner.ini uses UTF-16LE when emitted by the Unicode installer.
    if (!fullOwner) throw new Error('Windows update transaction is missing');
    if (get('RoundId') !== roundId || resolve(get('Target') ?? '') !== installDir || resolve(get('DataRoot') ?? '') !== root
      || get('Version') !== release.version || get('Edition') !== release.edition)
      throw new Error('Windows full update does not match its transaction');
  } else {
    if (!options.allowLegacy) throw new Error('Windows update transaction is missing');
    const journal = JSON.parse(await readFile(resolve(root, 'worka-maintenance.json'), 'utf8'));
    if (journal.kind !== 'app' || journal.roundId !== roundId || !journal.started || journal.failed || journal.commitFormat === 1
      || journal.plan?.version !== release.version || journal.plan?.edition !== release.edition)
      throw new Error('Legacy Windows candidate does not match maintenance');
  }
  if (writeCommit) await writeCommit(root, roundId, { version: release.version, edition: release.edition });
  else if (process.platform === 'win32') {
    // Node cannot fsync a Windows directory entry. The independent helper uses
    // FlushFileBuffers + MoveFileEx(WRITE_THROUGH) for this same shared decision.
    await promisify(execFile)(resolve(installDir, 'Worka.exe'), ['--worka-commit', root, roundId], { windowsHide: true, timeout: 15_000 });
    const committed = await readUpdateCommit(root, roundId);
    if (committed?.version !== release.version || committed?.edition !== release.edition) throw new Error('Windows update commit did not persist');
  } else await commitUpdateRound(root, roundId, { version: release.version, edition: release.edition });
}
