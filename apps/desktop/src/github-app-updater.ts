import { addSensitiveFieldPattern } from 'builder-util-runtime/out/httpExecutor';
import { CURRENT_APP_INSTALLER_FILE_NAME } from 'builder-util-runtime';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { MacUpdater } from 'electron-updater/out/MacUpdater';
import { NsisUpdater } from 'electron-updater/out/NsisUpdater';
import type { AppUpdater, DownloadExecutorTask, DownloadUpdateOptions } from 'electron-updater/out/AppUpdater';
import type { ElectronHttpExecutor } from 'electron-updater/out/electronHttpExecutor';
import { PrivateGitHubProvider } from 'electron-updater/out/providers/PrivateGitHubProvider';
import { findFile, parseUpdateInfo, type ProviderRuntimeOptions } from 'electron-updater/out/providers/Provider';
import { AppUpdateUserError, GitHubUpdateAuthorizationRequired, type AppUpdateContext, type AppUpdateSource } from './app-updates';
import { WindowsAppUpdater, type WindowsUpdaterOptions } from './windows-app-updater';

// Private Release redirects may contain short-lived signed URLs in request paths.
// This registry belongs to the same locked runtime instance used by electron-updater.
addSensitiveFieldPattern('path');

/** Reuse the authenticated transport and signature checking. Every asset remains
 * origin-bound; accepted rounds look up their tag instead of following latest. */
export function githubReleaseProvider(source: AppUpdateSource, version: string | undefined, token: string, platform: 'darwin' | 'win32' = 'darwin') {
  const {requiresAuth: _requiresAuth, windowsDeltaPublicKey: _deltaKey, ...feed} = source;
  const origin = source.host === 'github.com' ? 'https://api.github.com' : `https://${source.host}`;
  const base = `${source.host === 'github.com' ? '' : '/api/v3'}/repos/${source.owner}/${source.repo}/releases`;
  return class WorkaGitHubProvider extends PrivateGitHubProvider {
    constructor(_options: any, updater: AppUpdater, runtime: ProviderRuntimeOptions) { super(feed, updater, token, runtime); }
    async getLatestVersion() {
      const headers = { accept: 'application/vnd.github+json', authorization: `token ${token}` };
      const release = JSON.parse((await this.httpRequest(new URL(`${origin}${base}/${version ? `tags/v${version}` : 'latest'}`), headers))!);
      const target = version ?? String(release.tag_name).replace(/^v/, '');
      if (release.draft || release.prerelease || !/^\d+\.\d+\.\d+$/.test(target) || release.tag_name !== `v${target}` || !Array.isArray(release.assets)) throw new Error('固定 App Release 不可用');
      for (const asset of release.assets) {
        const url = new URL(asset.url);
        if (url.origin !== origin || !url.pathname.startsWith(base + '/assets/') || url.username || url.password || url.search || url.hash) throw new Error('App 制品不属于固定更新源');
      }
      const manifest = platform === 'win32' ? 'latest.yml' : 'latest-mac.yml';
      const asset = release.assets.find((file: { name: string }) => file.name === manifest);
      if (!asset) throw new Error('固定 App Release 缺少更新清单');
      const url = new URL(asset.url);
      const info = parseUpdateInfo(await this.httpRequest(url, { ...headers, accept: 'application/octet-stream' }), manifest, url);
      if (info.version !== target) throw new Error('App 更新清单与固定目标不一致');
      return { ...info, assets: release.assets };
    }
  };
}
/** Discovery observes cohorts; an accepted fixed round remains downloadable after a halt. */
export class WorkaMacUpdater extends MacUpdater {
  pinned = false;
  protected async getUpdateInfoAndProvider() {
    const result = await super.getUpdateInfoAndProvider();
    return this.pinned ? { ...result, info: { ...result.info, stagingPercentage: undefined } } : result;
  }
}
export class WorkaWindowsUpdater extends NsisUpdater {
  // electron-updater's published declarations omit these @internal fields;
  // this adapter is built and tested against the pinned updater version.
  declare protected readonly configOnDisk: { value: Promise<{ updaterCacheDirName?: string; publisherName?: string | string[] }> };
  declare readonly httpExecutor: ElectronHttpExecutor | null;
  pinned = false;
  method = 'windows-full';
  context?: AppUpdateContext;
  /** Accepted idle installs never wait in the assisted wizard. Ordinary quit remains disabled by AppUpdates. */
  override quitAndInstall() { super.quitAndInstall(true, true); }
  protected override async executeDownload(options: DownloadExecutorTask) {
    if (this.context) {
      const config = await this.configOnDisk.value;
      const path = decodeURIComponent(options.fileInfo.url.pathname);
      const name = path.endsWith('.exe') ? basename(path) : options.fileInfo.info.url;
      if (typeof name !== 'string' || basename(name) !== name || /[\\:]/.test(name)) throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。');
      const cached = join(this.app.baseCachePath, config.updaterCacheDirName || this.app.name, 'pending', name);
      const info = await lstat(cached).catch(error => { if (error.code !== 'ENOENT') throw error; return undefined; });
      // executeDownload rehashes cached bytes. Start timing before that read.
      if (info?.isFile()) await this.context.record('cached-selected', { method: this.method, bytes: info.size });
    }
    return super.executeDownload(options);
  }
  protected override async doDownloadUpdate(options: DownloadUpdateOptions) {
    const provider = options.updateInfoAndProvider.provider;
    const file = findFile(provider.resolveFiles(options.updateInfoAndProvider.info), 'exe');
    if (!file || file.packageInfo) throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。');
    return this.executeDownload({ fileExtension: 'exe', fileInfo: file, downloadUpdateOptions: options,
      task: async (destination, downloadOptions, _package, removeTemporary) => {
        await this.context?.record('download-started', { method: this.method });
        if (options.disableDifferentialDownload || await this.differentialDownloadInstaller(file, options, destination, provider, CURRENT_APP_INSTALLER_FILE_NAME)) {
          await this.httpExecutor!.download(file.url, destination, downloadOptions);
        }
        // The upstream transport validates while streaming. Flush the completed
        // installer, then independently revalidate it and its publisher inside the measured interval.
        const handle = await open(destination, 'r+');
        let bytes: number;
        try { await handle.sync(); bytes = (await handle.stat()).size; } finally { await handle.close(); }
        await this.context?.record('download-complete', { method: this.method, bytes });
        const hash = createHash('sha512');
        for await (const chunk of createReadStream(destination)) hash.update(chunk);
        if (!file.info.sha512 || hash.digest('base64') !== file.info.sha512) {
          await removeTemporary(); throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。');
        }
        const publisher = (await this.configOnDisk.value).publisherName;
        if (publisher && await this.verifyUpdateCodeSignature(Array.isArray(publisher) ? publisher : [publisher], destination) !== null) {
          await removeTemporary(); throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。');
        }
      },
    });
  }
  protected async getUpdateInfoAndProvider() {
    const result = await super.getUpdateInfoAndProvider();
    return this.pinned ? { ...result, info: { ...result.info, stagingPercentage: undefined } } : result;
  }
}

