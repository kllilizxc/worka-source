import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-host-webserver';
import { readFile, stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { createHash } from 'node:crypto';
import { encodeResponse, encodingQuality } from './http-compression';
import { byteRange } from './http-range';

/** Generated public assets; filenames come only from the packaged build inventory. */
export interface NativeUiAssets {
  prefix: string;
  directory: string;
  files: string[];
}

const mime: Record<string, string> = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.map': 'application/json', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf' };

/** Serve the maintained DSH frontend independently of Worka's application services. */
export function installNativeUiAssets(ctx: Context, assets: NativeUiAssets, base: string): void {
  const files = new Set(assets.files);
  const directory = new URL(assets.directory, base);
  const memCache = new Map<string, { mtimeMs: number; size: number; raw: Buffer; br?: Buffer | null; etag: string }>();
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: assets.prefix.slice(0, -1), handler: async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    if (request.method !== 'GET' && request.method !== 'HEAD') { response.writeHead(405); response.end(); return; }
    const name = new URL(request.url ?? '/', 'http://dsh.invalid').pathname.slice(assets.prefix.length);
    if (!files.has(name)) { response.writeHead(404); response.end(); return; }
    const fileUrl = new URL(name, directory);
    const info = await stat(fileUrl);
    let cached = memCache.get(name);
    if (!cached || cached.mtimeMs !== info.mtimeMs || cached.size !== info.size) {
      const raw = await readFile(fileUrl);
      const etag = `W/"${createHash('sha256').update(raw).digest('hex')}"`;
      cached = { mtimeMs: info.mtimeMs, size: info.size, raw, etag };
      if (memCache.size < 64) memCache.set(name, cached);
    }
    const { raw: body, etag } = cached;
    const contentType = mime[extname(name)] ?? 'application/octet-stream';
    response.setHeader('Content-Type', contentType);
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('ETag', etag);
    response.setHeader('Vary', 'Accept-Encoding');
    response.setHeader('Accept-Ranges', 'bytes');
    const validators = request.headers['if-none-match'];
    if (typeof validators === 'string' && validators.split(',').some(value =>
      value.trim() === '*' || value.trim().replace(/^W\//, '') === etag.slice(2))) {
      response.writeHead(304, { 'Cache-Control': 'private, max-age=31536000, immutable' }); response.end(); return;
    }
    // A weak validator cannot satisfy If-Range. Byte ranges describe the
    // identity representation; never compress a partial response.
    const range = request.method === 'GET' && !request.headers['if-range'] ? byteRange(request.headers.range, body.length) : undefined;
    if (range === 'unsatisfiable') {
      response.writeHead(416, { 'Content-Range': `bytes */${body.length}`, 'Content-Length': '0', 'Cache-Control': 'no-store' });
      response.end(); return;
    }
    if (range) {
      const part = body.subarray(range.start, range.end + 1);
      response.writeHead(206, { 'Content-Range': `bytes ${range.start}-${range.end}/${body.length}`, 'Content-Length': String(part.length), 'Cache-Control': 'private, max-age=31536000, immutable' });
      response.end(request.method === 'HEAD' ? undefined : part); return;
    }
    const acceptEncoding = typeof request.headers['accept-encoding'] === 'string' ? request.headers['accept-encoding'] : undefined;
    if (encodingQuality(acceptEncoding, 'br') > 0 && encodingQuality(acceptEncoding, 'br') >= encodingQuality(acceptEncoding, 'gzip')) {
      if (cached.br === undefined) {
        const brUrl = new URL(`${name}.br`, directory);
        const brStat = await stat(brUrl).catch(() => null);
        cached.br = brStat && brStat.mtimeMs >= info.mtimeMs ? await readFile(brUrl).catch(() => null) : null;
      }
      if (cached.br) {
        if (response.destroyed) return;
        response.writeHead(200, { 'Content-Encoding': 'br', 'Content-Length': String(cached.br.length), Vary: 'Accept-Encoding', 'Cache-Control': 'private, max-age=31536000, immutable' });
        response.end(request.method === 'HEAD' ? undefined : cached.br);
        return;
      }
    }
    const encoded = await encodeResponse(body, contentType, acceptEncoding, 'asset');
    if (response.destroyed) return;
    response.writeHead(200, { ...encoded.headers, 'Cache-Control': 'private, max-age=31536000, immutable' });
    response.end(request.method === 'HEAD' ? undefined : encoded.body);
  } }), 'worka-native-ui: frontend resources');
  ctx.effect(() => ctx.webServer.tapIndex(html => html.replace(/(\b(?:src|href)=["'])(?:\.?\/)?assets\//g, `$1${assets.prefix}`)),
    'worka-native-ui: consistent frontend assets');
}
