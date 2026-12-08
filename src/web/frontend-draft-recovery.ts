import type { JsonValue } from '../runtime/types';
export const DRAFT_RECOVERY_LIMITS = Object.freeze({ keys: 32, checkpointBytes: 512 * 1024, totalBytes: 2 * 1024 * 1024, nodes: 16_384, depth: 32 });
export type DraftCheckpoint = { version: 1; key: string; value: JsonValue; baseline: JsonValue; revision?: string | number | null; intent?: { value: JsonValue; baseline: JsonValue; revision?: string | number | null; requestId: string }; uncertain: boolean; identityOnly?: true; command?: { name: string; input: JsonValue }; receipt?: { result?: JsonValue } };
/** Identifies an unresolved draft from a different code version. */
export type ForeignDraftCheckpoint = { foreign: true; version: string; checkpoint: DraftCheckpoint }
  & Partial<Record<'key' | 'value' | 'intent' | 'receipt' | 'uncertain' | 'identityOnly', never>>;
type Entry = { owner: string; version: string; key: string; generation: string; sequence: number; bytes: number; touched: number; checkpoint?: DraftCheckpoint };
const revision = (value: unknown) => value === undefined || value === null || typeof value === 'string' && value.length <= 256 || typeof value === 'number' && Number.isFinite(value);
const jsonBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
/** Validate before cloning/stringifying. JSON accounting is not a heap guarantee. */
function checkpoint(value: unknown, key: string): { value: DraftCheckpoint; bytes: number } {
  if (!object(value) || value.version !== 1 || value.key !== key || typeof value.uncertain !== 'boolean' || !('value' in value) || !('baseline' in value) || !revision(value.revision)) throw new Error('无效草稿恢复记录');
  if (value.identityOnly !== undefined && value.identityOnly !== true) throw new Error('无效草稿身份标记');
  if (value.identityOnly === true && (!value.intent || !value.command || value.value !== null || value.baseline !== null || !object(value.intent) || value.intent.value !== null || value.intent.baseline !== null || !object(value.command) || value.command.input !== null || value.uncertain !== true)) throw new Error('无效草稿身份恢复记录');
  if (value.intent !== undefined && (!object(value.intent) || !('value' in value.intent) || !('baseline' in value.intent) || !revision(value.intent.revision) || typeof value.intent.requestId !== 'string' || value.intent.requestId.length > 256)) throw new Error('无效草稿保存回执');
  if (value.command !== undefined && (!object(value.command) || typeof value.command.name !== 'string' || !value.command.name || value.command.name.length > 256 || !('input' in value.command))) throw new Error('无效草稿命令身份');
  if (value.receipt !== undefined && !object(value.receipt)) throw new Error('无效草稿命令回执');
  const seen = new Set<object>(); let nodes = 0, bytes = 0;
  const visit = (node: unknown, depth: number) => {
    if (++nodes > DRAFT_RECOVERY_LIMITS.nodes || depth > DRAFT_RECOVERY_LIMITS.depth) throw new Error('草稿恢复记录过于复杂');
    if (node === null || typeof node === 'boolean') { bytes += 5; return; }
    if (typeof node === 'number' && Number.isFinite(node)) { bytes += 24; return; }
    if (typeof node === 'string') { bytes += new TextEncoder().encode(node).byteLength + 2; if (bytes > DRAFT_RECOVERY_LIMITS.checkpointBytes) throw new Error('草稿恢复记录超过单项预算'); return; }
    if (typeof node !== 'object' || !node || seen.has(node)) throw new Error('草稿恢复仅支持 JSON 数据');
    if (!Array.isArray(node) && Object.getPrototypeOf(node) !== Object.prototype && Object.getPrototypeOf(node) !== null) throw new Error('草稿恢复仅支持 JSON 数据');
    seen.add(node); bytes += 2;
    if (Array.isArray(node)) { if (node.length > DRAFT_RECOVERY_LIMITS.nodes) throw new Error('草稿恢复记录过于复杂'); for (const item of node) visit(item, depth + 1); }
    else { const entries = Object.entries(node); if (entries.length > DRAFT_RECOVERY_LIMITS.nodes) throw new Error('草稿恢复记录过于复杂'); for (const [name, item] of entries) { visit(name, depth + 1); visit(item, depth + 1); } }
    seen.delete(node);
  };
  // Drop unrecognized fields before retention; they confer no recovery authority.
  const clean = { version: 1, key, value: value.value, baseline: value.baseline, ...(value.revision !== undefined ? { revision: value.revision } : {}),
    ...(value.intent === undefined ? {} : { intent: { value: (value.intent as Record<string, unknown>).value, baseline: (value.intent as Record<string, unknown>).baseline, requestId: (value.intent as Record<string, unknown>).requestId, ...((value.intent as Record<string, unknown>).revision === undefined ? {} : { revision: (value.intent as Record<string, unknown>).revision }) } }), uncertain: value.uncertain, ...(value.identityOnly === true ? { identityOnly: true } : {}),
    ...(object(value.command) ? { command: { name:value.command.name, input:value.command.input } } : {}),
    ...(object(value.receipt) ? { receipt: 'result' in value.receipt ? { result:value.receipt.result } : {} } : {}) };
  visit(clean, 0); const encoded = JSON.stringify(clean), actual = new TextEncoder().encode(encoded).byteLength;
  if (actual > DRAFT_RECOVERY_LIMITS.checkpointBytes) throw new Error('草稿恢复记录超过单项预算');
  return { value: JSON.parse(encoded) as DraftCheckpoint, bytes: actual };
}
type RecoveryStorage = Pick<Storage, 'getItem' | 'setItem'>;
const STORAGE_KEY = 'worka:note-draft-recovery:v1';
/** Tab-owned checkpoints survive iframe replacement and page refresh. Never business persistence. */
export class FrontendDraftRecovery {
  private entries = new Map<string, Entry>();
  private clock = 0;
  private loaded = false;
  constructor(private readonly storage?: () => RecoveryStorage, private readonly options: { evict?: boolean } = {}) {}
  private load() {
    if (this.loaded) return;
    const raw = this.storage?.().getItem(STORAGE_KEY);
    if (raw) {
      // Stored bytes are untrusted. Reapply the same checkpoint and total budgets,
      // and publish nothing if any entry cannot be recovered exactly.
      if (raw.length > DRAFT_RECOVERY_LIMITS.totalBytes * 2) throw new Error('草稿恢复记录超过预算');
      const values: unknown = JSON.parse(raw);
      if (!Array.isArray(values)) throw new Error('无效草稿恢复记录');
      const restored = new Map<string, Entry>(); let bytes = 0, keys = 0, clock = 0;
      for (const value of values) {
        if (!object(value) || typeof value.owner !== 'string' || typeof value.version !== 'string' || typeof value.generation !== 'string'
          || typeof value.key !== 'string' || !Number.isSafeInteger(value.sequence) || (value.sequence as number) < 0
          || !Number.isSafeInteger(value.touched) || (value.touched as number) < 0) throw new Error('无效草稿恢复记录');
        const { owner, version, generation, key } = value, sequence = value.sequence as number, touched = value.touched as number;
        const id = this.id(owner, version, key);
        if (restored.has(id)) throw new Error('重复草稿恢复记录');
        const record = value.checkpoint === undefined ? undefined : checkpoint(value.checkpoint, key);
        const size = this.metadataBytes(owner, version, generation, key, sequence) + (record?.bytes ?? 0);
        bytes += size; keys += record ? 1 : 0; clock = Math.max(clock, touched);
        if (bytes > DRAFT_RECOVERY_LIMITS.totalBytes || keys > DRAFT_RECOVERY_LIMITS.keys) throw new Error('草稿恢复记录超过预算');
        restored.set(id, { owner, version, generation, key, sequence, touched, bytes: size, ...(record ? { checkpoint: record.value } : {}) });
      }
      this.entries = restored; this.clock = clock;
    }
    this.loaded = true;
  }
  private persist() { this.storage?.().setItem(STORAGE_KEY, JSON.stringify([...this.entries.values()])); }
  private id(owner: string, version: string, key: string) {
    if (!key) throw new Error('草稿恢复需要稳定 key');
    // Semantic identity is not truncated or hashed. Its encoded bytes share the
    // existing checkpoint budget, including Unicode and JSON escaping.
    if (key.length > DRAFT_RECOVERY_LIMITS.checkpointBytes || jsonBytes(key) > DRAFT_RECOVERY_LIMITS.checkpointBytes) throw new Error('草稿恢复记录超过单项预算');
    return JSON.stringify([owner, version, key]);
  }
  private metadataBytes(owner: string, version: string, generation: string, key: string, sequence: number) { return jsonBytes({ owner, version, generation, key, sequence }); }
  /** A full budget first evicts this note's least recently used checkpoints; only other notes' drafts are untouchable. */
  private evictOldest(owner: string, excludeId: string): boolean {
    if (this.options.evict === false) return false;
    let oldestId: string | undefined, oldestTouched = Infinity;
    for (const [id, entry] of this.entries) {
      if (id === excludeId || entry.owner !== owner || !entry.checkpoint) continue;
      // An unresolved execution identity is a replay fence, never an LRU draft.
      if (entry.checkpoint.uncertain && entry.checkpoint.intent && entry.checkpoint.command) continue;
      if (entry.touched < oldestTouched) { oldestId = id; oldestTouched = entry.touched; }
    }
    if (oldestId === undefined) return false;
    this.entries.delete(oldestId);
    return true;
  }
  private checkpointCount() { return [...this.entries.values()].filter(entry => entry.checkpoint).length; }
  private retained() { return [...this.entries.values()].reduce((sum, entry) => sum + entry.bytes, 0); }
  save(owner: string, version: string, generation: string, key: string, sequence: number, input: unknown): Record<string, boolean> {
    this.load();
    const id = this.id(owner, version, key), previous = this.entries.get(id);
    if (!Number.isSafeInteger(sequence) || sequence < 0) throw new Error('无效草稿代际序列');
    if (previous?.generation === generation && sequence <= previous.sequence) return { accepted: false, stale: true };
    const next = checkpoint(input, key);
    const bytes = next.bytes + this.metadataBytes(owner, version, generation, key, sequence);
    let evicted = false;
    if (!previous?.checkpoint && this.checkpointCount() >= DRAFT_RECOVERY_LIMITS.keys) {
      if (!this.evictOldest(owner, id)) throw new Error('草稿恢复名额已满，请先保存现有草稿');
      evicted = true;
    }
    while (this.retained() - (previous?.bytes ?? 0) + bytes > DRAFT_RECOVERY_LIMITS.totalBytes) {
      if (!this.evictOldest(owner, id)) throw new Error('草稿恢复预算已满，请先保存现有草稿');
      evicted = true;
    }
    this.entries.set(id, { owner, version, generation, key, sequence, checkpoint: next.value, bytes, touched: ++this.clock });
    this.persist();
    return evicted ? { accepted: true, evicted: true } : { accepted: true };
  }
  recover(owner: string, version: string, key: string): DraftCheckpoint | ForeignDraftCheckpoint | null {
    this.load();
    const entry = this.entries.get(this.id(owner, version, key));
    // A current-version clear is authoritative even when an older version
    // still has a checkpoint available for explicit migration.
    if (entry) { if (entry.checkpoint) entry.touched = ++this.clock; return entry.checkpoint ? structuredClone(entry.checkpoint) : null; }
    const foreign = [...this.entries.values()].find(item => item.owner === owner && item.key === key && item.checkpoint && item.version !== version);
    if (!foreign) return null;
    foreign.touched = ++this.clock;
    return { foreign: true, version: foreign.version, checkpoint: structuredClone(foreign.checkpoint!) };
  }
  clear(owner: string, version: string, generation: string, key: string, sequence: number): Record<string, boolean> {
    this.load();
    const id = this.id(owner, version, key), previous = this.entries.get(id);
    if (!Number.isSafeInteger(sequence) || sequence < 0) throw new Error('无效草稿代际序列');
    if (previous?.generation === generation && sequence <= previous.sequence) return { accepted: false, stale: true };
    // Clean editors retain only sequence fences, not an effective draft slot.
    // Fences share the existing byte budget; ordinary fences retire with their frontend;
    // never LRU-delete one and allow a delayed checkpoint to resurrect a draft.
    const bytes = this.metadataBytes(owner, version, generation, key, sequence);
    if (this.retained() - (previous?.bytes ?? 0) + bytes > DRAFT_RECOVERY_LIMITS.totalBytes) throw new Error('草稿恢复预算已满，请先保存现有草稿');
    this.entries.set(id, { owner, version, generation, key, sequence, bytes, touched: ++this.clock }); this.persist(); return { accepted: true };
  }
  retire(owner: string, generation: string) {
    try { this.load(); } catch { return; } // Never overwrite unreadable recovery during teardown.
    const checkpoints = [...this.entries.values()].filter(entry => entry.owner === owner && entry.checkpoint);
    for (const [id, entry] of this.entries) {
      if (entry.owner !== owner || entry.generation !== generation || entry.checkpoint) continue;
      // A clear also declines older-version recovery for this version. Keep
      // that decision while its foreign checkpoint exists, without deleting
      // the history or inventing another identity/protocol. Bytes stay budgeted.
      const foreign = checkpoints.some(other => other.key === entry.key && other.version !== entry.version);
      if (!foreign) this.entries.delete(id);
    }
    // Teardown cannot report a recovery acknowledgement. On storage failure the
    // last accepted checkpoint/fence remains available, and reads/writes report it.
    try { this.persist(); } catch { /* Keep the last persisted recovery copy. */ }
  }
  snapshot() { return { keys: this.checkpointCount(), bytes: [...this.entries.values()].reduce((sum, entry) => sum + entry.bytes, 0) }; }
}
export const frontendDraftRecovery = new FrontendDraftRecovery(() => globalThis.sessionStorage);
