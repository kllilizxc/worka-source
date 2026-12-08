/** Canvas actions recorded as content-free facts for memory; retained for 30 days. */
import { randomUUID } from 'node:crypto';
import type { CoreStore } from './core/store';

export const OBSERVATION_PREFIX = 'observation:';
export const OBSERVATION_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

export interface Observation {
  id: string;
  at: number;
  kind: string;
  noteId?: string;
  desktopId?: string;
  /** The object the fact is about: a card, schedule, link or run id. */
  ref?: string;
}

type Core = Pick<CoreStore, 'writeRecord' | 'listRecords' | 'deleteRecord' | 'readRecord' | 'getNote'>;

/** User calls that are canvas actions, and the kind each is recorded as. */
const USER_ACTIONS: Record<string, string> = {
  'note.create': 'note.create', 'note.archive': 'note.archive',
  'note.restore': 'note.restore', 'note.delete': 'note.delete', 'note.pause': 'note.pause', 'note.resume': 'note.resume', 'note.update': 'note.update',
  'code.activate': 'view.activate',
  'connection.create': 'connection.create', 'connection.update': 'connection.update', 'connection.archive': 'connection.delete',
  'schedule.upsert': 'schedule.upsert', 'schedule.delete': 'schedule.delete',
  'desktop.create': 'desktop.create', 'desktop.import': 'desktop.import', 'skill.instantiate': 'skill.instantiate',
};

const recordedKinds = new Set([...Object.values(USER_ACTIONS), 'note.copy', 'state.edit']);
export const exportObservationKind = (kind: string) => recordedKinds.has(kind) ? kind : 'other';

export async function observe(core: Core, fact: Omit<Observation, 'id' | 'at'> & { at?: number }): Promise<Observation> {
  const record: Observation = { id: `${OBSERVATION_PREFIX}${randomUUID()}`, at: fact.at ?? Date.now(), kind: fact.kind,
    ...(fact.noteId ? { noteId: fact.noteId } : {}), ...(fact.desktopId ? { desktopId: fact.desktopId } : {}), ...(fact.ref ? { ref: fact.ref } : {}) };
  await core.writeRecord('observations', record.id, record as never);
  return record;
}

/** Newest first; `since` bounds by time only. */
export async function recentObservations(core: Pick<CoreStore, 'listRecords'>, options: { since?: number; desktopId?: string; limit?: number } = {}): Promise<Observation[]> {
  const since = options.since ?? 0;
  const rows = await core.listRecords<Observation>('observations', { where: value => value.at >= since && (!options.desktopId || !value.desktopId || value.desktopId === options.desktopId) });
  return rows.map(row => row.value).sort((a, b) => b.at - a.at).slice(0, options.limit ?? 500);
}

export async function pruneObservations(core: Pick<CoreStore, 'listRecords' | 'deleteRecord'>, now = Date.now()): Promise<number> {
  let removed = 0;
  for (const row of await core.listRecords<Observation>('observations', { where: value => now - value.at > OBSERVATION_KEEP_MS })) {
    await core.deleteRecord('observations', row.key).catch(() => undefined);
    removed += 1;
  }
  return removed;
}

/** Record one user call as a canvas fact for memory. */
export async function observeUserCall(core: Core, method: string, input: Record<string, unknown>, result: unknown, now = Date.now()): Promise<void> {
  // Instantiating another note is copying it.
  const kind = method === 'note.update' && (Object.hasOwn(input, 'value') || Object.hasOwn(input, 'patch')) ? 'state.edit'
    : method === 'skill.instantiate' && typeof input.skillId === 'string' && input.skillId.startsWith('note:') ? 'note.copy' : USER_ACTIONS[method];
  if (!kind) return;
  const out = result && typeof result === 'object' ? result as Record<string, unknown> : {};
  const created = typeof out.id === 'string' ? out.id : out.note && typeof (out.note as { id?: unknown }).id === 'string' ? (out.note as { id: string }).id : undefined;
  const noteId = typeof input.noteId === 'string' ? input.noteId : kind.startsWith('note.') && created ? created : undefined;
  const ref = typeof input.scheduleId === 'string' ? input.scheduleId : typeof input.connectionId === 'string' ? input.connectionId
    : typeof input.id === 'string' ? input.id : kind.startsWith('note.') ? undefined : created;
  const desktopId = typeof input.desktopId === 'string' ? input.desktopId : noteId ? (await core.getNote(noteId))?.value.desktopId : undefined;
  await observe(core, { at: now, kind, ...(noteId ? { noteId } : {}), ...(desktopId ? { desktopId } : {}), ...(ref ? { ref } : {}) });
}

/** One line per fact for a prompt: `id · time · kind · note · ref`. */
export function observationLine(item: Observation, when: (at: number) => string, noteName?: (id: string) => string | undefined): string {
  const note = item.noteId ? ` · 便笺 ${item.noteId}${noteName?.(item.noteId) ? `「${noteName(item.noteId)}」` : ''}` : '';
  return `${item.id} · ${when(item.at)} · ${item.kind}${note}${item.ref ? ` · ${item.ref}` : ''}`;
}
