import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { PUBLIC_APP_RELEASE_REPOSITORY } from '../../../scripts/release/app-repository.mjs';

const PKG_CLI_SOURCE = `import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [, , tool = 'npm', ...rawArgs] = process.argv;
const cwd = process.cwd();
const binDir = dirname(fileURLToPath(import.meta.url));
const bunBin = resolve(binDir, process.platform === 'win32' ? 'bun.exe' : 'bun');

function parseRegistry(args) {
  for (const arg of args) {
    if (arg.startsWith('--registry=')) return arg.slice('--registry='.length).replace(/\\/$/, '');
  }
  return (process.env.npm_config_registry || 'https://registry.npmjs.org').replace(/\\/$/, '');
}

async function readJson(path, fallback) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT' && fallback !== undefined) return fallback; throw error; }
}

async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = path + '.tmp-' + process.pid;
  await writeFile(tmp, JSON.stringify(value, null, 2) + '\\n');
  await rename(tmp, path);
}

function splitPackageSpec(spec) {
  const at = spec.startsWith('@') ? spec.indexOf('@', 1) : spec.indexOf('@');
  if (at < 0) return { name: spec, target: 'latest' };
  return { name: spec.slice(0, at), target: spec.slice(at + 1) || 'latest' };
}

async function installArchiveOrDir(spec) {
  let explicitName;
  let target = spec;
  const atFile = spec.startsWith('@') ? spec.indexOf('@', 1) : spec.indexOf('@');
  if (atFile > 0 && (spec.slice(atFile + 1).startsWith('file:') || spec.slice(atFile + 1).startsWith('link:'))) {
    explicitName = spec.slice(0, atFile);
    target = spec.slice(atFile + 1);
  }
  const isLink = target.startsWith('link:');
  const rawPath = target.replace(/^(?:file|link):/, '');
  const resolvedPath = resolve(cwd, rawPath);
  const info = await lstat(resolvedPath);
  const manifestPath = resolve(cwd, 'package.json');
  const manifest = await readJson(manifestPath, { name: 'profile', private: true, dependencies: {} });
  manifest.dependencies ??= {};

  if (info.isDirectory()) {
    const pkg = await readJson(resolve(resolvedPath, 'package.json'));
    const pkgName = explicitName || pkg.name;
    const dest = resolve(cwd, 'node_modules', pkgName);
    await mkdir(dirname(dest), { recursive: true });
    await rm(dest, { recursive: true, force: true });
    if (isLink) await symlink(resolvedPath, dest, process.platform === 'win32' ? 'junction' : 'dir');
    else await cp(resolvedPath, dest, { recursive: true });
    manifest.dependencies[pkgName] = (isLink ? 'link:' : 'file:') + resolvedPath;
    await writeJson(manifestPath, manifest);
    return;
  }

  const stage = await mkdtemp(resolve(tmpdir(), 'worka-pkg-install-'));
  try {
    execFileSync('tar', ['-xzf', resolvedPath, '-C', stage], { stdio: 'ignore' });
    const unpacked = resolve(stage, 'package');
    const pkg = await readJson(resolve(unpacked, 'package.json'));
    const pkgName = explicitName || pkg.name;
    const dest = resolve(cwd, 'node_modules', pkgName);
    await mkdir(dirname(dest), { recursive: true });
    await rm(dest, { recursive: true, force: true });
    await cp(unpacked, dest, { recursive: true });
    manifest.dependencies[pkgName] = 'file:' + resolvedPath;
    await writeJson(manifestPath, manifest);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function handleAdd(args) {
  const specs = args.filter(arg => !arg.startsWith('-'));
  if (!specs.length) {
    const res = spawnSync(bunBin, ['install', '--no-progress'], { cwd, stdio: 'inherit', env: process.env });
    process.exit(res.status ?? 1);
  }
  const registrySpecs = [];
  for (const spec of specs) {
    if (/(?:^|@)(?:file|link):/.test(spec) || spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('/')) {
      await installArchiveOrDir(spec);
    } else {
      registrySpecs.push(spec);
    }
  }
  if (registrySpecs.length) {
    const res = spawnSync(bunBin, ['add', '--no-progress', ...registrySpecs], { cwd, stdio: 'inherit', env: process.env });
    if (res.status !== 0) process.exit(res.status ?? 1);
  }
}

async function handleRemove(args) {
  const names = args.filter(arg => !arg.startsWith('-'));
  const manifestPath = resolve(cwd, 'package.json');
  const manifest = await readJson(manifestPath, {});
  for (const name of names) {
    await rm(resolve(cwd, 'node_modules', name), { recursive: true, force: true });
    if (manifest.dependencies) delete manifest.dependencies[name];
    if (manifest.devDependencies) delete manifest.devDependencies[name];
    if (manifest.optionalDependencies) delete manifest.optionalDependencies[name];
  }
  await writeJson(manifestPath, manifest);
}

async function handleView(args) {
  const positionals = args.filter(arg => !arg.startsWith('-'));
  const [spec, ...fields] = positionals;
  if (!spec) throw new Error('Package specifier required for view');
  const { name, target } = splitPackageSpec(spec);
  const registry = parseRegistry(args);
  const url = \`\${registry}/\${encodeURIComponent(name)}/\${encodeURIComponent(target)}\`;
  const response = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(\`E404 Not found: \${spec} (HTTP \${response.status})\`);
  const data = await response.json();
  if (!fields.length) {
    process.stdout.write(JSON.stringify(data, null, 2) + '\\n');
    return;
  }
  const out = {};
  for (const field of fields) if (data[field] !== undefined) out[field] = data[field];
  process.stdout.write(JSON.stringify(out, null, 2) + '\\n');
}

async function collectFiles(dir, base = dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.DS_Store') continue;
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) out.push(...await collectFiles(full, base));
    else if (entry.isFile()) out.push({ path: full.slice(base.length + 1).replaceAll('\\\\', '/') });
  }
  return out;
}

async function handlePack(args) {
  let dest = cwd;
  const positionals = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--pack-destination') dest = resolve(cwd, args[++i]);
    else if (arg.startsWith('--pack-destination=')) dest = resolve(cwd, arg.slice('--pack-destination='.length));
    else if (!arg.startsWith('-')) positionals.push(arg);
  }
  await mkdir(dest, { recursive: true });
  const target = positionals[0];
  if (target && /^https?:\\/\\//i.test(target)) {
    const response = await fetch(target, { signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(\`Pack download failed: HTTP \${response.status}\`);
    const bytes = Buffer.from(await response.arrayBuffer());
    const filename = basename(new URL(target).pathname) || 'package.tgz';
    await writeFile(resolve(dest, filename), bytes);
    const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
    process.stdout.write(JSON.stringify([{ filename, integrity }]) + '\\n');
    return;
  }
  const sourceDir = target ? resolve(cwd, target) : cwd;
  const manifest = await readJson(resolve(sourceDir, 'package.json'));
  const safeName = String(manifest.name || 'package').replace(/^@/, '').replace(/\\//g, '-');
  const filename = \`\${safeName}-\${manifest.version || '0.0.0'}.tgz\`;
  const stage = await mkdtemp(resolve(tmpdir(), 'worka-pack-'));
  try {
    const pkgStage = resolve(stage, 'package');
    await mkdir(pkgStage, { recursive: true });
    await cp(sourceDir, pkgStage, {
      recursive: true,
      filter: p => {
        const rel = p.slice(sourceDir.length).replaceAll('\\\\', '/');
        return !/(?:^|\\/)node_modules(?:\\/|$)|(?:^|\\/)\\.git(?:\\/|$)/.test(rel);
      },
    });
    const archivePath = resolve(dest, filename);
    execFileSync('tar', ['-czf', archivePath, '-C', stage, 'package'], { stdio: 'ignore' });
    const bytes = await readFile(archivePath);
    const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
    const files = await collectFiles(pkgStage);
    process.stdout.write(JSON.stringify([{ id: \`\${manifest.name}@\${manifest.version}\`, name: manifest.name, version: manifest.version, filename, integrity, files }]) + '\\n');
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

const [subcommand, ...rest] = rawArgs;
if (subcommand === '--version' || subcommand === '-v') {
  console.log('10.0.0');
} else if (subcommand === 'add' || subcommand === 'install' || subcommand === 'i' || subcommand === 'ci') {
  await handleAdd(rest);
} else if (subcommand === 'remove' || subcommand === 'rm' || subcommand === 'uninstall') {
  await handleRemove(rest);
} else if (subcommand === 'view' || subcommand === 'info') {
  await handleView(rest);
} else if (subcommand === 'pack') {
  await handlePack(rest);
} else {
  console.log(JSON.stringify({ tool, bun: process.versions.bun ?? null, args: rawArgs }));
}
`;

