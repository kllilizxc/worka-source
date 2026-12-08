/** Persistent unread-state tracker for Home breathing; clears only when Home has no unread occurrences. */
export class HomeReminderArrivals {
  private owner?: string;
  private seen = new Set<string>();

  update(owner: string | undefined, _baseline: number, occurrences: readonly string[]): 'remind' | 'clear' | undefined {
    if (owner !== this.owner) {
      this.owner = owner;
      this.seen.clear();
      if (!owner || !occurrences.length) return 'clear';
    }
    if (!owner || !occurrences.length) {
      const had = this.seen.size > 0;
      this.seen.clear();
      return had ? 'clear' : undefined;
    }
    let fresh = false;
    for (const occurrence of occurrences) {
      if (!this.seen.has(occurrence)) fresh = true;
      this.seen.add(occurrence);
    }
    return fresh ? 'remind' : undefined;
  }
}
