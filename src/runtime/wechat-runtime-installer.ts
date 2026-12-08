import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess';

export type WeChatRuntimeInstallInput = {
  runtimeDirectory: string;
  keyConfig: string;
  archive?: string;
  url?: string;
  signal: AbortSignal;
};

export type WeChatRuntimeInstall = (input: WeChatRuntimeInstallInput) => Promise<void>;
type Spawn = (spec: SubprocessSpawnSpec, workspaceRoot: string) => Promise<SubprocessHandle>;

const PACKAGE_NAME = '@realiz3r/worka-provider-wechat';
const ARCHIVE_NAME = 'wechat-runtime-darwin-arm64.tar.gz';
const MAX_STDOUT = 128 * 1024;

/**
 * A backend-only capability for the fixed WeChat runtime installer. Its write
 * roots come from the Worka data root; callers can select neither the root nor
 * the configuration destination. The child still uses the normal sandbox.
 */
export function createWeChatRuntimeInstaller(dataRoot: string, spawn?: Spawn): WeChatRuntimeInstall {
  return async input => {
    if (!spawn) throw new Error('宿主没有可用的受限 runtime 安装执行器');
    if (!input || typeof input.runtimeDirectory !== 'string' || !isAbsolute(input.runtimeDirectory)
      || typeof input.keyConfig !== 'string' || !isAbsolute(input.keyConfig)) throw new TypeError('微信 runtime 安装参数无效');
    if (input.archive !== undefined && (typeof input.archive !== 'string' || !isAbsolute(input.archive))) throw new TypeError('runtime archive 必须是绝对路径');
    if (input.url !== undefined && typeof input.url !== 'string') throw new TypeError('runtime URL 无效');
    input.signal.throwIfAborted();

    const runtimeDirectory = await realpath(input.runtimeDirectory);
    if (basename(runtimeDirectory) !== 'runtime') throw new Error('微信 runtime 安装器目录无效');
    const packageRoot = dirname(runtimeDirectory);
    let manifestPath = join(packageRoot, 'package.json');
    try { await readRegularFile(manifestPath); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      manifestPath = join(packageRoot, 'provider-package.json');
    }
    const manifest = JSON.parse(await readRegularFile(manifestPath));
    if (manifest?.name !== PACKAGE_NAME) throw new Error('拒绝运行非 Worka 微信 provider 自带的安装器');
    const release = JSON.parse(await readRegularFile(join(runtimeDirectory, 'release.json')));
    if (release?.platform !== 'darwin' || release?.arch !== 'arm64'
      || !/^\d+\.\d+\.\d+$/.test(release?.version ?? '')
      || release?.archive !== ARCHIVE_NAME || !/^[a-f0-9]{64}$/.test(release?.sha256 ?? '')
      || !Number.isSafeInteger(release?.size) || release.size < 1) throw new Error('微信 runtime 固定发行信息无效');
    const installerPath = await realpath(join(runtimeDirectory, 'install.mjs'));
    if (dirname(installerPath) !== runtimeDirectory) throw new Error('拒绝运行目录外的微信安装器');
    await readRegularFile(installerPath);

    const root = await ensurePrivateDirectory(resolve(dataRoot));
    const components = await ensurePrivateDirectory(join(root, 'components'));
    const componentRoot = await ensurePrivateDirectory(join(components, 'worka-wechat'));
    const versionRoot = resolve(componentRoot, release.version);
    if (dirname(versionRoot) !== componentRoot) throw new Error('微信 runtime 目标路径无效');
    const providers = await ensurePrivateDirectory(join(root, 'providers'));
    const providerDirectory = await ensurePrivateDirectory(join(providers, 'worka-wechat'));
    const configFile = join(providerDirectory, 'runtime.json');

    const args = [installerPath, '--root', versionRoot, '--config', configFile, '--key-config', input.keyConfig];
    if (input.archive) args.push('--archive', input.archive);
    else if (input.url) args.push('--url', input.url);
    const spec: SubprocessSpawnSpec = {
      argv: [process.execPath, ...args],
      cwd: componentRoot,
      env: { TMPDIR: '/tmp', PYTHONDONTWRITEBYTECODE: '1' },
      signal: input.signal,
      graceMs: 3_000,
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
    };
    const result = await runInstaller(spawn, spec, componentRoot, input.signal);
    const config = parseInstallerResult(result, { version: release.version, versionRoot, configFile, keyConfig: input.keyConfig });

    // The installer child can write only under components/worka-wechat.
    // The host itself writes this one fixed profile file, as it does for other
    // provider-owned state, and rejects symlinks before replacing it.
    await ensurePrivateDirectory(providerDirectory);
    await writePrivateConfig(configFile, JSON.stringify(config, null, 2) + '\n');
  };
}

