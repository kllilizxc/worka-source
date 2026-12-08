import { createHash } from 'node:crypto';
import type { CoreStore } from '../core/store';
import type { JsonValue } from '../core/types';
import type { ResourceSnapshotStore, ResourceValue } from './types';

const PREFIX = '__worka:resource-snapshot:';
const recordKey = (key: string) => PREFIX + createHash('sha256').update(key).digest('hex');

interface StoredResourceSnapshot {
  key: string;
  data: JsonValue;
  updatedAt: number;
  bytes: number;
}

export interface DurableResourceCacheOptions {
  maxEntries?: number;
  maxItemBytes?: number;
  onError?: (error: unknown) => void;
}

/** Bounded L2 persistence for opt-in `durable` resources so restarts render last-good data at 0ms. */
export class DurableResourceSnapshots implements ResourceSnapshotStore {
  private readonly items = new Map<string, StoredResourceSnapshot>();
  private readonly maxEntries: number;
  private readonly maxItemBytes: number;
  private readonly onError?: (error: unknown) => void;
  private queue: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(private readonly core: Pick<CoreStore, 'scanRecords' | 'writeRecord' | 'deleteRecord'>, options: DurableResourceCacheOptions = {}) {
    this.maxEntries = options.maxEntries ?? 256;
    this.maxItemBytes = options.maxItemBytes ?? 256 * 1024;
    this.onError = options.onError;
  }

  async hydrate(): Promise<void> {
    const loaded: StoredResourceSnapshot[] = [];
    for await (const row of this.core.scanRecords<StoredResourceSnapshot>('records', { prefix: PREFIX })) {
      const item = row.value;
      if (!item || typeof item !== 'object' || typeof item.key !== 'string' || !('data' in item)) continue;
      loaded.push({
        key: item.key,
        data: item.data,
        updatedAt: typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) ? item.updatedAt : row.updatedAt,
        bytes: typeof item.bytes === 'number' && item.bytes >= 0 ? item.bytes : Buffer.byteLength(JSON.stringify(item.data)),
      });
    }
    loaded.sort((a, b) => a.updatedAt - b.updatedAt);
    for (const item of loaded.slice(-this.maxEntries)) {
      if (item.bytes <= this.maxItemBytes) this.items.set(item.key, item);
    }
  }

  read(key: string): ResourceValue | undefined {
    const existing = this.items.get(key);
    if (!existing) return undefined;
    existing.updatedAt = Date.now();
    return existing.data as ResourceValue;
  }

  write(key: string, value: ResourceValue): void {
    if (this.closed) return;
    let bytes: number;
    try {
      bytes = Buffer.byteLength(JSON.stringify(value));
    } catch {
      return;
    }
    if (bytes > this.maxItemBytes) return;
    const record: StoredResourceSnapshot = { key, data: structuredClone(value) as JsonValue, updatedAt: Date.now(), bytes };
    this.items.delete(key);
    this.items.set(key, record);
    const evicted: string[] = [];
    while (this.items.size > this.maxEntries) {
      const oldest = this.items.keys().next().value;
      if (oldest === undefined) break;
      this.items.delete(oldest);
      evicted.push(oldest);
    }
    this.enqueue(async () => {
      if (this.closed) return;
      await this.core.writeRecord('records', recordKey(key), record);
      for (const oldKey of evicted) {
        if (!this.items.has(oldKey)) await this.core.deleteRecord('records', recordKey(oldKey)).catch(() => false);
      }
    });
  }

  remove(key: string): void {
    if (!this.items.delete(key) || this.closed) return;
    this.enqueue(async () => {
      if (!this.closed && !this.items.has(key)) await this.core.deleteRecord('records', recordKey(key)).catch(() => false);
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.queue;
  }

  private enqueue(work: () => Promise<void>): void {
    this.queue = this.queue.then(work).catch(error => {
      if (!this.closed) this.onError?.(error);
    });
  }
}
