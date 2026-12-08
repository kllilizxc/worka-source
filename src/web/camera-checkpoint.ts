import type { Camera } from './ui-types';

/** Only unsaved intent lives here; successful server writes retire it. */
export function cameraCheckpoint(storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>, key: string) {
  return {
    read(): Camera | undefined {
      try {
        const value = JSON.parse(storage.getItem(key) ?? 'null');
        if (value && [value.x, value.y, value.scale].every(Number.isFinite) && value.scale > 0) return value;
      } catch { /* Restricted storage must not prevent opening a desktop. */ }
    },
    write(camera: Camera) {
      try { storage.setItem(key, JSON.stringify(camera)); } catch { /* Storage is optional. */ }
    },
    acknowledge(camera: Camera) {
      try {
        // An older request completing must not erase a newer gesture.
        if (storage.getItem(key) === JSON.stringify(camera)) storage.removeItem(key);
      } catch { /* Storage is optional. */ }
    },
  };
}
