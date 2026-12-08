export interface CacheEntry {
  retained(): boolean;
  bytes(): number;
  discard(): void;
}
/** Weak identity index plus bounded strong LRU: idle handles may outlive their cached values. */
export class ResourceCache<T extends CacheEntry> {
  private index = new Map<string, WeakRef<T>>();
  private hot = new Map<string, T>();
  private finalizer = new FinalizationRegistry<{key: string; reference: WeakRef<T>}>(({key,reference}) => {
    if (this.index.get(key) === reference) this.index.delete(key);
  });
  constructor(private readonly capacity = 256, private readonly maxBytes = 32 * 1024 * 1024) {}
  get(key: string, create: () => T) {
    let entry = this.index.get(key)?.deref();
    if (!entry) {
      entry = create();
      const reference = new WeakRef(entry);
      this.index.set(key, reference); this.finalizer.register(entry, {key,reference});
    }
    this.touch(key, entry);
    return entry;
  }
  touch(key: string, entry: T) {
    this.hot.delete(key); this.hot.set(key, entry); this.prune();
  }
  values() { return [...this.hot.values()]; }
  /** Admission pressure retires the least recently used idle entries ahead of any live view. */
  evictIdle(except?: T, limit = 1): T[] {
    const evicted: T[] = [];
    for (const [key, entry] of this.hot) {
      if (evicted.length >= limit) break;
      if (entry === except || entry.retained()) continue;
      this.hot.delete(key); entry.discard(); evicted.push(entry);
    }
    return evicted;
  }
  prune() {
    const idle = [...this.hot].filter(([,entry]) => !entry.retained());
    let count = idle.length, bytes = idle.reduce((total,[,entry]) => total + entry.bytes(),0);
    for (const [key,entry] of idle) {
      if (count <= this.capacity && bytes <= this.maxBytes) break;
      bytes -= entry.bytes(); count--; this.hot.delete(key); entry.discard();
    }
  }
  clear() { for (const entry of this.hot.values()) entry.discard(); this.hot.clear(); this.index.clear(); }
  inspect() { return { cached: this.hot.size, bytes: this.values().reduce((sum,entry)=>sum+entry.bytes(),0) }; }
}
