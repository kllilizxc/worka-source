import type { CommentPoint, CommentRect, CommentSummary } from '../comment-contract';
import type { Camera } from './ui-types';

export type CommentAnchor = Pick<CommentSummary, 'anchor' | 'surfaces'>;
export type CommentSurface = CommentAnchor['surfaces'][number];
type View = 'compact' | 'expanded';

/** A note anchor remains a note anchor even when its current surface is absent. */
export function commentAnchorPoint(item: CommentAnchor, options: {
  camera: Camera;
  expandedNoteId?: string;
  noteBounds: (surface: CommentSurface, mode: View) => CommentRect | undefined;
  hostPoint?: (surface: CommentSurface) => CommentPoint | undefined;
  resolved?: (surface: CommentSurface) => CommentPoint | null | undefined;
}): CommentPoint | undefined {
  const mode = options.expandedNoteId ? 'expanded' : 'compact';
  const notes = item.surfaces.filter(surface => surface.kind === 'note' && surface.noteId);
  const surface = options.expandedNoteId
    ? notes.find(surface => surface.noteId === options.expandedNoteId)
    : notes[0];
  if (surface) {
    if (surface.mode && surface.mode !== mode) return;
    const bounds = options.noteBounds(surface, mode);
    if (!bounds || bounds.width <= 0 || bounds.height <= 0) return;
    if (options.resolved && !surface.surfaceId.startsWith('host-note:')) {
      const resolved = options.resolved(surface);
      return resolved && resolved.x >= bounds.x && resolved.x <= bounds.x + bounds.width &&
        resolved.y >= bounds.y && resolved.y <= bounds.y + bounds.height ? resolved : undefined;
    }
    const normalized = surface.normalizedRect;
    return normalized ? {
      x: bounds.x + Math.min(1, Math.max(0, normalized.x + normalized.width)) * bounds.width,
      y: bounds.y + Math.min(1, Math.max(0, normalized.y)) * bounds.height,
    } : undefined;
  }
  if (notes.length || options.expandedNoteId) return;
  const host = item.surfaces.find(surface => surface.kind === 'host');
  if (host) return options.hostPoint?.(host);
  const world = item.anchor.canvasRect;
  if (!world) return;
  return { x: options.camera.x + (world.x + world.width) * options.camera.scale, y: options.camera.y + world.y * options.camera.scale };
}

/** Use the current anchor and measured panel size, including a soft keyboard. */
export function commentPopoverPosition(anchor: CommentRect, panel: { width: number; height: number }, viewport: CommentRect) {
  const inset = 12, gap = 12;
  const width = Math.min(panel.width, Math.max(0, viewport.width - inset * 2));
  const height = Math.min(panel.height, Math.max(0, viewport.height - inset * 2));
  const right = viewport.x + viewport.width - inset;
  const bottom = viewport.y + viewport.height - inset;
  const nextTo = anchor.x + anchor.width + gap;
  const left = nextTo + width <= right ? nextTo : anchor.x - width - gap;
  return {
    left: Math.max(viewport.x + inset, Math.min(left, right - width)),
    top: Math.max(viewport.y + inset, Math.min(anchor.y, bottom - height)),
    maxHeight: Math.max(0, viewport.height - inset * 2),
  };
}

/**
 * A new annotation's composer sits just under what was selected (above when there is no room), centred on it, and grows out of the
 * selection's centre: the writing happens where the eye already is.
 */
export function commentSelectionFitsBelow(anchor: CommentRect, panel: { height: number }, viewport: CommentRect) {
  const height = Math.min(panel.height, Math.max(0, viewport.height - 24));
  return anchor.y + anchor.height + 10 + height < viewport.y + viewport.height - 32;
}

export function commentSelectionPopoverPosition(anchor: CommentRect, panel: { width: number; height: number }, viewport: CommentRect, belowSelection?: boolean) {
  const inset = 12, gap = 10;
  const width = Math.min(panel.width, Math.max(0, viewport.width - inset * 2));
  const height = Math.min(panel.height, Math.max(0, viewport.height - inset * 2));
  const right = viewport.x + viewport.width - inset, bottom = viewport.y + viewport.height - inset;
  const centre = anchor.x + anchor.width / 2;
  const left = Math.max(viewport.x + inset, Math.min(centre - width / 2, right - width));
  const below = anchor.y + anchor.height + gap;
  // The caller retains the opening direction while the editor grows.
  const fitsBelow = belowSelection ?? commentSelectionFitsBelow(anchor, panel, viewport);
  const top = Math.max(viewport.y + inset, Math.min(fitsBelow ? below : anchor.y - height - gap, bottom - height));
  return { left, top, maxHeight: Math.max(0, viewport.height - inset * 2), transformOrigin: `${Math.round(centre - left)}px ${fitsBelow ? '0%' : '100%'}` };
}

/** Same CSS camera as CanvasBoard.applyCamera; no gesture listener or React tick. */
export function commentWorldPosition(point: CommentPoint) {
  return {
    left: `calc(var(--worka-camera-x, 0px) + ${point.x}px * var(--worka-camera-scale, 1))`,
    top: `calc(var(--worka-camera-y, 0px) + ${point.y}px * var(--worka-camera-scale, 1))`,
  };
}

export function commentWorldPopoverPosition(point: CommentPoint, panel: { width: number; height: number }, viewport: CommentRect) {
  const position = commentWorldPosition(point);
  const inset = 12;
  const right = Math.max(viewport.x + inset, viewport.x + viewport.width - inset - panel.width);
  const bottom = Math.max(viewport.y + inset, viewport.y + viewport.height - inset - panel.height);
  return {
    left: `clamp(${viewport.x + inset}px, calc(${position.left} + 12px), ${right}px)`,
    top: `clamp(${viewport.y + inset}px, ${position.top}, ${bottom}px)`,
    maxHeight: Math.max(0, viewport.height - inset * 2),
  };
}