/** electron-updater logs raw error stacks by default. Worka handles its own
 * sanitized error events; the library must not write request errors to stdout. */
export function suppressUpdaterLogging<T extends AppUpdater>(updater: T): T {
  updater.logger = null;
  return updater;
}
type WorkaNativeUpdater = WorkaMacUpdater | WorkaWindowsUpdater;
function configureUpdater(source: AppUpdateSource, version: string | undefined, token: string | undefined,
  platform: 'darwin' | 'win32', existing?: WorkaNativeUpdater) {
  const {requiresAuth: _requiresAuth, windowsDeltaPublicKey: _deltaKey, ...feed} = source;
  const options = token ? { provider: 'custom' as const, updateProvider: githubReleaseProvider(source, version, token, platform) }
    : !version ? feed
    : { provider: 'generic' as const, url: `https://${source.host}/${source.owner}/${source.repo}/releases/download/v${version}/` };
  const updater = suppressUpdaterLogging(existing ?? (platform === 'win32' ? new WorkaWindowsUpdater(options) : new WorkaMacUpdater(options)));
  if (existing) updater.setFeedURL(options);
  updater.pinned = !!version;
  return updater;
}
/** Keep discovery and pinned downloads separate on both native platforms. */
export function githubAppUpdaterFactory(authorize: () => Promise<{ token?: string }>, platform: 'darwin' | 'win32' = process.platform === 'win32' ? 'win32' : 'darwin', windows?: WindowsUpdaterOptions) {
  let checking: WorkaNativeUpdater | undefined, downloading: WorkaNativeUpdater | undefined;
  return async (source: AppUpdateSource, version?: string, context?: AppUpdateContext) => {
    const { token } = source.requiresAuth ? await authorize() : {};
    if (source.requiresAuth && !token) throw new GitHubUpdateAuthorizationRequired();
    if (version) {
      downloading = configureUpdater(source, version, token, platform, downloading);
      if (downloading instanceof WorkaWindowsUpdater) { downloading.context = context; downloading.disableWebInstaller = true; }
      if (platform === 'win32' && windows && context && source.windowsDeltaPublicKey) {
        return new WindowsAppUpdater(downloading as unknown as import('./app-updates').AppUpdater, source, context, windows, token);
      }
      return downloading;
    }
    return checking = configureUpdater(source, undefined, token, platform, checking);
  };
}
