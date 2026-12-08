import { parseContentIdentity, type ContentIdentity } from '../content-identity';
import { canonical, type ResourceRequest } from '../resources/types';
import type { ResourceClientOptions } from './resource-client';
import { getWorkingSetStore, type WorkingSetStore, type WorkingSetKey } from './working-set';
import type { DesktopRecord } from '../core/types';

// Save only the existing host display contract. Arbitrary provider payloads and
// credentials are not implicitly approved for persistent display storage.
const desktopParts = new Set(['desktop.notes', 'desktop.layouts', 'desktop.activity', 'desktop.groups', 'desktop.sessions']);
export function workingSetResourceKey(request: ResourceRequest): WorkingSetKey | undefined {
  if (request.name === 'desktop.list' || request.name === 'workspace.info') {
    return { desktopId: '@directory', kind: 'directory', schema: 1, query: request.name, input: request.input };
  }
  const input = request.input && typeof request.input === 'object' && !Array.isArray(request.input) ? request.input : undefined;
  if (!desktopParts.has(request.name) || typeof input?.desktopId !== 'string' || !input.desktopId) return;
  const normalizedInput = request.name === 'desktop.sessions' ? { desktopId: input.desktopId } : request.input;
  return { desktopId: input.desktopId, kind: 'overview', schema: 1, query: request.name, input: normalizedInput };
}
/** Resolve only an authenticated document's identity, never an origin/name fallback. */
export function currentContentIdentity(): ContentIdentity | undefined {
  return typeof window === 'undefined' ? undefined : parseContentIdentity(window.__WORKA_CONTENT_IDENTITY__);
}

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const rows = (value: unknown) => Array.isArray(value) && value.every(row => object(row) && typeof row.id === 'string');
/** Disk is fallible even when JSON parses. Check the shape consumed by the
 * shared desktop projection before restoring it into React. */
function displayValue(name: string, value: unknown): boolean {
  if (name === 'workspace.info') return object(value) && typeof value.name === 'string';
  if (name === 'desktop.sessions') return object(value) && rows(value.sessions) && Array.isArray(value.interactions) && value.interactions.every(object);
  if (!rows(value)) return false;
  if (name === 'desktop.list') return (value as Record<string, unknown>[]).every(row => {
    const camera = row.camera;
    return typeof row.name === 'string' && (camera === undefined || object(camera) && ['x', 'y', 'scale'].every(key => typeof camera[key] === 'number' && Number.isFinite(camera[key])));
  });
  return true;
}

/** Directory names alone are not an offline desktop. Require the same core
 * projections that the actual workbench needs before offering a cached entry. */
export async function readSavedDesktopDirectory(identity: ContentIdentity, store: WorkingSetStore = getWorkingSetStore()): Promise<DesktopRecord[]> {
  const read = async (name: string, input: Record<string, string>) => {
    const key = workingSetResourceKey({ name, input });
    if (!key) return;
    const saved = await store.read(identity, key);
    return saved?.persisted && displayValue(name, saved.value) ? saved.value : undefined;
  };
  const [directory, workspace] = await Promise.all([read('desktop.list', {}), read('workspace.info', {})]);
  if (!directory || !workspace) return [];
  const entries = (directory as DesktopRecord[]).filter(row => !row.archived);
  const ready = await Promise.all(entries.map(async desktop => {
    const [notes, layouts] = await Promise.all([read('desktop.notes', { desktopId: desktop.id }), read('desktop.layouts', { desktopId: desktop.id })]);
    return notes !== undefined && layouts !== undefined ? desktop : undefined;
  }));
  return ready.filter((row): row is DesktopRecord => row !== undefined);
}

export function resourcePersistence(identity: ContentIdentity, store: WorkingSetStore = getWorkingSetStore()) {
  let active = true;
  const failures = new Set<string>(), writes = new Map<string, number>();
  const listeners = new Set<() => void>();
  const options: Pick<ResourceClientOptions, 'onCreate' | 'onSnapshot'> = {
    onCreate(request, resource) {
      const key = workingSetResourceKey(request);
      if (!key) return;
      void store.read(identity, key).then(saved => {
        if (active && saved?.persisted && displayValue(request.name, saved.value)) resource.restore(saved.value);
      }).catch(() => { /* Cache is optional; live resources still own recovery. */ });
    },
    onSnapshot(request, snapshot) {
      const key = workingSetResourceKey(request);
      if (!active || !key || snapshot.data === undefined || snapshot.stale || snapshot.error || !displayValue(request.name, snapshot.data)) return;
      const address = canonical([request.name, request.input]), serial = (writes.get(address) ?? 0) + 1;
      writes.set(address, serial);
      void store.save(identity, key, snapshot.data).then(result => {
        if (!active || writes.get(address) !== serial || result.status === 'superseded') return;
        const before = failures.size > 0;
        if (result.status === 'failed') failures.add(address); else failures.delete(address);
        if (before !== (failures.size > 0)) for (const listener of listeners) listener();
      });
    },
  };
  return {
    options,
    getStatus: () => failures.size > 0,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    activate() { active = true; },
    deactivate() { active = false; },
    protectDesktop(desktopId: string) { store.protectDesktop(identity, desktopId); },
    async revoke() { active = false; return store.clearContent(identity); },
  };
}
