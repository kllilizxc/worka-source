import { createContext, useContext, useSyncExternalStore } from 'react';

/** On a phone the expanded note's tools sit beside the chat composer instead of taking a row above the note. The
 * conversation panel offers a seat while its composer can make room there; a note detail docks its tools into it, and
 * the panel makes that room while they are docked. One per workbench. */
export function createNoteToolsSeat() {
  let seat: HTMLElement | null = null, docked = 0;
  const listeners = new Set<() => void>();
  const emit = () => { for (const listener of [...listeners]) listener(); };
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    seat: () => seat,
    docked: () => docked > 0,
    offer(next: HTMLElement | null) { if (seat !== next) { seat = next; emit(); } },
    /** Returns the release. */
    dock() {
      docked++; emit();
      let held = true;
      return () => { if (held) { held = false; docked--; emit(); } };
    },
  };
}
export type NoteToolsSeat = ReturnType<typeof createNoteToolsSeat>;
/** Each workbench provides its own; a lone panel and detail (fixtures, embeds) share the default. */
export const NoteToolsSeatContext = createContext<NoteToolsSeat>(createNoteToolsSeat());
export function useNoteToolsSeat() {
  const store = useContext(NoteToolsSeatContext);
  return useSyncExternalStore(store.subscribe, store.seat, store.seat);
}
export function useNoteToolsDocked() {
  const store = useContext(NoteToolsSeatContext);
  return useSyncExternalStore(store.subscribe, store.docked, store.docked);
}
