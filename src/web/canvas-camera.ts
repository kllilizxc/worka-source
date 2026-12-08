import type { Camera } from './ui-types';

export const MIN_CAMERA_SCALE = 0.15;
export const MIN_FIT_CAMERA_SCALE = 0.12;
export const MAX_CAMERA_SCALE = 3;

export function zoomCameraAt(camera: Camera, factor: number, x: number, y: number): Camera {
  if (camera.scale <= MIN_CAMERA_SCALE && factor <= 1) return camera;
  const floor = Math.min(MIN_CAMERA_SCALE, camera.scale);
  const scale = Math.min(MAX_CAMERA_SCALE, Math.max(floor, camera.scale * factor));
  if (scale === camera.scale) return camera;
  return {
    scale,
    x: x - (x - camera.x) / camera.scale * scale,
    y: y - (y - camera.y) / camera.scale * scale,
  };
}

export function wheelCamera(camera: Camera, wheel: { x: number; y: number; dx: number; dy: number; pinch: boolean }): Camera {
  if (wheel.dy === 0 && !wheel.pinch) return { ...camera, x: camera.x - wheel.dx };
  const delta = Math.max(wheel.pinch ? -50 : -100, Math.min(wheel.pinch ? 50 : 100, wheel.dy));
  return zoomCameraAt(camera, Math.exp(-delta * (wheel.pinch ? 0.01 : 0.0015)), wheel.x, wheel.y);
}

export function canvasGridTransform(camera: Camera): string {
  const tile = 40 * camera.scale;
  // Subtract a full tile for blur overscan; modulo keeps the texture bounded
  // while preserving exactly the same world-space dot positions as the cards.
  const wrap = (position: number) => ((position % tile) + tile) % tile - 2 * tile;
  return `translate(${wrap(camera.x)}px, ${wrap(camera.y)}px)`;
}

export const DEFAULT_CAMERA: Camera = { x: 54, y: 76, scale: 1 };
export type CameraBox = { x: number; y: number; width: number; height: number };
export type CameraViewport = { width: number; height: number };
/** Room kept clear for the toolbars above and the composer below. */
export const FIT_INSET = { top: 84, right: 48, bottom: 156, left: 48 };

/** The camera that shows every box inside the visible frame. It zooms out as far as needed but never past 100% in. */
export function fitCamera(boxes: CameraBox[], viewport: CameraViewport, inset = FIT_INSET): Camera {
  if (!boxes.length) return DEFAULT_CAMERA;
  const left = Math.min(...boxes.map(box => box.x));
  const top = Math.min(...boxes.map(box => box.y));
  const width = Math.max(1, Math.max(...boxes.map(box => box.x + box.width)) - left);
  const height = Math.max(1, Math.max(...boxes.map(box => box.y + box.height)) - top);
  const availableWidth = Math.max(120, viewport.width - inset.left - inset.right);
  const availableHeight = Math.max(120, viewport.height - inset.top - inset.bottom);
  const scale = Math.min(1, Math.max(MIN_FIT_CAMERA_SCALE, Math.min(availableWidth / width, availableHeight / height)));
  return {
    scale,
    x: Math.round(inset.left + (availableWidth - width * scale) / 2 - left * scale),
    y: Math.round(inset.top + (availableHeight - height * scale) / 2 - top * scale),
  };
}

/** Zoom by a factor around the middle of what the user is looking at, not the world origin. */
export function zoomCameraCentered(camera: Camera, factor: number, viewport: CameraViewport): Camera {
  return zoomCameraAt(camera, factor, viewport.width / 2, viewport.height / 2);
}

/** Centre one box in the visible frame at the current scale. */
export function focusCamera(camera: Camera, box: CameraBox, viewport: CameraViewport, inset = FIT_INSET): Camera {
  const centerX = inset.left + (viewport.width - inset.left - inset.right) / 2;
  const centerY = inset.top + (viewport.height - inset.top - inset.bottom) / 2;
  return { scale: camera.scale, x: Math.round(centerX - (box.x + box.width / 2) * camera.scale), y: Math.round(centerY - (box.y + box.height / 2) * camera.scale) };
}

/** Programmatic camera moves (toolbar, keyboard, command palette) go through one channel the canvas animates. */
export type CameraCommand = { kind: 'fit' } | { kind: 'zoom'; factor: number } | { kind: 'actual-size' } | { kind: 'focus'; box: CameraBox };
export function createCameraCommands() {
  const listeners = new Set<(command: CameraCommand) => void>();
  let view: { viewportRect(): CameraBox | undefined; reveal(box: CameraBox): void } | undefined;
  return {
    run(command: CameraCommand) { for (const listener of listeners) listener(command); },
    subscribe(listener: (command: CameraCommand) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    viewportRect() { return view?.viewportRect(); },
    reveal(box: CameraBox) { view?.reveal(box); },
    attach(next: NonNullable<typeof view>) { view = next; return () => { if (view === next) view = undefined; }; },
  };
}
export type CameraCommands = ReturnType<typeof createCameraCommands>;

export function cameraViewportRect(camera: Camera, viewport: CameraViewport): CameraBox {
  return { x: -camera.x / camera.scale, y: -camera.y / camera.scale, width: viewport.width / camera.scale, height: viewport.height / camera.scale };
}

export function cameraShowsBox(camera: Camera, box: CameraBox, viewport: CameraViewport, inset = FIT_INSET): boolean {
  return box.x * camera.scale + camera.x >= inset.left && (box.x + box.width) * camera.scale + camera.x <= viewport.width - inset.right
    && box.y * camera.scale + camera.y >= inset.top && (box.y + box.height) * camera.scale + camera.y <= viewport.height - inset.bottom;
}

/** Where a camera command leads from the current camera. */
export function cameraForCommand(command: CameraCommand, current: Camera, boxes: CameraBox[], viewport: CameraViewport): Camera {
  if (command.kind === 'fit') return fitCamera(boxes, viewport);
  if (command.kind === 'zoom') return zoomCameraCentered(current, command.factor, viewport);
  if (command.kind === 'actual-size') return zoomCameraCentered(current, 1 / current.scale, viewport);
  return focusCamera(current, command.box, viewport);
}
