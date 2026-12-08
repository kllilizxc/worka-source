import { createHash } from 'node:crypto';
import { NOTE_CODE_MAX_BYTES, NOTE_CODE_MAX_OFFERED, noteCodeHeaders } from '../note-code-contract';

const offerPattern = new RegExp(`^1(?:\\.[a-f0-9]{64}){0,${NOTE_CODE_MAX_OFFERED}}$`);

/** Split bytes without changing JavaScript. Bun's large common chunks often
 * differ only in their final export aliases. A cached prefix plus this note's
 * original tail reconstructs the exact file, including its module identity. */
export function noteCodePrefix(body: Buffer, type: string) {
  if (!body.length || body.length > NOTE_CODE_MAX_BYTES || !/^(?:(?:application|text)\/javascript|text\/css)(?:;|$)/i.test(type)) return;
  let length = body.length;
  if (/javascript/i.test(type)) {
    // Inspect only a bounded footer. Splitting even an unusual authored comment
    // remains byte-preserving; no code is rewritten or evaluated here.
    const footer = body.subarray(Math.max(0, body.length - 8192)).toString('utf8');
    const exports = /\bexport\s*\{[A-Za-z0-9_$,\s]+\};?\s*$/.exec(footer);
    if (exports) length -= Buffer.byteLength(footer.slice(exports.index));
  }
  if (!length) length = body.length;
  const hash = createHash('sha256').update(body.subarray(0, length)).digest('hex');
  return { hash, bytes: length };
}

export function noteCodeRepresentation(body: Buffer, type: string, offered: string | null) {
  if (!offered || !offerPattern.test(offered)) return;
  const metadata = noteCodePrefix(body, type);
  if (!metadata) return;
  const reused = offered.split('.').slice(1).includes(metadata.hash);
  return { body: reused ? body.subarray(metadata.bytes) : body,
    headers: noteCodeHeaders({ ...metadata, ...(reused ? { reused: true } : {}) }) };
}
