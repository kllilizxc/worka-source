import { DesktopArchiveUploads } from './http/desktop-archive-upload';
import { NOTE_FILE_MAX_WIRE_BYTES } from '../sdk/runtime/src/note-file-reference';
import { readNotePicture, readNotePictureCompact, readNotePictureMetadata, saveNotePicture, validPictureMetadata } from './note-picture-store';
import { dispatchOwnerDesktop, NotificationReplyUnavailable, ownerConversationPorts, OwnerDesktopInputError } from './mobile-access/owner-desktops';
import { ownerWidgetPorts } from './mobile-access/owner-widget';
import { OWNER_DESKTOP_ROUTES } from './owner-desktop-contract';
import { pendingSystemNotifications } from './desktop-notifications';
import type { WorkaSource } from './worka-source-contract';
import type { ContentIdentity } from './content-identity';
import { WORKBENCH_BOOTSTRAP_PATH, type WorkbenchBootstrap } from './workbench-bootstrap';
import { isMobileOwnerOpening, parseOpeningClientHint, readOwnerDesktopOpening, renderOwnerOpening, type OwnerOpeningAccess } from './remote-access/owner-opening';
import { generationLocale } from './generation-locale';
import { HttpError } from './http/status-error';
import { contentDispositionAttachment } from './media-capabilities';
import { apiError } from './http/api-error';
import { isUntrustedWorkbenchDocument, untrustedHostPage } from './http/host-rejected-page';
import { ResourceChannels } from './resources/channel';
import { WorkbenchSessions, SESSION_PROTOCOL } from './workbench-session';
import { acceptWebSocket } from './websocket';
import type { Duplex } from 'node:stream';
import type { ResourceRegistry } from './resources/registry';
import type { ResourceRequest } from './resources/types';
import {byteRange} from "./http-range";
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createReadStream } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, resolve, relative, isAbsolute } from 'node:path';
import { createHash, timingSafeEqual } from 'node:crypto';
import { createGzip } from 'node:zlib';
import { usageHistorySources, type UsageExportProgress, type UsageExportStatus } from './usage-history-contract';
import { PERF_JANK_MAX_BODY_BYTES, parsePerfJankBatch } from './perf-jank-contract';
import { acceptsGzip, encodeResponse, encodingQuality } from './http-compression';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { CommittedVersions } from './resources/types';
import { WORKA_PROTOCOL_VERSION } from './protocol';
import { referenceImageAddress, referenceImageUpload } from './rpc/reference-image-schema';
import { isRpcMethod, validateRpcCall } from './rpc-methods';
import { injectNoteRuntime, injectRuntimeNoteLayout } from './runtime-layout';
import { NOTE_SNAPSHOT_ASSET } from './dom-snapshot-contract';
import { injectRuntimeSnapshot } from './runtime-snapshot';
import { injectRuntimeTheme } from './runtime-theme';
import { NOTE_RUNTIME_ROOT } from './note-runtime-contract';
import { MASCOT_PACK_ROOT, resolveMascotPackFile } from './mascot-packs';
import { currentNoteRuntimeVersion, resolveNoteRuntimeAsset, resolveNoteRuntimePack } from './note-runtime-assets';
import { deviceId, withDevice } from './core/request-origin';
import type { ThemeCatalog } from '@dsh-workbench/runtime/internal';

export { HttpError } from './http/status-error';

const ownerCookieRoutes = new Map<string, { GET?: string; POST?: string }>([
  ['/workbench/desktops', { GET: OWNER_DESKTOP_ROUTES.list, POST: OWNER_DESKTOP_ROUTES.create }],
  ['/workbench/desktop-notes', { GET: OWNER_DESKTOP_ROUTES.notes, POST: OWNER_DESKTOP_ROUTES.notes }],
  ['/workbench/note-widget', { POST: OWNER_DESKTOP_ROUTES.noteWidget }],
  ['/workbench/notifications-pending', { GET: OWNER_DESKTOP_ROUTES.notifications }],
  ['/workbench/notification-reply', { POST: OWNER_DESKTOP_ROUTES.reply }],
  ['/workbench/mascot', { POST: OWNER_DESKTOP_ROUTES.mascot }],
]);

export interface HttpService {
  sessionView?(session: import('./core/types').SessionRef): import('./protocol').SessionSummary;
  desktopTemplates?: Pick<import('./desktop-template').DesktopTemplates, 'withArchive'> & Partial<Pick<import('./desktop-template').DesktopTemplates, 'stageArchive' | 'readExportArchive'>>;
  exportUsageHistory?(options: import('./usage-history-contract').UsageHistoryOptions, signal: AbortSignal,
    onProgress?: (progress: UsageExportProgress) => void): AsyncIterable<string>;
  recordUsageEvent?(input: unknown, remote: boolean): Promise<unknown>;
  recordPerfJank?(input: unknown, remote: boolean): Promise<unknown>;
  core?: Pick<import('./core/store').CoreStore, 'getNote'> & Partial<Pick<import('./core/store').CoreStore, 'getLayout' | 'readRecord' | 'queryRecords' | 'getSession' | 'getExecutionReceipt' | 'listNotificationMetadataPage'>>;
  requireEngine?: () => import('./application/contracts').CodeEngine;
  referenceImages?: Pick<import('./reference-images').ReferenceImages, 'upload' | 'read'>;
  resources?: ResourceRegistry;
  workspaceRoot?: string;
  dataRoot?: string;
  dispatchCommitted?(method: string, input: Record<string, unknown>, signal?: AbortSignal, caller?: { kind: 'user'; device?: string; locale?: string }): Promise<{data: unknown; committedVersions: CommittedVersions}>;
  dispatch(method: string, input: Record<string, unknown>, caller?: { kind: 'user'; device?: string; locale?: string }, signal?: AbortSignal): Promise<unknown>;
  components?: {asset(id:string,path:string):Promise<string>};
  viewAsset(noteId: string, path: string): Promise<string>;
}

