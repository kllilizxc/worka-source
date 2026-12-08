import { createHash } from 'node:crypto';
import type { CoreStore } from './core/store';
import type { DesktopRecord } from './core/types';
import { SerialLanes } from './execution/serial-lanes';
import { HttpError } from './http/status-error';
import type { UsageEvent, UsageHistoryContext } from './usage-history-contract';

export const USAGE_FRONTEND_PREFIX = 'usage-frontend:';
const keepMs = 14 * 24 * 60 * 60 * 1000;
const maxBytes = 32 * 1024 * 1024;
const maxRows = 16_384; // Keys, indexes and envelopes dominate disk use for small events.
const byAge = { prefix: USAGE_FRONTEND_PREFIX, indexedOnly: true as const, orderBy: { field: 'at', direction: 'asc' as const } };

export interface UsageFrontendEvent {
  kind: 'note.opened' | 'compact.presented';
  noteId: string;
  desktopId: string;
  client: 'browser' | 'electron' | 'ios';
  mode: 'local' | 'remote';
  at: number;
}

function parseSubmission(input: unknown) {
  const invalid = () => new HttpError(400, 'Invalid usage event');
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid();
  const { kind, noteId, desktopId, id, client } = input as Record<string, unknown>;
  if ((kind !== 'note.opened' && kind !== 'compact.presented') || (client !== 'browser' && client !== 'electron' && client !== 'ios')
    || typeof id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)
    || typeof noteId !== 'string' || !noteId || noteId.length > 256 || noteId.includes('\0')
    || typeof desktopId !== 'string' || !desktopId || desktopId.length > 256 || desktopId.includes('\0')) throw invalid();
  return { kind, client, noteId, desktopId, id } as const;
}

const writes = new SerialLanes<CoreStore>();
const budget = new WeakMap<CoreStore, { bytes: number; rows: number; expires: number }>();
const size = (row: UsageFrontendEvent) => Buffer.byteLength(JSON.stringify(row));
async function trim(core: CoreStore, now: number, incoming: number) {
  let state = budget.get(core);
  const arriving = incoming > 0 ? 1 : 0;
  if (state && state.expires > now && state.bytes + incoming <= maxBytes && state.rows + arriving <= maxRows) return state;
  try {
    let removals: Array<{ table: string; key: string; expectedRevision: string; delete: true }> = [];
    const removeBatch = async () => { if (removals.length) { await core.commitRecords(removals); removals = []; } };
    for await (const row of core.scanRecords('records', { ...byAge, filters: [{ field: 'at', op: 'lte', value: now - keepMs }] })) {
      removals.push({ table: 'records', key: row.key, expectedRevision: row.revision, delete: true });
      if (removals.length >= 200) await removeBatch();
    }
    await removeBatch();
    const { bytes, rows } = await core.statRecords('records', { prefix: USAGE_FRONTEND_PREFIX, indexedOnly: true });
    state = { bytes, rows, expires: Infinity };
    // Leave some room after a capacity eviction. The next ordinary write stays O(1).
    const targetBytes = bytes + incoming > maxBytes ? Math.floor(maxBytes * 0.95) - incoming : maxBytes;
    const targetRows = rows + arriving > maxRows ? Math.floor(maxRows * 0.95) - arriving : maxRows;
    for await (const row of core.scanRecords<UsageFrontendEvent>('records', byAge)) {
      if (state.bytes <= targetBytes && state.rows <= targetRows) { state.expires = row.value.at + keepMs; break; }
      removals.push({ table: 'records', key: row.key, expectedRevision: row.revision, delete: true });
      state.bytes -= size(row.value);
      state.rows--;
      if (removals.length >= 200) await removeBatch();
    }
    if (removals.length) await removeBatch();
    budget.set(core, state);
    return state;
  } catch (error) {
    budget.delete(core);
    throw error;
  }
}

export function pruneUsageFrontendEvents(core: CoreStore) {
  return writes.run(core, async () => { await trim(core, Date.now(), 0); });
}

/** Authentication belongs to the host route. Scope membership and timestamps are authoritative here. */
export async function admitUsageFrontendEvent(core: CoreStore, input: unknown, remote = false) {
  const { kind, client, desktopId, noteId, id } = parseSubmission(input);
  const [desktop, note] = await Promise.all([core.readRecord<DesktopRecord>('desktops', desktopId), core.getNote(noteId)]);
  if (!desktop || desktop.value.archived || !note || note.value.archived || note.value.desktopId !== desktopId)
    throw new HttpError(404, 'Desktop note not found');
  // For compact presentation the supplied id identifies a desktop visit; for an open it identifies that committed action.
  const identity = createHash('sha256').update(JSON.stringify([desktopId, noteId, kind, id])).digest('hex');
  const key = USAGE_FRONTEND_PREFIX + identity;
  await writes.run(core, async () => {
    if (await core.readRecord('records', key)) return;
    const event: UsageFrontendEvent = { kind, client, desktopId, noteId, at: Date.now(), mode: remote ? 'remote' : 'local' };
    const bytes = size(event);
    const state = await trim(core, event.at, bytes);
    try {
      await core.writeRecord('records', key, event, { expectedRevision: null });
      state.bytes += bytes;
      state.rows++;
      state.expires = Math.min(state.expires, event.at + keepMs);
    } catch (error) { budget.delete(core); throw error; }
  });
}

export async function* frontendHistory(core: CoreStore, ctx: UsageHistoryContext): AsyncGenerator<UsageEvent> {
  ctx.gap('best-effort-client-delivery');
  ctx.gap('frontend-retention-14-days-16384-events-32-MiB');
  ctx.gap('only-instrumented-compact-presentations');
  await pruneUsageFrontendEvents(core);
  for await (const { value } of core.scanRecords<UsageFrontendEvent>('records', {
    ...byAge, filters: [{ field: 'at', op: 'gte', value: Math.max(ctx.from ?? 0, ctx.cutoff - keepMs) }, { field: 'at', op: 'lt', value: ctx.cutoff }],
  })) {
    ctx.signal.throwIfAborted();
    // The cold records namespace may also contain restored data. Project only this contract.
    if ((value.kind !== 'note.opened' && value.kind !== 'compact.presented') || !Number.isSafeInteger(value.at)
      || typeof value.desktopId !== 'string' || typeof value.noteId !== 'string' || !['browser','ios','electron'].includes(value.client)
      || (value.mode !== 'local' && value.mode !== 'remote')) { ctx.gap('invalid-frontend-record'); continue; }
    yield { at: value.at, kind: value.kind, refs: { desktop: ctx.alias('desktop', value.desktopId), note: ctx.alias('note', value.noteId) },
      facts: { client: value.client, mode: value.mode } };
  }
}
