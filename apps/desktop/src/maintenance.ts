import { runtimeExecutable, directoryLinkType } from './platform';
import { readFile, writeFile, rename, rm, rmdir, readdir, lstat } from 'node:fs/promises';
import { resolve, relative, sep, basename, dirname } from 'node:path';
import { mkdir, symlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { readJson } from './instance';
import { WORKA_PACKAGE } from './worka-installation';
import { assertBackupSpace, cloneFile, cloneTree, restoreDirectory } from '../../../scripts/update-safety.mjs';
import { pruneVersionedRuntimes, rollbackVersionedRuntime } from './versioned-runtime';
import { APP_BACKUP_FORMAT, appBackupPath, collectBuildReferences, durableJson, readAppBackupManifest, verifyBuildReferences, type BuildReference } from '../../../scripts/app-backup.mjs';
import { readUpdateCommit } from '../../../src/updates/app-round';

const atomic = durableJson;
export interface AppBackupOptions {
  /** Only a verified target capability can enable reference-based snapshots. */
  targetBackupFormat?: number;
  onStage?: (stage: 'space-checked' | 'snapshot-ready', detail: { copiedBytes?: number; copiedFiles?: number; format?: number; referencedBuilds?: number }) => void | Promise<void>;
}
function inside(path: string, root: string) {
  const rel = relative(root, path);
  return rel !== '' && !rel.startsWith('..' + sep) && rel !== '..' && !rel.startsWith(sep);
}
async function waitStopped(pid?: number) {
  if (!pid) return;
  for (let attempt = 0; attempt < 100; attempt++) {
    try { process.kill(pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return; throw error; }
    await new Promise(done => setTimeout(done, 100));
  }
  throw new Error('更新或宿主进程尚未退出，请稍后重启 Worka；备份已保留。');
}
// Restore the quiescent database/WAL and source snapshot. An omitted path is
// either disposable/new (remove) or explicitly preserved, never ambiguous.
async function restoreData(source: string | undefined, target: string, references: BuildReference[], prefix = '') {
  const entries = source ? await readdir(source, { withFileTypes: true }) : [];
  const names = new Set(entries.map(entry => entry.name));
  for (const entry of await readdir(target, { withFileTypes: true })) {
    const path = prefix + entry.name, action = appBackupPath(path, references), to = resolve(target, entry.name);
    if (action === 'preserve') continue;
    if (action === 'discard' || !names.has(entry.name)) {
      // Preserve a cache even when its ancestor was created by the candidate.
      if (entry.isDirectory()) {
        await restoreData(undefined, to, references, path + '/');
        await rmdir(to).catch(error => { if (!['ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; });
      } else await rm(to, { force: true });
    }
  }
  for (const entry of entries) {
    const path = prefix + entry.name;
    if (appBackupPath(path, references) !== 'copy') continue;
    const from = resolve(source!, entry.name), to = resolve(target, entry.name);
    const existing = await lstat(to).catch(error => { if (error.code !== 'ENOENT') throw error; return undefined; });
    if (entry.isDirectory()) {
      if (!existing?.isDirectory() || existing.isSymbolicLink()) { await rm(to, { recursive: true, force: true }); await mkdir(to); }
      await restoreData(from, to, references, path + '/');
    }
    else { await rm(to, { recursive: true, force: true }); await cloneTree(from, to); }
  }
}
export class Maintenance {
  readonly journal: string;
  readonly checkpoint: string;
  readonly worker: string;
  constructor(readonly root: string, readonly runtime: string, readonly environment: () => NodeJS.ProcessEnv, readonly log: (message: string) => void) {
    this.journal = resolve(root, 'worka-maintenance.json');
    this.checkpoint = resolve(root, 'worka-maintenance-backup.json');
    this.worker = resolve(root, 'worka-maintenance-worker.json');
  }
  /** The same business startup barrier and backup protect a whole-App candidate. */
  async prepareApp(roundId: string, version: string, options: AppBackupOptions = {}) {
    if (!/^[a-f0-9-]{36}$/.test(roundId) || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('无效 App 更新计划');
    const dataRoot = resolve(this.root, 'dsh/workbench'), profile = resolve(this.root, 'dsh/profiles/web');
    const backup = resolve(dataRoot, 'updates', roundId, `app-backup-${Date.now()}`);
    for (const path of [dataRoot, resolve(dataRoot, 'updates'), resolve(dataRoot, 'updates', roundId)]) {
      const info = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (info && (!info.isDirectory() || info.isSymbolicLink())) throw new Error('无效 App 更新备份目录');
    }
    // installWorka stops the owning host first. Refuse a snapshot while a live
    // host/maintenance worker still advertises ownership of these databases.
    await waitStopped((await readJson(resolve(dataRoot, 'updates/runtime.json'), {})).pid);
    await waitStopped((await readJson(this.worker, {})).pid);
    const oldProfile = await readJson(resolve(profile, 'package.json'));
    // Rollback can restore a newer profile override instead of the bundle. Its
    // build cleanup must understand pins too; shell capability alone is not
    // evidence that the effective/restored Worka reader is compatible.
    const sourcePackage = resolve(oldProfile.dependencies?.[WORKA_PACKAGE] ? profile : this.runtime, 'node_modules', WORKA_PACKAGE, 'package.json');
    const source = await readJson(sourcePackage, {}).catch(() => ({}));
    const references = await collectBuildReferences(dataRoot, source.workaDesktop?.backupFormat === APP_BACKUP_FORMAT ? options.targetBackupFormat : undefined);
    const filter = (source: string) => appBackupPath(relative(dataRoot, source), references) === 'copy';
    const authors = resolve(dataRoot, 'updates/authors'), authorInfo = await lstat(authors).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (authorInfo && (!authorInfo.isDirectory() || authorInfo.isSymbolicLink())) throw new Error('便笺作者目录不是受管理的文件夹');
    const copiedBytes = await assertBackupSpace(backup, [{ path: profile }, { path: dataRoot, filter }, ...(authorInfo ? [{ path: authors, filter }] : [])]);
    await options.onStage?.('space-checked', { copiedBytes, referencedBuilds: references.length });
    await mkdir(backup, { recursive: true, mode: 0o700 });
    const backupInfo = await lstat(backup);
    if (!backupInfo.isDirectory() || backupInfo.isSymbolicLink()) throw new Error('无效 App 更新备份目录');
    const copied = ['profile'];
    // Publish pins before omitting any build bytes. Incomplete snapshots cannot
    // be restored, but pruning still respects their references until removed.
    const snapshotManifest = { format: APP_BACKUP_FORMAT, complete: false, authors: Boolean(authorInfo), copied, references };
    await atomic(resolve(backup, 'backup.json'), snapshotManifest);
    try {
      await cloneTree(profile, resolve(backup, 'profile'));
      try { await cloneFile(resolve(this.root, 'release.json'), resolve(backup, 'release.json')); copied.push('release.json'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      await mkdir(resolve(backup, 'data'));
      // fs.cp cannot copy a root into its own subtree. Profile copying retains
      // the APFS whole-tree clone fast path; filtered data uses file clones.
      for (const name of await readdir(dataRoot)) {
        if (!filter(resolve(dataRoot, name))) continue;
        await cloneTree(resolve(dataRoot, name), resolve(backup, 'data', name), { filter });
        copied.push('data/' + name);
      }
      if (authorInfo) { await cloneTree(authors, resolve(backup, 'authors'), { filter }); copied.push('authors'); }
      await atomic(resolve(backup, 'backup.json'), { ...snapshotManifest, complete: true });
    } catch (error) {
      // No profile/data mutation has happened; this incomplete copy owns no
      // recovery work and must not leave permanent build pins after a failure.
      await rm(backup, { recursive: true, force: true }); throw error;
    }
    await atomic(this.checkpoint, { backup });
    const { edition } = await readJson(resolve(this.runtime, 'release.json'));
    // Only a verified new target can require the new commit protocol. An older
    // candidate must retain the journal-success contract it understands.
    await atomic(this.journal, { kind: 'app', ...(options.targetBackupFormat === 2 ? { commitFormat: 1 } : {}), roundId, createdAt: Date.now(), started: false, plan: { version, edition, backup, dataRoot } });
    await options.onStage?.('snapshot-ready', { copiedBytes, format: APP_BACKUP_FORMAT, referencedBuilds: references.length });
    // A whole-App update explicitly selects its bundled Worka too. A compatible
    // older profile override must not hide the new Worka after DSH is replaced.
    const path = resolve(profile, 'package.json'), manifest = await readJson(path);
    if (manifest.dependencies?.[WORKA_PACKAGE]) {
      delete manifest.dependencies[WORKA_PACKAGE];
      await atomic(path, manifest);
      const lock = resolve(profile, 'pnpm-lock.yaml');
      try {
        const text = await readFile(lock, 'utf8');
        const yaml = createRequire(resolve(this.runtime, 'node_modules/@realiz3r/worka/package.json'))('yaml');
        const parsed = yaml.parse(text);
        if (parsed.importers?.['.']?.dependencies) delete parsed.importers['.'].dependencies[WORKA_PACKAGE];
        await writeFile(lock, yaml.stringify(parsed));
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      const installed = resolve(profile, 'node_modules', WORKA_PACKAGE);
      await rm(installed, { recursive: true, force: true });
      await symlink(resolve(this.runtime, 'node_modules', WORKA_PACKAGE), installed, directoryLinkType);
    }
  }
  async appCandidate(): Promise<{ roundId: string; version: string } | undefined> {
    const state = await readJson(this.journal, null);
    if (state?.kind !== 'app' || !state.started || state.failed) return;
    const { version, edition } = await readJson(resolve(this.runtime, 'release.json'), {});
    if (state.plan?.version === version && state.plan?.edition === edition) return { roundId: state.roundId, version: state.plan.version };
  }
  async complete() {
    // A verified candidate has a durable commit receipt. The same cleanup is
    // also used after a restored old host confirms recovery.
    await rm(this.journal, { force: true });
    await rm(this.checkpoint, { force: true }); await rm(this.worker, { force: true });
  }
  /** Run after the candidate has committed and business writes are released. */
  async cleanup() {
    await pruneVersionedRuntimes(this.root);
  }
  async recover(): Promise<string | undefined> {
    const state = await readJson(this.journal, null);
    if (!state) { await this.complete(); return; }
    await waitStopped((await readJson(this.worker, {})).pid);
    const lease = await readJson(resolve(this.root, 'dsh/workbench/updates/runtime.json'), {});
    await waitStopped(lease.pid);
    if (state.kind === 'app') {
      const { version, edition } = await readJson(resolve(this.runtime, 'release.json'));
      const committed = await readUpdateCommit(this.root, state.roundId);
      if (committed) {
        if (committed.version !== version || committed.edition !== edition || state.plan.version !== version || state.plan.edition !== edition)
          throw new Error('已提交的 App 更新与当前程序不一致；请保留恢复材料并安装已提交版本。');
        await this.complete(); return;
      }
      const candidate = state.plan.version === version;
      // First launch of the installed candidate: hold background business work
      // until the existing startup.verify HTTP/native/data checks commit it.
      if (candidate && edition === state.plan.edition && !state.started && !state.failed) { await atomic(this.journal, { ...state, started: true }); return; }
      if (typeof state.roundId !== 'string' || !/^[a-f0-9-]{36}$/.test(state.roundId)) throw new Error('无效 App 更新备份');
      const updatesRoot=resolve(this.root,'dsh/workbench/updates'), rootInfo=await lstat(updatesRoot);
      if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error('无效 App 更新备份');
      const expected = resolve(updatesRoot, state.roundId);
      if (!inside(state.plan.backup, expected) || dirname(state.plan.backup)!==expected || !/^app-backup-\d+$/.test(basename(state.plan.backup))) throw new Error('无效 App 更新备份');
      const roundInfo=await lstat(expected),backupInfo=await lstat(state.plan.backup);
      if (!roundInfo.isDirectory() || roundInfo.isSymbolicLink() || !backupInfo.isDirectory() || backupInfo.isSymbolicLink()) throw new Error('无效 App 更新备份');
      const manifest = await readAppBackupManifest(state.plan.backup);
      if (manifest && !manifest.complete) throw new Error('App 更新备份尚未完成；恢复材料已保留。');
      const references = manifest?.references ?? [];
      await verifyBuildReferences(resolve(this.root, 'dsh/workbench'), references);
      if (manifest?.authors) {
        const info = await lstat(resolve(state.plan.backup, 'authors'));
        if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('App 更新作者备份不可用');
      }
      const profile = resolve(this.root, 'dsh/profiles/web');
      await readFile(resolve(state.plan.backup, 'profile/package.json'));
      await restoreDirectory(resolve(state.plan.backup, 'profile'), profile);
      try { await cloneFile(resolve(state.plan.backup, 'release.json'), resolve(this.root, 'release.json')); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; await rm(resolve(this.root, 'release.json'), { force: true }); }
      if (state.started) {
        await restoreData(resolve(state.plan.backup, 'data'), resolve(this.root, 'dsh/workbench'), references);
        // Old backups deliberately omitted the entire updates tree. Only an
        // explicit new-format presence/absence snapshot authorizes this restore.
        if (manifest?.authors !== undefined) {
          const target = resolve(this.root, 'dsh/workbench/updates/authors');
          const existing = await lstat(target).catch(error => { if (error.code !== 'ENOENT') throw error; });
          if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) await rm(target, { recursive: true, force: true });
          await mkdir(target, { recursive: true });
          await restoreData(manifest.authors ? resolve(state.plan.backup, 'authors') : undefined, target, [], 'updates/authors/');
        }
      }
      await rollbackVersionedRuntime(this.root, state.plan.version);
      await atomic(this.journal, { ...state, failed: true });
      if (candidate) {
        throw new Error('新版 Worka 启动核验未完成，已恢复更新前的数据。请重新安装上一版 App；恢复材料已保留。');
      }
      // A restored profile can select a newer Worka override that does not yet
      // understand the recovery IPC. Leave a durable, bounded receipt so a
      // later compatible host can index this backup without losing evidence.
      const receipt=resolve(expected,'.app-recovery-retention.json'), temporary=receipt+'.'+randomUUID()+'.tmp';
      try {
        await writeFile(temporary,JSON.stringify({format:1,roundId:state.roundId,createdAt:Number.isFinite(state.createdAt)?state.createdAt:Date.now(),backup:basename(state.plan.backup)}),{mode:0o600,flag:'wx'});
        await rename(temporary,receipt);
      } finally { await rm(temporary,{force:true}); }
      return state.roundId;
    }
    throw new Error('旧版独立 Worka 安装维护记录需要人工处理；请保留备份并安装正式 App。');
  }
}
