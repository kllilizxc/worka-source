import { ui } from './ui-copy';
/** Small host-side navigation contract shared by the note SDK and UI tests. */
export interface NoteRecordTarget { noteId: string; recordId?: string }

export async function navigateToRecord<T>(target: NoteRecordTarget, ports: {
  find(noteId: string): Promise<T | undefined> | T | undefined;
  reveal(noteId: string): Promise<void>;
  deliver(note: T, recordId?: string): Promise<void> | void;
}) {
  if (!target || typeof target.noteId !== 'string' || !target.noteId.trim()
    || target.recordId !== undefined && (typeof target.recordId !== 'string' || !target.recordId.trim()))
    throw new TypeError('A navigation target must include a noteId and an optional recordId');
  let note = await ports.find(target.noteId);
  if (!note) {
    await ports.reveal(target.noteId);
    note = await ports.find(target.noteId);
  }
  if (!note) throw new Error(ui('找不到目标便笺'));
  await ports.deliver(note, target.recordId);
}
