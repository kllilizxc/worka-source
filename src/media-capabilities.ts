import { HttpError } from './http/status-error';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { resolve } from 'node:path';
import { defaultExternalFs, isInsideDirectory, type ExternalFsIsolation } from './external-fs';

export interface MediaFile {
  path: string;
  mimeType: string;
  revision?: string;
  /** When present, serves the file as a downloadable attachment with this filename instead of inline media. */
  download?: string;
}

const INLINE_MEDIA_MIME = /^(image\/(png|jpeg|gif|webp|avif|svg\+xml|bmp)|audio\/(wav|x-wav|mpeg|ogg|mp4|webm|flac|aac)|video\/(mp4|webm|ogg))$/;
const VALID_MIME = /^[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]*\/[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]*$/;
const ACTIVE_DOCUMENT_MIME = /(?:^text\/html$|^application\/xhtml\+xml$|^image\/svg\+xml$|^text\/xml$|^application\/xml$|javascript|ecmascript|script)/i;

export function safeDownloadName(name: string): string {
  if (typeof name !== 'string' || !name.trim() || name.length > 255 || /[\u0000-\u001f\u007f\\/]/.test(name) || name === '.' || name === '..') {
    throw new HttpError(400, 'Invalid attachment filename');
  }
  return name;
}

export function contentDispositionAttachment(filename: string): string {
  const safe = safeDownloadName(filename);
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_');
  const encoded = encodeURIComponent(safe).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii || 'download'}"; filename*=UTF-8''${encoded}`;
}

export interface MediaWorkerIssuer {
  readonly workerId: string;
  readonly secret: string;
  allow(name: string): void;
  disallow(name: string): void;
  revoke(): void;
}

/** File-scoped URLs for sandboxed notes. No host API credential enters the iframe, and external paths are staged outside the host threadpool. */
export class MediaCapabilities {
  private secret = randomBytes(32);
  private resolvers = new Map<string, (input: Record<string, unknown>) => Promise<MediaFile>>();
  private workers = new Map<string, { secret: Buffer; names: Set<string> }>();

  constructor(private readonly options: { dataRoot?: string; externalFs?: ExternalFsIsolation } = {}) {}

  register(name: string, resolver: (input: Record<string, unknown>) => Promise<MediaFile>) {
    if (this.resolvers.has(name)) throw Error(`Media provider already registered: ${name}`);
    this.resolvers.set(name, resolver);
    return () => { this.resolvers.delete(name); };
  }

  createWorkerIssuer(workerId = randomUUID()): MediaWorkerIssuer {
    const secret = randomBytes(32);
    const names = new Set<string>();
    this.workers.set(workerId, { secret, names });
    return {
      workerId,
      secret: secret.toString('base64url'),
      allow: name => { names.add(name); },
      disallow: name => { names.delete(name); },
      revoke: () => { this.workers.delete(workerId); },
    };
  }

  /** Pass the revision from an already resolved descriptor; no second provider read. */
  issue(name: string, input: Record<string, unknown>, revision?: string): string {
    if (!this.resolvers.has(name)) throw Error('Media provider unavailable');
    if (revision !== undefined && (typeof revision !== 'string' || !revision)) throw Error('Invalid media revision');
    const payload = Buffer.from(JSON.stringify({ name, input, ...(revision === undefined ? {} : { revision }) })).toString('base64url');
    if (payload.length > 8192) throw Error('Media reference is too large');
    const signature = createHmac('sha256', this.secret).update(payload).digest('base64url');
    return `/workbench/media/${payload}.${signature}`;
  }

  private verifySignature(payload: string, actual: Buffer): string | null {
    const hostExpected = createHmac('sha256', this.secret).update(payload).digest();
    if (actual.length === hostExpected.length && timingSafeEqual(actual, hostExpected)) return '';
    for (const [workerId, worker] of this.workers) {
      const workerExpected = createHmac('sha256', worker.secret).update(payload).digest();
      if (actual.length === workerExpected.length && timingSafeEqual(actual, workerExpected)) return workerId;
    }
    return null;
  }

  async resolve(capability: string): Promise<MediaFile> {
    if (capability.length > 8300) throw new HttpError(400, 'Invalid media reference');
    const [payload, signature, extra] = capability.split('.');
    if (!payload || !signature || extra || !/^[A-Za-z0-9_-]+$/.test(payload + signature)) throw new HttpError(400, 'Invalid media reference');
    const actual = Buffer.from(signature, 'base64url');
    const matchedWorkerId = this.verifySignature(payload, actual);
    if (matchedWorkerId === null) throw new HttpError(403, 'Media reference expired or invalid');
    const value = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (matchedWorkerId !== '') {
      const worker = this.workers.get(matchedWorkerId);
      if (!worker || value?.workerId !== matchedWorkerId || typeof value?.name !== 'string' || !worker.names.has(value.name)) {
        throw new HttpError(403, 'Media reference expired or invalid');
      }
    }
    const resolver = this.resolvers.get(value?.name);
    if (!resolver || !value.input || typeof value.input !== 'object' || Array.isArray(value.input)) throw new HttpError(404, 'Media provider unavailable');
    const file = await resolver(value.input);
    // A stale URL must never silently serve another revision. Providers need not
    // keep historical files: a refreshed query issues the current capability.
    if (value.revision !== undefined && file.revision !== value.revision) throw new HttpError(410, 'Media revision is no longer available');
    let mimeType = file.mimeType;
    let download: string | undefined;
    if (file.download !== undefined) {
      download = safeDownloadName(file.download);
      if (!VALID_MIME.test(mimeType)) throw Error('Unsupported media format');
      if (ACTIVE_DOCUMENT_MIME.test(mimeType)) mimeType = 'application/octet-stream';
    } else if (!INLINE_MEDIA_MIME.test(mimeType)) {
      throw Error('Unsupported media format');
    }
    const normalized: MediaFile = { ...file, mimeType, ...(download ? { download } : {}) };
    if (this.options.dataRoot && normalized.path && !isInsideDirectory(this.options.dataRoot, normalized.path)) {
      const fsWorker = this.options.externalFs ?? defaultExternalFs();
      const stagedPath = await fsWorker.stageMediaFile(normalized.path, resolve(this.options.dataRoot, 'media-cache'));
      return { ...normalized, path: stagedPath };
    }
    return normalized;
  }

  close() {
    this.resolvers.clear();
    this.workers.clear();
    this.secret = randomBytes(32);
  }
}
