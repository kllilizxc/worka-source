import type { CanvasGroup, NoteSummary } from './api';

export function groupContainsPoint(group: CanvasGroup, point: { x: number; y: number }) {
  return point.x >= group.x && point.y >= group.y && point.x <= group.x + group.width && point.y <= group.y + group.height;
}

export function groupNotes(group: CanvasGroup, notes: NoteSummary[]) {
  return notes.filter(note => !note.archived && !note.canvasHidden && (group.noteIds?.length ? group.noteIds.includes(note.id) : groupContainsPoint(group, note)));
}

export function groupBubbles<T extends { canvasPosition?: { x: number; y: number } | null }>(group: CanvasGroup, sessions: T[]) {
  return sessions.filter(session => session.canvasPosition && groupContainsPoint(group, session.canvasPosition));
}
