import { useCallback, useContext, useMemo, useSyncExternalStore } from 'react';
import { DEFAULT_MASCOT_APPEARANCE, normalizeMascotAppearance, normalizeMascotShape, type MascotAppearance } from '../shared/mascot/appearance';
import { DesktopAppearanceContext } from './desktop-appearance-context';

export const MASCOT_APPEARANCE_STORAGE_KEY = 'worka:mascot-appearance';

/** Browser appearance only: no conversation, model or server settings are stored here. */
export function createMascotPreferenceStore(source: Window | undefined) {
  const read = (): MascotAppearance => {
    try { return normalizeMascotAppearance(JSON.parse(source?.localStorage.getItem(MASCOT_APPEARANCE_STORAGE_KEY) ?? 'null')); }
    catch { return DEFAULT_MASCOT_APPEARANCE; }
  };
  let snapshot = read();
  let unsaved = false;
  const listeners = new Set<() => void>();
  const update = (next: MascotAppearance) => {
    if (next.bodyId === snapshot.bodyId && next.eyesId === snapshot.eyesId
      && (next.composerBlur !== false) === (snapshot.composerBlur !== false)
      && Boolean(next.hoverBlur) === Boolean(snapshot.hoverBlur)
      && (next.expandedBlur !== false) === (snapshot.expandedBlur !== false)) return;
    snapshot = next;
    for (const listener of listeners) listener();
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key !== MASCOT_APPEARANCE_STORAGE_KEY && event.key !== null) return;
    try { if (event.storageArea && event.storageArea !== source?.localStorage) return; }
    catch { return; }
    // Read the latest persisted value, including localStorage.clear(), instead
    // of applying an older queued storage event over a newer local selection.
    unsaved = false;
    update(read());
  };
  return {
    getSnapshot: () => snapshot,
    getServerSnapshot: () => DEFAULT_MASCOT_APPEARANCE,
    subscribe(listener: () => void) {
      if (!listeners.size) {
        source?.addEventListener('storage', onStorage);
        // Catch changes made while this part of the application was unmounted.
        if (!unsaved) update(read());
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) source?.removeEventListener('storage', onStorage);
      };
    },
    setAppearance(value: MascotAppearance): boolean {
      const next = normalizeMascotAppearance(value);
      let saved = false;
      try {
        if (source) {
          source.localStorage.setItem(MASCOT_APPEARANCE_STORAGE_KEY, JSON.stringify(next));
          saved = true;
        }
      } catch { /* Apply locally even when the browser refuses persistence. */ }
      unsaved = !saved;
      update(next);
      return saved;
    },
  };
}

const store = createMascotPreferenceStore(typeof window === 'undefined' ? undefined : window);
export const getMascotAppearance = store.getSnapshot;
export const subscribeMascotAppearance = store.subscribe;
export const setMascotAppearance = store.setAppearance;
export function useMascotAppearance(): MascotAppearance {
  const global = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getServerSnapshot);
  const desktop = useContext(DesktopAppearanceContext)?.appearance;
  const bodyId = desktop?.bodyId, eyesId = desktop?.eyesId;
  const composerBlur = desktop?.composerBlur, hoverBlur = desktop?.hoverBlur, expandedBlur = desktop?.expandedBlur;
  return useMemo(() => bodyId && eyesId
    ? normalizeMascotAppearance({ bodyId, eyesId, composerBlur, hoverBlur, expandedBlur })
    : global, [bodyId, eyesId, composerBlur, hoverBlur, expandedBlur, global]);
}
export function useUpdateMascotAppearance() {
  const update = useContext(DesktopAppearanceContext)?.update;
  return useCallback(async (patch: Partial<MascotAppearance>) => update
    ? update(patch)
    : setMascotAppearance({ ...getMascotAppearance(), ...patch }), [update]);
}
/** Shape choices from the market, settings, and welcome must not change blur. */
export function useSetMascotAppearance() {
  const update = useUpdateMascotAppearance();
  return useCallback((value: MascotAppearance) => update(normalizeMascotShape(value)), [update]);
}
