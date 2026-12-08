import { useSyncExternalStore } from "react";

/** Width at which an expanded note shares the workspace with its conversation. */
export const WIDE_NOTE_QUERY = "(min-width: 769px)";

/** Width at or below which the canvas has no double-click entry and the "+" launcher opens conversations. */
export const COMPACT_LAUNCHER_QUERY = "(max-width: 768px)";

export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    notify => { const media = window.matchMedia(query); media.addEventListener("change", notify); return () => media.removeEventListener("change", notify); },
    () => window.matchMedia(query).matches,
    () => false,
  );
}

export function isWideNoteLayout(): boolean {
  return window.matchMedia(WIDE_NOTE_QUERY).matches;
}

export function useWideNoteLayout(): boolean {
  return useMediaQuery(WIDE_NOTE_QUERY);
}
