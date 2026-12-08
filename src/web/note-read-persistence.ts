import { noteHref, parseWorkbenchHref, parseNoteReadProjection, parseSavedImage, type NoteRouteLocation, type NoteReadProjection } from '@dsh-workbench/runtime/internal';
import type { ContentIdentity } from '../content-identity';
import { canonical } from '../resources/types';
import type { WorkbenchClient } from './api';
import { getWorkingSetStore, type WorkingSetKey, type WorkingSetStore } from './working-set';

export interface NoteReadScope { identity: ContentIdentity; key: WorkingSetKey; address: string }
export interface SavedNoteRead { projection: NoteReadProjection; scroll: number; savedAt?: number }
const listeners = new Map<string, Set<() => void>>();
export function noteReadScope(client: WorkbenchClient, noteId: string, viewVersion: string | undefined, route?: Pick<NoteRouteLocation, 'pathname' | 'search'>): NoteReadScope | undefined {
  const identity = client.getContentIdentity(), desktopId = client.getDesktopId();
  if (!identity || !desktopId || !viewVersion || viewVersion === 'unknown' || viewVersion.length > 200) return;
  const page = parseWorkbenchHref(route ? route.pathname + route.search : noteHref(noteId));
  if (!page || page.noteId !== noteId || page.sessionId || page.pageHref.length > 4096) return;
  const key: WorkingSetKey = { desktopId, kind: 'projection', schema: 1, objectId: noteId, query: 'note.read', input: { viewVersion, route: page.pageHref } };
  return { identity, key, address: canonical([identity.sourceId, identity.instanceId, identity.accountId, identity.deviceId, desktopId, noteId, viewVersion, page.pageHref]) };
}
export function subscribeSavedNoteRead(scope: NoteReadScope, listener: () => void) {
  const callbacks = listeners.get(scope.address) ?? new Set();
  callbacks.add(listener); listeners.set(scope.address, callbacks);
  return () => { callbacks.delete(listener); if (!callbacks.size) listeners.delete(scope.address); };
}
export async function readSavedNoteRead(scope: NoteReadScope, store: WorkingSetStore = getWorkingSetStore()): Promise<SavedNoteRead | undefined> {
  const saved = await store.read<{ version: number; projection: unknown; scroll: unknown }>(scope.identity, scope.key);
  if (!saved?.persisted || !saved.value || typeof saved.value !== 'object' || saved.value.version !== 1) return;
  const projection = parseNoteReadProjection(saved.value.projection, parseSavedImage), scroll = saved.value.scroll;
  if (!projection || typeof scroll !== 'number' || !Number.isFinite(scroll) || scroll < 0 || scroll > 1) return;
  return { projection, scroll, savedAt: saved.savedAt };
}
export async function saveNoteRead(scope: NoteReadScope, value: unknown, store: WorkingSetStore = getWorkingSetStore()) {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>, projection = parseNoteReadProjection(row.projection, parseSavedImage);
  if (!projection || typeof row.scroll !== 'number' || !Number.isFinite(row.scroll) || row.scroll < 0 || row.scroll > 1) return false;
  const result = await store.save(scope.identity, scope.key, { version: 1, projection, scroll: row.scroll });
  if (result.status === 'saved') for (const listener of listeners.get(scope.address) ?? []) listener();
  return result.status !== 'failed';
}
