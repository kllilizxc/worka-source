import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, link, mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createInflateRaw } from 'node:zlib';
import { parse as parseYaml } from 'yaml';
import { newerVersion } from '../../../src/updates/sources';
import { AppUpdateUserError, GitHubUpdateAuthorizationRequired, type AppUpdateContext, type AppUpdateSource, type AppUpdater } from './app-updates';
import { assertRuntimeManifestPaths, normalizeRuntimeRelativePath, RuntimeManifestIntegrityError, stageDifferentialRuntime, type RuntimeManifest, type RuntimeManifestFile } from './versioned-runtime';

export interface SignedUpdate {
  version: string;
  edition: 'internal' | 'external';
  arch: 'arm64';
  tag: string;
  asset: string;
  sha512: string;
  size: number;
  shellSha256?: string;
  runtimeManifest?: { asset: string; sha512: string; size: number };
  files?: RuntimeManifestFile[];
}
export interface DifferentialUpdaterOptions {
  root: string;
  currentRuntime: string;
  currentShellSha256?: string | (() => Promise<string | undefined>);
  prepareRuntimeInstall: (runtimePath: string, manifest: SignedUpdate, runtimeManifest: RuntimeManifest) => Promise<PreparedAppInstall>;
}
export type PreparedAppInstall = (() => Promise<void>) | { launch(): Promise<void>; backupFormat?: number };
type Asset = { name: string; url: string; size: number };
type Release = { draft: boolean; prerelease: boolean; tag_name: string; assets: Asset[] };
const MAX_MANIFEST = 64 * 1024, MAX_RUNTIME_MANIFEST = 16 * 1024 * 1024, MAX_UPDATE = 2 * 1024 * 1024 * 1024;
const base64 = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(v) && Buffer.from(v, 'base64').toString('base64') === v;

function validateRuntimeManifestFiles(files: unknown, archiveSize?: number): files is RuntimeManifestFile[] {
  if (!Array.isArray(files) || !files.length) return false;
  const seen = new Set<string>();
  const ranges: Array<{ start: number; end: number }> = [];
  for (const item of files) {
    if (!item || typeof item !== 'object') return false;
    const entry = item as RuntimeManifestFile;
    let rel: string;
    try { rel = normalizeRuntimeRelativePath(entry.path); } catch { return false; }
    if (seen.has(rel)) return false;
    seen.add(rel);
    if (entry.link !== undefined) {
      if (typeof entry.link !== 'string' || !entry.link || ['sha256', 'size', 'mode', 'asset', 'zipOffset', 'zipSize', 'zipCompression'].some(key => key in entry)) return false;
      continue;
    }
    if (typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256) || !Number.isSafeInteger(entry.size) || entry.size! < 0 || entry.size! > MAX_UPDATE) return false;
    if (entry.mode !== undefined && entry.mode !== 0o755 && entry.mode !== 0o644) return false;
    if (entry.asset !== undefined && (typeof entry.asset !== 'string' || !/^[\w.-]+$/.test(entry.asset))) return false;
    if (entry.zipOffset !== undefined && (!Number.isSafeInteger(entry.zipOffset) || entry.zipOffset < 0)) return false;
    if (entry.zipSize !== undefined && (!Number.isSafeInteger(entry.zipSize) || entry.zipSize < 0 || entry.zipSize > MAX_UPDATE)) return false;
    if (entry.zipCompression !== undefined && entry.zipCompression !== 0 && entry.zipCompression !== 8) return false;
    if (entry.zipOffset !== undefined || entry.zipSize !== undefined || entry.zipCompression !== undefined) {
      if (entry.zipOffset === undefined || entry.zipSize === undefined || entry.zipCompression === undefined) return false;
      const end = entry.zipOffset + entry.zipSize;
      if (!Number.isSafeInteger(end) || (archiveSize !== undefined && end > archiveSize)
        || (entry.zipCompression === 0 && entry.zipSize !== entry.size) || (entry.zipCompression === 8 && entry.zipSize === 0)) return false;
      if (entry.zipSize) ranges.push({ start: entry.zipOffset, end });
    }
  }
  ranges.sort((a, b) => a.start - b.start);
  for (let i = 1; i < ranges.length; i++) if (ranges[i]!.start < ranges[i - 1]!.end) return false;
  try { assertRuntimeManifestPaths(files); } catch { return false; }
  return true;
}

