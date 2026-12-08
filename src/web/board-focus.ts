import { FIT_INSET, type CameraCommand } from './canvas-camera';
import type { Camera } from './ui-types';

/** Portalled card controls and world surfaces share the board's camera channel.
 * Native scrolling cannot reveal elements on the infinite desktop. */
export function watchBoardFocus(doc: Document, camera: () => Camera, run: (command: CameraCommand) => void) {
  const focus = (event: FocusEvent) => {
    const target = event.target;
    const view = doc.defaultView;
    if (!(target instanceof Element) || !view || view.innerWidth <= 768 || target.closest('dialog, [data-mode="expanded"]')) return;
    if (!target.closest('.note-frontend-compact, .group-frame, .conversation-bubble, .connection-marker')) return;
    const box = target.getBoundingClientRect();
    if (!box.width || !box.height) return;
    if (box.left >= FIT_INSET.left && box.right <= view.innerWidth - FIT_INSET.right
      && box.top >= FIT_INSET.top && box.bottom <= view.innerHeight - FIT_INSET.bottom) return;
    const current = camera();
    run({ kind: 'focus', box: { x: (box.x - current.x) / current.scale, y: (box.y - current.y) / current.scale,
      width: box.width / current.scale, height: box.height / current.scale } });
  };
  doc.addEventListener('focusin', focus);
  return () => doc.removeEventListener('focusin', focus);
}
