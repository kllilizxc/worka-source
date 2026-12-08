/**
 * While a note fills the screen the chat box floats over it, fixed in place. An expanded conversation steps back to its
 * resting box when the note is pressed. The note is a separate document, so it reports that intent with this event.
 */
export const NOTE_SURFACE_ACTIVITY = 'worka-note-surface-activity';
export type NoteSurfaceActivity = { type: 'press' };

export function parseNoteSurfaceActivity(params: unknown): NoteSurfaceActivity | undefined {
  if (typeof params !== 'object' || params === null) return undefined;
  return (params as { type?: unknown }).type === 'press' ? { type: 'press' } : undefined;
}
