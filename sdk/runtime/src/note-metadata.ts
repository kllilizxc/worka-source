/** Resolved by the host from the active publication; never raw SVG markup. */
export type NoteIcon =
  | { type: "svg"; src: string; monochrome?: boolean }
  | { type: "emoji"; value: string };

/** Display policy supplied by the host; never a substitute for server checks. */
export interface SharedNoteAccess {
  readonly kind: 'shared';
  readonly actions: string[];
  readonly previews: boolean;
  /** Live, server-authorized relationships for this shared note's entries. */
  readonly previewLinks?: Array<{sourceEntry: string; key: string; url: string}>;
}
export interface NoteMetadata {
  readonly access?: SharedNoteAccess;
  readonly name: string;
  readonly icon?: NoteIcon;
}