const NODE_PRELOAD_SOURCE = `const Module = require('node:module');
const { resolve } = require('node:path');

delete process.env.ELECTRON_RUN_AS_NODE;
delete process.env.NODE_PATH;
const desktopParentGuard = process.env.WORKA_DESKTOP_PARENT_GUARD === '1';
delete process.env.WORKA_DESKTOP_PARENT_GUARD;
if (desktopParentGuard && process.connected) process.once('disconnect', () => {
  // DSH handles SIGTERM by disposing its services and managed subprocesses.
  // Do not leave a detached host behind when the desktop process crashes.
  const deadline = setTimeout(() => process.exit(1), 10_000);
  deadline.unref();
  process.kill(process.pid, 'SIGTERM');
});

// The host is Electron in Node mode, but its normal children must not inherit
// that mode. Restore it only when a process API launches this same executable.
if (process.versions.electron) {
  const child = require('node:child_process');
  const { promisify } = require('node:util');
  const path = require('node:path');
  const canonical = value => {
    const result = path.resolve(value);
    return process.platform === 'win32' ? result.toLowerCase() : result;
  };
  const sameExecutable = value => typeof value === 'string' && canonical(value) === canonical(process.execPath);
  // The managed subprocess API can wrap the target in sandbox-exec or a native
  // runner before Node sees it. Apply the same decision before that wrapping.
  const selfSpawnEnvironment = (command, env) => sameExecutable(command)
    ? { ...(env ?? process.env), ELECTRON_RUN_AS_NODE: '1' } : env;
  globalThis[Symbol.for('worka.electronSelfSpawnEnvironment')] = selfSpawnEnvironment;
  function withNodeMode(args, index) {
    const current = args[index];
    const options = current && typeof current === 'object' ? current : {};
    const next = { ...options, env: selfSpawnEnvironment(process.execPath, options.env) };
    if (typeof current === 'function') args.splice(index, 0, next); else args[index] = next;
    return args;
  }
  for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'fork']) {
    const original = child[name];
    function prepare(values) {
      const args = [...values], optionsIndex = Array.isArray(args[1]) ? 2 : 1;
      const executable = name === 'fork' ? (args[optionsIndex]?.execPath ?? process.execPath) : args[0];
      return sameExecutable(executable) ? withNodeMode(args, optionsIndex) : args;
    }
    const wrapped = function (...args) { return original.apply(this, prepare(args)); };
    if (original[promisify.custom]) Object.defineProperty(wrapped, promisify.custom, {
      value: function (...args) { return original[promisify.custom].apply(this, prepare(args)); },
    });
    child[name] = wrapped;
  }
  Module.syncBuiltinESMExports();
}

const optionalRoot = process.env.WORKA_OPTIONAL_MODULES_DIR
  ? resolve(process.env.WORKA_OPTIONAL_MODULES_DIR)
  : process.env.WORKA_DESKTOP_DATA_DIR
  ? resolve(process.env.WORKA_DESKTOP_DATA_DIR, 'agents/optional-packages/node_modules')
  : process.env.DSH_HOME
  ? resolve(process.env.DSH_HOME, '../agents/optional-packages/node_modules')
  : undefined;

if (optionalRoot) {
  if (!Module.globalPaths.includes(optionalRoot)) {
    Module.globalPaths.unshift(optionalRoot);
  }
  const origNodeModulePaths = Module._nodeModulePaths;
  Module._nodeModulePaths = function (from) {
    const paths = origNodeModulePaths.call(this, from);
    return paths.includes(optionalRoot) ? paths : [...paths, optionalRoot];
  };
}
`;

