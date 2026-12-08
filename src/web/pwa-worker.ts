import { WORKBENCH_ONLINE_NAVIGATION } from '../workbench-bootstrap';

/** Build-time-only metadata. No identity, credentials, or user content belongs here. */
export interface PwaAssets {
  schema: 1;
  version: string;
  shell: '/workbench/offline-shell.html';
  assets: { url: string; sha256: string }[];
}

export interface PwaWorkerEnvironment {
  origin: string;
  caches: Pick<CacheStorage, 'open' | 'keys' | 'delete'>;
  fetch: typeof fetch;
  digest: (body: ArrayBuffer) => Promise<ArrayBuffer>;
  claim: () => Promise<void>;
  assetTimeoutMs?: number;
  navigationTimeoutMs?: number;
}

const CACHE_PREFIX = 'worka-static-shell-v1-';

/** Kept independent of the worker global so install/failure/restart paths can
 * be exercised with actual Request/Response objects and isolated storage. */
export function createPwaWorker(manifest: PwaAssets, environment: PwaWorkerEnvironment) {
  const paths = new Set(manifest.assets.map(asset => asset.url));
  if (manifest.schema !== 1 || !/^[a-f0-9]{64}$/.test(manifest.version)
    || manifest.shell !== '/workbench/offline-shell.html' || !paths.has(manifest.shell)
    || paths.size !== manifest.assets.length || manifest.assets.some(asset =>
      !/^\/workbench\/[a-zA-Z0-9_.-]+$/.test(asset.url)
      || !/\.(?:html|js|css|png|svg|webp|ico|woff2?|ttf|otf|webmanifest)$/.test(asset.url)
      || (asset.url.endsWith('.html') && asset.url !== manifest.shell)
      || !/^[a-f0-9]{64}$/.test(asset.sha256))) throw new Error('Invalid offline shell manifest');
  const cacheName = CACHE_PREFIX + manifest.version;
  const address = (path: string) => new URL(path, environment.origin).href;

  const immutableAsset = (url: string) => /^\/workbench\/(?:chunk-[A-Za-z0-9_-]{8,64}|desktop-presenter-v\d+)\.(?:js|css)$/.test(url);

  async function fetchVerifiedAsset(asset: PwaAssets['assets'][number], cacheMode: RequestCache, signal: AbortSignal) {
    const request = new Request(address(asset.url), { credentials: 'same-origin', cache: cacheMode, redirect: 'error', signal });
    const response = await environment.fetch(request);
    if (!response.ok || response.redirected || response.type === 'opaque'
      || response.headers.has('x-workbench-token')) throw new Error('Offline shell asset refused');
    const bytes = await response.clone().arrayBuffer();
    const digest = [...new Uint8Array(await environment.digest(bytes))].map(byte => byte.toString(16).padStart(2, '0')).join('');
    if (digest !== asset.sha256) throw new Error('Offline shell asset version changed');
    signal.throwIfAborted();
    return { request, response };
  }

  async function install() {
    // A failed install never exposes a half-written generation. The browser
    // keeps its previous active worker until this complete install succeeds.
    const cache = await environment.caches.open(cacheName);
    try {
      for (const asset of manifest.assets) {
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            (async () => {
              // Content-hashed build chunks were just loaded by the page; reuse
              // verified HTTP cache bytes first so slow mobile relays do not
              // re-download ~700 KB twice, falling back to reload on mismatch.
              let verified: { request: Request; response: Response };
              if (immutableAsset(asset.url)) {
                try { verified = await fetchVerifiedAsset(asset, 'default', controller.signal); }
                catch (error) {
                  if (controller.signal.aborted) throw error;
                  verified = await fetchVerifiedAsset(asset, 'reload', controller.signal);
                }
              } else {
                verified = await fetchVerifiedAsset(asset, 'reload', controller.signal);
              }
              await cache.put(new Request(address(asset.url), { credentials: 'same-origin', redirect: 'error' }), verified.response);
            })(),
            new Promise<never>((_, reject) => { timer = setTimeout(() => {
              controller.abort(); reject(new Error('Offline shell asset timed out'));
            }, environment.assetTimeoutMs ?? 20_000); }),
          ]);
        } finally { clearTimeout(timer); }
      }
    } catch (error) {
      await environment.caches.delete(cacheName);
      throw error;
    }
  }

  async function activate() {
    // No skipWaiting: an update waits for existing pages (including drafts)
    // to close. Keep the previous complete generation as a bounded fallback.
    const previous = (await environment.caches.keys()).filter(name => name.startsWith(CACHE_PREFIX) && name !== cacheName);
    await Promise.all(previous.slice(0, -1).map(name => environment.caches.delete(name)));
    await environment.claim();
  }

  async function navigate(request: Request, url: URL): Promise<Response> {
    const cache = await environment.caches.open(cacheName);
    const saved = await cache.match(address(manifest.shell));
    const refresh = url.searchParams.has(WORKBENCH_ONLINE_NAVIGATION)
      || request.cache === 'reload' || request.cache === 'no-cache';
    // The verified shell renders saved content while bootstrap checks the
    // online identity, authorization and protocol.
    if (saved && !refresh) {
      if (url.pathname === '/workbench') {
        url.pathname = '/workbench/';
        return Response.redirect(url.href);
      }
      return saved;
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = await Promise.race([
        environment.fetch(new Request(request, { cache: 'no-store', signal: controller.signal })),
        new Promise<never>((_, reject) => { timer = setTimeout(() => {
          controller.abort(); reject(new Error('Online shell timed out'));
        }, environment.navigationTimeoutMs ?? 12_000); }),
      ]);
      return response.status >= 500 && saved ? saved : response;
    } catch (error) {
      if (saved) return saved;
      throw error;
    } finally { clearTimeout(timer); }
  }

  function respond(request: Request): Promise<Response> | undefined {
    if (request.method !== 'GET') return;
    const url = new URL(request.url);
    if (url.origin !== environment.origin) return;
    const navigation = request.mode === 'navigate' && ['/workbench', '/workbench/'].includes(url.pathname);
    if (!navigation && (url.search || !paths.has(url.pathname))) return;
    if (navigation) return navigate(request, url);
    // API, bootstrap, note frames and arbitrary authenticated HTML never enter
    // the cache. Query parameters remain on the original navigation URL.
    return environment.caches.open(cacheName).then(async cache =>
      await cache.match(address(url.pathname)) ?? environment.fetch(request));
  }

  return { install, activate, respond, cacheName };
}

declare const __WORKA_PWA_MANIFEST__: PwaAssets;
interface WorkerScope {
  location: Location;
  caches: CacheStorage;
  crypto: Crypto;
  fetch: typeof fetch;
  clients: { claim(): Promise<void> };
  addEventListener(name: 'install' | 'activate', callback: (event: { waitUntil(value: Promise<unknown>): void }) => void): void;
  addEventListener(name: 'fetch', callback: (event: { request: Request; respondWith(value: Promise<Response>): void }) => void): void;
}

if (typeof __WORKA_PWA_MANIFEST__ !== 'undefined') {
  const scope = globalThis as unknown as WorkerScope;
  const worker = createPwaWorker(__WORKA_PWA_MANIFEST__, {
    origin: scope.location.origin, caches: scope.caches, fetch: scope.fetch.bind(scope),
    digest: body => scope.crypto.subtle.digest('SHA-256', body), claim: () => scope.clients.claim(),
  });
  scope.addEventListener('install', event => event.waitUntil(worker.install()));
  scope.addEventListener('activate', event => event.waitUntil(worker.activate()));
  scope.addEventListener('fetch', event => { const response = worker.respond(event.request); if (response) event.respondWith(response); });
}
