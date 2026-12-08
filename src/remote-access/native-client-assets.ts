import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { promisify } from 'node:util';
import { brotliCompress, constants } from 'node:zlib';
import { encodeResponse, encodingQuality } from '../http-compression';

const compressBrotli = promisify(brotliCompress);

const imagePrefix = '/worka-native-images/';

/** The stock account client embeds every onboarding illustration in its startup
 * script. Keep those images behind the owner gate and load only the chosen one.
 * Entries never evict: an already loaded client may open onboarding much later.
 * When the bound is reached, additional illustrations retain their data URLs. */
export class NativeClientAssets {
  private readonly images = new Map<string, Buffer>();
  private bytes = 0;
  private closed = false;
  constructor(private readonly maxBytes = 16 * 1024 * 1024, private readonly maxEntries = 128) {}

  rewrite(source: string): string {
    if (this.closed) throw new Error('Native assets closed');
    // Only the pinned account client's generated PNG/WebP imports are rewritten;
    // other data URLs may be used as bytes, rather than as image sources.
    return source.replace(/\b(var\s+onboarding_[A-Za-z0-9_]+_default\s*=\s*)"data:image\/(png|webp);base64,([A-Za-z0-9+/]+={0,2})"/g,
      (original, declaration: string, format: string, data: string) => {
        if (data.length < 32 * 1024) return original;
        const body = Buffer.from(data, 'base64');
        if (body.toString('base64') !== data) return original;
        const path = imagePrefix + createHash('sha256').update(body).digest('hex') + '.' + format;
        if (!this.images.has(path)) {
          if (this.bytes + body.length > this.maxBytes || this.images.size >= this.maxEntries) return original;
          this.images.set(path, body);
          this.bytes += body.length;
        }
        return declaration + JSON.stringify(path);
      });
  }

  async handle(request: IncomingMessage, response: ServerResponse, signal: AbortSignal): Promise<boolean> {
    const path = new URL(request.url ?? '/', 'http://native.invalid').pathname;
    if (!path.startsWith(imagePrefix)) return false;
    signal.throwIfAborted();
    if (this.closed) throw new Error('Native assets closed');
    if (!['GET', 'HEAD'].includes(request.method ?? '')) {
      response.writeHead(405, { 'Cache-Control': 'no-store', Allow: 'GET, HEAD' }).end();
      request.resume();
      return true;
    }
    const body = this.images.get(path);
    if (!body) response.writeHead(404, { 'Cache-Control': 'no-store' }).end();
    else await sendNativeAsset(request, response, body, path.endsWith('.webp') ? 'image/webp' : 'image/png', signal);
    return true;
  }

  close(): void { this.closed = true; this.images.clear(); this.bytes = 0; }
}

const MAX_ENCODED_NATIVE_CACHE_BYTES = 32 * 1024 * 1024;
const encodedNativeCache = new Map<string, { body: Buffer; headers: Record<string, string> }>();
const inFlightEncodedNative = new Map<string, Promise<{ body: Buffer; headers: Record<string, string> }>>();
let encodedNativeCacheBytes = 0;

function preferredAssetEncoding(acceptEncoding: string | undefined): 'br' | 'gzip' | 'identity' {
  const br = encodingQuality(acceptEncoding, 'br');
  const gz = encodingQuality(acceptEncoding, 'gzip');
  if (br > 0 && br >= gz) return 'br';
  if (gz > 0) return 'gzip';
  return 'identity';
}

function rememberEncodedNative(key: string, entry: { body: Buffer; headers: Record<string, string> }) {
  if (entry.body.length > MAX_ENCODED_NATIVE_CACHE_BYTES / 2) return;
  encodedNativeCacheBytes -= encodedNativeCache.get(key)?.body.length ?? 0;
  encodedNativeCache.delete(key);
  encodedNativeCache.set(key, entry);
  encodedNativeCacheBytes += entry.body.length;
  for (const [oldKey, oldEntry] of encodedNativeCache) {
    if (encodedNativeCacheBytes <= MAX_ENCODED_NATIVE_CACHE_BYTES) break;
    encodedNativeCache.delete(oldKey);
    encodedNativeCacheBytes -= oldEntry.body.length;
  }
}

function getOrEncodeNativeAsset(
  etag: string,
  body: Buffer,
  contentType: string,
  accept: string | undefined,
): Promise<{ body: Buffer; headers: Record<string, string> }> {
  const pref = preferredAssetEncoding(accept);
  const cacheKey = `${etag}\0${contentType}\0${pref}`;
  const hit = encodedNativeCache.get(cacheKey);
  if (hit) return Promise.resolve(hit);
  let pending = inFlightEncodedNative.get(cacheKey);
  if (!pending) {
    pending = (async () => {
      if (pref === 'br' && body.length >= 1024 && /^(?:text\/|application\/(?:javascript|json|wasm)|image\/svg\+xml)/i.test(contentType)) {
        // This representation is reused across requests. Quality 9 reduces the large
        // startup batch without the multi-second first encode at the two highest levels.
        const compressed = await compressBrotli(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } });
        if (compressed.length < body.length) {
          const entry = {
            body: compressed,
            headers: { Vary: 'Accept-Encoding', 'Content-Encoding': 'br', 'Content-Length': String(compressed.length) },
          };
          rememberEncodedNative(cacheKey, entry);
          return entry;
        }
      }
      const entry = await encodeResponse(body, contentType, accept, 'asset');
      rememberEncodedNative(cacheKey, entry);
      return entry;
    })().finally(() => {
      inFlightEncodedNative.delete(cacheKey);
    });
    inFlightEncodedNative.set(cacheKey, pending);
  }
  return pending;
}

export async function warmNativeAsset(body: Buffer, contentType: string): Promise<void> {
  const etag = `W/"${createHash('sha256').update(body).digest('hex')}"`;
  await getOrEncodeNativeAsset(etag, body, contentType, 'br');
}

/** Mutable derived assets revalidate through OwnerGateway. Only verified
 * versioned factories opt into immutable private caching. No API, HTML,
 * user attachment or event stream uses this response path. */
export async function sendNativeAsset(request: IncomingMessage, response: ServerResponse, body: Buffer,
  contentType: string, signal: AbortSignal, immutable = false): Promise<void> {
  signal.throwIfAborted();
  const etag = `W/"${createHash('sha256').update(body).digest('hex')}"`;
  response.setHeader('Cache-Control', immutable ? 'private, max-age=31536000, immutable' : 'private, no-cache');
  response.setHeader('ETag', etag);
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Vary', 'Accept-Encoding');
  const validators = request.headers['if-none-match'];
  if (typeof validators === 'string' && validators.split(',').some(value =>
    value.trim() === '*' || value.trim().replace(/^W\//, '') === etag.slice(2))) {
    response.writeHead(304).end();
    return;
  }
  const encoded = await getOrEncodeNativeAsset(etag, body, contentType, request.headers['accept-encoding']);
  signal.throwIfAborted();
  if (response.destroyed) return;
  response.setHeader('Content-Type', contentType);
  for (const [name, value] of Object.entries(encoded.headers)) response.setHeader(name, value);
  response.writeHead(200).end(request.method === 'HEAD' ? undefined : encoded.body);
}