const POSIX_ELECTRON_RESOLVE = `DIR="$(cd "$(dirname "$0")" && pwd)"
if [ -f "$DIR/.electron-path" ]; then
  ELECTRON_BIN="$(tr -d '\\r\\n' < "$DIR/.electron-path")"
elif [ -f "$DIR/../../.electron-path" ]; then
  ELECTRON_BIN="$(tr -d '\\r\\n' < "$DIR/../../.electron-path")"
elif [ -x "$DIR/../../../MacOS/Worka" ]; then
  ELECTRON_BIN="$DIR/../../../MacOS/Worka"
elif [ -x "$DIR/../../node_modules/electron/dist/Electron.app/Contents/MacOS/Electron" ]; then
  ELECTRON_BIN="$DIR/../../node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"
elif [ -x "/Applications/Worka.app/Contents/MacOS/Worka" ]; then
  ELECTRON_BIN="/Applications/Worka.app/Contents/MacOS/Worka"
else
  echo "Worka runtime error: Electron executable not found for $DIR" >&2
  exit 127
fi`;

const WINDOWS_ELECTRON_RESOLVE = `set "DIR=%~dp0"\r
if exist "%DIR%.electron-path" (\r
  set /p ELECTRON_BIN=<"%DIR%.electron-path"\r
) else if exist "%DIR%..\\..\\.electron-path" (\r
  set /p ELECTRON_BIN=<"%DIR%..\\..\\.electron-path"\r
) else if exist "%DIR%..\\..\\..\\Worka-runtime.exe" (\r
  set "ELECTRON_BIN=%DIR%..\\..\\..\\Worka-runtime.exe"\r
) else if exist "%DIR%..\\..\\..\\Worka.exe" (\r
  set "ELECTRON_BIN=%DIR%..\\..\\..\\Worka.exe"\r
) else if exist "%DIR%..\\..\\node_modules\\electron\\dist\\electron.exe" (\r
  set "ELECTRON_BIN=%DIR%..\\..\\node_modules\\electron\\dist\\electron.exe"\r
) else (\r
  echo Worka runtime error: Electron executable not found for %DIR% >&2\r
  exit /b 127\r
)`;

