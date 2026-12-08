import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';

const compress = promisify(gzip);
const compressBrotli = promisify(brotliCompress);

export function encodingQuality(header: string | undefined, encoding: string): number {
  const encodings = new Map((header ?? '').toLowerCase().split(',').map(part => {
    const [name, ...parameters] = part.trim().split(';');
    const quality = parameters.find(value => value.trim().startsWith('q='));
    return [name, quality ? Number(quality.trim().slice(2)) : 1] as const;
  }));
  const quality = encodings.get(encoding) ?? encodings.get('*') ?? 0;
  return Number.isFinite(quality) && quality > 0 && quality <= 1 ? quality : 0;
}

export function acceptsGzip(header: string | undefined): boolean {
  return encodingQuality(header, 'gzip') > 0;
}

/** Bounded complete responses only. Live streams keep their existing flush and
 * cancellation path; compression never makes a private response cacheable. */
export async function encodeResponse(body: Buffer, contentType: string, acceptEncoding?: string, profile: 'dynamic' | 'asset' = 'dynamic') {
  const headers: Record<string, string> = {};
  if (body.length >= 1024 && /^(?:text\/|application\/(?:javascript|json|wasm)|image\/svg\+xml)/i.test(contentType)) {
    headers.Vary = 'Accept-Encoding';
    const brotli = profile === 'asset' && encodingQuality(acceptEncoding, 'br') > 0
      && encodingQuality(acceptEncoding, 'br') >= encodingQuality(acceptEncoding, 'gzip');
    if (brotli || acceptsGzip(acceptEncoding)) {
      const compressed = brotli
        ? await compressBrotli(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } })
        : await compress(body, { level: profile === 'asset' ? constants.Z_DEFAULT_COMPRESSION : constants.Z_BEST_SPEED });
      if (compressed.length < body.length) {
        body = compressed;
        headers['Content-Encoding'] = brotli ? 'br' : 'gzip';
      }
    }
  }
  headers['Content-Length'] = String(body.length);
  return { body, headers };
}
