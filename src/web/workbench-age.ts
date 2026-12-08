/**
 * When this workbench was first seen empty (its first desk was created on a fresh install).
 * Desk records carry no creation time, so that first run records it; a workbench
 * that never created its first desk in this browser counts as established.
 */
const DAY = 86_400_000;
const key = (profile?: string) => `workbench:first-seen:${profile ?? window.__WORKBENCH__?.cwd ?? location.pathname}`;

export function markNewWorkbench(now = Date.now(), profile?: string) {
  try { if (!localStorage.getItem(key(profile))) localStorage.setItem(key(profile), String(now)); }
  catch { /* Without storage the workbench counts as established. */ }
}

/** True during the first `days` days after the first desk, unless the desk already holds older notes. */
export function isNewWorkbench(oldestNoteAt?: number, days = 3, now = Date.now(), profile?: string) {
  let firstSeen = 0;
  try { firstSeen = Number(localStorage.getItem(key(profile))) || 0; } catch { return false; }
  if (!firstSeen || now - firstSeen >= days * DAY) return false;
  return !(oldestNoteAt && now - oldestNoteAt >= days * DAY);
}
