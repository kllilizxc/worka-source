import { NOTE_FILE_ID_PATTERN, NOTE_FILE_MAX_BYTES } from './note-file-reference';
import { type NoteFileCall, type NoteFileInfo, type NoteFileReadWire, type NoteFileRef, type NoteFilePutOptions, type NoteFiles } from './note-files';

/** The client validates the same ID grammar without loading authoring schemas. */
function parseFileRef(ref: NoteFileRef): NoteFileRef {
  if (!ref || typeof ref !== 'object' || Array.isArray(ref) || typeof ref.id !== 'string' || !NOTE_FILE_ID_PATTERN.test(ref.id)) throw new Error('Invalid note file reference');
  return { id: ref.id };
}

interface NodeBufferConstructor {
  from(arrayBuffer: ArrayBufferLike, byteOffset?: number, length?: number): { toString(encoding: 'base64'): string };
  from(data: string, encoding: 'base64'): { buffer: ArrayBufferLike; byteOffset: number; byteLength: number; toString(encoding: 'base64'): string };
}

function nodeBuffer(): NodeBufferConstructor | undefined {
  const candidate = (globalThis as { Buffer?: NodeBufferConstructor }).Buffer;
  return typeof candidate === 'function' ? candidate : undefined;
}

function toBase64(bytes: Uint8Array): string {
  const buffer = nodeBuffer();
  if (buffer) return buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  let binary = '';
  for (let index = 0; index < bytes.length; index += 32768) binary += String.fromCharCode(...bytes.subarray(index, index + 32768));
  return btoa(binary);
}

function fromBase64(base64: string): Uint8Array {
  const buffer = nodeBuffer();
  if (buffer) {
    const bytes = buffer.from(base64, 'base64');
    if (bytes.toString('base64') !== base64.replace(/[\t\n\f\r ]/g, '')) throw new Error('Invalid note file response');
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  const binary = atob(base64);
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

export function noteFilesClient(call: NoteFileCall): NoteFiles {
  return Object.freeze({
    put: async (bytes: Uint8Array, options: NoteFilePutOptions) => {
      if (!(bytes instanceof Uint8Array) || bytes.byteLength > NOTE_FILE_MAX_BYTES) throw new Error('Note files must be Uint8Array, at most 20 MiB');
      return call<NoteFileInfo>('files.put', { input: { ...options, base64: toBase64(bytes) } });
    },
    copySessionAttachment: (input: { attachmentId: string; requestId: string }) =>
      call<NoteFileInfo>('files.copySessionAttachment', { input }),
    info: (ref: NoteFileRef) => call<NoteFileInfo>('files.info', { ref: parseFileRef(ref) }),
    read: async (ref: NoteFileRef) => {
      const value = await call<NoteFileReadWire>('files.read', { ref: parseFileRef(ref) });
      if (typeof value.base64 !== 'string' || value.base64.length > Math.ceil(NOTE_FILE_MAX_BYTES / 3) * 4) throw new Error('Invalid note file response');
      const bytes = fromBase64(value.base64);
      if (bytes.byteLength > NOTE_FILE_MAX_BYTES) throw new Error('Note file exceeds 20 MiB');
      return bytes;
    },
    remove: (ref: NoteFileRef) => call<{ removed: boolean }>('files.remove', { ref: parseFileRef(ref) }),
  });
}
