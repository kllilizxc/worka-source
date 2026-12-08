import type { CoreStore } from '../core/store';
import type { AccessRepository } from './authority';
import { createHash } from 'node:crypto';

/** Kept outside states: note state APIs must never expose credential digests. */
export function remoteAccessRepository(core: Pick<CoreStore, 'readRecord' | 'updateRecord'>): AccessRepository {
  return {
    async read() { return (await core.readRecord('remote_access', 'authority'))?.value; },
    async update(change) { await core.updateRecord('remote_access', 'authority', change); },
  };
}

/** Separate identity per operator endpoint; never reuse a key at another server. */
export function relayEnrollmentRepository(core: Pick<CoreStore, 'readRecord' | 'updateRecord'>, origin: string): AccessRepository {
  const id = `relay:${createHash('sha256').update(origin).digest('hex')}`;
  return {
    async read() { return (await core.readRecord('remote_access', id))?.value; },
    async update(change) { await core.updateRecord('remote_access', id, change); },
  };
}
