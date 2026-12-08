/** Optional transport representation for authenticated static note code. */
export const NOTE_CODE_QUERY = 'worka-code';
export const NOTE_CODE_CACHE = 'worka-owner-note-code-v1';
export const NOTE_CODE_MAX_BYTES = 16 * 1024 * 1024;
export const NOTE_CODE_MAX_ENTRIES = 96;
// Keep individual GET hints within the existing peer URL limit.
export const NOTE_CODE_MAX_OFFERED = 48;
export const NOTE_CODE_INDEX_QUERY = 'worka-code-index';
export const NOTE_CODE_INDEX_HEADER = 'x-worka-note-code-index';
export const NOTE_CODE_HASH = 'x-worka-code-hash';
export const NOTE_CODE_BYTES = 'x-worka-code-bytes';
export const NOTE_CODE_REUSED = 'x-worka-code-reused';
export interface NoteCodeMetadata { hash: string; bytes: number; reused?: true }
export interface NoteCodeIndexEntry { hash: string; bytes: number; tail: string }
export type NoteCodeIndex = Record<string, NoteCodeIndexEntry>;

export function noteCodeIndexHeader(value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid note code index');
  const entries = Object.entries(value);
  if (entries.length > 48) throw new Error('Invalid note code index');
  for (const [name, entry] of entries) {
    if (name.length > 160 || !/^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:js|css)$/.test(name) || name.includes('..')
      || !entry || typeof entry !== 'object' || entry.reused !== undefined
      || typeof entry.tail !== 'string' || entry.tail.length > 2048 || entry.tail.length % 4 !== 0
      || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(entry.tail)) throw new Error('Invalid note code index');
    noteCodeHeaders(entry);
    const tailBytes = entry.tail.length / 4 * 3 - (entry.tail.endsWith('==') ? 2 : entry.tail.endsWith('=') ? 1 : 0);
    if (entry.bytes + tailBytes > NOTE_CODE_MAX_BYTES) throw new Error('Invalid note code index');
  }
  const encoded = JSON.stringify(value);
  if (encoded.length > 8192) throw new Error('Invalid note code index');
  return encoded;
}

export function readNoteCodeIndexHeader(value: string | null): NoteCodeIndex | undefined {
  if (value === null) return;
  if (value.length > 8192) throw new Error('Invalid note code index');
  const parsed: unknown = JSON.parse(value); noteCodeIndexHeader(parsed);
  return parsed as NoteCodeIndex;
}

export function noteCodeHeaders(value: NoteCodeMetadata): Record<string, string> {
  if (!value || !/^[a-f0-9]{64}$/.test(value.hash) || !Number.isInteger(value.bytes)
    || value.bytes < 1 || value.bytes > NOTE_CODE_MAX_BYTES || value.reused !== undefined && value.reused !== true)
    throw new Error('Invalid note code metadata');
  return { [NOTE_CODE_HASH]: value.hash, [NOTE_CODE_BYTES]: String(value.bytes), ...(value.reused ? { [NOTE_CODE_REUSED]: '1' } : {}) };
}

export function readNoteCodeMetadata(headers: Pick<Headers, 'get'>): NoteCodeMetadata | undefined {
  const hash = headers.get(NOTE_CODE_HASH);
  if (hash === null) return;
  const reused = headers.get(NOTE_CODE_REUSED);
  if (reused !== null && reused !== '1') throw new Error('Invalid note code metadata');
  const value = { hash, bytes: Number(headers.get(NOTE_CODE_BYTES)), ...(reused ? { reused: true as const } : {}) };
  noteCodeHeaders(value);
  return value;
}
