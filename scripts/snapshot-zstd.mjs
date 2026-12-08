/** DSH JSONL is a concatenation of independently checksummed Zstandard frames.
 * Preserve frame boundaries, including the first header frame, during relocation.
 */
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { containsSource } from './clone-data-lib.mjs';
export function relocateSession(bytes, repath, forbidden) {
  let offset = 0; const output = [];
  while (offset < bytes.length) {
    const start = offset;
    const need = n => { if (offset + n > bytes.length) throw new Error('Incomplete DSH Zstandard session frame; stop and repair the session before snapshotting'); };
    need(5);
    if (bytes.readUInt32LE(offset) !== 0xfd2fb528) throw new Error('Invalid DSH Zstandard session frame');
    offset += 4;
    const descriptor = bytes[offset++];
    if (descriptor & 24) throw new Error('Invalid DSH Zstandard frame descriptor');
    const sizeFlag = descriptor >>> 6, single = !!(descriptor & 32), dictionary = descriptor & 3;
    const header = (single ? 0 : 1) + (dictionary === 3 ? 4 : dictionary) + (sizeFlag === 0 ? (single ? 1 : 0) : 1 << sizeFlag);
    need(header); offset += header;
    for (;;) {
      need(3); const block = bytes.readUIntLE(offset, 3); offset += 3;
      const type = block >>> 1 & 3, size = block >>> 3;
      if (type === 3) throw new Error('Invalid DSH Zstandard block');
      const length = type === 1 ? 1 : size; need(length); offset += length;
      if (block & 1) break;
    }
    if (descriptor & 4) { need(4); offset += 4; }
    const original = bytes.subarray(start, offset), plain = zstdDecompressSync(original), text = plain.toString('utf8');
    if (!Buffer.from(text).equals(plain)) throw new Error('Invalid UTF-8 in DSH session');
    const next = repath(text);
    if (forbidden && containsSource(next, forbidden)) throw new Error('Unrelocated source path in DSH session');
    output.push(next === text ? original : zstdCompressSync(Buffer.from(next), { params: { [constants.ZSTD_c_checksumFlag]: 1 } }));
  }
  return Buffer.concat(output);
}
