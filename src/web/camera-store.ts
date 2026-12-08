import type { Camera } from './ui-types';

/** Camera changes belong to the canvas, not the application's render state. */
export function createCameraStore(initial: Camera) {
  let camera = initial;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => camera,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    set(next: Camera | ((current: Camera) => Camera)) {
      const value = typeof next === 'function' ? next(camera) : next;
      if (value.x === camera.x && value.y === camera.y && value.scale === camera.scale) return;
      camera = value;
      for (const listener of listeners) listener();
    },
  };
}
export type CameraStore = ReturnType<typeof createCameraStore>;
