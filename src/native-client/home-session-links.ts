import type { HomeHandoffSession } from '../created-note-contract';

const LIVE_STATUSES = new Set<HomeHandoffSession['status']>(['running', 'queued', 'needs-you']);

/** The Home dock shows only currently live handoffs, each session at most once.
 * Background connection runs stay quiet unless they need the person's input. */
export function homeSessionActivityTargets(
  sessions: readonly HomeHandoffSession[],
  coveredSessionIds: Iterable<string> = [],
): HomeHandoffSession[] {
  const covered = new Set(coveredSessionIds);
  const targets = new Map<string, HomeHandoffSession>();
  for (const session of sessions) {
    if (covered.has(session.id) || targets.has(session.id) || !LIVE_STATUSES.has(session.status)) continue;
    if ((session.parentId || session.connection || session.note?.kind === 'connection') && session.status !== 'needs-you') continue;
    targets.set(session.id, session);
  }
  return [...targets.values()].sort((a, b) => {
    if (a.updatedAt !== b.updatedAt) {
      if (a.updatedAt === undefined) return 1;
      if (b.updatedAt === undefined) return -1;
      return b.updatedAt - a.updatedAt;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}


/** One thought rises and lands within its own slot. Keep quiet time even for a single task. */
export const HOME_THOUGHT_ACTIVE_MS = 1248;
const HOME_THOUGHT_SLOT_MS = 1600;

export function homeThoughtRelay(runningIds: readonly string[]) {
  const cycleMs = Math.max(3, runningIds.length) * HOME_THOUGHT_SLOT_MS;
  const peak = 100 * (HOME_THOUGHT_ACTIVE_MS / 2) / cycleMs;
  // Sample a smooth rise/return once, rather than animating or polling in JS.
  // The flat remainder means the glow is fully off between thoughts.
  const points = [0, .1464, .5, .8536, 1, .8536, .5, .1464, 0]
    .map((value, index) => `${value} ${Number((peak * index / 4).toFixed(5))}%`);
  const easing = `linear(${points.join(', ')}, 0 100%)`;
  const delays = new Map<string, number>(runningIds.map((id, index) =>
    [id, index === 0 ? 0 : index * HOME_THOUGHT_SLOT_MS - cycleMs]));
  return { cycleMs, easing, delays };
}
