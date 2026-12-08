import { noteHref, type NoteRouteLocation } from '@dsh-workbench/runtime';

/** One location per note in this authenticated source; business state stays in the note. */
export function createNoteRouteStore(baseHref: () => string) {
  const locations = new Map<string, NoteRouteLocation>();
  const listeners = new Map<string, Set<() => void>>();
  let resetSequence = 0;
  return {
    get(noteId: string): NoteRouteLocation {
      let value = locations.get(noteId);
      if (!value) {
        value = { pathname: noteHref(noteId, '/'), search: '', key: `root:${noteId}`, baseHref: baseHref() };
        locations.set(noteId, value);
      }
      return value;
    },
    set(noteId: string, location: NoteRouteLocation) {
      const previous = locations.get(noteId);
      if (previous?.pathname === location.pathname && previous.search === location.search && previous.key === location.key && previous.baseHref === location.baseHref) return;
      locations.set(noteId, location);
      for (const listener of listeners.get(noteId) ?? []) listener();
    },
    reset(noteId: string) {
      const rootPathname = noteHref(noteId, '/');
      const previous = locations.get(noteId);
      if (!previous || (previous.pathname === rootPathname && previous.search === '')) return;
      locations.set(noteId, {
        pathname: rootPathname,
        search: '',
        key: `root:${noteId}:${++resetSequence}`,
        baseHref: baseHref(),
      });
      for (const listener of listeners.get(noteId) ?? []) listener();
    },
    subscribe(noteId: string, listener: () => void) {
      const set = listeners.get(noteId) ?? new Set();
      set.add(listener); listeners.set(noteId, set);
      return () => { set.delete(listener); if (!set.size) listeners.delete(noteId); };
    },
  };
}
export type NoteRouteStore = ReturnType<typeof createNoteRouteStore>;