/** Same-origin browser entry, authenticated JSON calls, and resource stream. */
export class WorkbenchHttp {
  remoteOwner = false;
  private pwaManifestCache?: { mtimeMs: number; version?: string; integrity: ReadonlyMap<string, string> };
  private readonly desktopArchiveUploads = new DesktopArchiveUploads();
  /** Bounded, owner-only snapshots; never persisted or included in the archive. */
  private readonly usageExports = new Map<string, UsageExportStatus & { updatedAt: number }>();
  private noteRuntimeVersion() { return currentNoteRuntimeVersion(this.assets); }
  private staticAssetOrigin(): string | undefined {
    const raw = process.env.WORKA_STATIC_ASSET_ORIGIN?.trim();
    if (!raw) return undefined;
    try {
      const parsed = new URL(raw);
      return parsed.protocol === 'https:' || (parsed.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(parsed.hostname))
        ? parsed.origin + parsed.pathname.replace(/\/+$/, '')
        : undefined;
    } catch { return undefined; }
  }
  private async readPwaManifest(): Promise<{ version?: string; integrity: ReadonlyMap<string, string> }> {
    const manifestFile = resolve(this.assets, 'pwa-assets.json');
    try {
      const info = await stat(manifestFile);
      if (this.pwaManifestCache && this.pwaManifestCache.mtimeMs === info.mtimeMs) return this.pwaManifestCache;
      const raw = await readFile(manifestFile, 'utf8');
      const parsed = JSON.parse(raw) as { version?: string; assets?: Array<{ url?: string; sha256?: string }> };
      const map = new Map<string, string>();
      for (const item of parsed.assets ?? []) {
        if (typeof item?.url === 'string' && typeof item.sha256 === 'string' && /^[a-f0-9]{64}$/.test(item.sha256)) {
          map.set(item.url, `sha256-${Buffer.from(item.sha256, 'hex').toString('base64')}`);
        }
      }
      const version = typeof parsed.version === 'string' && /^[a-f0-9]{64}$/.test(parsed.version) ? parsed.version : undefined;
      this.pwaManifestCache = { mtimeMs: info.mtimeMs, version, integrity: map };
      return this.pwaManifestCache;
    } catch {
      return { integrity: new Map<string, string>() };
    }
  }
  private readAssetIntegrity(): Promise<ReadonlyMap<string, string>> {
    return this.readPwaManifest().then(item => item.integrity);
  }
  private async bootstrap(contentIdentity?: ContentIdentity): Promise<WorkbenchBootstrap> {
    const [runtimeVersion, pwaManifest] = await Promise.all([this.noteRuntimeVersion(), this.readPwaManifest()]);
    const staticOrigin = this.remoteOwner ? this.staticAssetOrigin() : undefined;
    return {
      version: 1,
      protocolVersion: WORKA_PROTOCOL_VERSION,
      workbench: {
        token: this.token,
        ...(this.sessionUpgrades && this.sessions ? { session: SESSION_PROTOCOL } : {}),
        ...(this.remoteOwner ? { remoteOwner: true, remotePeer: this.remotePeer } : {}),
        ...(runtimeVersion ? { noteRuntimeVersion: runtimeVersion } : {}),
        ...(pwaManifest.version ? { shellVersion: pwaManifest.version } : {}),
        ...(staticOrigin ? { staticAssetOrigin: staticOrigin } : {}),
        profileKey: createHash('sha256').update(JSON.stringify([this.service.dataRoot ?? this.assets, this.service.workspaceRoot ?? ''])).digest('hex'),
      },
      ...(this.source ? { source: this.source } : {}),
      // Only authenticated composition supplies the saved-content scope.
      ...(contentIdentity ? { contentIdentity } : {}),
      ...(this.themes ? { themes: this.themes() } : {}),
    };
  }
  remotePeer?: import('./remote-access/owner-peer').OwnerPeerConfig;
  /** Set by the authenticated composition; never taken from request headers. */
  source?: WorkaSource;
  ownerInstanceId?: string;
  viewOrigin?: () => string | undefined;
  get instanceId() { return this.ownerInstanceId ?? createHash('sha256').update(JSON.stringify([this.service.dataRoot ?? this.assets, this.service.workspaceRoot ?? ''])).digest('hex'); }
  private async sendNoteRuntime(request: IncomingMessage, response: ServerResponse, pathname: string) {
    const asset = await resolveNoteRuntimeAsset(this.assets, pathname);
    if (asset) {
      response.setHeader('Access-Control-Allow-Origin', '*');
      response.setHeader('Referrer-Policy', 'no-referrer');
      await sendFile(request, response, asset.file, undefined, undefined, { precompressed: true, immutable: true });
      return;
    }
    const pack = await resolveNoteRuntimePack(this.assets, pathname);
    if (!pack) { response.writeHead(404, { 'Cache-Control': 'no-store' }).end(); return; }
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Type', 'application/javascript');
    response.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    response.setHeader('ETag', pack.etag);
    response.setHeader('Vary', 'Accept-Encoding');
    const validators = request.headers['if-none-match'];
    if (typeof validators === 'string' && validators.split(',').some(value => value.trim() === '*' || value.trim().replace(/^W\//, '') === pack.etag.replace(/^W\//, ''))) {
      response.writeHead(304).end();
      return;
    }
    const acceptEncoding = typeof request.headers['accept-encoding'] === 'string' ? request.headers['accept-encoding'] : undefined;
    if (encodingQuality(acceptEncoding, 'br') > 0 && encodingQuality(acceptEncoding, 'br') >= encodingQuality(acceptEncoding, 'gzip')) {
      response.writeHead(200, { 'Content-Encoding': 'br', 'Content-Length': pack.br.length });
      response.end(request.method === 'HEAD' ? undefined : pack.br);
      return;
    }
    const encoded = await encodeResponse(pack.raw, 'application/javascript', acceptEncoding, 'asset');
    response.writeHead(200, encoded.headers);
    response.end(request.method === 'HEAD' ? undefined : encoded.body);
  }
  private async sendMedia(request: IncomingMessage, response: ServerResponse, capability: string) {
    if (!this.media) throw new HttpError(404, '媒体服务不可用');
    const file = await this.media.resolve(capability);
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'");
    if (file.download) response.setHeader('Content-Disposition', contentDispositionAttachment(file.download));
    await sendFile(request, response, file.path, undefined, file.mimeType);
  }
  private async sendComponent(request: IncomingMessage, response: ServerResponse, id: string, path: string, ancestors: string) {
    if (!this.service.components) throw new HttpError(404, '组件未安装');
    response.setHeader('Access-Control-Allow-Origin', '*');
    const file = path === NOTE_SNAPSHOT_ASSET ? resolve(this.assets, NOTE_SNAPSHOT_ASSET)
      : await this.service.components.asset(decodeRequestComponent(id), decodeRequestComponent(path || 'index.html'));
    response.setHeader('Content-Security-Policy', `sandbox allow-scripts allow-forms; frame-ancestors ${ancestors}`);
    await sendFile(request, response, file, (path || 'index.html') === 'index.html' ? html => injectRuntimeTheme(injectRuntimeSnapshot(html)) : undefined);
  }
  media?: Pick<import('./media-capabilities').MediaCapabilities, 'resolve'>;
  private clients = new Set<ServerResponse>();
  private readonly resourceChannels?: ResourceChannels;
  private readonly pulse: ReturnType<typeof setInterval>;
  constructor(
    readonly service: HttpService,
    readonly assets: string,
    readonly token: string,
    readonly maxBytes = NOTE_FILE_MAX_WIRE_BYTES,
    readonly nativeUrl?: (origin: string) => string,
    readonly trustedHosts: readonly string[] = [],
  ) {
    if (service.resources) {
      const channels = this.resourceChannels = new ResourceChannels(service.resources);
      this.sessions = new WorkbenchSessions({
        channels,
        createChannel: (id, device) => { channels.create({ workspace: this.service.workspaceRoot ?? this.assets, access: 'user', ...(device ? { device } : {}) }, id); },
        call: async (body, device, signal) => {
          try { return { status: 200, body: await this.executeApi(body, device, signal) }; }
          catch (error) { return apiError(error); }
        },
        greeting: () => this.themes ? [this.themesFrame()] : [],
        validDevice: value => deviceId(typeof value === 'string' ? value : undefined),
      });
    }
    for (const entry of trustedHosts) assertTrustedHost(entry);
    this.pulse = setInterval(() => {
      for (const client of this.clients) this.send(client, 'event: heartbeat\ndata: {}\n\n');
      this.sessions?.broadcast('event: heartbeat\ndata: {}\n\n');
    }, 25000);
    this.pulse.unref();
  }
  themes?: () => ThemeCatalog;
  publishThemes() {
    for (const client of this.clients) this.sendThemes(client);
    if (this.themes) this.sessions?.broadcast(this.themesFrame());
  }
  private themesFrame() { return `event: themes\ndata: ${JSON.stringify(this.themes!())}\n\n`; }
  private sendThemes(client: ServerResponse) {
    if (this.themes) this.send(client, this.themesFrame());
  }
  /** Set by a composition that routes `/workbench/session` upgrades here. */
  sessionUpgrades = false;
  private sessions?: WorkbenchSessions;
  /** OwnerGateway stamps the paired device on both HTTP and upgraded requests. */
  private pairedDevice(request: IncomingMessage) {
    return this.remoteOwner ? deviceId(request.headers['x-worka-device']) : undefined;
  }
  /** The live page connection: calls and resource events on one socket. */
  upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    try {
      const host = request.headers.host;
      if (!host || !isAllowedHost(host, this.trustedHosts)) throw new HttpError(403, '只接受本机或已授权的工作台地址');
      const origin = this.requestOrigin(request, host);
      if (requestUrl(request, origin).pathname !== '/workbench/session' || !this.sessions) throw new HttpError(404, '没有这个连接');
      this.checkOrigin(request, origin, true);
      const presented = request.headers.cookie?.split(';').map(value => value.trim()).find(value => value.startsWith('workbench_session='))?.slice('workbench_session='.length);
      if (typeof presented !== 'string' || !secureEqual(presented, this.token)) throw new HttpError(401, '工作台连接已过期，请刷新页面', 'authorization-expired');
      const accepted = acceptWebSocket(request, socket, head, { maxMessageBytes: this.maxBytes });
      if (accepted) this.sessions.attach(accepted, this.pairedDevice(request));
    } catch (error) {
      const { status } = apiError(error);
      socket.end(`HTTP/1.1 ${status} Refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    }
  }
  /** A write to a socket whose close event has not run yet must not become an uncaught throw. */
  private send(client: ServerResponse, data: string): void {
    try {
      client.write(data);
    } catch {
      this.clients.delete(client);
      client.destroy();
    }
  }
  async handle(request: IncomingMessage, response: ServerResponse, contentIdentity?: ContentIdentity, ownerOpening?: OwnerOpeningAccess): Promise<void> {
    let servingAsset = false;
    try {
      const host = request.headers.host;
      if (!host || !isAllowedHost(host, this.trustedHosts)) {
        if (host && isUntrustedWorkbenchDocument(request)) {
          const page = untrustedHostPage(request);
          response.writeHead(403, page.headers).end(page.body);
          request.resume();
          return;
        }
        throw new HttpError(403, '只接受本机或已授权的工作台地址');
      }
      const origin = this.requestOrigin(request, host);
      const url = requestUrl(request, origin);
      if (url.pathname.startsWith(MASCOT_PACK_ROOT)) {
        servingAsset = true;
        if (!['GET', 'HEAD'].includes(request.method ?? '')) throw new HttpError(405, '需要 GET 或 HEAD');
        const file = await resolveMascotPackFile(this.service.dataRoot, url.pathname, origin);
        if (!file) { response.writeHead(404, { 'Cache-Control': 'no-store' }).end(); return; }
        response.writeHead(200, file.headers).end(request.method === 'HEAD' ? undefined : file.body);
        return;
      }
      if (url.pathname.startsWith(NOTE_RUNTIME_ROOT)) {
        servingAsset = true;
        if (!['GET', 'HEAD'].includes(request.method ?? '')) throw new HttpError(405, '需要 GET 或 HEAD');
        await this.sendNoteRuntime(request, response, url.pathname); return;
      }
      const canonical = this.canonicalHost(host);
      // The interface lives on one loopback alias only. Note views are served from
      // the other alias so a widget never shares an origin with the API.
      // External hosts skip the alias swap and keep the note view in the opaque sandbox.
      if (canonical && (url.pathname === '/workbench' || url.pathname === '/workbench/')) {
        response.writeHead(302, { Location: `${origin.replace(host, canonical)}/workbench/${url.search}`, 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      if (url.pathname === '/workbench' || /^\/workbench\/notes\/[^/]+\/view$/.test(url.pathname)) {
        response.writeHead(302, { Location: `${url.pathname}/${url.search}` }); response.end(); return;
      }
      if (url.pathname === WORKBENCH_BOOTSTRAP_PATH) {
        if (request.method !== 'GET' || url.search) throw new HttpError(405, '需要启动信息请求');
        this.checkOrigin(request, origin, true);
        // The other loopback alias hosts note frames. They may never read the
        // host credential, even with a same-origin request to this endpoint.
        if (canonical) throw new HttpError(403, '请从工作台地址加载启动信息');
        const hint = parseOpeningClientHint(request);
        const [bootstrap, opening] = await Promise.all([
          this.bootstrap(contentIdentity),
          this.service.resources
            ? readOwnerDesktopOpening(
                this.service.resources,
                this.service.workspaceRoot ?? this.assets,
                hint.desktopId ?? null,
                {
                  signal: AbortSignal.timeout(900),
                  dispatch: this.service.dispatch.bind(this.service),
                  skipPictures: true,
                  skipCompactItems: true,
                  includeHomeSession: true,
                },
              ).catch(() => undefined)
            : Promise.resolve(undefined),
        ]);
        const payload = opening ? { ...bootstrap, opening } : bootstrap;
        const encoded = await encodeResponse(Buffer.from(JSON.stringify(payload)), 'application/json', request.headers['accept-encoding']);
        if (response.destroyed) return;
        response.setHeader('Content-Type', 'application/json; charset=utf-8');
        response.setHeader('Cache-Control', 'no-store');
        response.setHeader('X-Content-Type-Options', 'nosniff');
        response.setHeader('X-Frame-Options', 'DENY');
        response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        response.setHeader('X-Workbench-Token', this.token);
        response.setHeader('Set-Cookie', `workbench_session=${this.token}; Path=/workbench; HttpOnly; SameSite=Strict${origin.startsWith('https://') ? '; Secure' : ''}`);
        for (const [k, v] of Object.entries(encoded.headers)) response.setHeader(k, v);
        response.end(encoded.body);
        return;
      }
      if (url.pathname === '/workbench/' || url.pathname === '/workbench/offline-shell.html') {
        if (request.method !== 'GET') throw new HttpError(405, '需要 GET');
        this.checkOrigin(request, origin, false);
        const rawHtml = await readFile(resolve(this.assets, url.pathname.endsWith('offline-shell.html') ? 'offline-shell.html' : 'index.html'), 'utf8').catch(error => {
          if (error?.code === 'ENOENT') throw new HttpError(404, '启动资源尚未安装');
          throw error;
        });
        const requestedDesktop = url.pathname === '/workbench/' ? url.searchParams.get('desktop')?.trim() : undefined;
        const html = requestedDesktop && requestedDesktop.length <= 256
          ? rawHtml.replace('href="./manifest.webmanifest"', `href="./manifest.webmanifest?desktop=${encodeURIComponent(requestedDesktop)}"`)
          : rawHtml;
        response.setHeader('Content-Type', 'text/html; charset=utf-8');
        response.setHeader('Cache-Control', url.pathname.endsWith('offline-shell.html') ? 'private, no-cache' : 'no-store');
        response.setHeader('X-Content-Type-Options', 'nosniff');
        response.setHeader('X-Frame-Options', 'DENY');
        if (process.env.WORKA_DESKTOP === '1') response.setHeader('Content-Security-Policy', `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; connect-src 'self'; frame-src 'self' http://localhost:${this.portOf(host)} https:; object-src 'none'; base-uri 'self'`);
        if (url.pathname === '/workbench/' && this.remoteOwner && contentIdentity && ownerOpening && this.service.resources && isMobileOwnerOpening(request)) {
          const start = performance.now();
          const staticOrigin = this.staticAssetOrigin();
          const hint = parseOpeningClientHint(request);
          const targetDesktopParam = url.searchParams.get('desktop');
          const clientHasWarmPictures = Boolean(hint.warm && (!targetDesktopParam || !hint.desktopId || targetDesktopParam === hint.desktopId));
          const [desktop, assetIntegrity] = await Promise.all([
            readOwnerDesktopOpening(this.service.resources, this.service.workspaceRoot ?? this.assets,
              targetDesktopParam ?? hint.desktopId ?? null, {
                ...ownerOpening,
                dataRoot: this.service.dataRoot,
                dispatch: this.service.dispatch.bind(this.service),
                skipPictures: clientHasWarmPictures,
                preferredScheme: hint.scheme,
                includeHomeSession: true,
                core: this.service.core?.readRecord && this.service.core.queryRecords
                  ? { readRecord: this.service.core.readRecord.bind(this.service.core), queryRecords: this.service.core.queryRecords.bind(this.service.core) }
                  : undefined,
              }).catch(() => undefined),
            staticOrigin ? this.readAssetIntegrity() : Promise.resolve(undefined),
          ]);
          if (ownerOpening.signal.aborted || response.destroyed) return;
          if (desktop) {
            const bootstrap = await this.bootstrap(contentIdentity);
            if (ownerOpening.signal.aborted || response.destroyed) return;
            const cspOrigin = staticOrigin ? ` ${new URL(staticOrigin).origin}` : '';
            if (process.env.WORKA_DESKTOP === '1' && cspOrigin) {
              response.setHeader('Content-Security-Policy', `default-src 'self'; script-src 'self'${cspOrigin}; style-src 'self' 'unsafe-inline'${cspOrigin}; img-src 'self' data: blob: https:; font-src 'self' data:${cspOrigin}; connect-src 'self'${cspOrigin}; frame-src 'self' http://localhost:${this.portOf(host)} https:; object-src 'none'; base-uri 'self'`);
            }
            const body = Buffer.from(renderOwnerOpening(html, { desktop, bootstrap }, staticOrigin ? { staticAssetOrigin: staticOrigin, assetIntegrity } : undefined));
            const encoded = await encodeResponse(body, 'text/html', request.headers['accept-encoding'], 'asset');
            if (ownerOpening.signal.aborted || response.destroyed) return;
            response.setHeader('Server-Timing', `owner-opening;dur=${Math.round(performance.now()-start)}`);
            response.writeHead(200, encoded.headers).end(encoded.body);
            return;
          }
        }
        response.end(html);
        return;
      }
      // Narrow cookie-bound catalog for native owner navigation. No generic RPC,
      // credential export or CORS grant; the public gateway still owns admission.
      const ownerRoutes = ownerCookieRoutes.get(url.pathname);
      if (ownerRoutes) {
        this.checkOrigin(request, origin, true);
        const route = request.method === 'GET' || request.method === 'POST' ? ownerRoutes[request.method] : undefined;
        if (url.search || !route) throw new HttpError(405, '桌面请求方式无效');
        const cookies = (request.headers.cookie ?? '').split(';').map(value => value.trim()).filter(value => value.startsWith('workbench_session='));
        if (cookies.length !== 1 || !secureEqual(cookies[0]!.slice('workbench_session='.length), this.token)) throw new HttpError(401, '请重新打开桌面');
        const abort = new AbortController();
        const disconnected = () => abort.abort(); response.once('close', disconnected);
        try {
          let input: unknown = {};
          if (request.method === 'POST') {
            if (request.headers.origin !== origin || !request.headers['content-type']?.startsWith('application/json')) throw new HttpError(403, '需要同源 JSON 请求');
            const length = request.headers['content-length'];
            const bodyLimit = route === OWNER_DESKTOP_ROUTES.reply ? 32768 : 4096;
            if (typeof length === 'string' && /^\d+$/.test(length) && Number(length) > bodyLimit) throw new HttpError(413, '请求内容过大');
            input = requestJson((await readCatalogBody(request, abort.signal, bodyLimit)).toString('utf8'));
          }
          const core = this.service.core;
          const result = await dispatchOwnerDesktop(route, input, {
            instanceId: this.instanceId,
            ...ownerConversationPorts(this.service),
            ...ownerWidgetPorts(this.service, { viewOrigin: this.viewOrigin, themes: this.themes }),
            list: signal => this.service.dispatch('desktop.list', {}, { kind: 'user' }, signal) as Promise<import('./owner-desktop-contract').OwnerDesktopEntry[]>,
            create: (name, signal) => this.service.dispatch('desktop.create', { name }, { kind: 'user' }, signal) as Promise<{ id: string }>,
            notifications: signal => core?.listNotificationMetadataPage && core.readRecord && core.getSession && core.getNote
              ? pendingSystemNotifications({
                  getNote: core.getNote.bind(core),
                  getSession: core.getSession.bind(core),
                  listNotificationMetadataPage: core.listNotificationMetadataPage.bind(core),
                  readRecord: core.readRecord.bind(core),
                }, signal)
              : Promise.resolve([]),
          }, abort.signal);
          response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); response.end(JSON.stringify(result));
        } catch (error) {
          if (error instanceof OwnerDesktopInputError || error instanceof NotificationReplyUnavailable) throw new HttpError(error.code, error.message);
          throw error;
        } finally { response.off('close', disconnected); }
        return;
      }
      if (url.pathname === '/workbench/native') {
        this.checkOrigin(request, origin, true);
        if (request.method !== 'GET') throw new HttpError(405, '需要 GET');
        const cookie = request.headers.cookie?.split(';').map(value => value.trim()).find(value => value.startsWith('workbench_session='))?.slice('workbench_session='.length);
        if (!cookie || !secureEqual(cookie, this.token)) throw new HttpError(401, '工作台连接已过期，请刷新页面', 'authorization-expired');
        if (!this.nativeUrl) throw new HttpError(503, '宿主没有提供原生会话入口');
        const native = new URL(this.nativeUrl(origin));
        response.writeHead(303, { Location: native.href, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
        response.end();
        return;
      }
      if (url.pathname === '/workbench/usage-history/export' || url.pathname === '/workbench/usage-history/events'
        || url.pathname === '/workbench/usage-history/progress') {
        this.checkOrigin(request, origin, true);
        const directLocal = isLoopbackHostname(new URL(origin).hostname)
          && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress ?? '')
          && !Object.keys(request.headers).some(name => name === 'forwarded' || name.startsWith('x-forwarded-') || name === 'x-real-ip');
        if (canonical || !(this.remoteOwner ? contentIdentity : directLocal)) throw new HttpError(403, '需要工作台主人权限');
        if (request.method !== 'POST' || url.search) throw new HttpError(405, '需要 POST');
        const exporting = url.pathname.endsWith('/export');
        const progressRequest = url.pathname.endsWith('/progress');
        const form = exporting && request.headers['content-type']?.split(';')[0] === 'application/x-www-form-urlencoded';
        if (form && request.headers.origin !== origin) throw new HttpError(403, '请求来源不匹配');
        if (!form && !request.headers['content-type']?.startsWith('application/json')) throw new HttpError(415, '需要 JSON 请求');
        const token = request.headers['x-workbench-token'];
        if (!form && (typeof token !== 'string' || !secureEqual(token, this.token))) throw new HttpError(401, '工作台连接已过期，请刷新页面');
        const controller = new AbortController();
        const disconnected = () => { if (!response.writableEnded) controller.abort(); };
        response.once('close', disconnected);
        try {
          const body = (await readCatalogBody(request, controller.signal)).toString('utf8');
          let input: unknown;
          if (form) {
            const fields = new URLSearchParams(body);
            // The owner gateway reissues this header after admitting the device, including after a tunnel restart.
            const formCredential = this.remoteOwner ? token : fields.get('token');
            if (typeof formCredential !== 'string' || !secureEqual(formCredential, this.token)) throw new HttpError(401, '工作台连接已过期，请刷新页面');
            input = { range: fields.get('range'), includeText: fields.get('includeText') === 'true' };
          } else input = requestJson(body);
          if (progressRequest || exporting) {
            // A progress ID is a per-export correlation value, not an authorization credential.
            // The same owner and session-token checks protect both endpoints.
            const rawJobId = isRecord(input) ? input.jobId : undefined;
            if ((progressRequest || rawJobId !== undefined)
              && (typeof rawJobId !== 'string' || !/^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(rawJobId)))
              throw new HttpError(400, '导出标识无效');
            const jobId = typeof rawJobId === 'string' ? rawJobId : undefined;
            const now = Date.now();
            for (const [id, saved] of this.usageExports) {
              if (saved.state !== 'running' && now - saved.updatedAt > 120_000) this.usageExports.delete(id);
            }
            if (progressRequest) {
              const saved = this.usageExports.get(jobId as string);
              if (!saved) throw new HttpError(404, '导出进度不可用');
              const { updatedAt: _updatedAt, ...status } = saved;
              response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(JSON.stringify(status));
              return;
            }
            if (!isRecord(input) || (input.range !== 'all' && input.range !== 'week') || typeof input.includeText !== 'boolean')
              throw new HttpError(400, '导出选项无效');
            if (!this.service.exportUsageHistory) throw new HttpError(503, '使用历史不可用');
            if (jobId && this.usageExports.has(jobId)) throw new HttpError(409, '导出标识已在使用');
            if (jobId && [...this.usageExports.values()].filter(saved => saved.state === 'running').length >= 4)
              throw new HttpError(429, '同时导出的任务过多');
            if (this.usageExports.size >= 32) {
              for (const [id, saved] of this.usageExports) {
                if (saved.state !== 'running') this.usageExports.delete(id);
                if (this.usageExports.size < 32) break;
              }
            }
            const status: UsageExportStatus & { updatedAt: number } = {
              state: 'running', source: null, completedSources: 0, sourceEvents: 0, updatedAt: now,
            };
            if (jobId) this.usageExports.set(jobId, status);
            const onProgress = jobId ? (next: UsageExportProgress) => Object.assign(status, next, { updatedAt: Date.now() }) : undefined;
            const archive = this.service.exportUsageHistory({ range: input.range, includeText: input.includeText }, controller.signal, onProgress);
            response.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Disposition': 'attachment; filename="worka-usage-history.jsonl.gz"',
              'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
            let sourceFailed = false;
            async function* observedArchive() {
              try { yield* archive; }
              catch (error) { if (!controller.signal.aborted) sourceFailed = true; throw error; }
            }
            try {
              // A completed source is not proof that gzip transfer or local file saving succeeded.
              await pipeline(Readable.from(observedArchive()), createGzip({ level: 1 }), response, { signal: controller.signal });
              Object.assign(status, { state: 'completed', source: null, completedSources: usageHistorySources.length, updatedAt: Date.now() });
            } catch (error) {
              // Pipeline destroys the response on a source error, which fires
              // close and aborts the controller too. Preserve the original cause.
              Object.assign(status, { state: sourceFailed || !controller.signal.aborted ? 'failed' : 'cancelled', updatedAt: Date.now() });
              throw error;
            }
            return;
          }
          if (!this.service.recordUsageEvent) throw new HttpError(503, '使用历史不可用');
          await this.service.recordUsageEvent(input, this.remoteOwner);
          response.writeHead(204, { 'Cache-Control': 'no-store' }).end();
        } finally { response.off('close', disconnected); }
        return;
      }
      if (url.pathname === '/workbench/perf-jank') {
        this.checkOrigin(request, origin, true);
        const directLocal = isLoopbackHostname(new URL(origin).hostname)
          && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress ?? '')
          && !Object.keys(request.headers).some(name => name === 'forwarded' || name.startsWith('x-forwarded-') || name === 'x-real-ip');
        if (canonical || !(this.remoteOwner ? contentIdentity : directLocal)) throw new HttpError(403, '需要工作台主人权限');
        if (request.method !== 'POST' || url.search) throw new HttpError(405, '需要 POST');
        if (!request.headers['content-type']?.startsWith('application/json')) throw new HttpError(415, '需要 JSON 请求');
        const token = request.headers['x-workbench-token'];
        if (typeof token !== 'string' || !secureEqual(token, this.token)) throw new HttpError(401, '工作台连接已过期，请刷新页面', 'authorization-expired');
        const controller = new AbortController();
        const disconnected = () => { if (!response.writableEnded) controller.abort(); };
        response.once('close', disconnected);
        try {
          const body = (await readCatalogBody(request, controller.signal, PERF_JANK_MAX_BODY_BYTES)).toString('utf8');
          const input = requestJson(body);
          const events = parsePerfJankBatch(input);
          if (!events) throw new HttpError(400, '性能日志格式无效');
          if (!this.service.recordPerfJank) throw new HttpError(503, '性能日志不可用');
          await this.service.recordPerfJank({ events }, this.remoteOwner);
          response.writeHead(204, { 'Cache-Control': 'no-store' }).end();
        } finally { response.off('close', disconnected); }
        return;
      }
      if (url.pathname === '/workbench/desktops/export-zip') {
        this.checkOrigin(request, origin, true);
        if (canonical) throw new HttpError(403, '请从工作台地址导出桌面');
        const token = request.headers['x-workbench-token'];
        if (typeof token !== 'string' || !secureEqual(token, this.token)) throw new HttpError(401, '工作台连接已过期，请刷新页面', 'authorization-expired');
        if (request.method !== 'GET') throw new HttpError(405, '需要 GET');
        if (!this.service.desktopTemplates?.readExportArchive) throw new HttpError(503, '桌面导出尚未就绪');
        const downloadId = url.searchParams.get('downloadId') ?? '';
        const archive = this.service.desktopTemplates.readExportArchive(downloadId);
        const controller = new AbortController();
        const disconnected = () => { if (!response.writableEnded) controller.abort(); };
        response.once('close', disconnected);
        try {
          response.writeHead(200, {
            'Content-Type': 'application/zip',
            'Content-Length': String(archive.size),
            'Content-Disposition': `attachment; filename="${encodeURIComponent(archive.name)}"`,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          await pipeline(createReadStream(archive.path), response, { signal: controller.signal }).catch(error => {
            if (!controller.signal.aborted) throw error;
          });
        } finally { response.off('close', disconnected); }
        return;
      }
      if (url.pathname === '/workbench/desktops/import-zip' || url.pathname === '/workbench/desktops/stage-zip') {
        this.checkOrigin(request, origin, true);
        if (canonical) throw new HttpError(403, '请从工作台地址导入桌面');
        const token = request.headers['x-workbench-token'];
        if (typeof token !== 'string' || !secureEqual(token, this.token)) throw new HttpError(401, '工作台连接已过期，请刷新页面', 'authorization-expired');
        if (!this.service.desktopTemplates) throw new HttpError(503, '桌面导入尚未就绪');
        const stageOnly = url.pathname === '/workbench/desktops/stage-zip';
        if (stageOnly && !this.service.desktopTemplates.stageArchive) throw new HttpError(503, '桌面导入尚未就绪');
        const controller = new AbortController();
        const disconnected = () => { if (!response.writableEnded) controller.abort(new Error('浏览器连接已断开')); };
        response.once('close', disconnected);
        try {
          const locale = typeof request.headers['x-worka-locale'] === 'string' ? request.headers['x-worka-locale'] : undefined;
          const payload = await this.desktopArchiveUploads.run(request, url, controller.signal, async (bytes, requestId) =>
            stageOnly
              ? { ok: true, data: await this.service.desktopTemplates!.stageArchive!(bytes, requestId, controller.signal) }
              : this.service.desktopTemplates!.withArchive(bytes, requestId, address => this.executeApi({
                  protocolVersion: WORKA_PROTOCOL_VERSION, locale, method: 'desktop.import',
                  input: { url: address, requestId, interactive: true, chooseNotes: true },
                }, deviceId(request.headers['x-worka-device']), controller.signal)));
          if (!response.destroyed) await json(request, response, 200, payload);
        } finally { response.off('close', disconnected); }
        return;
      }
      if (url.pathname === '/workbench/note-pictures/batch') {
        this.checkOrigin(request, origin, true);
        const presented = request.headers['x-workbench-token'];
        if (typeof presented !== 'string' || !secureEqual(presented, this.token)) throw new HttpError(401, '工作台连接已过期，请刷新页面', 'authorization-expired');
        if (!this.service.dataRoot || !this.service.core) throw new HttpError(503, '图片存储尚未就绪');
        if (request.method !== 'POST' || !request.headers['content-type']?.startsWith('application/json')) throw new HttpError(405, '需要 JSON POST');
        const controller = new AbortController();
        const disconnected = () => { if (!response.writableEnded) controller.abort(); };
        response.once('close', disconnected);
        try {
          const body = requestJson((await readCatalogBody(request, controller.signal)).toString('utf8'));
          if (!isRecord(body) || typeof body.theme !== 'string' || !body.theme || body.theme.length > 256
            || !Array.isArray(body.noteIds) || body.noteIds.length > 64
            || body.noteIds.some(id => typeof id !== 'string' || !id || id.length > 256)) {
            throw new HttpError(400, '批量图片参数无效');
          }
          const theme = body.theme;
          const knownCapturedAt = isRecord(body.knownCapturedAt) ? body.knownCapturedAt : undefined;
          const knownWidths = isRecord(body.knownWidths) ? body.knownWidths : undefined;
          const uniqueIds = [...new Set(body.noteIds as string[])];
          const dataRoot = this.service.dataRoot;
          const core = this.service.core;
          const fallbackTheme = theme.endsWith(':mobile') ? theme.slice(0, -':mobile'.length) : undefined;
          const results = await Promise.all(uniqueIds.map(async noteId => {
            if (!await core.getNote(noteId)) return undefined;
            const clientCapturedAt = typeof knownCapturedAt?.[noteId] === 'number' && Number.isFinite(knownCapturedAt[noteId]) ? knownCapturedAt[noteId] : undefined;
            const clientWidth = typeof knownWidths?.[noteId] === 'number' && Number.isFinite(knownWidths[noteId]) ? knownWidths[noteId] : undefined;
            if (clientCapturedAt !== undefined) {
              const meta = await readNotePictureMetadata(dataRoot, noteId, theme)
                .catch(() => fallbackTheme ? readNotePictureMetadata(dataRoot, noteId, fallbackTheme) : undefined)
                .catch(() => undefined);
              if (!meta) return [noteId, null] as const;
              const widthUpgradeNeeded = fallbackTheme !== undefined && (clientWidth ?? 0) <= 312 && meta.width > 312;
              if (meta.capturedAt <= clientCapturedAt && !widthUpgradeNeeded) {
                return [noteId, { unchanged: true as const, metadata: meta }] as const;
              }
            }
            const picture = await readNotePictureCompact(dataRoot, noteId, theme)
              .catch(() => fallbackTheme ? readNotePictureCompact(dataRoot, noteId, fallbackTheme) : undefined)
              .catch(() => undefined);
            if (!picture) return [noteId, null] as const;
            return [noteId, picture] as const;
          }));
          let totalBytes = 0;
          const pictures: Record<string, { metadata: unknown; imageBase64?: string; mime?: string; unchanged?: true } | null> = {};
          for (const item of results) {
            if (!item) continue;
            const [noteId, value] = item;
            if (value && 'imageBase64' in value && typeof value.imageBase64 === 'string') {
              totalBytes += value.imageBase64.length;
              if (totalBytes > 12 * 1024 * 1024) break;
            }
            pictures[noteId] = value;
          }
          if (!response.destroyed) await json(request, response, 200, { ok: true, data: { pictures } });
        } finally { response.off('close', disconnected); }
        return;
      }
      if (url.pathname === '/workbench/note-pictures') {
        this.checkOrigin(request, origin, true);
        const presented = request.headers['x-workbench-token'];
        if (typeof presented !== 'string' || !secureEqual(presented, this.token)) throw new HttpError(401, '工作台连接已过期，请刷新页面', 'authorization-expired');
        if (!this.service.dataRoot || !this.service.core) throw new HttpError(503, '图片存储尚未就绪');
        const noteId = url.searchParams.get('noteId') ?? '', theme = url.searchParams.get('theme') ?? '';
        if (!noteId || noteId.length > 256 || !theme || theme.length > 256 || [...url.searchParams.keys()].some(key => key !== 'noteId' && key !== 'theme')) throw new HttpError(400, '图片地址无效');
        const exists = async () => Boolean(await this.service.core!.getNote(noteId));
        if (request.method === 'GET') {
          if (!await exists()) throw new HttpError(404, '便笺不存在');
          const fallbackTheme = theme.endsWith(':mobile') ? theme.slice(0, -':mobile'.length) : undefined;
          const wantsWebp = typeof request.headers.accept === 'string' && /\bimage\/webp\b/i.test(request.headers.accept);
          if (wantsWebp) {
            const compact = await readNotePictureCompact(this.service.dataRoot, noteId, theme)
              .catch(() => fallbackTheme ? readNotePictureCompact(this.service.dataRoot!, noteId, fallbackTheme) : undefined)
              .catch(() => undefined);
            if (!compact) { response.writeHead(204, { 'Cache-Control': 'no-store' }); response.end(); return; }
            const bytes = Buffer.from(compact.imageBase64, 'base64');
            response.writeHead(200, { 'Content-Type': compact.mime, 'Content-Length': String(bytes.length), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Worka-Picture': encodeURIComponent(JSON.stringify(compact.metadata)) });
            response.end(bytes); return;
          }
          const picture = await readNotePicture(this.service.dataRoot, noteId, theme)
            .catch(() => fallbackTheme ? readNotePicture(this.service.dataRoot!, noteId, fallbackTheme) : undefined)
            .catch(() => undefined);
          if (!picture) { response.writeHead(204, { 'Cache-Control': 'no-store' }); response.end(); return; }
          response.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Worka-Picture': encodeURIComponent(JSON.stringify(picture.metadata)) });
          response.end(picture.bytes); return;
        }
        if (request.method !== 'PUT') throw new HttpError(405, '需要 PUT 或 GET');
        if (request.headers.origin !== origin || !['image/png', 'image/webp'].includes(request.headers['content-type'] ?? '')) throw new HttpError(403, '需要同源 PNG 请求');
        const header = request.headers['x-worka-picture'];
        if (typeof header !== 'string' || header.length > 8192) throw new HttpError(400, '图片元数据无效');
        let metadata: unknown;
        try { metadata = JSON.parse(decodeURIComponent(header)); } catch { throw new HttpError(400, '图片元数据无效'); }
        if (!validPictureMetadata(metadata)) throw new HttpError(400, '图片元数据无效');
        const limit = 4 * 1024 * 1024;
        if (Number(request.headers['content-length']) > limit) throw new HttpError(413, '图片超过 4 MiB');
        const chunks: Buffer[] = []; let size = 0;
        for await (const chunk of request.iterator({ destroyOnReturn: false })) {
          size += chunk.length; if (size > limit) throw new HttpError(413, '图片超过 4 MiB'); chunks.push(Buffer.from(chunk));
        }
        if (response.destroyed) return;
        const saved = await saveNotePicture(this.service.dataRoot, noteId, theme, metadata, Buffer.concat(chunks), exists);
        if (!response.destroyed) await json(request, response, 200, { ok: true, data: { saved } });
        return;
      }
      const referenceImage = /^\/workbench\/reference-images\/([a-f0-9-]{36})$/i.exec(url.pathname);
      if (referenceImage) {
        this.checkOrigin(request, origin, true);
        const presented = request.headers['x-workbench-token'];
        if (typeof presented !== 'string' || !secureEqual(presented, this.token)) throw new HttpError(401, '工作台连接已过期，请刷新页面', 'authorization-expired');
        if (!this.service.referenceImages) throw new HttpError(503, '引用截图存储尚未就绪');
        const assetId = `reference-image:${referenceImage[1]}`;
        if (request.method === 'GET') {
          const address = referenceImageAddress.parse(Object.fromEntries(url.searchParams));
          const result = await this.service.referenceImages.read({ desktopId: address.desktopId, sessionId: address.sessionId }, address.referenceId, assetId);
          response.writeHead(200, { 'Content-Type': result.image.mediaType, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
          response.end(result.bytes); return;
        }
        if (request.method !== 'PUT') throw new HttpError(405, '需要 PUT 或 GET');
        if (!['image/png', 'image/jpeg'].includes(request.headers['content-type'] ?? '')) throw new HttpError(415, '需要 PNG 或 JPEG 截图');
        const header = request.headers['x-worka-image-metadata'];
        if (typeof header !== 'string' || header.length > 8192) throw new HttpError(400, '引用截图元数据无效');
        const metadata = referenceImageUpload.parse(requestJson(decodeRequestComponent(header)));
        const limit = 4 * 1024 * 1024;
        if (Number(request.headers['content-length']) > limit) throw new HttpError(413, '引用截图超过 4 MiB');
        const chunks: Buffer[] = []; let size = 0;
        for await (const chunk of request.iterator({ destroyOnReturn: false })) {
          size += chunk.length;
          if (size > limit) throw new HttpError(413, '引用截图超过 4 MiB');
          chunks.push(Buffer.from(chunk));
        }
        if (response.destroyed) return;
        const data = await this.service.referenceImages.upload({ desktopId: metadata.desktopId, sessionId: metadata.sessionId }, metadata.referenceId, assetId, metadata.capturedAt, Buffer.concat(chunks));
        if (!response.destroyed) await json(request, response, 200, { ok: true, data });
        return;
      }
      if (url.pathname === '/workbench/api' || url.pathname === '/workbench/events') {
        this.checkOrigin(request, origin, true);
        const presented = url.pathname.endsWith('/events')
          ? request.headers.cookie?.split(';').map(value => value.trim()).find(value => value.startsWith('workbench_session='))?.slice('workbench_session='.length)
          : request.headers['x-workbench-token'];
        if (typeof presented !== 'string' || !secureEqual(presented, this.token)) throw new HttpError(401, '工作台连接已过期，请刷新页面', 'authorization-expired');
        if (url.pathname.endsWith('/events')) {
          if (request.method !== 'GET') throw new HttpError(405, '需要 GET');
          response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
          const channelId = url.searchParams.get('channel');
          const streamDevice = this.pairedDevice(request) ?? deviceId(url.searchParams.get('device'));
          let detach: (() => void) | undefined;
          if (channelId && this.resourceChannels) {
            // Each stream owns fresh subscriptions, including HTTP fallback.
            this.resourceChannels.drop(channelId);
            this.resourceChannels.create({ workspace: this.service.workspaceRoot ?? this.assets, access: 'user', ...(streamDevice ? { device: streamDevice } : {}) }, channelId);
            response.write('event: resources-ready\ndata: {"resumed":false}\n\n');
            detach = this.resourceChannels.attach(channelId, {
              write: frame => response.write(frame), close: () => response.end(),
              onDrain: listener => { response.on('drain', listener); return () => { response.off('drain', listener); }; },
            });
          }
          this.clients.add(response);
          this.sendThemes(response);
          response.on('close', () => { this.clients.delete(response); detach?.(); });
          // The client reconciles on SSE open, including reconnects.
          response.write(': connected\n\n');
          return;
        }
        if (request.method !== 'POST' || !request.headers['content-type']?.startsWith('application/json')) throw new HttpError(415, '需要 JSON 请求');
        const declaredLength = request.headers['content-length'];
        if (typeof declaredLength === 'string' && /^\d+$/.test(declaredLength) && Number(declaredLength) > this.maxBytes)
          throw new HttpError(413, '请求内容过大');
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > this.maxBytes) throw new HttpError(413, '请求内容过大');
          chunks.push(Buffer.from(chunk));
        }
        const body: unknown = requestJson(Buffer.concat(chunks).toString());
        if (response.destroyed) return;
        const controller = new AbortController();
        const disconnected = () => { if (!response.writableEnded) controller.abort(new Error('浏览器连接已断开')); };
        // A read or an import belongs to its request; disconnecting stops it.
        response.once('close', disconnected);
        try {
          const payload = await this.executeApi(body, deviceId(request.headers['x-worka-device']), controller.signal);
          if (!response.destroyed) await json(request, response, 200, payload);
        } finally { response.removeListener('close', disconnected); }
        return;
      }
      servingAsset = true;
      const media = /^\/workbench\/media\/([^/]+)$/.exec(url.pathname);
      if (media) {
        if (request.method !== 'GET' && request.method !== 'HEAD') throw new HttpError(405, '需要 GET 或 HEAD');
        await this.sendMedia(request, response, media[1]!);
        return;
      }
      if (request.method !== 'GET') throw new HttpError(405, '需要 GET');
      const component = /^\/workbench\/components\/([^/]+)\/view\/(.*)$/.exec(url.pathname);
      if(component){
        if(request.method!=='GET')throw new HttpError(405,'需要 GET');
        await this.sendComponent(request, response, component[1]!, component[2]!, `'self'${this.lanAncestor(host, origin)} http://127.0.0.1:* http://localhost:*`);
        return;
      }
      const note = /^\/workbench\/notes\/([^/]+)\/view(?:\/(.*))?$/.exec(url.pathname);
      if (note) {
        const file = note[2] === NOTE_SNAPSHOT_ASSET ? resolve(this.assets, NOTE_SNAPSHOT_ASSET)
          : await this.service.viewAsset(decodeRequestComponent(note[1]!), note[2] || 'index.html');
        response.setHeader('Access-Control-Allow-Origin', '*');
        // Web pages open normally, without inheriting the widget sandbox.
        // A note view is embedded by the interface; serving it from the loopback
        // alias the interface itself does not use keeps it cross-origin from the
        // API, so it can hold a real origin (storage, forms) and still cannot
        // read the parent token or call the API. The canonical interface alias
        // keeps the opaque sandbox.
        if (this.isolatedViewHost(host)) {
          response.setHeader('Content-Security-Policy', `sandbox allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads; frame-ancestors http://127.0.0.1:${this.portOf(host)} http://localhost:${this.portOf(host)}`);
        } else {
          response.setHeader('Content-Security-Policy', `sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-downloads; frame-ancestors 'self'${this.lanAncestor(host, origin)}`);
        }
        const index = /^(?:__candidate__\/[\w.-]+\/)?index\.html$/.test(note[2] || 'index.html');
        const version = index ? await this.noteRuntimeVersion() : undefined;
        await sendFile(request,response, file, index ? html => injectNoteRuntime(injectRuntimeTheme(injectRuntimeNoteLayout(html)), version) : undefined);
        return;
      }
      const file = await containedFile(this.assets, decodeRequestComponent(url.pathname.replace(/^\/workbench\//, ''))).catch(error => {
        if (error?.code === 'ENOENT' && /^\/workbench\/(?:service-worker\.js|manifest\.webmanifest|pwa-assets\.json)$/.test(url.pathname)) throw new HttpError(404, '离线资源尚未安装');
        throw error;
      });
      if (url.pathname === '/workbench/service-worker.js') response.setHeader('Service-Worker-Allowed', '/workbench/');
      if (url.pathname === '/workbench/service-worker.js' || url.pathname === '/workbench/pwa-assets.json') {
        const body = await readFile(file);
        response.writeHead(200, {
          'Content-Type': url.pathname.endsWith('.json') ? 'application/json; charset=utf-8' : 'application/javascript; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        response.end(body);
        return;
      }
      if (url.pathname === '/workbench/manifest.webmanifest') {
        const desktopParam = url.searchParams.get('desktop')?.trim();
        if (desktopParam && desktopParam.length <= 256) {
          const parsed = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
          const body = JSON.stringify({ ...parsed, start_url: `/workbench/?desktop=${encodeURIComponent(desktopParam)}` });
          response.writeHead(200, {
            'Content-Type': 'application/manifest+json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          response.end(body);
          return;
        }
      }
      await sendFile(request,response, file,undefined,url.pathname === '/workbench/manifest.webmanifest' ? 'application/manifest+json' : undefined,{precompressed:true,immutable:/^\/workbench\/chunk-[A-Za-z0-9_-]{8,64}\.(?:js|css)$/.test(url.pathname)});
    } catch (error) {
      if (response.headersSent) { response.end(); return; }
      if (!request.readableEnded) {
        // An early rejection must not leave an unread upload on a reusable socket.
        response.setHeader('Connection', 'close');
        response.once('finish', () => request.socket.destroy());
        request.resume();
      }
      const failure = apiError(error, servingAsset);
      await json(request, response, failure.status, failure.body);
    }
  }
  /** One API call, shared by HTTP requests and session sockets. Throws for an error response. */
  private async executeApi(body: unknown, device: string | undefined, signal: AbortSignal): Promise<Record<string, unknown>> {
    if (!isRecord(body) || typeof body.method !== 'string' || !isRecord(body.input)) throw new HttpError(400, '需要 method 与 input');
    if (body.protocolVersion !== WORKA_PROTOCOL_VERSION) throw new HttpError(426, 'Worka 协议已升级，请刷新页面后重试', 'protocol-version-mismatch');
    // This also covers resource methods, which do not enter Workbench.dispatch.
    // Registered extension inputs remain owned by their provider.
    if (isRpcMethod(body.method)) body.input = validateRpcCall(body.method, body.input, 'user');
    if (body.method.startsWith('resources.')) {
      if (!this.resourceChannels) throw new HttpError(503, 'Resource protocol unavailable');
      const input = body.input as Record<string, unknown>;
      const channel = typeof input.channel === 'string' ? input.channel : '';
      let data: unknown;
      if (body.method === 'resources.connect') data = this.resourceChannels.create({ workspace: this.service.workspaceRoot ?? this.assets, access: 'user' });
      else if(body.method === 'resources.subscribeMany') {
        if(!Array.isArray(input.subscriptions)||input.subscriptions.length>128||input.subscriptions.some(item=>!isRecord(item)||typeof item.subscriptionId!=='string')||new Set(input.subscriptions.map(item=>(item as Record<string,unknown>).subscriptionId)).size!==input.subscriptions.length)throw new HttpError(400,'Invalid subscription batch');
        data=input.subscriptions.map(item=>{
          if(!isRecord(item)||typeof item.subscriptionId!=='string')throw new HttpError(400,'Invalid subscription item');
          try {
            if(!isRecord(item.resource)||typeof item.resource.name!=='string'||!('input' in item.resource))throw new HttpError(400, 'Invalid resource request');
            this.resourceChannels!.subscribe(channel,item.subscriptionId,item.resource as unknown as ResourceRequest);
            return {subscriptionId:item.subscriptionId};
          }catch(error){return {subscriptionId:item.subscriptionId,error:apiError(error).body.error.message};}
        });
      }
      else if(body.method === 'resources.unsubscribeMany') {
        if(!Array.isArray(input.subscriptionIds)||input.subscriptionIds.length>128||input.subscriptionIds.some(id=>typeof id!=='string'))throw new HttpError(400,'Invalid unsubscribe batch');
        for(const id of input.subscriptionIds)this.resourceChannels.unsubscribe(channel,id);
        data={accepted:true};
      }
      else if (body.method === 'resources.unsubscribe') data = this.resourceChannels.unsubscribe(channel, String(input.subscriptionId ?? ''));
      else if (body.method === 'resources.disconnect') { this.resourceChannels.drop(channel); data = { accepted: true }; }
      else {
        if (!isRecord(input.resource) || typeof input.resource.name !== 'string' || !('input' in input.resource)) throw new HttpError(400, 'Invalid resource request');
        const resource = input.resource as unknown as ResourceRequest;
        if (body.method === 'resources.subscribe') data = this.resourceChannels.subscribe(channel, String(input.subscriptionId ?? ''), resource);
        else if (body.method === 'resources.read' || body.method === 'resources.revalidate') {
          // A slow or buffering SSE proxy may delay the event request that
          // normally creates this channel. Bootstrap reads must still be
          // able to create the same channel before that stream arrives.
          if (channel && /^[a-zA-Z0-9-]{1,100}$/.test(channel) && !this.resourceChannels.has(channel)) {
            this.resourceChannels.create({ workspace: this.service.workspaceRoot ?? this.assets, access: 'user', ...(device ? { device } : {}) }, channel);
          }
          data = await this.resourceChannels.read(channel, resource, signal, body.method === 'resources.revalidate');
        }
        else throw new HttpError(400, 'Unknown resource operation');
      }
      return { ok: true, data };
    }
    if ('tracked' in body || 'queryStamp' in body) throw new HttpError(400, '旧查询协议已移除，请使用资源订阅');
    // Only an import is cancelled with its caller; other calls finish once admitted.
    const dispatchSignal = body.method === 'desktop.import' ? signal : undefined;
    const locale = generationLocale(body.locale);
    // The device is recorded on every write and run event this call causes; never used to authorize.
    const caller = { kind: 'user' as const, ...(locale ? { locale } : {}), ...(device ? { device } : {}) };
    const result = await withDevice(device, () => this.service.dispatchCommitted
      ? this.service.dispatchCommitted(body.method as string, body.input as Record<string, unknown>, dispatchSignal, caller)
      : this.service.dispatch(body.method as string, body.input as Record<string, unknown>, caller, dispatchSignal).then(data => ({ data })));
    return { ok: true, ...result, data: result.data ?? null };
  }
  /** Scheme plus Host, honoring the reverse proxy's forwarded protocol when present. */
  /** A LAN or tunnel host names itself as an ancestor; loopback hosts are covered by 'self'. */
  private lanAncestor(host: string, origin: string): string {
    return ['127.0.0.1', 'localhost', '[::1]'].includes(splitHostPort(host)[0]) ? '' : ` ${origin}`;
  }
  private requestOrigin(request: IncomingMessage, host: string): string {
    const forwarded = firstHeader(request.headers['x-forwarded-proto'])?.split(',')[0]?.trim().toLowerCase();
    return `${forwarded === 'https' ? 'https' : 'http'}://${host}`;
  }
  private checkOrigin(request: IncomingMessage, requestOrigin: string, api: boolean) {
    const origin = request.headers.origin;
    if (origin && origin !== requestOrigin) throw new HttpError(403, '请求来源不匹配');
    if (request.headers['sec-fetch-site'] === 'cross-site') throw new HttpError(403, '拒绝跨站请求');
    if (api && origin === 'null') throw new HttpError(403, '便笺需通过工作台桥接访问');
  }
  /** Redirect the non-canonical loopback alias to `127.0.0.1`; returns undefined when already canonical. */
  private canonicalHost(host: string): string | undefined {
    const [name, port] = splitHostPort(host);
    return name === 'localhost' ? `127.0.0.1:${port}` : undefined;
  }
  /** Note views are served from `localhost` so they stay cross-origin from the `127.0.0.1` interface. */
  private isolatedViewHost(host: string): boolean {
    return splitHostPort(host)[0] === 'localhost';
  }
  private portOf(host: string): string {
    return splitHostPort(host)[1];
  }
  close() { this.sessions?.close(); this.resourceChannels?.close(); clearInterval(this.pulse); for (const client of this.clients) client.end(); this.clients.clear(); }
}

/** Splits a validated loopback Host header into hostname and port. */
function splitHostPort(host: string): [string, string] {
  const match = /^(\[::1\]|127\.0\.0\.1|localhost)(?::(\d+))?$/.exec(host);
  return [match?.[1] ?? host, match?.[2] ?? '80'];
}

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

interface Authority { hostname: string; port: string }

/** Parses a bare host[:port] authority without paths, users, or query strings. */
function parseAuthority(value: string): Authority | undefined {
  const authority = value.trim();
  if (authority === '' || authority.split('').some(ch => ch === '/' || ch === '?' || ch === '#' || ch === '@' || ch === ' ')) return;
  let hostname: string;
  let port = '';
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']');
    if (end < 0) return;
    hostname = authority.slice(0, end + 1);
    const rest = authority.slice(end + 1);
    if (rest.length > 0 && rest.startsWith(':')) port = rest.slice(1);
    else if (rest.length > 0) return;
  } else {
    const colon = authority.indexOf(':');
    hostname = colon === -1 ? authority : authority.slice(0, colon);
    port = colon === -1 ? '' : authority.slice(colon + 1);
  }
  if (hostname === '' || (port.length > 0 && [...port].some(ch => ch < '0' || ch > '9'))) return;
  return { hostname: hostname.toLowerCase(), port };
}

function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTNAMES.has(hostname);
}

function isAllowedHost(host: string, trustedHosts: readonly string[]): boolean {
  const target = parseAuthority(host);
  if (target === undefined) return false;
  if (isLoopbackHostname(target.hostname)) return true;
  return trustedHosts.some((entry) => {
    const allowed = parseAuthority(entry);
    if (allowed === undefined) return false;
    if (allowed.hostname === target.hostname && (allowed.port === '' || allowed.port === target.port)) return true;
    return false;
  });
}

function assertTrustedHost(entry: string) {
  if (parseAuthority(entry) === undefined) throw new Error('workbench: trustedHosts entry ' + JSON.stringify(entry) + ' is not a bare host[:port] authority');
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export async function containedFile(root: string, path: string): Promise<string> {
  const canonicalRoot = await realpath(root);
  const full = await realpath(resolve(canonicalRoot, path));
  const tail = relative(canonicalRoot, full);
  if (tail.startsWith('..') || isAbsolute(tail)) throw new HttpError(403, '路径超出资源目录');
  return full;
}
export async function sendFile(request: IncomingMessage, response: ServerResponse, path: string, transform?: (body: string) => string, mimeType?: string, options?:{precompressed?:boolean;immutable?:boolean}) {
  const type: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.avif': 'image/avif', '.webm': 'video/webm', '.mov': 'video/quicktime', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.wasm': 'application/wasm' };
  response.setHeader('Content-Type', mimeType ?? type[extname(path)] ?? 'application/octet-stream');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  // Revalidate mutable note URLs: activation can change the file at the same URL.
  // Private caches may retain it, but neither user HTML nor media is public-cacheable.
  response.setHeader('Cache-Control', options?.immutable ? 'private, max-age=31536000, immutable' : 'private, no-cache');
  const file = await stat(path);
  if (!file.isFile()) throw new HttpError(404, 'Resource not found', 'not-found');
  const output = transform ? Buffer.from(transform(await readFile(path, 'utf8')), 'utf8') : undefined;
  const size = output?.length ?? file.size;
  const etag = output
    ? `W/"${createHash('sha256').update(output).digest('hex')}"`
    : `W/"${file.ino}-${file.size}-${file.mtimeMs}-${file.ctimeMs}"`;
  response.setHeader('ETag', etag);
  const contentType = mimeType ?? type[extname(path)] ?? '';
  const compressible = size >= 1024 && /^(?:text\/|application\/(?:javascript|json|wasm)|image\/svg\+xml)/i.test(contentType);
  if (compressible) {
    const vary = response.getHeader?.('Vary');
    response.setHeader('Vary', vary ? `${vary}, Accept-Encoding` : 'Accept-Encoding');
  }
  const safeMethod = !request.method || ['GET', 'HEAD'].includes(request.method);
  const validators = request.headers['if-none-match'];
  if (safeMethod && typeof validators === 'string' && validators.split(',').some(value => value.trim() === '*' || value.trim().replace(/^W\//, '') === etag.replace(/^W\//, ''))) {
    response.writeHead(304); response.end(); return;
  }
  response.setHeader('Accept-Ranges', 'bytes');
  // Weak validators cannot satisfy If-Range. Return a full representation in that case.
  const range = !output && !request.headers['if-range'] ? byteRange(request.headers.range, size) : undefined;
  if (range === 'unsatisfiable') {
    response.writeHead(416, {'Content-Range': `bytes */${size}`, 'Content-Length': '0'});
    response.end();
    return;
  }

  if(options?.precompressed&&!output&&!range&&!request.headers['if-range']&&compressible) {
    const preferences=new Map((request.headers['accept-encoding']??'').split(',').map(part=>{
      const [name,...params]=part.trim().split(';'),q=params.find(value=>value.trim().startsWith('q='));
      return [name!.toLowerCase(),q?Number(q.trim().slice(2)):1] as const;
    }));
    const quality=(name:string)=>preferences.get(name)??preferences.get('*')??0;
    for(const encoding of ['br','gzip'].filter(name=>quality(name)>0).sort((a,b)=>quality(b)-quality(a))) {
      const compressedPath=path+(encoding==='br'?'.br':'.gz');
      const compressed=await stat(compressedPath).catch(error=>{if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw error});
      if(!compressed||compressed.mtimeMs<file.mtimeMs)continue;
      response.writeHead(200,{'Content-Encoding':encoding,'Content-Length':compressed.size});
      if(request.method==='HEAD'){response.end();return}
      const stream=createReadStream(compressedPath),abort=()=>stream.destroy();response.once('close',abort);
      try{await pipeline(stream,response)}catch(error){if(!response.destroyed&&!response.writableEnded)throw error}
      finally{response.off('close',abort)}
      return;
    }
  }
  const gzip = compressible && !range && acceptsGzip(request.headers['accept-encoding']);
  if (gzip) response.setHeader('Content-Encoding', 'gzip');
  const length = range ? range.end - range.start + 1 : size;
  response.writeHead(range ? 206 : 200, {
    ...(range ? { 'Content-Range': `bytes ${range.start}-${range.end}/${size}` } : {}),
    ...(!gzip ? { 'Content-Length': length } : {}),
  });
  if (request.method === 'HEAD') { response.end(); return; }
  const stream = output ? Readable.from([output]) : createReadStream(path, range ? { start: range.start, end: range.end } : undefined);
  const abort = () => stream.destroy();
  response.once('close', abort);
  try {
    if (gzip) await pipeline(stream, createGzip(), response);
    else await pipeline(stream, response);
  } catch (error) {
    if (!response.destroyed && !response.writableEnded) throw error;
  } finally {
    response.removeListener('close', abort);
  }
}
// Parse only caller-controlled data here. A SyntaxError raised by a service is a server failure.
function requestJson(input: string): unknown {
  try { return JSON.parse(input); }
  catch { throw new HttpError(400, 'Invalid JSON request', 'invalid-request'); }
}
function requestUrl(request: IncomingMessage, origin: string) {
  try { return new URL(request.url ?? '/', origin); }
  catch { throw new HttpError(400, 'Invalid request URL', 'invalid-request'); }
}
function decodeRequestComponent(input: string) {
  try {
    const text = decodeURIComponent(input);
    if (!text.includes('\0')) return text;
  } catch { /* Invalid percent encoding. */ }
  throw new HttpError(400, 'Invalid request encoding', 'invalid-request');
}


async function json(request: IncomingMessage, response: ServerResponse, status: number, body: unknown) {
  const encoded = await encodeResponse(Buffer.from(JSON.stringify(body)), 'application/json', request.headers['accept-encoding']);
  if (response.destroyed) return;
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...encoded.headers });
  response.end(encoded.body);
}
function secureEqual(a: string, b: string) { const left = Buffer.from(a); const right = Buffer.from(b); return left.length === right.length && timingSafeEqual(left, right); }
function isRecord(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }

/** Reject an oversized body without async-iterator destruction swallowing the 413. */
function readCatalogBody(request: IncomingMessage, signal: AbortSignal, maxBytes = 16384): Promise<Buffer> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = []; let bytes = 0;
    const finish = (error?: Error) => { clearTimeout(timer); request.off('data', data); request.off('end', end); request.off('error', failed); signal.removeEventListener('abort', abort); error ? reject(error) : resolveBody(Buffer.concat(chunks)); };
    const data = (chunk: Buffer) => { bytes += chunk.length; if (bytes > maxBytes) { finish(new HttpError(413, '请求内容过大')); request.resume(); } else chunks.push(Buffer.from(chunk)); };
    const end = () => finish(), failed = (error: Error) => finish(error), abort = () => finish(new HttpError(408, '桌面请求已结束'));
    const timer = setTimeout(abort, 15_000); timer.unref();
    request.on('data', data); request.once('end', end); request.once('error', failed); signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort();
  });
}