function posixNodeLauncher(): string {
  return `#!/bin/sh
${POSIX_ELECTRON_RESOLVE}
case "\${1:-}" in
  -v|--version)
    ELECTRON_RUN_AS_NODE=1 exec "$ELECTRON_BIN" "$@"
    ;;
  *)
    ELECTRON_RUN_AS_NODE=1 exec "$ELECTRON_BIN" --require "$DIR/node-preload.cjs" "$@"
    ;;
esac
`;
}

function windowsNodeLauncher(): string {
  return `@echo off\r
setlocal\r
${WINDOWS_ELECTRON_RESOLVE}\r
set "ELECTRON_RUN_AS_NODE=1"\r
if "%~1"=="-v" goto raw\r
if "%~1"=="--version" goto raw\r
"%ELECTRON_BIN%" --require "%DIR%node-preload.cjs" %*\r
exit /b %ERRORLEVEL%\r
:raw\r
"%ELECTRON_BIN%" %*\r
`;
}

function posixLauncher(targetScript: string, extraPrefix = ''): string {
  return `#!/bin/sh
${POSIX_ELECTRON_RESOLVE}
ELECTRON_RUN_AS_NODE=1 exec "$ELECTRON_BIN" --require "$DIR/node-preload.cjs" "$DIR/${targetScript}"${extraPrefix ? ` ${extraPrefix}` : ''} "$@"
`;
}

function windowsLauncher(targetScript: string, extraPrefix = ''): string {
  return `@echo off\r
setlocal\r
${WINDOWS_ELECTRON_RESOLVE}\r
set "ELECTRON_RUN_AS_NODE=1"\r
"%ELECTRON_BIN%" --require "%DIR%node-preload.cjs" "%DIR%${targetScript.replaceAll('/', '\\')}"${extraPrefix ? ` ${extraPrefix}` : ''} %*\r
`;
}

