import { createHash } from 'node:crypto';
import type { FileAttachmentRef } from '@deepseek-ai/dsh-attachment/types';
import { lookup } from 'mime-types';
import { callerDesktop } from './note-control';
import type { CoreStore } from './core/store';
import type { AccessContext } from './runtime/types';
import { fileRefSchema, NOTE_FILE_MAX_BYTES, type NoteFileInfo, type NoteFilePutWire, type NoteFileRef, type NoteFileReadWire } from '../sdk/runtime/src/note-files';

export interface NoteFileProvider {
  save(data: Uint8Array, name: string): Promise<FileAttachmentRef>;
  read(ref: FileAttachmentRef): AsyncIterable<Uint8Array>;
  readSessionAttachment?: (sessionId: string, attachmentId: string, maxBytes: number) => Promise<{ name: string; mime?: string; bytes: Uint8Array }>;
}
export interface ExportedNoteFile {
  readonly id: string;
  readonly requestId: string;
  readonly name: string;
  readonly mime: string;
  readonly size: number;
  readonly sha256: string;
  readonly bytes: Buffer;
}
export interface NoteFileHost {
  put(input: NoteFilePutWire, options: { access: AccessContext }): Promise<NoteFileInfo>;
  copySessionAttachment?(input: { attachmentId: string; requestId: string }, options: { access: AccessContext }): Promise<NoteFileInfo>;
  info(ref: NoteFileRef, options: { access: AccessContext; ownedOnly?: boolean }): Promise<NoteFileInfo>;
  read(ref: NoteFileRef, options: { access: AccessContext; ownedOnly?: boolean }): Promise<NoteFileReadWire>;
  remove(ref: NoteFileRef, options: { access: AccessContext }): Promise<{ removed: boolean }>;
  exportNoteFiles?(noteId: string, referencedIds?: ReadonlySet<string>): Promise<ExportedNoteFile[]>;
}
type Receipt = { owner: string; requestId: string; info: NoteFileInfo; status: 'pending' | 'ready' | 'removed'; attachment?: FileAttachmentRef };
const digest = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
function token(value: unknown, label: string, limit: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || /[\u0000-\u001f\u007f]/.test(value)) throw new Error(`Invalid note file ${label}`);
  return value;
}
function reference(value: NoteFileRef): string {
  const parsed = fileRefSchema.safeParse(value);
  if (!parsed.success) throw new Error('Invalid note file reference');
  return parsed.data.id;
}
function decode(input: NoteFilePutWire) {
  const name = token(input?.name, 'name', 255);
  if (/[\\/]/.test(name) || name === '.' || name === '..') throw new Error('Note file name must not be a path');
  const mime = token(input.mime, 'MIME type', 255);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]*\/[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]*$/.test(mime)) throw new Error('Invalid note file MIME type');
  const requestId = token(input.requestId, 'requestId', 256);
  if (typeof input.base64 !== 'string' || input.base64.length > Math.ceil(NOTE_FILE_MAX_BYTES / 3) * 4) throw new Error('Note files are limited to 20 MiB');
  const bytes = Buffer.from(input.base64, 'base64');
  if (bytes.length > NOTE_FILE_MAX_BYTES || bytes.toString('base64') !== input.base64) throw new Error('Invalid or oversized note file bytes');
  return { name, mime, requestId, bytes };
}

/**
 * DSH owns binary storage. These receipts own admission and note scope; a valid
 * provider reference never substitutes for this authorization. No host path is exposed.
 */
