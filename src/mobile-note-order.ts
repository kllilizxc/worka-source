/** Shared desk reading order: top to bottom, then left to right. Stable ties
 * retain the source order; positions not known yet follow positioned entries. */
export function compareReadingPosition(a?: { top: number; left: number }, b?: { top: number; left: number }): number {
  return (a?.top ?? Infinity) - (b?.top ?? Infinity) || (a?.left ?? Infinity) - (b?.left ?? Infinity) || 0;
}

/** Use desktop geometry only as the unsaved phone order, never as a write. */
export function mobileNoteReadingOrder(notes: readonly { id: string; x: number; y: number }[]): string[] {
  return [...notes].sort((a, b) => compareReadingPosition({ top: a.y, left: a.x }, { top: b.y, left: b.x })).map(note => note.id);
}

/** Saved phone moves take precedence over the default desk reading order. */
export function mobileNoteOrder(ids: readonly string[], saved: readonly string[] = []): string[] {
  const remaining = new Set(ids);
  const ordered: string[] = [];
  for (const id of saved) if (remaining.delete(id)) ordered.push(id);
  return [...ordered, ...remaining];
}

export function moveMobileNote(order: readonly string[], noteId: string, beforeId: string | null): string[] {
  if (!order.includes(noteId) || noteId === beforeId) return [...order];
  const next = order.filter(id => id !== noteId);
  const index = beforeId === null ? next.length : next.indexOf(beforeId);
  next.splice(index < 0 ? next.length : index, 0, noteId);
  return next;
}
