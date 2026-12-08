import { HttpError } from './http/status-error';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import sharp from 'sharp';
import { SerialLanes } from './execution/serial-lanes';

export type NotePictureMetadata = { width: number; height: number; hot: { x: number; y: number; width: number; height: number }[]; bare: boolean; capturedAt: number };
const lanes = new SerialLanes<string>();
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const directory = (root: string, noteId: string) => resolve(root, 'note-pictures', hash(noteId));
const path = (root: string, noteId: string, theme: string) => resolve(directory(root, noteId), `${hash(theme)}.png`);
export const notePictureLane = <T>(root: string, noteId: string, operation: () => Promise<T>) => lanes.run(`${root}\0${noteId}`, operation);
export const removeNotePictures = (root: string, noteId: string) => rm(directory(root, noteId), { recursive: true, force: true });

export function validPictureMetadata(value: unknown): value is NotePictureMetadata {
  if (!value || typeof value !== 'object') return false;
  const m = value as NotePictureMetadata;
  const dimension = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n > 0 && n <= 4096;
  return dimension(m.width) && dimension(m.height) && typeof m.bare === 'boolean' && Number.isFinite(m.capturedAt)
    && m.capturedAt >= 0 && Array.isArray(m.hot) && m.hot.length <= 128
    && m.hot.every(r => r && Number.isFinite(r.x) && Number.isFinite(r.y) && Math.abs(r.x) <= 4096 && Math.abs(r.y) <= 4096
      && dimension(r.width) && dimension(r.height));
}
function validateKey(noteId: string, theme: string) {
  if (!noteId || noteId.length > 256 || !theme || theme.length > 256) throw new HttpError(400, 'Invalid picture address');
}
const webpCache = new Map<string, string>();

/** Read only the small JSON sidecar to validate freshness without reading or re-encoding image bytes. */
export async function readNotePictureMetadata(root: string, noteId: string, theme: string): Promise<NotePictureMetadata> {
  validateKey(noteId, theme);
  return notePictureLane(root, noteId, async () => {
    const sidecar = path(root, noteId, theme).replace(/\.png$/, '.json');
    const encoded = await readFile(sidecar);
    if (encoded.length > 8192) throw new Error('Invalid picture');
    const { metadata } = JSON.parse(encoded.toString('utf8'));
    if (!validPictureMetadata(metadata)) throw new Error('Invalid picture metadata');
    return metadata;
  });
}

/** Read the two files under the same lane as writes and deletion. */
export async function readNotePicture(root: string, noteId: string, theme: string) {
  validateKey(noteId, theme);
  return notePictureLane(root, noteId, async () => {
    const destination = path(root, noteId, theme);
    const [bytes, encoded] = await Promise.all([readFile(destination), readFile(destination.replace(/\.png$/, '.json'))]);
    if (bytes.length > 4 * 1024 * 1024 || encoded.length > 8192) throw new Error('Invalid picture');
    const { metadata, imageHash } = JSON.parse(encoded.toString('utf8'));
    if (!validPictureMetadata(metadata) || imageHash !== createHash('sha256').update(bytes).digest('hex')) throw new Error('Invalid picture metadata');
    return { bytes, metadata, imageHash: String(imageHash) };
  });
}

export async function readNotePictureCompact(root: string, noteId: string, theme: string): Promise<{ metadata: NotePictureMetadata; imageBase64: string; mime: 'image/webp' | 'image/png' }> {
  const { bytes, metadata, imageHash } = await readNotePicture(root, noteId, theme);
  const cached = webpCache.get(imageHash);
  if (cached) return { metadata, imageBase64: cached, mime: 'image/webp' };
  try {
    const webp = await sharp(bytes).webp({ quality: 82 }).toBuffer();
    if (webp.length < bytes.length) {
      const encoded = webp.toString('base64');
      if (webpCache.size >= 128) webpCache.delete(webpCache.keys().next().value!);
      webpCache.set(imageHash, encoded);
      return { metadata, imageBase64: encoded, mime: 'image/webp' };
    }
  } catch { /* Fall back to original PNG bytes. */ }
  return { metadata, imageBase64: bytes.toString('base64'), mime: 'image/png' };
}
export async function saveNotePicture(root: string, noteId: string, theme: string, metadata: NotePictureMetadata, rawBytes: Buffer, exists: () => Promise<boolean>) {
  validateKey(noteId, theme);
  if (!validPictureMetadata(metadata) || !rawBytes.length || rawBytes.length > 4 * 1024 * 1024) throw new HttpError(400, 'Invalid picture');
  return notePictureLane(root, noteId, async () => {
    if (!await exists()) throw new HttpError(404, 'Note no longer exists', 'not-found');
    let bytes = rawBytes;
    const isWebp = bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
    if (isWebp) {
      try { bytes = await sharp(bytes).png().toBuffer(); }
      catch { throw new HttpError(400, 'Invalid WebP'); }
    }
    const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    if (bytes.length < 33 || !bytes.subarray(0, 8).equals(signature) || bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') throw new HttpError(400, 'Invalid PNG');
    const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
    if (!width || !height || width > 4096 || height > 4096 || width * height > 8 * 1024 * 1024) throw new HttpError(400, 'Invalid PNG');
    const encoded = Buffer.from(JSON.stringify({ metadata, imageHash: createHash('sha256').update(bytes).digest('hex') }));
    if (encoded.length > 8192) throw new HttpError(400, 'Invalid picture metadata');
    const destination = path(root, noteId, theme), sidecar = destination.replace(/\.png$/, '.json'), suffix = `.${randomUUID()}.tmp`;
    const imageTemp = destination + suffix, metadataTemp = sidecar + suffix;
    await mkdir(directory(root, noteId), { recursive: true });
    try {
      await writeFile(imageTemp, bytes, { flag: 'wx', mode: 0o600 });
      await writeFile(metadataTemp, encoded, { flag: 'wx', mode: 0o600 });
      await rename(imageTemp, destination);
      await rename(metadataTemp, sidecar);
    } finally { await Promise.all([rm(imageTemp, { force: true }), rm(metadataTemp, { force: true })]); }
    return true;
  });
}
