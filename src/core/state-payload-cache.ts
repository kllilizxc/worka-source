/** Bounded ownership of immutable canonical state payloads, never their durable identity. */
export class StatePayloadCache<T> {
  private readonly entries = new Map<string, { value: T; bytes: number }>()
  private bytes = 0
  constructor(readonly budget: { maxEntries: number; maxBytes: number }) {
    for (const value of Object.values(budget)) if (!Number.isSafeInteger(value) || value < 0) throw new TypeError('State cache budgets must be non-negative safe integers')
  }
  get(key: string): T | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    this.entries.delete(key); this.entries.set(key, entry)
    return entry.value
  }
  set(key: string, value: T, bytes: number): void {
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new TypeError('Invalid state cache byte estimate')
    this.delete(key)
    // Oversized values remain owned by their actual callers, never the idle cache.
    if (!this.budget.maxEntries || bytes > this.budget.maxBytes) return
    this.entries.set(key, { value, bytes }); this.bytes += bytes
    while (this.entries.size > this.budget.maxEntries || this.bytes > this.budget.maxBytes)
      this.delete(this.entries.keys().next().value!)
  }
  delete(key: string): void {
    const entry = this.entries.get(key)
    if (entry) { this.bytes -= entry.bytes; this.entries.delete(key) }
  }
  clear(): void { this.entries.clear(); this.bytes = 0 }
  get stats() { return { entries: this.entries.size, bytes: this.bytes, ...this.budget } }
}

/** Exact encoded size without serializing unchanged immutable object subtrees again. */
export function immutableJsonSizer(): (value: unknown) => number {
  const sizes = new WeakMap<object, number>()
  const size = (value: unknown): number => {
    if (value === undefined) return 0
    if (value === null || typeof value !== 'object') return Buffer.byteLength(JSON.stringify(value), 'utf8')
    const cached = sizes.get(value)
    if (cached !== undefined) return cached
    let bytes = 2
    if (Array.isArray(value)) {
      for (const item of value) bytes += (item === undefined ? 4 : size(item)) + 1
      if (value.length) bytes--
    } else {
      let count = 0
      for (const [key, item] of Object.entries(value)) {
        if (item === undefined) continue
        bytes += Buffer.byteLength(JSON.stringify(key), 'utf8') + 1 + size(item) + 1; count++
      }
      if (count) bytes--
    }
    if (Object.isFrozen(value)) sizes.set(value, bytes)
    return bytes
  }
  return size
}