async function readRegularFile(path: string): Promise<string> {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('微信 runtime 安装器输入必须是普通文件');
  return readFile(path, 'utf8');
}

async function ensurePrivateDirectory(path: string): Promise<string> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('微信 runtime 目标目录必须是普通目录');
  return realpath(path);
}

async function runInstaller(spawn: Spawn, spec: SubprocessSpawnSpec, root: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const child = await spawn(spec, root);
  let output = '', overflow = false;
  child.stdout?.on('data', (chunk: Buffer | string) => {
    const text = chunk.toString();
    if (Buffer.byteLength(output) + Buffer.byteLength(text) > MAX_STDOUT) {
      overflow = true;
      child.terminate();
      return;
    }
    output += text;
  });
  // Drain diagnostics without retaining installer output in Worka logs.
  child.stderr?.on('data', () => {});
  try {
    const exit = await child.done;
    await child.waitForExit();
    signal.throwIfAborted();
    if (overflow) throw new Error('微信 runtime 安装器输出超过限制');
    if (exit.exitCode !== 0) throw new Error(`微信 runtime 安装失败（退出码 ${exit.exitCode ?? exit.signal ?? 'unknown'}）`);
    return output;
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    try { child.terminate(); } catch { /* The handle remains the sole process we may retire. */ }
    try { await child.waitForExit(); } catch { /* Preserve the original failure. */ }
    throw error;
  }
}

function parseInstallerResult(text: string, expected: { version: string; versionRoot: string; configFile: string; keyConfig: string }) {
  let result: any;
  try { result = JSON.parse(text); } catch { throw new Error('微信 runtime 安装器没有返回有效结果'); }
  const config = result?.config;
  const paths = {
    python: join(expected.versionRoot, 'python/bin/python3'),
    project: join(expected.versionRoot, 'mcp'),
    cli: join(expected.versionRoot, 'bin/wechat-cli'),
    wcdb: join(expected.versionRoot, 'lib/libWCDB.dylib'),
    metadata_state: join(dirname(expected.configFile), 'metadata'),
    key_config: expected.keyConfig,
  };
  if (result?.installed !== true || result?.version !== expected.version || result?.configFile !== expected.configFile
    || result?.keyConfig !== expected.keyConfig || !config || Object.keys(paths).some(key => config[key] !== paths[key as keyof typeof paths])) {
    throw new Error('微信 runtime 安装结果与宿主固定目标不一致');
  }
  return paths;
}

async function writePrivateConfig(path: string, contents: string): Promise<void> {
  const directory = dirname(path);
  await ensurePrivateDirectory(directory);
  let previous: string | undefined;
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('微信 runtime 配置必须是普通文件');
    previous = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (previous === contents) return;
  if (previous) {
    const backup = `${path}.previous`;
    const temporaryBackup = `${backup}.${randomUUID()}.next`;
    await copyFile(path, temporaryBackup, constants.COPYFILE_EXCL);
    try { await chmod(temporaryBackup, 0o600); await rename(temporaryBackup, backup); }
    finally { await rm(temporaryBackup, { force: true }); }
  }
  const temporary = `${path}.${randomUUID()}.next`;
  await writeFile(temporary, contents, { mode: 0o600, flag: 'wx' });
  try { await rename(temporary, path); }
  finally { await rm(temporary, { force: true }); }
  await chmod(path, 0o600);
}
