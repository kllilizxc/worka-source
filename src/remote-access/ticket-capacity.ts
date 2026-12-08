import { RemoteAccessError } from '../../sdk/remote-access/src';
import type { AccessLease } from './authority';

/** A device can own many tickets. Recheck each bearer once when the pool is full. */
export async function reclaimRevokedTickets<T extends {bearer: string}>(
  tickets: ReadonlyMap<string, T>, admittedBearer: string, signal: AbortSignal,
  acquire: (ticket: T) => Promise<AccessLease>, drop: (key: string, ticket: T) => void,
) {
  const valid = new Map([[admittedBearer, true]]);
  for (const [key, ticket] of [...tickets]) {
    signal.throwIfAborted();
    if (!valid.has(ticket.bearer)) {
      try {
        (await acquire(ticket)).release();
        valid.set(ticket.bearer, true);
      } catch (error) {
        if (!(error instanceof RemoteAccessError) || error.code !== 'unauthorized') throw error;
        valid.set(ticket.bearer, false);
      }
    }
    if (!valid.get(ticket.bearer) && tickets.get(key) === ticket) drop(key, ticket);
  }
}