export function noteFilesHost(core: CoreStore, provider: NoteFileProvider): NoteFileHost {
  const owner = async (access: AccessContext, read = false) => {
    const id = token(access?.noteId, 'owner', 512);
    const note = await core.getNote(id);
    if (!note || note.value.archived && !read) throw new Error('Note file owner is unavailable');
    return id;
  };
  const owned = async (ref: NoteFileRef, access: AccessContext, ownedOnly?: boolean) => {
    const id = reference(ref), noteId = await owner(access, true);
    const row = await core.readRecord<Receipt>('records', id);
    if (!row || row.value.info.id !== id || row.value.status !== 'ready' || !row.value.attachment) throw new Error('Note file is unavailable or belongs to another note');
    if (row.value.owner !== noteId) {
      if (ownedOnly) throw new Error('Note file belongs to another note');
      const [source, target] = await Promise.all([core.getNote(noteId), core.getNote(row.value.owner)]);
      if (!source?.value.desktopId || source.value.desktopId !== target?.value.desktopId) throw new Error('Note file is unavailable or belongs to another desktop');
    }
    return row;
  };
  const readBytes = async (info: NoteFileInfo, attachment: FileAttachmentRef): Promise<Buffer> => {
    if (!Number.isSafeInteger(info.size) || info.size < 0 || info.size > NOTE_FILE_MAX_BYTES) throw new Error('Invalid note file size');
    const parts: Buffer[] = []; let size = 0;
    for await (const part of provider.read(attachment)) {
      size += part.byteLength;
      if (size > info.size || size > NOTE_FILE_MAX_BYTES) throw new Error('Note file read exceeds its admitted size');
      parts.push(Buffer.from(part));
    }
    const bytes = Buffer.concat(parts);
    if (size !== info.size || digest(bytes) !== info.sha256) throw new Error('Note file integrity check failed');
    return bytes;
  };
  const host: NoteFileHost = {
    put: async (input, { access }) => {
      const { name, mime, requestId, bytes } = decode(input), noteId = await owner(access);
      const id = `note-file:${digest(JSON.stringify([noteId, requestId]))}`;
      const info: NoteFileInfo = { id, name, mime, size: bytes.length, sha256: digest(bytes) };
      const same = (row: Receipt) => row.owner === noteId && row.requestId === requestId && JSON.stringify(row.info) === JSON.stringify(info);
      // Reserve immutable intent before publishing binary bytes. Interrupted uploads
      // can resume this identity, but may never change its content or resurrect deletion.
      let receipt = await core.readRecord<Receipt>('records', id);
      if (!receipt) {
        try { receipt = await core.writeRecord<Receipt>('records', id, { owner: noteId, requestId, info, status: 'pending' }, { expectedRevision: null }); }
        catch (error) { receipt = await core.readRecord<Receipt>('records', id); if (!receipt) throw error; }
      }
      if (!same(receipt.value)) throw new Error('Note file requestId is already used for different content');
      if (receipt.value.status === 'removed') throw new Error('Note file requestId has been removed; use a new identity');
      if (receipt.value.status === 'ready') return receipt.value.info;
      await owner(access);
      const attachment = await provider.save(bytes, name);
      if (attachment.bytes !== info.size) throw new Error('Attachment provider returned mismatched file bytes');
      // Provider IDs are opaque (the local DSH store uses `sha256:<digest>`).
      // Verify the persisted bytes through its public reader before publishing our receipt.
      await readBytes(info, attachment);
      await owner(access);
      const ready = await core.updateRecord<Receipt>('records', id, current => {
        if (!current || !same(current) || current.status === 'removed') throw new Error('Note file intent changed while uploading');
        return { ...current, attachment, status: 'ready' };
      });
      return ready.value.info;
    },
    copySessionAttachment: async (input, { access }) => {
      const { caller } = access;
      const sessionId = caller.kind === 'agent' && caller.sessionId;
      const noteId = await owner(access);
      const desktop = (await core.getNote(noteId))?.value.desktopId;
      if (!provider.readSessionAttachment || !sessionId || caller.skillCause || caller.scheduleId || !desktop ||
          await callerDesktop(core, { kind: 'agent', sessionId }) !== desktop)
        throw new Error('Attachment import requires a session on the current desktop');
      const id = token(input?.attachmentId, 'attachment ID', 512);
      const requestId = token(input.requestId, 'requestId', 256);
      const { bytes, name, mime } = await provider.readSessionAttachment(sessionId, id, NOTE_FILE_MAX_BYTES);
      return host.put({ name, mime: (mime ?? lookup(name)) || 'application/octet-stream',
        requestId, base64: Buffer.from(bytes).toString('base64') }, { access });
    },
    info: async (ref, { access, ownedOnly }) => (await owned(ref, access, ownedOnly)).value.info,
    read: async (ref, { access, ownedOnly }) => {
      const row = await owned(ref, access, ownedOnly), { info, attachment } = row.value;
      const bytes = await readBytes(info, attachment!);
      // Revocation during a slow provider read also takes effect before returning bytes.
      const latest = await owned(ref, access, ownedOnly);
      if (latest.revision !== row.revision) throw new Error('Note file changed during read');
      return { base64: bytes.toString('base64') };
    },
    remove: async (ref, { access }) => {
      const id = reference(ref), noteId = await owner(access);
      let removed = false;
      await core.updateRecord<Receipt>('records', id, current => {
        if (!current || current.owner !== noteId || current.info.id !== id) throw new Error('Note file is unavailable or belongs to another note');
        if (current.status === 'pending') throw new Error('Note file upload is not complete');
        removed = current.status !== 'removed';
        // Revoke only this owner's reference. The content-addressed DSH blob can be
        // shared with another note/session, so physical retention belongs to DSH.
        const { attachment: _attachment, ...receipt } = current;
        return { ...receipt, status: 'removed' };
      });
      return { removed };
    },
    exportNoteFiles: async (noteId, referencedIds) => {
      const sourceNote = await core.getNote(noteId);
      if (!sourceNote) return [];
      const receipts = new Map<string, Receipt>();
      if (referencedIds !== undefined) {
        for (const refId of referencedIds) {
          if (receipts.has(refId) || !/^note-file:[a-f0-9]{64}$/.test(refId)) continue;
          const row = await core.readRecord<Receipt>('records', refId);
          if (!row || row.value.status !== 'ready' || !row.value.attachment || row.value.info?.id !== refId) continue;
          if (row.value.owner === noteId) {
            receipts.set(refId, row.value);
            continue;
          }
          if (sourceNote.value.desktopId) {
            const ownerNote = await core.getNote(row.value.owner);
            if (ownerNote?.value.desktopId === sourceNote.value.desktopId) {
              receipts.set(refId, row.value);
            }
          }
        }
      } else {
        for await (const row of core.scanRecords<Receipt>('records', {
          prefix: 'note-file:', filters: [{ field: 'owner', value: noteId }], indexedOnly: true,
        })) {
          if (row.value.status === 'ready' && row.value.attachment && row.value.info?.id === row.key) {
            receipts.set(row.key, row.value);
          }
        }
      }
      const bytesBySha = new Map<string, Buffer>();
      const exported: ExportedNoteFile[] = [];
      for (const receipt of [...receipts.values()].sort((a, b) => a.info.id.localeCompare(b.info.id))) {
        try {
          let bytes = bytesBySha.get(receipt.info.sha256);
          if (!bytes) {
            bytes = await readBytes(receipt.info, receipt.attachment!);
            bytesBySha.set(receipt.info.sha256, bytes);
          }
          exported.push({
            id: receipt.info.id,
            requestId: receipt.requestId,
            name: receipt.info.name,
            mime: receipt.info.mime,
            size: receipt.info.size,
            sha256: receipt.info.sha256,
            bytes,
          });
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
          throw error;
        }
      }
      return exported;
    },
  };
  return host;
}

/** Host-owned note deletion revokes references without unlinking shared DSH binaries. */
export async function revokeNoteFiles(core: CoreStore, noteId: string): Promise<void> {
  for await (const row of core.scanRecords<Receipt>('records', {
    prefix: 'note-file:', filters: [{ field: 'owner', value: noteId }], indexedOnly: true,
  })) {
    await core.updateRecord<Receipt>('records', row.key, current => {
      if (!current || current.owner !== noteId) throw new Error('Note file ownership changed during deletion');
      const { attachment: _attachment, ...receipt } = current;
      return { ...receipt, status: 'removed' };
    });
  }
}
