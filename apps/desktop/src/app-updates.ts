import { randomUUID } from 'node:crypto';
import { newerVersion } from '../../../src/updates/sources';
import type { HostUpdateView } from '../../../src/updates/host-update';
import { readDownloadProgress, type AppUpdateProgress } from '../../../src/updates/download-progress';
import type { UpdateDetails, UpdateRound, UpdateStage } from './update-round';

export const APP_INSTALLATION_ERROR = 'Worka 更新安装未完成，请重试。';
export interface AppUpdateSource { provider: 'github'; host: string; owner: string; repo: string; requiresAuth?: true; mode?: 'custom'; publicKey?: string; windowsDeltaPublicKey?: string }
export interface AppUpdateContext {
  roundId: string;
  fromVersion: string;
  targetVersion: string;
  edition: 'internal' | 'external';
  record(stage: UpdateStage, details?: UpdateDetails, at?: number): Promise<void>;
}
export class AppUpdateUserError extends Error {
  constructor(message: '更新签名或制品校验失败，已停止更新。' | '磁盘可用空间不足，请清理后重试。' | '更新安装准备失败，请检查安装位置并重试。' | '请先将 Worka 移到可写目录（如“应用程序”）后重试。') { super(message); }
}
export class GitHubUpdateAuthorizationRequired extends Error {
  constructor() { super('请先设置 GitHub 私有更新源的读取授权。'); }
}
export interface AppUpdater {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  allowPrerelease: boolean;
  backupFormat?: number;
  method?: string;
  checkForUpdates(): Promise<{ isUpdateAvailable: boolean; updateInfo: { version: string; workaEdition?: string } } | null>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(): void | Promise<void>;
  on(event: 'error' | 'download-progress', listener: (event: any) => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  removeListener(event: 'download-progress', listener: (event: any) => void): unknown;
}
export type UpdaterFactory = (source: AppUpdateSource, version?: string, context?: AppUpdateContext) => AppUpdater | Promise<AppUpdater>;
type ParentRequest = (method: string, input?: any) => Promise<any>;

/** Source comes from the signed App, never a renderer or note. */
export function appUpdateSource(value: any, edition: string): AppUpdateSource {
  if (value?.provider !== 'github' || !/^[a-z\d.-]+(?::\d+)?$/i.test(value.host ?? '')
    || !/^[\w.-]+$/.test(value.owner ?? '') || !/^[\w.-]+$/.test(value.repo ?? '')
    || ['.', '..'].includes(value.owner) || ['.', '..'].includes(value.repo)
    || value.requiresAuth !== undefined && value.requiresAuth !== true
    || value.windowsDeltaPublicKey !== undefined && (typeof value.windowsDeltaPublicKey !== 'string' || !value.windowsDeltaPublicKey || value.windowsDeltaPublicKey.length > 1024 || value.mode === 'custom')
    || (value.mode === 'custom' ? typeof value.publicKey !== 'string' || value.publicKey.length > 1024 : value.mode !== undefined || value.publicKey !== undefined)
    || Object.keys(value).some(key => !['provider', 'host', 'owner', 'repo', 'requiresAuth', 'mode', 'publicKey', 'windowsDeltaPublicKey'].includes(key))) throw new Error('无效 App 更新源');
  const host = new URL(`https://${value.host}`).host;
  return { provider: 'github', host, owner: value.owner, repo: value.repo, ...(value.requiresAuth ? {requiresAuth:true} : {}), ...(value.mode === 'custom' ? {mode: 'custom', publicKey: value.publicKey} : {}), ...(value.windowsDeltaPublicKey ? {windowsDeltaPublicKey:value.windowsDeltaPublicKey} : {}) };
}

export interface AppUpdateIntent { id: string; version: string; paused?: boolean; status: 'downloading' | 'ready' | 'failed'; error?: string; authorizationRequired?: true }
export interface AppUpdateState { offer?: HostUpdateView; intent?: AppUpdateIntent }
export interface AppUpdateStorage { load(): Promise<AppUpdateState | undefined>; save(state: AppUpdateState): Promise<void> }
/** The native parent owns accepted intent, downloads and installation without a note round. */
export class AppUpdates {
  private checking?: Promise<HostUpdateView>;
  private preparing?: Promise<HostUpdateView>;
  private downloading?: { id: string; job: Promise<void> };
  private ready?: { id: string; version: string; updater: AppUpdater };
  private progress?: { id: string; value: AppUpdateProgress };
  private readonly initialized = new WeakSet<AppUpdater>();
  private state: AppUpdateState = {};
  private loaded?: Promise<void>;
  private saving: Promise<void> = Promise.resolve();
  private waitingForIdle?: string;
  constructor(readonly source: AppUpdateSource | undefined, readonly version: string, readonly edition: 'internal' | 'external',
    readonly request: ParentRequest, readonly createUpdater: UpdaterFactory,
    readonly log: (message: string) => void, readonly storage: AppUpdateStorage,
    readonly round?: (id: string) => UpdateRound) {}
  private async record(id: string, stage: UpdateStage, details?: UpdateDetails, at?: number) {
    try { await this.round?.(id).mark(stage, details, at); }
    catch { this.log('App update timing could not be saved'); }
  }
  private load() { return this.loaded ??= this.storage.load().then(state => {
    const intent = state?.intent;
    if (intent && (!/^[a-f0-9-]{36}$/.test(intent.id) || !/^\d+\.\d+\.\d+$/.test(intent.version) || !['downloading', 'ready', 'failed'].includes(intent.status) || intent.paused !== undefined && typeof intent.paused !== 'boolean' || intent.authorizationRequired !== undefined && intent.authorizationRequired !== true)) throw new Error('无效 App 更新计划');
    this.state = state ?? {};
  }); }
  private save() {
    const snapshot = structuredClone(this.state);
    this.saving = this.saving.catch(() => {}).then(() => this.storage.save(snapshot));
    return this.saving;
  }
  async view(): Promise<HostUpdateView> {
    await this.load();
    const intent = this.state.intent;
    return intent ? { current: this.version, target: intent.version, status: intent.status, paused: intent.paused, error: intent.error, ...(intent.authorizationRequired ? {authorizationRequired:true} : {}),
      ...(intent.status === 'downloading' && this.progress?.id === intent.id ? { progress: { ...this.progress.value } } : {}),
      detail: intent.paused ? '已暂停 App 更新' : intent.status === 'downloading' ? '正在下载更新' : intent.status === 'ready' ? '下载完成，空闲后自动重启' : '更新未完成，旧版仍可用。' }
      : this.state.offer ?? { current: this.version, status: 'current' };
  }
  private async updater(version?: string, roundId?: string) {
    const context: AppUpdateContext | undefined = version && roundId ? {
      roundId, fromVersion: this.version, targetVersion: version, edition: this.edition,
      record: (stage, details, at) => this.record(roundId, stage, details, at),
    } : undefined;
    const updater = await this.createUpdater(this.source!, version, context);
    updater.autoDownload = false; updater.autoInstallOnAppQuit = false; updater.allowPrerelease = false;
    if (!this.initialized.has(updater)) { updater.on('error', () => this.log('App update: updater reported an error')); this.initialized.add(updater); }
    return updater;
  }
  check(): Promise<HostUpdateView> {
    if (this.checking) return this.checking;
    this.checking = (async () => {
      await this.load();
      if (!this.source) this.state.offer = { current: this.version, status: 'failed', error: '当前 App 未配置正式更新源，请先手动安装一次带签名更新器的正式版 App。' };
      else try {
        const result = await (await this.updater()).checkForUpdates();
        if (result && (result.updateInfo.workaEdition !== this.edition || !/^\d+\.\d+\.\d+$/.test(result.updateInfo.version))) throw new Error('App 更新版本类型不匹配');
        if (result && this.state.intent?.authorizationRequired) { delete this.state.intent.authorizationRequired; this.state.intent.error = '授权已更新，请继续更新。'; }
        this.state.offer = { current: this.version, status: result?.isUpdateAvailable ? 'available' : 'current', ...(result?.isUpdateAvailable ? { target: result.updateInfo.version } : {}), checkedAt: Date.now() };
      } catch (error) { this.state.offer = error instanceof AppUpdateUserError
        ? { current: this.version, status: 'failed', error: error.message }
        : error instanceof GitHubUpdateAuthorizationRequired
        ? { current: this.version, status: 'failed', authorizationRequired: true, error: '请先设置 GitHub 私有更新源的读取授权。' }
        : this.source.requiresAuth ? { current: this.version, status: 'failed', authorizationRequired: true, error: '暂时无法读取 GitHub 更新，请检查网络、仓库或读取授权。' }
        : { current: this.version, status: 'failed', error: '暂时无法检查 Worka 更新，请稍后重试。' }; }
      await this.save(); return this.view();
    })().finally(() => { this.checking = undefined; });
    return this.checking;
  }
  prepare(target?: string): Promise<HostUpdateView> {
    if (this.preparing) return this.preparing;
    this.preparing = (async () => {
      await this.load();
      if (!this.source) throw new Error('当前 App 未配置正式更新源，请先手动安装一次带签名更新器的正式版 App。');
      // A click accepts the displayed version, never whatever a later check finds.
      // Missing/stale targets only refresh the view and require another user action.
      if (!target || target !== (this.state.intent?.version ?? this.state.offer?.target)) return this.view();
      if (!this.state.intent) {
        const host = await this.request('activity');
        if (host.workaVersion && newerVersion(host.workaVersion, target)) throw new Error('当前 Worka 比 App 更新目标更新，不能降级安装');
        this.state.intent = { id: randomUUID(), version: target, status: 'downloading' };
        await this.record(this.state.intent.id, 'accepted', { fromVersion: this.version, targetVersion: target, edition: this.edition, platform: process.platform, arch: process.arch });
      } else { this.state.intent.paused = false; this.state.intent.status = this.ready?.id === this.state.intent.id ? 'ready' : 'downloading'; delete this.state.intent.error; delete this.state.intent.authorizationRequired; await this.record(this.state.intent.id, 'resumed'); }
      await this.save(); this.resumeDownload(); return this.view();
    })().finally(() => { this.preparing = undefined; });
    return this.preparing;
  }
  async pause() { await this.load(); if (this.state.intent) { this.state.intent.paused = true; await this.save(); await this.record(this.state.intent.id, 'paused'); } return this.view(); }
  /** Called only after normal startup or the maintenance health barrier has committed. */
  async reconcileInstalled(beforeComplete?: (roundId: string) => Promise<void>) { await this.load(); if (this.state.intent && (this.state.intent.version === this.version || newerVersion(this.version, this.state.intent.version))) { await beforeComplete?.(this.state.intent.id); await this.complete(); } }
  async complete() { await this.load(); delete this.state.intent; this.state.offer = { current: this.version, status: 'completed' }; this.ready = undefined; await this.save(); }
  async failed(detail: string) { await this.load(); if (this.state.intent) { this.state.intent.status = 'failed'; this.state.intent.error = detail; await this.save(); await this.record(this.state.intent.id, 'failed', { reason: 'installation' }); } }
  async resume(): Promise<HostUpdateView> { await this.load(); this.resumeDownload(); return this.view(); }
  async advance(install: (id: string) => Promise<void>): Promise<boolean> {
    await this.resume(); const intent = this.state.intent;
    if (!intent || intent.paused || intent.status === 'failed') return false;
    if (intent.status === 'ready') {
      if ((await this.request('activity')).active) {
        if (this.waitingForIdle !== intent.id) { this.waitingForIdle = intent.id; await this.record(intent.id, 'host-busy'); }
      } else {
        this.waitingForIdle = undefined;
        await this.record(intent.id, 'host-idle');
        await install(intent.id);
      }
    }
    return true;
  }
  private resumeDownload() {
    const intent = this.state.intent;
    if (!intent || intent.paused || intent.status === 'failed' || intent.version === this.version || this.ready?.id === intent.id || this.downloading?.id === intent.id) return;
    const { id, version } = intent;
    const offer = this.state.offer;
    const job = (async () => {
      if (!this.source) throw new Error('当前 App 尚未配置自动更新，请安装包含更新功能的正式版。');
      intent.status = 'downloading'; this.progress = { id, value: { stage: 'checking' } }; await this.save();
      const updater = await this.updater(version, id), result = await updater.checkForUpdates();
      if (result?.updateInfo.version !== version) throw new Error('更新制品与固定目标版本不一致');
      if (result.updateInfo.workaEdition !== this.edition) throw new Error('App 更新版本类型不匹配');
      this.progress = { id, value: { stage: 'downloading' } };
      const observe = (event: unknown) => {
        if (this.state.intent?.id !== id || this.state.intent.status !== 'downloading') return;
        const value = readDownloadProgress(event);
        if (value) this.progress = { id, value };
      };
      updater.on('download-progress', observe);
      try { await updater.downloadUpdate(); }
      finally { updater.removeListener('download-progress', observe); }
      if (this.state.intent?.id !== id) return;
      await this.record(id, 'download-ready', { method: updater.method ?? 'native' });
      this.ready = { id, version, updater }; intent.status = 'ready'; await this.save();
    })().catch(async error => {
      this.ready = undefined;
      await this.record(id, 'failed', { reason: error instanceof AppUpdateUserError ? 'verification-or-preparation' : 'download' });
      if (this.state.intent?.id === id) {
        const safeDiagnostic = error instanceof Error && ['更新制品与固定目标版本不一致', 'App 更新版本类型不匹配'].includes(error.message) ? error.message : undefined;
        // No installation has begun: this failed download is over, not a durable
        // transaction to retry forever. Discovery and the next click own the next attempt.
        delete this.state.intent;
        if (this.state.offer === offer && (!offer?.target || offer.target === version)) {
          this.state.offer = { current: this.version, target: version, status: 'failed',
            error: error instanceof AppUpdateUserError || error instanceof GitHubUpdateAuthorizationRequired ? error.message : safeDiagnostic ?? (this.source?.requiresAuth ? '暂时无法下载 GitHub 更新，请检查网络、仓库或读取授权。' : '下载更新失败，旧版仍可用。'),
            ...(error instanceof GitHubUpdateAuthorizationRequired || this.source?.requiresAuth && !safeDiagnostic && !(error instanceof AppUpdateUserError) ? { authorizationRequired: true as const } : {}) };
        }
        await this.save();
      }
    }).catch(error => { this.log(String(error)); }).finally(() => {
      if (this.progress?.id === id) this.progress = undefined;
      if (this.downloading?.id === id) this.downloading = undefined;
    });
    this.downloading = { id, job };
  }
  async prepared(id: string): Promise<{ version: string; backupFormat?: number; method?: string; install: (onError?: (error: Error) => void) => Promise<void> } | undefined> {
    await this.load(); const intent = this.state.intent;
    if (!intent || intent.id !== id) return;
    this.resumeDownload(); await this.downloading?.job;
    const host = await this.request('activity');
    if (host.workaVersion && newerVersion(host.workaVersion, intent.version)) throw new Error('当前 Worka 比 App 更新目标更新，不能降级安装');
    if (intent.paused || host.active) throw new Error('更新尚未准备好或仍有任务正在执行');
    if (!this.ready || this.ready.id !== id || this.ready.version !== intent.version) throw new Error('更新尚未下载完成');
    const ready = this.ready; let started = false;
    return { version: ready.version, backupFormat: ready.updater.backupFormat, method: ready.updater.method, install: async onError => {
      if (started) return; started = true;
      await this.record(id, 'install-started', { method: ready.updater.method ?? 'native' });
      if (onError) ready.updater.once('error', () => onError(new Error(APP_INSTALLATION_ERROR)));
      try { await ready.updater.quitAndInstall(); } catch { throw new Error(APP_INSTALLATION_ERROR); }
    } };
  }
  discard(id: string) { if (this.ready?.id === id) this.ready = undefined; }
}
