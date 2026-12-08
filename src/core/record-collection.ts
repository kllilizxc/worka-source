import type { CoreStore } from './store';
import type { RecordQuery, RecordStorageStats } from './record-storage';
import type { RecordSnapshot, RecordWriteOptions } from './types';
import { thawJson } from './store';

/** A trusted extension explicitly declares each collection it needs.
 * storagePrefix maps its logical namespace onto existing keys; no data is moved.
 * This is a safe API default, not a sandbox for code importing internal modules.
 */
export interface RecordCollectionScope {
  readonly owner: string;
  readonly collection: string;
  readonly storagePrefix: string;
  /** Optional portable data classification: `'content'` records are automatically exported and restored across desktop ZIPs. */
  readonly portable?: 'content' | 'cache';
}
export type RecordCollectionQuery = Omit<RecordQuery, 'indexedOnly'>;
export interface RecordCollection {
  readonly scope: RecordCollectionScope;
  read<T = unknown>(key: string): Promise<RecordSnapshot<T> | undefined>;
  write<T = unknown>(key: string, value: T, options?: RecordWriteOptions): Promise<RecordSnapshot<T>>;
  update<T = unknown>(key: string, update: (value: T | undefined, current: RecordSnapshot<T> | undefined) => T | Promise<T>, options?: RecordWriteOptions): Promise<RecordSnapshot<T>>;
  delete(key: string, options?: RecordWriteOptions): Promise<boolean>;
  page<T = unknown>(query?: RecordCollectionQuery): Promise<{ readonly rows: readonly RecordSnapshot<T>[]; readonly nextCursor?: string }>;
  stats(query?: RecordCollectionQuery): Promise<RecordStorageStats>;
  /** Change metadata only; read the desired bounded page/record after invalidation. */
  subscribe(callback: (change: { key: string; revision: string }) => void | Promise<void>): () => void;
}

export function recordCollection(core: Pick<CoreStore, 'readRecord' | 'writeRecord' | 'updateRecord' | 'deleteRecord' | 'queryRecords' | 'statRecords' | 'subscribe'>, input: RecordCollectionScope): RecordCollection {
  for (const field of ['owner', 'collection', 'storagePrefix'] as const) {
    const value = input?.[field];
    if (typeof value !== 'string' || !value || value.includes('\0') || value.length > 2048) throw new TypeError(`Record scope ${field} must be a nonempty string of at most 2048 UTF-16 units`);
  }
  if (input.portable !== undefined && input.portable !== 'content' && input.portable !== 'cache') {
    throw new TypeError('Record scope portable must be "content" or "cache"');
  }
  const scope: RecordCollectionScope = Object.freeze({
    owner: input.owner,
    collection: input.collection,
    storagePrefix: input.storagePrefix,
    ...(input.portable ? { portable: input.portable } : {}),
  });
  const key = (value: string) => {
    if (typeof value !== 'string' || value.includes('\0') || value.length > 2048) throw new TypeError('Invalid relative record key');
    return scope.storagePrefix + value;
  };
  const query = (value: RecordCollectionQuery = {}): RecordQuery => ({
    prefix: key(value.prefix ?? ''),
    ...(value.keys === undefined ? {} : { keys: value.keys.map(key) }),
    ...(value.after === undefined ? {} : { after: key(value.after) }),
    ...(value.filters === undefined ? {} : { filters: value.filters }),
    ...(value.anyOf === undefined ? {} : { anyOf: value.anyOf }),
    ...(value.orderBy === undefined ? {} : { orderBy: value.orderBy }),
    ...(value.cursor === undefined ? {} : { cursor: value.cursor }),
    ...(value.limit === undefined ? {} : { limit: value.limit }),
    ...(value.maxBytes === undefined ? {} : { maxBytes: value.maxBytes }),
    indexedOnly: true,
  });
  const owned = <T>(row: RecordSnapshot<T>): RecordSnapshot<T> => thawJson({ ...row, key: row.key.slice(scope.storagePrefix.length) });
  return Object.freeze({
    scope,
    read: async <T>(value: string) => { const row = await core.readRecord<T>('records', key(value)); return row && owned(row); },
    write: async <T>(value: string, record: T, options?: RecordWriteOptions) => owned(await core.writeRecord('records', key(value), record, options)),
    update: async <T>(value: string, update: (record: T | undefined, current: RecordSnapshot<T> | undefined) => T | Promise<T>, options?: RecordWriteOptions) => owned(await core.updateRecord<T>('records', key(value), (record, current) => update(record, current && { ...current, key: current.key.slice(scope.storagePrefix.length) }), { ...options, adopt: false })),
    delete: (value: string, options?: RecordWriteOptions) => core.deleteRecord('records', key(value), options),
    page: async <T>(value?: RecordCollectionQuery) => { const page = await core.queryRecords<T>('records', query(value)); return { ...page, rows: page.rows.map(owned) }; },
    stats: (value?: RecordCollectionQuery) => core.statRecords('records', query(value)),
    subscribe: (callback: (change: { key: string; revision: string }) => void | Promise<void>) => core.subscribe('records', async event => {
      for (const change of event.changes) if (change.key.startsWith(scope.storagePrefix)) await callback({ key: change.key.slice(scope.storagePrefix.length), revision: change.revision });
    }),
  });
}
