/** Local copies contain bytes, never authenticated URLs or upload tickets. */
export const SAVED_IMAGE_LIMITS = Object.freeze({ bytes: 512 * 1024, totalBytes: 2 * 1024 * 1024, count: 8, dimension: 1600 });
export const SAVED_FILE_LIMITS = Object.freeze({ bytes: 4 * 1024 * 1024, totalBytes: 8 * 1024 * 1024, count: 8 });
export interface SerializedSavedFile {
  version: 1;
  name: string;
  type: string;
  size: number;
  lastModified: number;
  base64: string;
}

function decodeBase64(value: unknown, maxBytes: number): Uint8Array<ArrayBuffer> | undefined {
  if (typeof value !== 'string' || value.length > Math.ceil(maxBytes / 3) * 4
    || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return;
  try {
    const binary = atob(value);
    if (binary.length > maxBytes) return;
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch { return; }
}
function encodeBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return btoa(binary);
}
const starts = (bytes: Uint8Array, prefix: number[]) => prefix.every((byte, index) => bytes[index] === byte);

function imageDimensions(kind: string, bytes: Uint8Array): [number, number] | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (kind === 'png' && bytes.length >= 24 && starts(bytes.subarray(12), [73, 72, 68, 82]))
    return [view.getUint32(16), view.getUint32(20)];
  if (kind === 'gif' && bytes.length >= 10) return [view.getUint16(6, true), view.getUint16(8, true)];
  if (kind === 'webp') {
    if (bytes.length >= 30 && starts(bytes.subarray(12), [86, 80, 56, 88]))
      return [1 + bytes[24]! + (bytes[25]! << 8) + (bytes[26]! << 16), 1 + bytes[27]! + (bytes[28]! << 8) + (bytes[29]! << 16)];
    if (bytes.length >= 30 && starts(bytes.subarray(12), [86, 80, 56, 32]) && starts(bytes.subarray(23), [157, 1, 42]))
      return [view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff];
    if (bytes.length >= 25 && starts(bytes.subarray(12), [86, 80, 56, 76]) && bytes[20] === 47)
      return [1 + bytes[21]! + ((bytes[22]! & 63) << 8), 1 + (bytes[22]! >> 6) + (bytes[23]! << 2) + ((bytes[24]! & 15) << 10)];
  }
  if (kind === 'jpeg') {
    let offset = 2;
    while (offset + 3 < bytes.length) {
      if (bytes[offset++] !== 255) return;
      while (bytes[offset] === 255) offset++;
      const marker = bytes[offset++];
      if (marker === undefined || marker === 218 || marker === 217 || offset + 2 > bytes.length) return;
      if (marker === 1 || marker >= 208 && marker <= 215) continue;
      const length = view.getUint16(offset);
      if (length < 2 || offset + length > bytes.length) return;
      if ([192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207].includes(marker))
        return length >= 7 ? [view.getUint16(offset + 5), view.getUint16(offset + 3)] : undefined;
      offset += length;
    }
  }
}

/** A saved image is rendered only as an <img>, with a bounded raster payload. */
export function parseSavedImage(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > Math.ceil(SAVED_IMAGE_LIMITS.bytes / 3) * 4 + 32) return;
  const match = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/=]*)$/.exec(value);
  if (!match) return;
  const bytes = decodeBase64(match[2], SAVED_IMAGE_LIMITS.bytes);
  if (!bytes || bytes.length < 12) return;
  const valid = match[1] === 'png' ? starts(bytes, [137, 80, 78, 71, 13, 10, 26, 10])
    : match[1] === 'jpeg' ? starts(bytes, [255, 216, 255])
    : match[1] === 'gif' ? starts(bytes, [71, 73, 70, 56]) && [55, 57].includes(bytes[4]!) && bytes[5] === 97
    : starts(bytes, [82, 73, 70, 70]) && starts(bytes.subarray(8), [87, 69, 66, 80]);
  const dimensions = valid ? imageDimensions(match[1]!, bytes) : undefined;
  return dimensions?.every(size => size > 0 && size <= SAVED_IMAGE_LIMITS.dimension) ? value : undefined;
}

/** Copy pixels the user has already seen. No URL fetch, credentials, or new
 * image load is involved. Cross-origin taint and oversized images stay as alt
 * text. The saved image is a bounded reading preview, not the original file. */
export async function captureSavedImage(image: HTMLImageElement, signal?: AbortSignal,
  limits: Pick<typeof SAVED_IMAGE_LIMITS, 'bytes' | 'dimension'> = SAVED_IMAGE_LIMITS): Promise<string | undefined> {
  if (signal?.aborted || !image.complete || image.naturalWidth <= 0 || image.naturalHeight <= 0) return;
  let canvas: HTMLCanvasElement | undefined;
  try {
    const ratio = Math.min(1, limits.dimension / Math.max(image.naturalWidth, image.naturalHeight));
    canvas = image.ownerDocument.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * ratio));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * ratio));
    const context = canvas.getContext('2d');
    if (!context || signal?.aborted) return;
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const value = canvas.toDataURL('image/webp', 0.8);
    // This function is also injected into already published note views. Keep
    // it self-contained; the receiving host validates the generated bytes and
    // dimensions with parseSavedImage before retaining or displaying them.
    return !signal?.aborted && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(value)
      && value.length <= Math.ceil(limits.bytes / 3) * 4 + 32 ? value : undefined;
  } catch { return; }
  finally { if (canvas) { canvas.width = 0; canvas.height = 0; } }
}

function readSavedFile(value: unknown): { file: SerializedSavedFile; bytes: Uint8Array<ArrayBuffer> } | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const row = value as Partial<SerializedSavedFile>;
  if (row.version !== 1 || typeof row.name !== 'string' || row.name.length > 1024 || /[\u0000-\u001f]/.test(row.name)
    || typeof row.type !== 'string' || row.type.length > 256 || /[\u0000-\u001f]/.test(row.type)
    || !Number.isSafeInteger(row.size) || row.size! < 0 || row.size! > SAVED_FILE_LIMITS.bytes
    || !Number.isSafeInteger(row.lastModified) || row.lastModified! < 0) return;
  const bytes = decodeBase64(row.base64, SAVED_FILE_LIMITS.bytes);
  if (!bytes || bytes.length !== row.size) return;
  return { file: { version: 1, name: row.name, type: row.type, size: row.size, lastModified: row.lastModified!, base64: row.base64! }, bytes };
}
export function parseSavedFile(value: unknown): SerializedSavedFile | undefined { return readSavedFile(value)?.file; }

/** A refused save must leave the previous draft intact; callers acknowledge
 * only after the entire draft (including every attachment) has committed. */
export async function serializeSavedFile(file: File, signal?: AbortSignal): Promise<SerializedSavedFile> {
  signal?.throwIfAborted();
  if (file.size > SAVED_FILE_LIMITS.bytes) throw new Error('附件超过本地恢复大小限制，请先保留当前页面。');
  const bytes = new Uint8Array(await file.arrayBuffer());
  signal?.throwIfAborted();
  const saved = parseSavedFile({ version: 1, name: file.name, type: file.type, size: file.size, lastModified: file.lastModified, base64: encodeBase64(bytes) });
  if (!saved) throw new Error('附件无法完整保存到此设备，请先保留当前页面。');
  return saved;
}

export function restoreSavedFile(value: unknown): File {
  const saved = readSavedFile(value);
  if (!saved) throw new Error('此设备保存的附件已损坏，请保留原草稿。');
  return new File([saved.bytes], saved.file.name, { type: saved.file.type, lastModified: saved.file.lastModified });
}
