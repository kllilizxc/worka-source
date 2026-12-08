import type { NoteSummary } from './api';

type Activity = Pick<NoteSummary, 'activeRun' | 'latestRun'>;
const IDLE: Activity = {};

/** Geometry and other notes' activity must not invalidate a runtime frame. */
export function createNoteActivityStore() {
  let activities = new Map<string, Activity>();
  const listeners = new Map<string, Set<() => void>>();
  return {
    get: (id: string): Activity => activities.get(id) ?? IDLE,
    subscribe(id: string, listener: () => void) {
      const set = listeners.get(id) ?? new Set();
      set.add(listener);
      listeners.set(id, set);
      return () => { set.delete(listener); if (!set.size) listeners.delete(id); };
    },
    publish(notes: readonly NoteSummary[]) {
      const next = new Map<string, Activity>();
      const changed = new Set(activities.keys());
      for (const note of notes) {
        const previous = activities.get(note.id) ?? IDLE;
        const activity = previous.activeRun === note.activeRun && previous.latestRun === note.latestRun
          ? previous : { activeRun: note.activeRun, latestRun: note.latestRun };
        if (activity !== IDLE) next.set(note.id, activity);
        if (previous === activity) changed.delete(note.id);
        else changed.add(note.id);
      }
      activities = next;
      for (const id of changed) for (const listener of listeners.get(id) ?? []) listener();
    },
  };
}
