import type { RecordCollection } from '../core/record-collection';
import type { AccessRepository } from './authority';

/** Adapt the existing durable host collection; no token file or second store.
 * The collection must be private to host composition, never a note resource. */
export function remoteAccessRepository(collection: Pick<RecordCollection, 'read' | 'update'>, key: string): AccessRepository {
  return {
    read: async () => (await collection.read(key))?.value,
    update: async change => { await collection.update(key, current => change(current)); },
  };
}
