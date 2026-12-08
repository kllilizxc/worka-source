import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { cp, glob, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { delimiter, dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertNativeBuild, desktopTarget } from '../apps/desktop/scripts/desktop-target.ts';
import { options } from './release/options.ts';
import { prepareBuildBun, usableBun } from '../apps/desktop/scripts/build-bun.mjs';

function execute(command, args, { cwd, capture = false, env, allowFailure = false }) {
  try {
    return execFileSync(command, args, { cwd, env, encoding: 'utf8', stdio: capture || allowFailure ? ['ignore', 'pipe', allowFailure ? 'pipe' : 'inherit'] : 'inherit' });
  } catch (error) {
    if (!allowFailure) throw error;
    return { error, output: [error.stdout, error.stderr].filter(Boolean).join('\n') };
  }
}

async function readOptional(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function hasFiles(directory, files) {
  return files.every(path => statSync(resolve(directory, path), { throwIfNoEntry: false })?.isFile());
}

// Keep the receipt inside the installed tree: removing node_modules invalidates it.
async function ensureDependencies(directory, files, identity, sentinels, install) {
  const hash = createHash('sha256').update(identity);
  for (const path of files) hash.update('\0' + path + '\0').update(await readFile(resolve(directory, path)));
  const fingerprint = hash.digest('hex');
  const receipt = resolve(directory, 'node_modules/.worka-desktop-build');
  if (await readOptional(receipt) === fingerprint && hasFiles(directory, sentinels)) return;
  await rm(receipt, { force: true });
  await install();
  if (!hasFiles(directory, sentinels)) throw new Error('Build dependencies are incomplete after installation in ' + directory);
  await writeFile(receipt, fingerprint);
}

async function electronReady(desktop, platform, version) {
  const electron = resolve(desktop, 'node_modules/electron');
  const binary = platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron.exe';
  const [pointer, installedVersion] = await Promise.all(['path.txt', 'dist/version'].map(file => readOptional(resolve(electron, file))));
  return pointer?.trim() === binary && installedVersion?.trim().replace(/^v/, '') === version && hasFiles(electron, ['dist/' + binary]);
}

async function cleanWindowsNodeModules(directory, platform) {
  if (platform === 'win32') await rm(resolve(directory, 'node_modules'), { recursive: true, force: true });
}

async function installRootDependencies(root, platform, run, bun, env, workspaces) {
  if (platform !== 'win32') return run(bun, ['install', '--frozen-lockfile'], { cwd: root, env });
  await cleanWindowsNodeModules(root, platform);
  const result = await run(bun, ['install', '--frozen-lockfile', '--linker', 'hoisted', '--backend', 'copyfile'], {
    cwd: root, env, capture: true, allowFailure: true,
  });
  if (!result?.error) {
    if (result) process.stdout.write(result);
    return;
  }
  const lines = result.output.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const linkError = /^(?:EINVAL|EPERM): failed linking dependency\/workspace to node_modules for package (.+)$/;
  const failures = lines.map(line => linkError.exec(line)?.[1]).filter(Boolean);
  const names = new Set(workspaces.map(workspace => workspace.name));
  const otherErrors = lines.filter(line => /^(?:[A-Z]+|error):/.test(line) && !linkError.test(line));
  if (!failures.length || otherErrors.length || failures.some(name => !names.has(name)) ||
      !lines.includes(`Failed to install ${failures.length} packages`)) {
    console.error(result.output);
    throw result.error;
  }
  for (const workspace of workspaces) {
    if (!/^(@[^/]+\/)?[^/]+$/.test(workspace.name)) throw new Error('Invalid workspace package name: ' + workspace.name);
    const source = resolve(root, workspace.directory);
    const destination = resolve(root, 'node_modules', ...workspace.name.split('/'));
    await rm(destination, { recursive: true, force: true });
    await cp(source, destination, { recursive: true, filter: path => {
      const suffix = path.slice(source.length);
      return !/(^|[\\/])(?:node_modules|\.git)(?:[\\/]|$)/.test(suffix);
    } });
  }
  console.log(`Bun could not symlink ${failures.length} workspace package(s); using copied workspace directories for this Windows build.`);
}

function liveLockOwner(owner) {
  if (!owner || typeof owner.hostname !== 'string' || !Number.isInteger(owner.pid) || owner.pid <= 0) return true;
  if (owner.hostname !== hostname()) return true;
  try { process.kill(owner.pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

async function acquireBuildLock(cache) {
  const directory = resolve(cache, 'app-build.lock');
  for (;;) {
    const staging = `${directory}.${randomUUID()}`;
    await mkdir(staging);
    await writeFile(resolve(staging, 'owner.json'), JSON.stringify({ pid: process.pid, hostname: hostname() }));
    try {
      await rename(staging, directory);
    } catch (error) {
      await rm(staging, { recursive: true, force: true });
      const collision = error.code === 'EEXIST' || error.code === 'ENOTEMPTY' ||
        (error.code === 'EPERM' && statSync(directory, { throwIfNoEntry: false })?.isDirectory());
      if (!collision) throw error;
      let owner;
      try { owner = JSON.parse(await readFile(resolve(directory, 'owner.json'), 'utf8')); }
      catch (readError) {
        if (readError.code === 'ENOENT') continue;
        throw readError;
      }
      if (liveLockOwner(owner)) throw new Error('Another Desktop build is running in this checkout. Wait for it to finish or use a separate checkout.');
      try { await rename(directory, staging); }
      catch (renameError) {
        if (renameError.code === 'ENOENT') continue;
        throw renameError;
      }
      await rm(staging, { recursive: true, force: true });
      continue;
    }
    return async () => {
      try { await rename(directory, staging); }
      catch (error) {
        if (error.code === 'ENOENT') return;
        throw error;
      }
      await rm(staging, { recursive: true, force: true });
    };
  }
}

async function removeUncDirectory(path, run) {
  const wsl = /^\\\\wsl(?:\.localhost|\$)\\([^\\]+)(\\.*)$/i.exec(path);
  if (wsl) await run('wsl.exe', ['-d', wsl[1], '--exec', 'rm', '-rf', '--', wsl[2].replaceAll('\\', '/')], { capture: false });
  else await rm(path, { recursive: true, force: true });
}

async function buildWindowsLocalCheckout(args, { root, platform, arch, run, prepareBun, npmCli }) {
  const identity = createHash('sha256').update(root).digest('hex').slice(0, 16);
  const stage = resolve(tmpdir(), `worka-desktop-build-${identity}`);
  await mkdir(stage, { recursive: true });
  console.log('Windows UNC checkout detected; using a local build directory: ' + stage);
  const safeDirectory = '%(prefix)/' + root.replaceAll('\\', '/');
  const listed = await run('git', ['-c', `safe.directory=${safeDirectory}`, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd: root, capture: true });
  const files = listed.split('\0').filter(Boolean);
  const receipt = resolve(stage, '.worka-mirrored-files');
  const previous = (await readOptional(receipt))?.split('\n').filter(Boolean) ?? [];
  const current = new Set(files);
  await Promise.all(previous.filter(path => !current.has(path)).map(path => rm(resolve(stage, path), { force: true })));
  for (let index = 0; index < files.length; index += 32) {
    await Promise.all(files.slice(index, index + 32).map(async path => {
      const destination = resolve(stage, path);
      await mkdir(dirname(destination), { recursive: true });
      await cp(resolve(root, path), destination);
    }));
  }
  await writeFile(receipt, files.join('\n'));
  await cp(resolve(root, '.git'), resolve(stage, '.git'), { recursive: true });
  const cache = resolve(root, 'apps/desktop/.cache');
  await cp(cache, resolve(stage, 'apps/desktop/.cache'), { recursive: true, filter: source => {
    const name = source.split(/[\\/]/).at(-1);
    return name !== 'app-build.sqlite' && !name.startsWith('app-build.lock') &&
      !name.startsWith('.toolchain-') && !name.startsWith('.tool-download-');
  } });
  const wechatArchive = resolve(root, '.tmp/wechat-runtime-cache/wechat-runtime-darwin-arm64.tar.gz');
  if (statSync(wechatArchive, { throwIfNoEntry: false })?.isFile()) {
    const stagedArchive = resolve(stage, '.tmp/wechat-runtime-cache/wechat-runtime-darwin-arm64.tar.gz');
    await mkdir(dirname(stagedArchive), { recursive: true });
    await cp(wechatArchive, stagedArchive);
  }
  await rm(resolve(stage, 'artifacts'), { recursive: true, force: true });
  const result = await buildDesktopApp(args, { root: stage, platform, arch, run, prepareBun, npmCli });
  const artifacts = resolve(stage, 'artifacts/desktop');
  const inventory = JSON.parse(await readFile(resolve(artifacts, 'windows-artifacts.json'), 'utf8'));
  const temporary = resolve(root, 'artifacts', `.desktop-${randomUUID()}`);
  await mkdir(dirname(temporary), { recursive: true });
  await cp(artifacts, temporary, { recursive: true });
  const destination = resolve(root, 'artifacts/desktop');
  try {
    await removeUncDirectory(destination, run);
    await rename(temporary, destination);
  } catch (error) {
    await removeUncDirectory(temporary, run);
    throw error;
  }
  const installer = inventory.files.find(entry => entry.file.endsWith('.exe'));
  if (installer) console.log(`APP_READY ${resolve(destination, inventory.edition, 'win-x64', installer.file)}`);
  return result;
}

export async function buildDesktopApp(args, {
  root = resolve(import.meta.dirname, '..'), platform = process.platform, arch = process.arch, run = execute, prepareBun = prepareBuildBun,
  npmCli = resolve(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
} = {}) {
  const opts = options(['app', ...args]);
  const target = desktopTarget(opts.platform ?? (platform === 'win32' ? 'win32' : 'darwin'));
  const build = (bun = 'bun', env = process.env) => run(bun, ['--no-install', 'scripts/release.ts', 'app', ...args], {
    cwd: root, env: { ...env, WORKA_DESKTOP_PLATFORM: target.platform },
  });
  const rootSentinels = ['node_modules/typescript/package.json', 'node_modules/semver/package.json'];
  if (opts.dryRun) {
    if (hasFiles(root, rootSentinels)) return build();
    console.log(`PLAN ${target.platform}/${target.arch} ${opts.edition ?? 'external'}: install locked dependencies, prepare runtime, package, audit and checksum. Clean checkout: release inputs have not been validated.`);
    return;
  }
  assertNativeBuild(target, platform, arch);
  if (opts.edition === 'internal' && !hasFiles(root, [opts.config])) throw new Error('Internal build profile not found: ' + opts.config);

  const desktop = resolve(root, 'apps/desktop');
  // Both editions replace the same runtime and unpacked App. Atomic directory
  // renames also exclude builders on network filesystems, unlike SQLite locks.
  const cache = resolve(desktop, '.cache');
  await mkdir(cache, { recursive: true });
  const releaseLock = await acquireBuildLock(cache);
  let managedBun;
  try {
    if (platform === 'win32' && root.startsWith('\\\\')) {
      return await buildWindowsLocalCheckout(args, { root, platform, arch, run, prepareBun, npmCli });
    }
    let bunVersion;
    try { bunVersion = (await run('bun', ['--version'], { cwd: root, capture: true })).trim(); } catch { bunVersion = ''; }
    if (!usableBun(bunVersion)) managedBun = await prepareBun({ cache, platform, arch });
    const bun = managedBun?.binary ?? 'bun';
    const env = managedBun ? { ...process.env, PATH: `${dirname(bun)}${delimiter}${process.env.PATH ?? ''}` } : process.env;
    bunVersion = (await run(bun, ['--version'], { cwd: root, capture: true, env })).trim();
    if (!usableBun(bunVersion)) throw new Error(`Building Desktop requires Bun 1.4.4 or newer; ${bun} reports ${bunVersion}`);
    await prepareBuildTools(root, desktop, platform, arch, rootSentinels, run, bun, bunVersion, env, npmCli);
    await build(bun, env);
  } finally { try { await managedBun?.cleanup(); } finally { await releaseLock(); } }
}

async function prepareBuildTools(root, desktop, platform, arch, rootSentinels, run, bun, bunVersion, env, npmCli) {
  const npm = (args, capture = false) => platform === 'win32'
    ? run(process.execPath, [npmCli, ...args], { cwd: desktop, capture, env })
    : run('npm', args, { cwd: desktop, capture, env });
  const npmVersion = (await npm(['--version'], true)).trim();
  const host = [platform, arch, process.version].join('/');
  const manifest = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
  const workspacePaths = await Array.fromAsync(glob((manifest.workspaces ?? []).map(pattern => pattern + '/package.json'), { cwd: root }));
  const workspaces = await Promise.all(workspacePaths.map(async path => ({
    directory: dirname(path),
    name: JSON.parse(await readFile(resolve(root, path), 'utf8')).name,
  })));
  const dependencies = { ...manifest.dependencies, ...manifest.devDependencies, ...manifest.optionalDependencies };
  const workspaceCopies = workspaces.flatMap(workspace => [workspace, ...Object.entries(dependencies)
    .filter(([, specifier]) => typeof specifier === 'string' && specifier.startsWith('file:') &&
      resolve(root, specifier.slice(5)) === resolve(root, workspace.directory))
    .map(([name]) => ({ name, directory: workspace.directory }))]);
  await ensureDependencies(root, ['package.json', 'bun.lock', ...workspacePaths.sort()], host + '/bun/' + bunVersion, rootSentinels,
    () => installRootDependencies(root, platform, run, bun, env, workspaceCopies));
  await ensureDependencies(desktop, ['package.json', 'package-lock.json'], host + '/npm/' + npmVersion,
    ['node_modules/electron/package.json', 'node_modules/electron-builder/package.json'],
    async () => {
      await cleanWindowsNodeModules(desktop, platform);
      return npm(['ci', '--include=dev', '--no-audit', '--no-fund']);
    });

  const version = JSON.parse(await readFile(resolve(desktop, 'package.json'), 'utf8')).devDependencies.electron;
  if (!await electronReady(desktop, platform, version)) {
    await run(process.execPath, ['node_modules/electron/install.js'], { cwd: desktop, env });
    if (!await electronReady(desktop, platform, version)) throw new Error('Electron ' + version + ' was not installed for this host. Check Electron download settings.');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await buildDesktopApp(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = error.status || 1;
  }
}