const [publicAppOwner, publicAppRepo] = PUBLIC_APP_RELEASE_REPOSITORY.split('/');
const OPTIONAL_PACKAGE_SOURCE = `import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createWriteStream, existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const runtimeRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const inFlight = new Map();

function verifyIntegrity(bytes, integrity) {
  const dash = integrity.indexOf('-');
  const algorithm = integrity.slice(0, dash), expected = integrity.slice(dash + 1);
  if (algorithm !== 'sha512' && algorithm !== 'sha256') throw new Error(\`不支持的完整性算法：\${algorithm}\`);
  if (createHash(algorithm).update(bytes).digest('base64') !== expected) {
    throw new Error('按需组件完整性校验失败，请重新下载');
  }
}

function tarballUrl(spec, registry) {
  const base = new URL(registry);
  if (base.protocol !== 'https:') throw new Error('按需组件下载源必须是 https');
  if (!spec.resolved) throw new Error(\`按需组件 \${spec.package} 缺少下载地址\`);
  return new URL(new URL(spec.resolved).pathname, base).href;
}

export function optionalModulesRoot() {
  if (process.env.WORKA_OPTIONAL_MODULES_DIR) return resolve(process.env.WORKA_OPTIONAL_MODULES_DIR);
  if (process.env.NODE_PATH) return resolve(process.env.NODE_PATH.split(process.platform === 'win32' ? ';' : ':')[0]);
  if (process.env.WORKA_DESKTOP_DATA_DIR) return resolve(process.env.WORKA_DESKTOP_DATA_DIR, 'agents/optional-packages/node_modules');
  if (process.env.DSH_HOME) return resolve(process.env.DSH_HOME, '../agents/optional-packages/node_modules');
  return resolve(runtimeRoot, 'node_modules');
}

export async function ensureOptionalRuntimePackage(id, options = {}) {
  const existing = inFlight.get(id);
  if (existing) return existing;
  const task = installOptionalPackage(id, options).finally(() => inFlight.delete(id));
  inFlight.set(id, task);
  return task;
}

async function installOptionalPackage(id, options = {}) {
  const manifestPath = resolve(options.runtime ?? runtimeRoot, 'agents.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const spec = (manifest.optionalPackages ?? []).find(item => item.id === id || item.package === id);
  if (!spec) throw Object.assign(new Error(\`未知的按需组件：\${id}\`), { code: 'unavailable' });

  const bundledDir = resolve(options.runtime ?? runtimeRoot, 'node_modules', spec.package);
  if (existsSync(resolve(bundledDir, spec.entry || 'package.json'))) return bundledDir;

  const modulesRoot = options.modulesRoot ? resolve(options.modulesRoot) : optionalModulesRoot();
  const stateRoot = resolve(modulesRoot, '..');
  const statePath = resolve(stateRoot, 'optional-state.json');
  const target = resolve(modulesRoot, spec.package);
  const entryPath = resolve(target, spec.entry || 'package.json');

  try {
    const state = existsSync(statePath) ? JSON.parse(await readFile(statePath, 'utf8')) : {};
    if (state[spec.id]?.version === spec.version && existsSync(entryPath)) return target;
  } catch {}

  const registry = options.registry ?? process.env.WORKA_AGENT_REGISTRY ?? 'https://registry.npmjs.org';
  const fetcher = options.fetch ?? globalThis.fetch;
  await mkdir(stateRoot, { recursive: true });
  const archive = resolve(stateRoot, \`.\${spec.id}-\${spec.version}-\${randomUUID()}.tgz\`);
  const staging = resolve(stateRoot, \`.stage-\${spec.id}-\${randomUUID()}\`);
  try {
    const url = tarballUrl(spec, registry);
    const response = await fetcher(url, { signal: AbortSignal.timeout(15 * 60_000), redirect: 'follow' });
    if (!response.ok || !response.body) throw new Error(\`HTTP \${response.status}\`);
    const dash = spec.integrity.indexOf('-');
    const hash = createHash(spec.integrity.slice(0, dash));
    await pipeline(Readable.fromWeb(response.body), async function* (source) {
      for await (const chunk of source) {
        hash.update(chunk);
        yield chunk;
      }
    }, createWriteStream(archive));
    if (hash.digest('base64') !== spec.integrity.slice(dash + 1)) {
      throw new Error('按需组件完整性校验失败，请重新下载');
    }
    await mkdir(staging, { recursive: true });
    execFileSync('tar', ['-xzf', archive, '-C', staging, '--strip-components=1'], { stdio: 'ignore' });
    if (spec.executable) await chmod(resolve(staging, spec.executable), 0o755);
    if (!existsSync(resolve(staging, spec.entry || 'package.json'))) {
      throw new Error('按需组件解压后内容不完整');
    }
    await mkdir(dirname(target), { recursive: true });
    await rm(target, { recursive: true, force: true });
    await rename(staging, target);
    const state = existsSync(statePath) ? JSON.parse(await readFile(statePath, 'utf8').catch(() => '{}')) : {};
    state[spec.id] = { version: spec.version, package: spec.package };
    await writeFile(statePath + '.tmp', JSON.stringify(state, null, 2) + '\\n', { mode: 0o600 });
    await rename(statePath + '.tmp', statePath);
    return target;
  } catch (error) {
    const message = error instanceof Error && error.message.includes('完整性校验失败')
      ? error.message
      : \`离线或网络不可用，无法下载按需组件 \${spec.name}（\${spec.package}），请连接网络后重试。\`;
    throw Object.assign(new Error(message, { cause: error }), { code: 'unavailable', reason: 'network' });
  } finally {
    await rm(archive, { force: true });
    await rm(staging, { recursive: true, force: true });
  }
}
function optionalBinarySpec(runtime, id) {
  const manifest = JSON.parse(readFileSync(resolve(runtime, 'agents.json'), 'utf8'));
  const matches = (manifest.optionalBinaries ?? []).filter(item => item.id === id);
  if (matches.length !== 1) throw new Error('未知的按需组件：' + id);
  const spec = matches[0];
  if (id !== 'worka-tunnel' || !/^\\d+\\.\\d+\\.\\d+$/.test(spec.version) || !/^Worka-Tunnel-[\\w.-]+$/.test(spec.asset)
    || !/^(?:worka-tunnel|worka-tunnel\\.exe)$/.test(spec.executable) || !/^[a-f0-9]{64}$/.test(spec.sha256)
    || !Number.isSafeInteger(spec.bytes) || spec.bytes < 1 || spec.bytes > 100_000_000) throw new Error('连接客户端清单无效');
  return spec;
}

export function hasOptionalRuntimeBinary(id, options = {}) {
  const manifest = JSON.parse(readFileSync(resolve(options.runtime ?? runtimeRoot, 'agents.json'), 'utf8'));
  return (manifest.optionalBinaries ?? []).some(item => item.id === id);
}

export function optionalRuntimeBinaryPath(id, options = {}) {
  const spec = optionalBinarySpec(resolve(options.runtime ?? runtimeRoot), id);
  const modules = resolve(options.modulesRoot ?? optionalModulesRoot());
  return resolve(modules, '..', 'bin', spec.sha256, spec.executable);
}

async function binaryHash(path, expectedBytes) {
  try { if ((await stat(path)).size !== expectedBytes) return undefined; const data = await readFile(path); return createHash('sha256').update(data).digest('hex'); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
}

async function githubAssetFetch(url, origin, token, accept, fetcher) {
  for (let count = 0; count < 6; count++) {
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error('下载地址无效');
    const headers = { accept, 'user-agent': 'Worka-Optional' };
    if (token && url.origin === origin) headers.authorization = 'Bearer ' + token;
    const response = await fetcher(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(15 * 60_000) });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location'); if (!location) throw new Error('下载重定向无效');
      await response.body?.cancel(); url = new URL(location, url); continue;
    }
    if (!response.ok || !response.body) throw new Error('下载失败');
    return response;
  }
  throw new Error('下载重定向过多');
}

function waitForBinary(task, signal) {
  if (!signal) return task;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => { signal.removeEventListener('abort', onAbort); reject(signal.reason); };
    signal.addEventListener('abort', onAbort, { once: true });
    task.then(value => { signal.removeEventListener('abort', onAbort); resolve(value); }, error => { signal.removeEventListener('abort', onAbort); reject(error); });
    if (signal.aborted) onAbort();
  });
}
export function ensureOptionalRuntimeBinary(id, options = {}) {
  const key = 'binary:' + optionalRuntimeBinaryPath(id, options), existing = inFlight.get(key);
  if (existing) return waitForBinary(existing, options.signal);
  const task = installOptionalBinary(id, options).finally(() => inFlight.delete(key));
  inFlight.set(key, task); return waitForBinary(task, options.signal);
}

async function installOptionalBinary(id, options) {
  const runtime = resolve(options.runtime ?? runtimeRoot), spec = optionalBinarySpec(runtime, id);
  const target = optionalRuntimeBinaryPath(id, options);
  if (await binaryHash(target, spec.bytes) === spec.sha256) return target;
  const stateRoot = dirname(target), temporary = resolve(stateRoot, '.download-' + randomUUID());
  try {
    let source = options.source;
    if (!source) {
      try { source = JSON.parse(await readFile(resolve(runtime, 'app-updates.json'), 'utf8')); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        const release = JSON.parse(await readFile(resolve(runtime, 'release.json'), 'utf8'));
        if (release.edition !== 'external') throw new Error('连接客户端下载源未配置');
        source = ${JSON.stringify({ provider: 'github', host: 'github.com', owner: publicAppOwner, repo: publicAppRepo })};
      }
    }
    if (source.provider !== 'github' || !/^[a-z\\d.-]+(?::\\d+)?$/i.test(source.host ?? '')
      || !/^[\\w.-]+$/.test(source.owner ?? '') || !/^[\\w.-]+$/.test(source.repo ?? '')) throw new Error('连接客户端下载源无效');
    const apiOrigin = source.host === 'github.com' ? 'https://api.github.com' : 'https://' + source.host;
    const apiPrefix = source.host === 'github.com' ? '' : '/api/v3';
    const repo = apiPrefix + '/repos/' + source.owner + '/' + source.repo;
    const authorization = source.requiresAuth ? await options.authorize?.(source) : undefined;
    const token = authorization?.token;
    if (source.requiresAuth && !token) throw new Error('请先设置 GitHub 私有更新源的读取授权，再下载连接客户端');
    const fetcher = options.fetch ?? globalThis.fetch;
    const metadata = await githubAssetFetch(new URL(apiOrigin + repo + '/releases/tags/v' + spec.version), apiOrigin, token, 'application/vnd.github+json', fetcher);
    const chunks = []; let metadataBytes = 0;
    for await (const chunk of Readable.fromWeb(metadata.body)) { metadataBytes += chunk.length; if (metadataBytes > 2_000_000) throw new Error('发行清单过大'); chunks.push(chunk); }
    const info = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const assets = Array.isArray(info.assets) ? info.assets.filter(asset => asset.name === spec.asset) : [];
    if (info.tag_name !== 'v' + spec.version || assets.length !== 1 || !Number.isSafeInteger(assets[0].id) || assets[0].id < 1 || assets[0].size !== spec.bytes) throw new Error('连接客户端发行制品无效');
    const assetUrl = new URL(apiOrigin + repo + '/releases/assets/' + assets[0].id);
    const response = await githubAssetFetch(assetUrl, apiOrigin, token, 'application/octet-stream', fetcher);
    await mkdir(stateRoot, { recursive: true, mode: 0o700 });
    const hash = createHash('sha256'); let length = 0;
    await pipeline(Readable.fromWeb(response.body), async function* (source) {
      for await (const chunk of source) { length += chunk.length; if (length > spec.bytes) throw new Error('连接客户端完整性校验失败'); hash.update(chunk); yield chunk; }
    }, createWriteStream(temporary, { flags: 'wx', mode: 0o700 }));
    if (length !== spec.bytes || hash.digest('hex') !== spec.sha256) throw new Error('连接客户端完整性校验失败');
    await chmod(temporary, 0o755);
    // A competing process may have installed the same hash while we downloaded.
    if (await binaryHash(target, spec.bytes) !== spec.sha256) {
      await rm(target, { force: true });
      try { await rename(temporary, target); }
      catch (error) { if (await binaryHash(target, spec.bytes) !== spec.sha256) throw error; }
    }
    return target;
  } catch (error) {
    const message = error instanceof Error && (/完整性|授权|下载源/.test(error.message))
      ? error.message : '离线或网络不可用，无法下载连接客户端，请连接网络后重试。';
    throw Object.assign(new Error(message, { cause: error }), { code: 'unavailable' });
  } finally { await rm(temporary, { force: true }); }
}

`;

