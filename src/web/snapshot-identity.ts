import type { CanvasGroup, NoteSummary, SessionSummary, WorkbenchSnapshot } from './api';

/** Snapshot sections are JSON projections. Preserve identities when their data did not change. */
export function equal(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && equal((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}
export function retainRecordListIdentity<T extends { id: string }>(previous: T[] | undefined, rows: T[], overlays?: ReadonlyMap<string, Partial<T>>): T[];
export function retainRecordListIdentity<T extends { id: string }>(previous: readonly T[] | undefined, rows: readonly T[], overlays?: ReadonlyMap<string, Partial<T>>): readonly T[];
export function retainRecordListIdentity<T extends { id: string }>(previous: readonly T[] | undefined, rows: readonly T[], overlays: ReadonlyMap<string, Partial<T>> = new Map()): readonly T[] {
  const old = new Map(previous?.map(row => [row.id, row]));
  let same = previous?.length === rows.length;
  const next = rows.map((row, index) => {
    const overlay = overlays.get(row.id);
    const candidate = overlay ? { ...row, ...overlay } : row;
    const prior = old.get(row.id);
    const value = prior && equal(prior, candidate) ? prior : candidate;
    if (previous?.[index] !== value) same = false;
    return value;
  });
  return same ? previous! : next;
}
function retainKeyedListIdentity<T>(previous: T[] | undefined, rows: T[], keyOf: (row: T) => string): T[] {
  const old = new Map(previous?.map(row => [keyOf(row), row]));
  let same = previous?.length === rows.length;
  const next = rows.map((row, index) => {
    const prior = old.get(keyOf(row));
    const value = prior && equal(prior, row) ? prior : row;
    if (previous?.[index] !== value) same = false;
    return value;
  });
  return same ? previous! : next;
}
export function retainSnapshotIdentity(previous: WorkbenchSnapshot | null, next: WorkbenchSnapshot, notes: ReadonlyMap<string, Partial<NoteSummary>>, groups: ReadonlyMap<string, Partial<CanvasGroup>>, sessions: ReadonlyMap<string, Partial<SessionSummary>> = new Map()): WorkbenchSnapshot {
  if (next.workspace && previous?.workspace && next.workspace !== previous.workspace && equal(previous.workspace, next.workspace)) next.workspace = previous.workspace;
  if (next.notes && (next.notes !== previous?.notes || notes.size)) next.notes = retainRecordListIdentity(previous?.notes, next.notes, notes);
  if (next.groups && (next.groups !== previous?.groups || groups.size)) next.groups = retainRecordListIdentity(previous?.groups, next.groups, groups);
  if (next.sessions && (next.sessions !== previous?.sessions || sessions.size)) next.sessions = retainRecordListIdentity(previous?.sessions, next.sessions, sessions);
  if (next.skillConnections && next.skillConnections !== previous?.skillConnections) next.skillConnections = retainRecordListIdentity(previous?.skillConnections, next.skillConnections);
  if (next.runs && next.runs !== previous?.runs) next.runs = retainRecordListIdentity(previous?.runs, next.runs);
  if (next.schedules && next.schedules !== previous?.schedules) next.schedules = retainRecordListIdentity(previous?.schedules, next.schedules);
  if (next.triggers && next.triggers !== previous?.triggers) next.triggers = retainKeyedListIdentity(previous?.triggers, next.triggers, row => `${row.source}:${row.noteId}:${row.id}`);
  if (next.notifications && next.notifications !== previous?.notifications) next.notifications = retainRecordListIdentity(previous?.notifications, next.notifications);
  if (next.interactions && next.interactions !== previous?.interactions) next.interactions = retainRecordListIdentity(previous?.interactions, next.interactions);
  if (previous) {
    const prevRecord = previous as Record<string, unknown>;
    const nextRecord = next as Record<string, unknown>;
    const keys = Object.keys(nextRecord);
    if (keys.length === Object.keys(prevRecord).length && keys.every(key => Object.hasOwn(prevRecord, key) && Object.is(prevRecord[key], nextRecord[key]))) {
      return previous;
    }
  }
  return next;
}
