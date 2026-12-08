import { z } from 'zod';
import { NOTE_FILE_ID_PATTERN } from './note-file-reference';

/** Use directly in action inputs/state; the host validates this same reference shape. */
export const fileRefSchema = /* @__PURE__ */ (() => z.object({ id: z.string().regex(NOTE_FILE_ID_PATTERN) }))();

/** Opaque note-owned identity. Possessing or copying a reference never grants access. */
export type NoteFileRef = Readonly<z.output<typeof fileRefSchema>>;
export interface NoteFileInfo extends NoteFileRef {
  readonly name: string;
  /** Author-declared content type; not an executable-content or image validation guarantee. */
  readonly mime: string;
  readonly size: number;
  readonly sha256: string;
}
export interface NoteFilePutOptions {
  name: string;
  mime: string;
  /** Persist before upload; retries must use the same bytes, name and MIME. */
  requestId: string;
}
export interface NoteFiles {
  /** Immutable, at most 20 MiB. Does not publish a URL or share with another note. */
  put(bytes: Uint8Array, options: NoteFilePutOptions): Promise<NoteFileInfo>;
  /** Present only on the view bridge. Test availability before showing native commands. */
  nativeAvailable?(): Promise<boolean>;
  openNative?(ref: NoteFileRef, operation: 'open' | 'reveal'): Promise<void>;
  /** Copy an actual attachment from the invoking agent's current session. */
  copySessionAttachment?(input: { attachmentId: string; requestId: string }): Promise<NoteFileInfo>;
  info(ref: NoteFileRef): Promise<NoteFileInfo>;
  read(ref: NoteFileRef): Promise<Uint8Array>;
  /** Revoke this note reference; shared provider blobs follow provider retention. */
  remove(ref: NoteFileRef): Promise<{ removed: boolean }>;
}
export type NoteFilesReader = Pick<NoteFiles, 'info' | 'read'>;
export { NOTE_FILE_MAX_BYTES } from './note-file-reference';
/** Host protocol only. Base64 never enters the author-facing API. */
export interface NoteFilePutWire extends NoteFilePutOptions { base64: string }
export interface NoteFileReadWire { base64: string }
export type NoteFileCall = <T>(method: string, args: Record<string, unknown>) => Promise<T>;

export { noteFilesClient } from './note-file-client';
