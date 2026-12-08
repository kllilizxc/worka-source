import type { IncomingMessage } from 'node:http';
import { DESKTOP_ARCHIVE_MAX_BYTES, DESKTOP_ARCHIVE_REQUEST_ID } from '../desktop-archive-contract';
import { HttpError } from './status-error';

/** Binary request admission only. The normal desktop importer owns jobs and rollback. */
export class DesktopArchiveUploads {
  private active = 0;

  async run<T>(request: IncomingMessage, url: URL, signal: AbortSignal,
    consume: (bytes: Uint8Array, requestId: string) => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    if (request.method !== 'POST') throw new HttpError(405, '需要 POST');
    const contentType = request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
    const encoding = request.headers['content-encoding'];
    if (contentType !== 'application/zip' || encoding && encoding.toLowerCase() !== 'identity')
      throw new HttpError(415, '需要 ZIP 文件');
    const requestId = url.searchParams.get('requestId') ?? '';
    if (!DESKTOP_ARCHIVE_REQUEST_ID.test(requestId) || url.searchParams.getAll('requestId').length !== 1
      || [...url.searchParams.keys()].some(key => key !== 'requestId'))
      throw new HttpError(400, '无效导入请求 ID');
    const declared = request.headers['content-length'];
    if (declared !== undefined && !/^\d+$/.test(declared)) throw new HttpError(400, '无效文件大小');
    if (declared !== undefined && Number(declared) > DESKTOP_ARCHIVE_MAX_BYTES)
      throw new HttpError(413, 'ZIP 超过 512 MiB');
    if (this.active >= 2) throw new HttpError(429, '请先完成或取消正在进行的 ZIP 导入');
    this.active++;
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      // An aborted upload may be waiting for the next chunk. Do not leave its
      // reader and admission slot alive until the sender transmits again.
      const stop = () => request.destroy(signal.reason instanceof Error ? signal.reason : new Error('ZIP 上传已取消'));
      signal.addEventListener('abort', stop, { once: true });
      try {
        signal.throwIfAborted();
        for await (const chunk of request.iterator({ destroyOnReturn: false })) {
          signal.throwIfAborted();
          const bytes: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += bytes.length;
          if (size > DESKTOP_ARCHIVE_MAX_BYTES) throw new HttpError(413, 'ZIP 超过 512 MiB');
          chunks.push(bytes);
        }
      } finally { signal.removeEventListener('abort', stop); }
      signal.throwIfAborted();
      if (request.complete === false || declared !== undefined && size !== Number(declared))
        throw new HttpError(400, 'ZIP 上传不完整，请重新选择文件');
      if (size < 22) throw new HttpError(400, '桌面 ZIP 文件为空或损坏');
      const bytes = Buffer.concat(chunks, size);
      chunks.length = 0;
      return await consume(bytes, requestId);
    } finally { this.active--; }
  }
}
