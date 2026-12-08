import type { ActivityDetail } from './Panels';
import type { PanelKind } from './ui-types';
import { ui } from './ui-copy';

export type NavigationOrigin =
  | { kind: 'note'; desktopId: string; noteId: string; label: string }
  | { kind: 'panel'; desktopId: string; panel: Exclude<PanelKind, null>; activityDetail?: ActivityDetail; label: string }
  | { kind: 'home'; desktopId: string; label: string };

/** Capture where this navigation was requested, independently of message visibility. */
export function noteNavigationOrigin(state: {
  desktopId: string;
  surfaces: readonly { open: boolean; noteId: string }[];
  panel: PanelKind;
  activityDetail?: ActivityDetail;
  homeSessionId?: string;
  notes: readonly { id: string; title?: string }[];
  backgroundNotes: readonly { id: string; name: string }[];
}, target: {
  noteId: string;
  desktopId?: string;
  userInitiated?: boolean;
  sourceSessionId?: string;
}): NavigationOrigin | undefined {
  if (target.userInitiated === false) return undefined;
  const desktopId = state.desktopId;
  const openNoteId = state.surfaces.find(surface => surface.open)?.noteId;
  if (openNoteId) {
    if (openNoteId === target.noteId && (target.desktopId ?? desktopId) === desktopId) return undefined;
    const label = state.notes.find(note => note.id === openNoteId)?.title
      ?? state.backgroundNotes.find(note => note.id === openNoteId)?.name
      ?? openNoteId;
    return { kind: 'note', desktopId, noteId: openNoteId, label };
  }
  if (state.panel) {
    const label = state.panel === 'activity' ? ui('通知')
      : state.panel === 'recent' ? ui('最近对话')
      : state.panel === 'schedules' ? ui('计划')
      : ui('市场');
    return { kind: 'panel', desktopId, panel: state.panel, activityDetail: state.activityDetail, label };
  }
  if (state.homeSessionId && target.sourceSessionId === state.homeSessionId) {
    return { kind: 'home', desktopId, label: 'Super Agent' };
  }
  return undefined;
}

/**
 * Order notes for the idle launcher: recently visited notes come first.
 * While viewing `activeNoteId`, the previous visited note ranks ahead of the
 * active one so `Cmd+K -> Enter` toggles directly back to the counterpart note.
 */
export function orderNotesByRecency<T extends { id: string }>(
  notes: readonly T[],
  recentIds: readonly string[],
  activeNoteId?: string,
): T[] {
  if (!recentIds.length || notes.length <= 1) return [...notes];
  const byId = new Map(notes.map(note => [note.id, note]));
  const seen = new Set<string>();
  const ordered: T[] = [];
  for (const id of recentIds) {
    if (id === activeNoteId || seen.has(id)) continue;
    const note = byId.get(id);
    if (note) {
      seen.add(id);
      ordered.push(note);
    }
  }
  if (activeNoteId && recentIds.includes(activeNoteId) && !seen.has(activeNoteId)) {
    const current = byId.get(activeNoteId);
    if (current) {
      seen.add(activeNoteId);
      ordered.push(current);
    }
  }
  for (const note of notes) {
    if (!seen.has(note.id)) ordered.push(note);
  }
  return ordered;
}
