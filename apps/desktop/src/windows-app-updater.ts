import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { AppUpdateUserError, type AppUpdateContext, type AppUpdateSource, type AppUpdater } from './app-updates';
import { updateFetch } from './custom-app-updater';
import { MAX_WINDOWS_DELTA_MANIFEST, normalizeWindowsUpdatePath, parseSignedWindowsDelta, windowsDeltaManifestName,
  type WindowsDeltaManifest } from './windows-delta-manifest';
import { prepareWindowsDeltaInstall, verifyWindowsDeltaBaseline, WindowsDeltaUnavailable, type WindowsInstallOptions } from './windows-app-installer';

interface Asset { name: string; size: number; url: string }
export interface WindowsUpdaterOptions {
  installDir: string;
  root: string;
  quit(): void;
  fetcher?: typeof fetch;
  prepareInstall?: (options: WindowsInstallOptions) => Promise<{ launch(): Promise<void> }>;
}
const integrity = () => new AppUpdateUserError('更新签名或制品校验失败，已停止更新。');
async function bounded(response: Response, limit: number) {
  if (!response.body) throw integrity();
  const buffers: Buffer[] = []; let size = 0;
  for await (const value of Readable.fromWeb(response.body as any)) {
    size += value.length; if (size > limit) throw integrity(); buffers.push(Buffer.from(value));
  }
  return Buffer.concat(buffers);
}
async function plain(path: string) {
  for (let current = resolve(path);;) {
    const info = await lstat(current).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (info?.isSymbolicLink()) throw integrity();
    const parent = dirname(current); if (parent === current) return; current = parent;
  }
}
async function flush(path: string) {
  const handle = await open(path, 'r+'); try { await handle.sync(); } finally { await handle.close(); }
}
async function hash(path: string) {
  const value = createHash('sha256'); for await (const bytes of createReadStream(path)) value.update(bytes);
  return value.digest('hex');
}

/** Only manifest-addressed byte ranges become files; the payload cannot supply paths or links. */
export async function stageWindowsDeltaPayload(payload: string, directory: string, manifest: WindowsDeltaManifest) {
  await plain(directory);
  for (const operation of manifest.operations) {
    if (operation.sha256 === null) continue;
    const destination = resolve(directory, normalizeWindowsUpdatePath(operation.path));
    await plain(destination);
    await mkdir(dirname(destination), { recursive: true });
    let size = 0; const digest = createHash('sha256');
    const checked = new Transform({ transform(bytes, _encoding, done) {
      size += bytes.length; if (size > operation.size) return done(integrity());
      digest.update(bytes); done(null, bytes);
    } });
    const input = operation.size ? createReadStream(payload, { start: operation.offset!, end: operation.offset! + operation.size - 1 }) : Readable.from([]);
    await pipeline(input, checked, createWriteStream(destination, { flags: 'wx', mode: 0o600 }));
    await flush(destination);
    if (size !== operation.size || digest.digest('hex') !== operation.sha256) throw integrity();
  }
}