/** Verify exact signed bytes, then validate every field before any asset is used. */
export function parseSignedUpdate(bytes: Uint8Array, publicKey: string, edition: 'internal' | 'external', version: string): SignedUpdate {
  if (bytes.byteLength > MAX_MANIFEST) throw new Error('Invalid update manifest');
  const envelope = JSON.parse(Buffer.from(bytes).toString('utf8'));
  if (!envelope || Object.keys(envelope).sort().join(',') !== 'payload,signature' || !base64(envelope.payload) || !base64(envelope.signature)) throw new Error('Invalid update signature envelope');
  const key = createPublicKey(publicKey);
  const payload = Buffer.from(envelope.payload, 'base64');
  if (key.asymmetricKeyType !== 'ed25519' || Buffer.from(envelope.signature, 'base64').length !== 64 || !verify(null, payload, key, Buffer.from(envelope.signature, 'base64'))) throw new Error('Invalid update signature');
  const value = JSON.parse(payload.toString('utf8')) as SignedUpdate;
  const allowedKeys = new Set(['arch', 'asset', 'edition', 'files', 'runtimeManifest', 'sha512', 'shellSha256', 'size', 'tag', 'version']);
  const requiredKeys = ['arch', 'asset', 'edition', 'sha512', 'size', 'tag', 'version'];
  if (!value || requiredKeys.some(k => !(k in value)) || Object.keys(value).some(k => !allowedKeys.has(k))
    || value.version !== version || !/^\d+\.\d+\.\d+$/.test(value.version) || value.tag !== `v${version}`
    || value.edition !== edition || value.arch !== 'arm64' || !/^Worka-[\w.-]+\.zip$/.test(value.asset)
    || !base64(value.sha512) || Buffer.from(value.sha512, 'base64').length !== 64
    || !Number.isSafeInteger(value.size) || value.size < 1 || value.size > MAX_UPDATE) throw new Error('Invalid signed update');
  if (value.shellSha256 !== undefined && (typeof value.shellSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.shellSha256))) throw new Error('Invalid signed shell hash');
  if (value.runtimeManifest !== undefined) {
    const rm = value.runtimeManifest;
    if (!rm || Object.keys(rm).sort().join(',') !== 'asset,sha512,size' || rm.asset !== 'worka-runtime-manifest.json'
      || !base64(rm.sha512) || Buffer.from(rm.sha512, 'base64').length !== 64
      || !Number.isSafeInteger(rm.size) || rm.size < 1 || rm.size > MAX_RUNTIME_MANIFEST) throw new Error('Invalid signed runtime manifest pointer');
  }
  if (value.files !== undefined && (!value.shellSha256 || !validateRuntimeManifestFiles(value.files, value.size))) throw new Error('Invalid inline runtime manifest');
  return value;
}

/** Verify a standalone Ed25519-signed `worka-runtime-manifest.json`. */
export function parseSignedRuntimeManifest(bytes: Uint8Array, publicKey: string, edition: 'internal' | 'external', version: string): RuntimeManifest {
  if (bytes.byteLength > MAX_RUNTIME_MANIFEST) throw new Error('Invalid runtime manifest');
  const envelope = JSON.parse(Buffer.from(bytes).toString('utf8'));
  if (!envelope || Object.keys(envelope).sort().join(',') !== 'payload,signature' || !base64(envelope.payload) || !base64(envelope.signature)) throw new Error('Invalid runtime signature envelope');
  const key = createPublicKey(publicKey);
  const payload = Buffer.from(envelope.payload, 'base64');
  if (key.asymmetricKeyType !== 'ed25519' || Buffer.from(envelope.signature, 'base64').length !== 64 || !verify(null, payload, key, Buffer.from(envelope.signature, 'base64'))) throw new Error('Invalid runtime signature');
  const value = JSON.parse(payload.toString('utf8')) as RuntimeManifest;
  if (!value || Object.keys(value).sort().join(',') !== 'arch,edition,files,format,shellSha256,tag,version'
    || value.format !== 1 || value.version !== version || value.tag !== `v${version}`
    || value.edition !== edition || value.arch !== 'arm64'
    || typeof value.shellSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.shellSha256)
    || !validateRuntimeManifestFiles(value.files)) throw new Error('Invalid signed runtime manifest');
  return value;
}

