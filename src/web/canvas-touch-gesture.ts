import { zoomCameraAt } from './canvas-camera';
import type { Camera } from './ui-types';

type Point = { x: number; y: number };
type Pinch = { ids: [number, number]; center: Point; distance: number; camera: Camera };
const center = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

/** A second canvas contact owns the gesture until every contact is released. */
export function createCanvasTouchGesture() {
  const points = new Map<number, Point>();
  let claimed = false;
  let pinch: Pinch | null = null;
  const start = (camera: Camera) => {
    const [a, b] = [...points.entries()];
    if (!a || !b || distance(a[1], b[1]) === 0) return;
    pinch = { ids: [a[0], b[0]], center: center(a[1], b[1]), distance: distance(a[1], b[1]), camera: { ...camera } };
  };
  return {
    get claimed() { return claimed; },
    get size() { return points.size; },
    get pointerIds() { return [...points.keys()]; },
    down(id: number, point: Point, camera: Camera, isPrimary?: boolean) {
      // A primary touch contact guarantees no earlier touch remains physically held;
      // purge any uncancelled ghost contacts left behind by an OS app-switch swipe.
      if (isPrimary && points.size > 0) { points.clear(); pinch = null; claimed = false; }
      points.set(id, point);
      if (points.size === 2 && !claimed) { claimed = true; start(camera); }
      return claimed;
    },
    move(id: number, point: Point, camera: Camera): Camera | null {
      if (!points.has(id)) return null;
      points.set(id, point);
      if (!claimed || points.size < 2) return null;
      if (!pinch) { start(camera); return null; }
      const a = points.get(pinch.ids[0]), b = points.get(pinch.ids[1]);
      if (!a || !b) return null;
      const midpoint = center(a, b);
      const zoomed = zoomCameraAt(pinch.camera, distance(a, b) / pinch.distance, pinch.center.x, pinch.center.y);
      return { ...zoomed, x: zoomed.x + midpoint.x - pinch.center.x, y: zoomed.y + midpoint.y - pinch.center.y };
    },
    up(id: number) {
      if (!points.delete(id)) return false;
      const wasClaimed = claimed;
      if (pinch?.ids.includes(id)) pinch = null;
      if (points.size === 0) claimed = false;
      return wasClaimed;
    },
    cancel() {
      const wasClaimed = claimed;
      points.clear(); pinch = null; claimed = false;
      return wasClaimed;
    },
  };
}
