/** The last picture covers a parked view; a short working set avoids reloading
 * the notes the user has just visited while bounding long-lived iframe memory. */
export const CANVAS_NOTE_IDLE_MS = 45_000, CANVAS_NOTE_INPUT_MS = 120_000, CANVAS_NOTE_RECENT = 3;
export type CanvasNoteResidence = {
  near: boolean; visible: boolean; loaded: boolean; snapshot: boolean; protected: boolean;
  allowed: boolean; offSince: number; activeAt: number; inputAt: number; order: number;
};
type Patch = Partial<Pick<CanvasNoteResidence, 'near' | 'visible' | 'loaded' | 'snapshot' | 'protected'>>;

export function planCanvasNoteResidency(notes: ReadonlyMap<string, CanvasNoteResidence>, now: number, blocked: ReadonlySet<string> = new Set()) {
  const recent = new Set([...notes].filter(([, note]) => note.loaded).sort((a, b) => b[1].order - a[1].order).slice(0, CANVAS_NOTE_RECENT).map(([id]) => id));
  const unload: string[] = [];
  let deadline: number | undefined;
  for (const [id, note] of notes) {
    if (!note.allowed || !note.loaded || note.near || note.visible || !note.snapshot || note.protected || blocked.has(id) || recent.has(id)) continue;
    const due = Math.max(note.offSince + CANVAS_NOTE_IDLE_MS, note.activeAt + CANVAS_NOTE_IDLE_MS, note.inputAt + CANVAS_NOTE_INPUT_MS);
    if (now >= due) unload.push(id);
    else deadline = Math.min(deadline ?? Infinity, due);
  }
  return { unload, deadline };
}

export function createCanvasNoteResidency(clock = Date.now) {
  const notes = new Map<string, CanvasNoteResidence>();
  const listeners = new Map<string, Set<() => void>>(), guards = new Map<string, () => boolean>();
  let timer: ReturnType<typeof setTimeout> | undefined, sequence = 0, busy = false, pausedAt: number | undefined;
  const ensure = (id: string) => {
    let note = notes.get(id);
    if (!note) {
      const now = clock();
      notes.set(id, note = { near: false, visible: false, loaded: false, snapshot: false, protected: false, allowed: true, offSince: now, activeAt: now, inputAt: -Infinity, order: 0 });
    }
    return note;
  };
  const publish = (id: string) => { for (const listener of listeners.get(id) ?? []) listener(); };
  const reconcile = () => {
    clearTimeout(timer); timer = undefined;
    if (busy || pausedAt !== undefined) return;
    const blocked = new Set([...guards].filter(([, guard]) => guard()).map(([id]) => id));
    const plan = planCanvasNoteResidency(notes, clock(), blocked);
    for (const id of plan.unload) { notes.get(id)!.allowed = false; publish(id); }
    if (plan.deadline !== undefined) timer = setTimeout(reconcile, Math.max(0, plan.deadline - clock()));
  };
  return {
    allowed: (id: string) => notes.get(id)?.allowed ?? true,
    subscribe(id: string, listener: () => void) {
      const set = listeners.get(id) ?? new Set(); set.add(listener); listeners.set(id, set);
      return () => { set.delete(listener); if (!set.size) listeners.delete(id); };
    },
    update(id: string, patch: Patch) {
      const note = ensure(id), now = clock();
      if (patch.near === false && note.near) note.offSince = now;
      if (patch.near && !note.near || patch.visible && !note.visible) { note.activeAt = now; note.order = ++sequence; }
      if (patch.protected === false && note.protected) note.activeAt = now;
      const wake = (patch.near || patch.visible || patch.protected) && !note.allowed;
      Object.assign(note, patch);
      if (wake) { note.allowed = true; publish(id); }
      reconcile();
    },
    activate(id: string, input = false) {
      const note = ensure(id); note.activeAt = clock(); note.order = ++sequence;
      if (input) note.inputAt = note.activeAt;
      if (!note.allowed) { note.allowed = true; publish(id); }
      reconcile();
    },
    guard(id: string, guard: () => boolean) { guards.set(id, guard); reconcile(); return () => { guards.delete(id); }; },
    interacting(value: boolean) { busy = value; reconcile(); },
    pause(value: boolean) {
      if (value) pausedAt ??= clock();
      else if (pausedAt !== undefined) {
        const away = clock() - pausedAt; pausedAt = undefined;
        for (const note of notes.values()) { note.offSince += away; note.activeAt += away; note.inputAt += away; }
      }
      reconcile();
    },
    reconcile,
    remove(id: string) { notes.delete(id); guards.delete(id); reconcile(); },
    dispose() { clearTimeout(timer); notes.clear(); listeners.clear(); guards.clear(); },
  };
}
export type CanvasNoteResidency = ReturnType<typeof createCanvasNoteResidency>;
