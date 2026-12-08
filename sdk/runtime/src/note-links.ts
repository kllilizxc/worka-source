/** A host-owned reference to one record in another note. */
export interface NoteLinkTarget {
  noteId: string;
  recordId: string;
}

/** A link as returned by the host. `id` is stable for a source/target pair. */
export interface NoteLink {
  id: string;
  label: string;
  target: NoteLinkTarget;
  noteName?: string;
  noteIcon?: import('./note-metadata').NoteIcon;
  /** Active connection files that declare this edge; navigation-only bindings omit it. */
  sourceConnectionIds?: string[];
}

/** Navigation asks the host to reveal a note and deliver its record location. */
export type NoteNavigationTarget = NoteLinkTarget | { href: string; replace?: boolean };

export interface NoteNavigationClient {
  open(target: NoteNavigationTarget): Promise<void>;
}
