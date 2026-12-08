/** Check the browser's transient activation at the host, not a note-supplied flag. */
export function hasNoteRequestGesture(activation: Pick<UserActivation, 'isActive'> | undefined, activeElement: Element | null, frame: HTMLIFrameElement | null): boolean {
  return activation?.isActive === true && frame !== null && activeElement === frame;
}
