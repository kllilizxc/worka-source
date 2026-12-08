import type { NoteRecord } from './types';

/** Rebuilt from durable notes; updated only after a successful durable write. */
export class NoteIndex {
  private desktops = new Map<string, Set<string>>();
  private states = new Map<string, Set<string>>();
  replace(id: string, previous?: NoteRecord, current?: NoteRecord) {
    for (const [index, before, after] of [
      [this.desktops, previous?.desktopId, current?.desktopId],
      [this.states, previous?.stateRef, current?.stateRef],
    ] as const) {
      if (before === after) continue;
      if (before !== undefined) {
        const ids = index.get(before);
        ids?.delete(id);
        if (!ids?.size) index.delete(before);
      }
      if (after !== undefined) {
        const ids = index.get(after) ?? new Set<string>();
        ids.add(id);
        index.set(after, ids);
      }
    }
  }
  forDesktop(id: string): readonly string[] { return [...this.desktops.get(id) ?? []]; }
  forState(ref: string): readonly string[] { return [...this.states.get(ref) ?? []]; }
}