export interface RuntimePackageLockEntry {
  version?: string;
  os?: string[];
  cpu?: string[];
  resolved?: string;
  integrity?: string;
  bin?: Record<string, string>;
}

export interface RuntimePackageLock {
  packages?: Record<string, RuntimePackageLockEntry>;
}

export function resolveOptionalRuntimePackages<T extends { package: string; version: string; resolved?: string; integrity?: string }>(
  items: readonly T[],
  installedLock: RuntimePackageLock,
  target?: { platform: string; arch: string },
): T[] {
  return items.map(item => {
    const locked = installedLock.packages?.[`node_modules/${item.package}`];
    if (!locked) throw new Error(`Optional runtime package ${item.package} is missing from the runtime lock`);
    if (locked.version !== item.version) throw new Error(`Optional runtime package ${item.package} version drift: agents.json=${item.version} lock=${locked.version}`);
    if (target && (locked.os && !locked.os.includes(target.platform) || locked.cpu && !locked.cpu.includes(target.arch)))
      throw new Error(`Optional runtime package ${item.package} does not support ${target.platform}/${target.arch}`);
    return { ...structuredClone(item), resolved: locked.resolved, integrity: locked.integrity };
  });
}

export async function writeAgentRuntimeManifest(
  runtime: string,
  manifest: { agents: unknown[]; optionalPackages?: unknown[]; optionalBinaries?: unknown[] },
) {
  const { agents, optionalPackages, optionalBinaries } = manifest;
  await writeFile(
    resolve(runtime, 'agents.json'),
    JSON.stringify({ agents, ...(optionalPackages ? { optionalPackages } : {}), ...(optionalBinaries ? { optionalBinaries } : {}) }, null, 2) + '\n',
  );
}

