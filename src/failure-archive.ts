/**
 * Archiving a failure means "I know about this". Its card leaves 待处理 and
 * the same problem stays quiet while it keeps failing; once the work behind
 * it succeeds again, a later failure is a new incident and comes back. There
 * is no expiry to wait out, and an archive can be taken back.
 */
import type { CoreStore } from './core/store';

const ARCHIVE_PREFIX = 'failure-archive:';
/** Archives of problems nobody has seen for this long are dropped. */
const ARCHIVE_KEEP_MS = 90 * 24 * 60 * 60 * 1000;

export async function archivedAt(core: Pick<CoreStore, 'readRecord'>, fingerprint: string, now = Date.now()): Promise<number | undefined> {
  const archive = (await core.readRecord<{ at?: number }>('records', `${ARCHIVE_PREFIX}${fingerprint}`))?.value;
  if (typeof archive?.at === 'number') return archive.at;
  return undefined;
}

/** Archived, and the work has not succeeded since: still the incident the owner put away. */
export async function isArchived(core: CoreStore, fingerprint: string, latestRunId: string, now = Date.now()): Promise<boolean> {
  const at = await archivedAt(core, fingerprint, now);
  return at !== undefined && !await core.failureRecovered(latestRunId, at);
}

export async function archiveFailures(core: CoreStore, fingerprints: readonly string[], now = Date.now()): Promise<number> {
  for (const fingerprint of fingerprints) {
    await core.writeRecord('records', `${ARCHIVE_PREFIX}${fingerprint}`, { at: now });
    const notice = await core.getNotification(`run:${fingerprint}`);
    if (notice && !notice.value.clearedAt) await core.clearNotification(notice.key, { occurrenceId: notice.value.occurrenceId });
  }
  return fingerprints.length;
}

export async function unarchiveFailures(core: CoreStore, fingerprints: readonly string[]): Promise<number> {
  for (const fingerprint of fingerprints) {
    await core.deleteRecord('records', `${ARCHIVE_PREFIX}${fingerprint}`).catch(() => undefined);
  }
  return fingerprints.length;
}

/** Every archive with the time it was made, for the desk's memory. */
export async function listArchives(core: CoreStore, now = Date.now()): Promise<{ fingerprint: string; at: number }[]> {
  const out: { fingerprint: string; at: number }[] = [];
  for await (const row of core.scanRecords<{ at?: number }>('records', { prefix: ARCHIVE_PREFIX })) {
    if (typeof row.value?.at === 'number') out.push({ fingerprint: row.key.slice(ARCHIVE_PREFIX.length), at: row.value.at });
  }
  return out;
}

export async function pruneArchives(core: CoreStore, now = Date.now()): Promise<number> {
  let removed = 0;
  for await (const row of core.scanRecords<{ at: number }>('records', { prefix: ARCHIVE_PREFIX, filters: [{ field: 'at', op: 'lte', value: now - ARCHIVE_KEEP_MS }] })) {
    if (typeof row.value?.at !== 'number') continue;
    await core.deleteRecord('records', row.key).catch(() => undefined);
    removed += 1;
  }
  return removed;
}