/** Explicit redirects prevent a private token from ever following a foreign origin. */
async function updateFetchResolved(url: URL, apiOrigin: string, token?: string, accept = 'application/vnd.github+json', fetcher: typeof fetch = fetch, timeoutMs = 60_000, range?: string): Promise<{ response: Response; url: URL }> {
  for (let count = 0; count < 6; count++) {
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error('Unsafe update URL');
    const headers: Record<string, string> = { accept, 'user-agent': 'Worka-Updater', ...(range ? { range } : {}) };
    if (token && url.origin === apiOrigin) headers.authorization = `Bearer ${token}`;
    const response = await fetcher(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location'); if (!location) throw new Error('Invalid update redirect');
      await response.body?.cancel(); url = new URL(location, url); continue;
    }
    if (!response.ok && !(range && response.status === 206)) throw new Error('Update download failed');
    return { response, url };
  }
  throw new Error('Too many update redirects');
}
export async function updateFetch(url: URL, apiOrigin: string, token?: string, accept = 'application/vnd.github+json', fetcher: typeof fetch = fetch, timeoutMs = 60_000, range?: string): Promise<Response> {
  return (await updateFetchResolved(url, apiOrigin, token, accept, fetcher, timeoutMs, range)).response;
}
async function readBounded(response: Response, limit: number): Promise<Buffer> {
  if (!response.body) throw new Error('Empty update response');
  const chunks: Uint8Array[] = []; let size = 0;
  for await (const chunk of Readable.fromWeb(response.body as any)) { size += chunk.length; if (size > limit) throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。'); chunks.push(chunk); }
  return Buffer.concat(chunks);
}
function oneAsset(release: Release, name: string, apiOrigin: string, base: string): Asset {
  const found = release.assets.filter(asset => asset.name === name);
  if (found.length !== 1) throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。');
  const asset = found[0]!; let url: URL; try { url = new URL(asset.url); } catch { throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。'); }
  if (url.origin !== apiOrigin || !url.pathname.startsWith(base + '/assets/') || !/^[0-9]+$/.test(url.pathname.slice((base + '/assets/').length)) || url.search || url.hash || url.username || url.password) throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。');
  return asset;
}
type RuntimeDownloadOptions = {
  entries: RuntimeManifestFile[]; staging: string; progress: (bytes: number) => void;
  release: Release; archive: Asset; archiveSize: number; origin: string; base: string;
  token?: string; fetcher: typeof fetch;
  onDownloadComplete?: (at: number) => Promise<void>;
};
type RangeGroup = { start: number; end: number; entries: RuntimeManifestFile[] };

/** Stream verified files out of bounded, coalesced ZIP ranges. */
async function downloadChangedRuntimeFiles(options: RuntimeDownloadOptions): Promise<void> {
  const { entries, staging, progress, release, archive, archiveSize, origin, base, token, fetcher } = options;
  const ranged: RuntimeManifestFile[] = [], standalone: Array<{ entry: RuntimeManifestFile; asset: Asset }> = [];
  for (const entry of entries) {
    const names = [...(entry.asset ? [entry.asset] : []), `runtime-${entry.sha256}`, entry.path.replaceAll('/', '__')];
    const match = names.find(name => release.assets.some(asset => asset.name === name));
    if (match) {
      const asset = oneAsset(release, match, origin, base);
      if (asset.size !== entry.size) throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。');
      standalone.push({ entry, asset });
    } else {
      // Earlier signed inventories without file transport metadata retain the
      // full ZIP path. Present but invalid signed ranges must stop this round.
      if (entry.zipOffset === undefined && entry.zipSize === undefined && entry.zipCompression === undefined) throw new Error('Runtime file transport unavailable');
      if (entry.zipOffset === undefined || entry.zipSize === undefined || !Number.isSafeInteger(entry.zipOffset + entry.zipSize)
        || entry.zipOffset + entry.zipSize > archiveSize || (entry.zipCompression !== 0 && entry.zipCompression !== 8)) throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。');
      ranged.push(entry);
    }
  }
  ranged.sort((a, b) => a.zipOffset! - b.zipOffset!);
  const groups: RangeGroup[] = [], empty: RuntimeManifestFile[] = [];
  for (const entry of ranged) {
    if (!entry.zipSize) { empty.push(entry); continue; }
    const start = entry.zipOffset!, end = start + entry.zipSize! - 1, previous = groups.at(-1);
    if (previous && start <= previous.end) throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。');
    // Include small ZIP-header gaps but cap the size of each combined request.
    if (previous && start - previous.end - 1 <= 4096 && end - previous.start + 1 <= 8 * 1024 * 1024) {
      previous.end = end; previous.entries.push(entry);
    } else groups.push({ start, end, entries: [entry] });
  }
  const workDir = await mkdtemp(join(staging, '.worka-ranges-'));
  const jobs: Array<() => Promise<void>> = [];
  let remainingDownloads = groups.length + standalone.length;
  const transferredToDisk = async (path: string) => {
    const handle = await open(path, 'r+');
    try { await handle.sync(); } finally { await handle.close(); }
    const at = Date.now();
    if (--remainingDownloads === 0) await options.onDownloadComplete?.(at);
  };
  async function writeVerified(entry: RuntimeManifestFile, input: Readable, compressed: boolean, networkFile = false) {
    const target = resolve(staging, normalizeRuntimeRelativePath(entry.path));
    await mkdir(dirname(target), { recursive: true });
    let size = 0; const hash = createHash('sha256');
    const check = new Transform({ transform(chunk, _encoding, callback) {
      size += chunk.length;
      if (size > entry.size!) return callback(new AppUpdateUserError('更新签名或制品校验失败，已停止更新。'));
      hash.update(chunk); callback(null, chunk);
    } });
    const output = createWriteStream(target, { flags: 'wx', mode: entry.mode ?? 0o644 });
    try {
      if (compressed) await pipeline(input, createInflateRaw(), check, output);
      else await pipeline(input, check, output);
    } catch (error) {
      if (typeof (error as NodeJS.ErrnoException).code === 'string' && (error as NodeJS.ErrnoException).code!.startsWith('Z_'))
        throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。');
      throw error;
    }
    if (entry.mode) await chmod(target, entry.mode);
    if (networkFile) await transferredToDisk(target);
    else { const file = await open(target, 'r+'); try { await file.sync(); } finally { await file.close(); } }
    if (size !== entry.size || hash.digest('hex') !== entry.sha256) throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。');
    progress(entry.zipSize ?? entry.size!);
  }
  const openRange = async (url: URL, group: RangeGroup) => {
    const range = `bytes=${group.start}-${group.end}`;
    const result = await updateFetchResolved(url, origin, token, 'application/octet-stream', fetcher, 10 * 60_000, range);
    const contentRange = result.response.headers.get('content-range');
    if (result.response.status !== 206) { await result.response.body?.cancel(); throw new Error('Update byte ranges unavailable'); }
    if (contentRange !== `bytes ${group.start}-${group.end}/${archiveSize}`) {
      await result.response.body?.cancel().catch(() => {}); throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。');
    }
    return result;
  };
  async function consumeGroup(group: RangeGroup, response: Response) {
    if (!response.body) throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。');
    const spool = join(workDir, randomUUID()); let bytes = 0;
    const count = new Transform({ transform(chunk, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > group.end - group.start + 1) return callback(new AppUpdateUserError('更新签名或制品校验失败，已停止更新。'));
      callback(null, chunk);
    } });
    try {
      await pipeline(Readable.fromWeb(response.body as any), count, createWriteStream(spool, { flags: 'wx', mode: 0o600 }));
      await transferredToDisk(spool);
      if (bytes !== group.end - group.start + 1) throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。');
      for (const entry of group.entries) {
        const start = entry.zipOffset! - group.start;
        await writeVerified(entry, createReadStream(spool, { start, end: start + entry.zipSize! - 1 }), entry.zipCompression === 8);
      }
    } finally { await rm(spool, { force: true }); }
  }
  try {
    for (const entry of empty) jobs.push(() => writeVerified(entry, Readable.from([]), entry.zipCompression === 8));
    for (const { entry, asset } of standalone) jobs.push(async () => {
      const response = await updateFetch(new URL(asset.url), origin, token, 'application/octet-stream', fetcher, 10 * 60_000);
      if (!response.body && entry.size !== 0) throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。');
      await writeVerified(entry, response.body ? Readable.fromWeb(response.body as any) : Readable.from([]), false, true);
    });
    // Follow the private release redirect only once, then reuse its short-lived asset URL.
    if (groups.length) {
      const first = groups.shift()!;
      const resolved = await openRange(new URL(archive.url), first);
      jobs.unshift(() => consumeGroup(first, resolved.response));
      for (const group of groups) jobs.push(async () => consumeGroup(group, (await openRange(resolved.url, group)).response));
    }
    let cursor = 0, failure: unknown;
    await Promise.all(Array.from({ length: Math.min(4, jobs.length) }, async () => {
      while (!failure && cursor < jobs.length) {
        const job = jobs[cursor++]!;
        try { await job(); } catch (error) {
          // A concurrent transport failure cannot mask authenticated content
          // corruption discovered by another in-flight download.
          if (!failure || error instanceof AppUpdateUserError) failure = error;
        }
      }
    }));
    if (failure) throw failure;
  } finally { await rm(workDir, { recursive: true, force: true }); }
}

/** Keep one random rollout group across launches; concurrent first checks converge. */
async function stagingGroup(directory: string): Promise<number> {
  const root = dirname(directory), path = join(root, 'app-update-staging-id');
  await mkdir(root, { recursive: true, mode: 0o700 });
  let id: string;
  try { id = await readFile(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const temporary = join(root, `.app-update-staging-${randomUUID()}`);
    try {
      await writeFile(temporary, randomUUID(), { mode: 0o600, flag: 'wx' });
      try { await link(temporary, path); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
    } finally { await rm(temporary, { force: true }); }
    id = await readFile(path, 'utf8');
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) throw new Error('Invalid update staging identifier');
  return parseInt(id.slice(-8), 16) / 0x100000000;
}
export class CustomAppUpdater extends EventEmitter implements AppUpdater {
  autoDownload = false; autoInstallOnAppQuit = false; allowPrerelease = false;
  method = 'mac-full';
  backupFormat?: number;
  private manifest?: SignedUpdate; private asset?: Asset; private release?: Release; private archive?: string; private launch?: () => Promise<void>;
  private readonly origin: string; private readonly base: string;
  constructor(
    readonly source: AppUpdateSource,
    readonly version: string | undefined,
    readonly currentVersion: string,
    readonly edition: 'internal' | 'external',
    readonly token: string | undefined,
    readonly directory: string,
    readonly prepareInstall: (archive: string, manifest: SignedUpdate) => Promise<PreparedAppInstall>,
    readonly fetcher: typeof fetch = fetch,
    readonly differential?: DifferentialUpdaterOptions,
    readonly context?: AppUpdateContext,
  ) {
    super(); this.origin = source.host === 'github.com' ? 'https://api.github.com' : `https://${source.host}`;
    this.base = `${source.host === 'github.com' ? '' : '/api/v3'}/repos/${source.owner}/${source.repo}/releases`;
    if (!source.requiresAuth) this.token = undefined;
  }
  private prepared(value: PreparedAppInstall) {
    this.launch = typeof value === 'function' ? value : () => value.launch();
    this.backupFormat = typeof value === 'function' ? undefined : value.backupFormat;
  }
  async checkForUpdates() {
    if (this.source.requiresAuth && !this.token) throw new GitHubUpdateAuthorizationRequired();
    if (!this.source.publicKey) throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。');
    const releaseUrl = new URL(`${this.origin}${this.base}/${this.version ? `tags/v${this.version}` : 'latest'}`);
    const release = JSON.parse((await readBounded(await updateFetch(releaseUrl, this.origin, this.token, undefined, this.fetcher), MAX_MANIFEST)).toString('utf8')) as Release;
    const version = this.version ?? String(release.tag_name).replace(/^v/, '');
    if (release.draft || release.prerelease || !/^\d+\.\d+\.\d+$/.test(version) || release.tag_name !== `v${version}` || !Array.isArray(release.assets)) throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。');
    const manifestAsset = oneAsset(release, 'worka-update-manifest.json', this.origin, this.base);
    const bytes = await readBounded(await updateFetch(new URL(manifestAsset.url), this.origin, this.token, 'application/octet-stream', this.fetcher), MAX_MANIFEST);
    let manifest: SignedUpdate;
    try { manifest = parseSignedUpdate(bytes, this.source.publicKey, this.edition, version); }
    catch { throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。'); }
    const asset = oneAsset(release, manifest.asset, this.origin, this.base);
    if (asset.size !== manifest.size) throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。');
    let included = true;
    // Accepted, pinned rounds continue even if a release is later suspended.
    if (!this.version && newerVersion(version, this.currentVersion)) {
      const metadataAsset = oneAsset(release, 'latest-mac.yml', this.origin, this.base);
      const metadata = parseYaml((await readBounded(await updateFetch(new URL(metadataAsset.url), this.origin, this.token, 'application/octet-stream', this.fetcher), MAX_MANIFEST)).toString('utf8'));
      if (!metadata || metadata.version !== version || (metadata.stagingPercentage != null && (!Number.isInteger(metadata.stagingPercentage) || metadata.stagingPercentage < 0 || metadata.stagingPercentage > 100))) throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。');
      const percentage = metadata.stagingPercentage ?? 100;
      included = percentage === 100 || (percentage > 0 && await stagingGroup(this.directory) < percentage / 100);
    }
    this.manifest = manifest; this.asset = asset; this.release = release;
    return { isUpdateAvailable: included && newerVersion(version, this.currentVersion), updateInfo: { version, workaEdition: manifest.edition } };
  }
  private async resolveRuntimeManifest(): Promise<RuntimeManifest | undefined> {
    if (!this.manifest || !this.release || !this.source.publicKey) return undefined;
    if (this.manifest.files && this.manifest.shellSha256) {
      return {
        format: 1,
        version: this.manifest.version,
        edition: this.manifest.edition,
        arch: this.manifest.arch,
        tag: this.manifest.tag,
        shellSha256: this.manifest.shellSha256,
        files: this.manifest.files,
      };
    }
    const pointer = this.manifest.runtimeManifest;
    const hasStandalone = pointer || this.release.assets.some(a => a.name === 'worka-runtime-manifest.json');
    if (!hasStandalone) return undefined;
    const rmAsset = oneAsset(this.release, 'worka-runtime-manifest.json', this.origin, this.base);
    if (pointer && rmAsset.size !== pointer.size) throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。');
    const bytes = await readBounded(await updateFetch(new URL(rmAsset.url), this.origin, this.token, 'application/octet-stream', this.fetcher), MAX_RUNTIME_MANIFEST);
    if (pointer && (bytes.byteLength !== pointer.size || createHash('sha512').update(bytes).digest('base64') !== pointer.sha512)) {
      throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。');
    }
    try {
      const parsed = parseSignedRuntimeManifest(bytes, this.source.publicKey, this.edition, this.manifest.version);
      if (this.manifest.shellSha256 && parsed.shellSha256 !== this.manifest.shellSha256) {
        throw new Error('Mismatched shellSha256');
      }
      if (!validateRuntimeManifestFiles(parsed.files, this.manifest.size)) throw new Error('Invalid signed ZIP range');
      return parsed;
    } catch {
      throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。');
    }
  }
  async downloadUpdate() {
    if (!this.manifest || !this.asset || !this.release) throw new Error('Update must be checked before download');
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    let fallback = false;
    if (this.differential) {
      try {
        const runtimeManifest = await this.resolveRuntimeManifest();
        if (runtimeManifest) {
          const localShellSha = typeof this.differential.currentShellSha256 === 'function'
            ? await this.differential.currentShellSha256()
            : this.differential.currentShellSha256;
          if (localShellSha && localShellSha === runtimeManifest.shellSha256) {
            this.method = 'mac-runtime';
            await this.context?.record('download-started', { method: this.method });
            const selectedAt = Date.now();
            const release = this.release;
            let reportedAt = Date.now();
            const staged = await stageDifferentialRuntime({
                root: this.differential.root,
                currentRuntime: this.differential.currentRuntime,
                manifest: runtimeManifest,
                onProgress: (transferred, total) => {
                  const now = Date.now();
                  if (transferred !== 0 && transferred !== total && now - reportedAt < 250) return;
                  reportedAt = now;
                  this.emit('download-progress', { transferred, total, percent: total ? transferred / total * 100 : 100 });
                },
                fetchChangedFiles: (entries, staging, progress) => downloadChangedRuntimeFiles({
                  entries, staging, progress, release, archive: this.asset!, archiveSize: this.manifest!.size,
                  origin: this.origin, base: this.base, token: this.token, fetcher: this.fetcher,
                  onDownloadComplete: at => this.context?.record('download-complete', { method: this.method }, at) ?? Promise.resolve(),
                }),
              });
              if (staged.downloadedFiles === 0) await this.context?.record('cached-selected', { method: this.method }, selectedAt);
              await this.context?.record('files-staged', { method: this.method, files: staged.downloadedFiles, clonedFiles: staged.clonedFiles, bytes: staged.downloadedBytes });
              this.emit('download-progress', { stage: 'verifying' });
              this.emit('download-progress', { stage: 'preparing' });
              try {
                this.prepared(await this.differential.prepareRuntimeInstall(staged.runtimePath, this.manifest, runtimeManifest));
              } catch (error) {
                if (error instanceof AppUpdateUserError) throw error;
                throw new AppUpdateUserError('更新安装准备失败，请检查安装位置并重试。');
              }
              this.archive = staged.runtimePath;
              return;
          }
          fallback = true;
          await this.context?.record('fallback', { reason: localShellSha ? 'shell-changed' : 'shell-unavailable', fromMethod: 'mac-runtime', toMethod: 'mac-full' });
        } else {
          fallback = true;
          await this.context?.record('fallback', { reason: 'runtime-manifest-missing', fromMethod: 'mac-runtime', toMethod: 'mac-full' });
        }
      } catch (error) {
        // A missing/inapplicable delta can use the accepted full release; a
        // failed integrity check must never be hidden by downloading another artifact.
        if (error instanceof AppUpdateUserError) throw error;
        if (error instanceof RuntimeManifestIntegrityError) throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。');
        fallback = true;
        await this.context?.record('fallback', { reason: 'runtime-unavailable', fromMethod: this.method, toMethod: 'mac-full' });
      }
    }
    this.method = 'mac-full';
    await this.context?.record(fallback ? 'fallback-download-started' : 'download-started', { method: this.method });
    const temporary = await mkdtemp(join(this.directory, 'download-')); const path = join(temporary, 'update.zip');
    try {
      const response = await updateFetch(new URL(this.asset.url), this.origin, this.token, 'application/octet-stream', this.fetcher, 2 * 60 * 60_000);
      if (!response.body) throw new Error('Empty update');
      const hash = createHash('sha512'); let size = 0; const expected = this.manifest.size;
      let reportedAt = Date.now();
      const report = () => {
        const now = Date.now();
        if (size !== expected && now - reportedAt < 250) return;
        reportedAt = now;
        this.emit('download-progress', { transferred: size, total: expected, percent: size / expected * 100 });
      };
      this.emit('download-progress', { transferred: 0, total: expected, percent: 0 });
      const counter = new Transform({ transform(chunk, _encoding, callback) { size += chunk.length; if (size > expected) return callback(new AppUpdateUserError('更新签名或制品校验失败，已停止更新。')); hash.update(chunk); report(); callback(null, chunk); } });
      await pipeline(Readable.fromWeb(response.body as any), counter, createWriteStream(path, { flags: 'wx', mode: 0o600 }));
      const handle = await open(path, 'r+'); try { await handle.sync(); } finally { await handle.close(); }
      await this.context?.record('download-complete', { method: this.method, bytes: size });
      if (fallback) await this.context?.record('fallback-download-finished', { method: this.method, bytes: size });
      this.emit('download-progress', { stage: 'verifying' });
      if (size !== expected || hash.digest('base64') !== this.manifest.sha512) throw new AppUpdateUserError('更新签名或制品校验失败，已停止更新。');
      this.emit('download-progress', { stage: 'preparing' });
      try { this.prepared(await this.prepareInstall(path, this.manifest)); } catch (error) { if (error instanceof AppUpdateUserError) throw error; throw new AppUpdateUserError('更新安装准备失败，请检查安装位置并重试。'); }
      await this.context?.record('files-staged', { method: this.method });
      this.archive = path; await rm(temporary, { recursive: true, force: true });
    } catch (error) { await rm(temporary, { recursive: true, force: true }); throw error; }
  }
  async quitAndInstall() { if (!this.archive || !this.manifest || !this.launch) throw new Error('Update is not downloaded'); await this.launch(); }
}