/** Discovery and accepted full fallback keep the existing NSIS updater and target. */
export class WindowsAppUpdater implements AppUpdater {
  method = 'windows-delta';
  backupFormat?: number;
  private launch?: () => Promise<void>;
  constructor(readonly native: AppUpdater, readonly source: AppUpdateSource, readonly context: AppUpdateContext,
    readonly options: WindowsUpdaterOptions, readonly token?: string) {}
  get autoDownload() { return this.native.autoDownload; }
  set autoDownload(value: boolean) { this.native.autoDownload = value; }
  get autoInstallOnAppQuit() { return this.native.autoInstallOnAppQuit; }
  set autoInstallOnAppQuit(value: boolean) { this.native.autoInstallOnAppQuit = value; }
  get allowPrerelease() { return this.native.allowPrerelease; }
  set allowPrerelease(value: boolean) { this.native.allowPrerelease = value; }
  on(event: 'error' | 'download-progress', listener: (event: any) => void) { return this.native.on(event, listener); }
  once(event: 'error', listener: (error: Error) => void) { return this.native.once(event, listener); }
  removeListener(event: 'download-progress', listener: (event: any) => void) { return this.native.removeListener(event, listener); }
  checkForUpdates() { return this.native.checkForUpdates(); }
  private progress(value: unknown) { (this.native as AppUpdater & { emit(event: string, value: unknown): void }).emit('download-progress', value); }
  private async full(reason: string) {
    this.method = 'windows-full'; this.backupFormat = undefined;
    await this.context.record('fallback', { reason, fromMethod: 'windows-delta', toMethod: this.method });
    await this.context.record('fallback-download-started', { method: this.method });
    await this.native.downloadUpdate();
    await this.context.record('fallback-download-finished', { method: this.method });
  }
  async downloadUpdate() {
    const { fromVersion, targetVersion, edition, roundId } = this.context;
    if (!this.source.windowsDeltaPublicKey) return this.full('no-delta-key');
    await plain(this.options.installDir);
    const receipt = await lstat(resolve(this.options.installDir, '.worka-install.ini')).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (!receipt) return this.full('transition-required');
    if (!receipt.isFile() || receipt.isSymbolicLink()) throw integrity();
    const origin = this.source.host === 'github.com' ? 'https://api.github.com' : `https://${this.source.host}`;
    const base = `${this.source.host === 'github.com' ? '' : '/api/v3'}/repos/${this.source.owner}/${this.source.repo}/releases`;
    const fetcher = this.options.fetcher ?? fetch, token = this.source.requiresAuth ? this.token : undefined;
    const release = JSON.parse((await bounded(await updateFetch(new URL(origin + base + '/tags/v' + targetVersion), origin, token, undefined, fetcher), 2 * 1024 * 1024)).toString('utf8'));
    if (!release || release.draft || release.prerelease || release.tag_name !== `v${targetVersion}` || !Array.isArray(release.assets)) throw integrity();
    const assets = release.assets as Asset[];
    const one = (name: string) => {
      const selected = assets.filter(asset => asset.name === name);
      if (selected.length !== 1) throw integrity();
      const asset = selected[0]!; let url: URL;
      try { url = new URL(asset.url); } catch { throw integrity(); }
      if (url.origin !== origin || !url.pathname.startsWith(base + '/assets/') || !/^\d+$/.test(url.pathname.slice((base + '/assets/').length))
        || url.username || url.password || url.hash || url.search || !Number.isSafeInteger(asset.size) || asset.size < 0) throw integrity();
      return asset;
    };
    const name = windowsDeltaManifestName(fromVersion, targetVersion, edition);
    if (!assets.some(asset => asset.name === name)) return this.full('no-matching-delta');
    const metadata = one(name);
    if (metadata.size > MAX_WINDOWS_DELTA_MANIFEST) throw integrity();
    const signed = await bounded(await updateFetch(new URL(metadata.url), origin, token, 'application/octet-stream', fetcher), MAX_WINDOWS_DELTA_MANIFEST);
    let manifest: WindowsDeltaManifest;
    try { manifest = parseSignedWindowsDelta(signed, this.source.windowsDeltaPublicKey, { baselineVersion: fromVersion, version: targetVersion, edition }); }
    catch { throw integrity(); }
    const asset = one(manifest.payload.asset);
    if (asset.size !== manifest.payload.size) throw integrity();
    const downloads = resolve(this.options.installDir + '.worka-downloads'), directory = resolve(downloads, roundId);
    await plain(directory);
    const payload = join(directory, 'payload.bin');
    const cached = await lstat(payload).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (cached) await this.context.record('cached-selected', { method: this.method, bytes: cached.size });
    // Do the expensive applicability pass while the old host is still live
    // and before the download boundary. Native code repeats it with writers
    // stopped; neither pass trusts a remembered version or receipt alone.
    try { await verifyWindowsDeltaBaseline({ installDir: this.options.installDir, root: this.options.root, manifest }); }
    catch (error) { if (error instanceof WindowsDeltaUnavailable) return this.full('baseline-unavailable'); throw error; }
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      if (cached) {
        if (!cached.isFile() || cached.isSymbolicLink() || cached.size !== asset.size || await hash(payload) !== manifest.payload.sha256) throw integrity();
      } else {
        await this.context.record('download-started', { method: this.method, bytes: asset.size });
        const response = await updateFetch(new URL(asset.url), origin, token, 'application/octet-stream', fetcher, 2 * 60 * 60_000);
        if (!response.body) throw integrity();
        let bytes = 0, reportedAt = 0; const digest = createHash('sha256');
        const count = new Transform({ transform: (chunk, _encoding, done) => {
          bytes += chunk.length; if (bytes > asset.size) return done(integrity()); digest.update(chunk);
          const now = Date.now();
          if (bytes === asset.size || now - reportedAt >= 250) { reportedAt = now; this.progress({ transferred: bytes, total: asset.size, percent: asset.size ? bytes / asset.size * 100 : 100 }); }
          done(null, chunk);
        } });
        await pipeline(Readable.fromWeb(response.body as any), count, createWriteStream(payload, { flags: 'wx', mode: 0o600 }));
        await flush(payload);
        await this.context.record('download-complete', { method: this.method, bytes, files: manifest.operations.length });
        if (bytes !== asset.size || digest.digest('hex') !== manifest.payload.sha256) throw integrity();
      }
      this.progress({ stage: 'verifying' });
      const files = await mkdtemp(join(directory, 'files-'));
      await stageWindowsDeltaPayload(payload, files, manifest);
      this.progress({ stage: 'preparing' });
      const prepared = await (this.options.prepareInstall ?? prepareWindowsDeltaInstall)({ installDir: this.options.installDir,
        root: this.options.root, roundId, parentPid: process.pid, manifest, stagedFiles: files });
      this.backupFormat = manifest.backupFormat;
      await this.context.record('files-staged', { method: this.method, files: manifest.operations.length, bytes: manifest.payload.size });
      this.launch = async () => { await prepared.launch(); this.options.quit(); };
    } catch (error) {
      if (error instanceof WindowsDeltaUnavailable) return await this.full('baseline-unavailable');
      throw error;
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
  async quitAndInstall() {
    if (this.method === 'windows-full') return this.native.quitAndInstall();
    if (!this.launch) throw new Error('Windows update has not been staged');
    await this.launch();
  }
}
