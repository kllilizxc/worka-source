export type NoteScrollPosition = { selector: string; x: number; y: number };
/** Tab-local, bounded position memory; never holds note documents or business content. */
export class NoteScrollMemory {
  private readonly entries = new Map<string, NoteScrollPosition[]>();
  read(key: string) { return this.entries.get(key) ?? []; }
  clear(key: string) {
    this.entries.delete(key);
    this.entries.delete(`${key}/compact`);
    this.entries.delete(`${key}/expanded`);
  }
  write(key: string, value: unknown) {
    if (!Array.isArray(value) || value.length > 64) return;
    const positions: NoteScrollPosition[] = [];
    for (const item of value) {
      if (!item || typeof item.selector !== 'string' || item.selector.length > 2048 ||
        !Number.isFinite(item.x) || !Number.isFinite(item.y) || item.x < 0 || item.y < 0 || item.x > 1e8 || item.y > 1e8) return;
      positions.push({ selector: item.selector, x: item.x, y: item.y });
    }
    this.entries.delete(key); this.entries.set(key, positions);
    if (this.entries.size > 200) this.entries.delete(this.entries.keys().next().value!);
  }
}
export const noteScrollMemory = new NoteScrollMemory();
