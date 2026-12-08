import { spawn, execFile } from 'node:child_process';
import { access, copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, statfs, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { SignedUpdate } from './custom-app-updater';
import { auditUpdateArchive } from './update-archive';
import { AppUpdateUserError } from './app-updates';
import { markStaging, removeStagingDirectory } from './custom-app-staging';
import { cloneFile } from '../../../scripts/update-safety.mjs';
import { durableJson } from '../../../scripts/app-backup.mjs';
const execute = promisify(execFile);
export type CustomInstallOptions = { archive: string; manifest: SignedUpdate; target: string; root: string; helper: string; swap: string; node: string; pid: number; roundId?: string };
export type DifferentialInstallOptions = { runtimePath: string; manifest: SignedUpdate; target: string; root: string; helper: string; swap: string; node: string; pid: number; currentVersion: string; currentRuntime: string; roundId?: string };

export async function assertCandidateSpace(parent:string, bytes:number, inspect: (path:string) => Promise<{bavail:bigint;bsize:bigint}> = path => statfs(path,{bigint:true})) {
 const space=await inspect(parent); if(space.bavail * space.bsize < BigInt(bytes) + 512n*1024n*1024n) throw new AppUpdateUserError('磁盘可用空间不足，请清理后重试。');
}

/** Validate and stage before the old application exits. Never elevate privileges. */
export async function prepareCustomInstall(options: CustomInstallOptions): Promise<{launch(): Promise<void>; backupFormat?: number}> {
  const { archive, manifest, target, root, helper, swap, node, pid } = options;
  if (process.platform !== 'darwin' || basename(target) !== 'Worka.app' || target.includes('/AppTranslocation/') || await realpath(target) !== target || !(await lstat(target)).isDirectory()) throw new AppUpdateUserError('请先将 Worka 移到可写目录（如“应用程序”）后重试。');
  const parent = dirname(target); try { await access(parent, constants.W_OK); } catch { throw new AppUpdateUserError('请先将 Worka 移到可写目录（如“应用程序”）后重试。'); } await access(node, constants.X_OK);
  let bytes:number; try { bytes=await auditUpdateArchive(archive); } catch { throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。'); }
  await assertCandidateSpace(parent,bytes); await mkdir(root, {recursive:true,mode:0o700});
  const staging = await mkdtemp(join(parent, '.worka-update-'));
  try {
    await markStaging(staging,target,root,pid);
    await execute('/usr/bin/ditto', ['-x', '-k', archive, staging], {timeout: 30 * 60_000});
    const candidate = join(staging, 'Worka.app');
    if (!(await lstat(candidate)).isDirectory() || await realpath(candidate) !== candidate) throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。');
    const receipt = JSON.parse(await readFile(join(candidate, 'Contents/Resources/runtime/release.json'), 'utf8'));
    if (receipt.version !== manifest.version || receipt.edition !== manifest.edition || receipt.platform !== 'darwin' || receipt.arch !== 'arm64') throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。');
    try { await execute('/usr/bin/codesign', ['--verify','--deep','--strict',candidate], {timeout:120_000}); } catch { throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。'); }
    const bundleId = await execute('/usr/libexec/PlistBuddy', ['-c','Print :CFBundleIdentifier', join(candidate,'Contents/Info.plist')]);
    const oldBundleId = await execute('/usr/libexec/PlistBuddy', ['-c','Print :CFBundleIdentifier', join(target,'Contents/Info.plist')]);
    if (bundleId.stdout.trim() !== 'org.worka.desktop' || oldBundleId.stdout.trim() !== bundleId.stdout.trim()) throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。');
    const helperCopy = join(staging,'app-update-helper.cjs'); await cloneFile(helper,helperCopy);
    const swapCopy = join(staging,'app-update-swap'); await cloneFile(swap,swapCopy); await access(swapCopy,constants.X_OK);
    const journal = join(root, 'worka-maintenance.json'), backup = candidate;
    const transaction = join(staging,'transaction.json');
    await durableJson(transaction, {target,candidate,backup,swap:swapCopy,journal,pid,version:manifest.version,edition:manifest.edition,root,...(options.roundId && receipt.backupFormat === 2 ? {roundId:options.roundId} : {})});
    return { ...(receipt.backupFormat === 2 ? { backupFormat: 2 } : {}), async launch() {
      const child = spawn(node,[helperCopy,transaction],{detached:true,stdio:['ignore','ignore','ignore','ipc'],env:{...process.env,ELECTRON_RUN_AS_NODE:'1',WORKA_DESKTOP_DATA_DIR:root}});
      await new Promise<void>((resolve, reject) => {
        const timeout=setTimeout(()=>{child.kill();reject(new Error('Update helper did not start'));},10_000);
        child.once('error',error=>{clearTimeout(timeout);reject(error);});
        child.once('exit',()=>{clearTimeout(timeout);reject(new Error('Update helper exited'));});
        child.once('message',message=>{clearTimeout(timeout);if ((message as any)?.ready !== true) reject(new Error('Invalid helper handshake'));else resolve();});
      });
      child.disconnect(); child.unref();
    } };
  } catch (error) { await removeStagingDirectory(staging); if (error instanceof AppUpdateUserError) throw error; throw new AppUpdateUserError('更新安装准备失败，请检查安装位置并重试。'); }
}

/** Stage a differential runtime transaction without modifying or re-signing the installed App bundle. */
export async function prepareDifferentialRuntimeInstall(options: DifferentialInstallOptions): Promise<{launch(): Promise<void>; backupFormat?: number}> {
  const { runtimePath, manifest, target, root, helper, swap, node, pid, currentVersion, currentRuntime } = options;
  if (process.platform !== 'darwin' || basename(target) !== 'Worka.app' || target.includes('/AppTranslocation/') || await realpath(target) !== target || !(await lstat(target)).isDirectory()) throw new AppUpdateUserError('请先将 Worka 移到可写目录（如“应用程序”）后重试。');
  const parent = dirname(target); try { await access(parent, constants.W_OK); } catch { throw new AppUpdateUserError('请先将 Worka 移到可写目录（如“应用程序”）后重试。'); } await access(node, constants.X_OK);
  await assertCandidateSpace(parent, 64 * 1024 * 1024); await mkdir(root, {recursive:true,mode:0o700});
  if (resolve(runtimePath) !== resolve(root, 'runtimes', manifest.version) || !(await lstat(runtimePath)).isDirectory()) {
    throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。');
  }
  const previousVersion = resolve(currentRuntime) === resolve(target, 'Contents/Resources/runtime') ? null : currentVersion;
  if (previousVersion !== null && resolve(currentRuntime) !== resolve(root, 'runtimes', previousVersion)) {
    throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。');
  }
  const receipt = JSON.parse(await readFile(join(runtimePath, 'release.json'), 'utf8'));
  if (receipt.version !== manifest.version || receipt.edition !== manifest.edition || receipt.platform !== 'darwin' || receipt.arch !== 'arm64') {
    throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。');
  }
  try { await execute('/usr/bin/codesign', ['--verify', '--deep', '--strict', target], {timeout: 120_000}); } catch { throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。'); }
  const oldBundleId = await execute('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIdentifier', join(target, 'Contents/Info.plist')]);
  if (oldBundleId.stdout.trim() !== 'org.worka.desktop') throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。');
  const staging = await mkdtemp(join(parent, '.worka-update-'));
  try {
    await markStaging(staging, target, root, pid);
    const helperCopy = join(staging,'app-update-helper.cjs'); await cloneFile(helper,helperCopy);
    const swapCopy = join(staging,'app-update-swap'); await cloneFile(swap,swapCopy); await access(swapCopy,constants.X_OK);
    const journal = join(root, 'worka-maintenance.json');
    const transaction = join(staging,'transaction.json');
    await durableJson(transaction, {
      target,
      candidate: target,
      backup: target,
      swap: swapCopy,
      journal,
      pid,
      version: manifest.version,
      edition: manifest.edition,
      root,
      mode: 'runtime',
      previousVersion,
      ...(options.roundId && receipt.backupFormat === 2 ? {roundId:options.roundId} : {}),
    });
    return { ...(receipt.backupFormat === 2 ? { backupFormat: 2 } : {}), async launch() {
      const child = spawn(node,[helperCopy,transaction],{detached:true,stdio:['ignore','ignore','ignore','ipc'],env:{...process.env,ELECTRON_RUN_AS_NODE:'1',WORKA_DESKTOP_DATA_DIR:root}});
      await new Promise<void>((resolve, reject) => {
        const timeout=setTimeout(()=>{child.kill();reject(new Error('Update helper did not start'));},10_000);
        child.once('error',error=>{clearTimeout(timeout);reject(error);});
        child.once('exit',()=>{clearTimeout(timeout);reject(new Error('Update helper exited'));});
        child.once('message',message=>{clearTimeout(timeout);if ((message as any)?.ready !== true) reject(new Error('Invalid helper handshake'));else resolve();});
      });
      child.disconnect(); child.unref();
    } };
  } catch (error) { await removeStagingDirectory(staging); if (error instanceof AppUpdateUserError) throw error; throw new AppUpdateUserError('更新安装准备失败，请检查安装位置并重试。'); }
}