export async function writeOptionalPackageHelper(runtime: string) {
  const bin = resolve(runtime, 'bin');
  await mkdir(bin, { recursive: true });
  await writeFile(resolve(bin, 'optional-package.mjs'), OPTIONAL_PACKAGE_SOURCE, { mode: 0o755 });
}

export async function writeRuntimeLaunchers(runtime: string, windows = process.platform === 'win32') {
  const bin = resolve(runtime, 'bin');
  await mkdir(bin, { recursive: true });
  await writeFile(resolve(bin, 'node-preload.cjs'), NODE_PRELOAD_SOURCE, { mode: 0o644 });
  await writeFile(resolve(bin, 'pkg-cli.mjs'), PKG_CLI_SOURCE, { mode: 0o755 });
  await writeOptionalPackageHelper(runtime);
  if (windows) {
    await writeFile(resolve(bin, 'node.cmd'), windowsNodeLauncher());
  } else {
    const nodeLauncher = resolve(bin, 'node');
    await writeFile(nodeLauncher, posixNodeLauncher(), { mode: 0o755 });
    await chmod(nodeLauncher, 0o755);
  }
  const specs: Record<string, { script: string; prefix?: string }> = {
    dsh: { script: '../node_modules/@deepseek-ai/dsh/lib/bin.js' },
    pnpm: { script: 'pkg-cli.mjs', prefix: 'pnpm' },
    npm: { script: 'pkg-cli.mjs', prefix: 'npm' },
    npx: { script: 'pkg-cli.mjs', prefix: 'npx' },
  };
  for (const [name, { script, prefix }] of Object.entries(specs)) {
    if (windows) {
      await writeFile(resolve(bin, name + '.cmd'), windowsLauncher(script, prefix));
    } else {
      const target = resolve(bin, name);
      await writeFile(target, posixLauncher(script, prefix), { mode: 0o755 });
      await chmod(target, 0o755);
    }
  }
}
