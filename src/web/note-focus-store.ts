/** Focus changes belong to the old/new target frames, not every iframe. */
export function createNoteFocusStore() {
  let sequence = 0;
  let target: { noteId: string; itemId?: string; sequence: number } | undefined;
  const listeners = new Set<() => void>();
  return {
    get: (noteId: string) => target?.noteId === noteId ? target : undefined,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    set(next: { noteId: string; itemId?: string }) {
      // A second click is a new request to reveal the same item again.
      target = { ...next, sequence: ++sequence };
      for (const listener of listeners) listener();
    },
  };
}
