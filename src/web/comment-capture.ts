import type { CapturedSurface, CommentContextV1, CommentPoint, CommentRect } from '../comment-contract';
import { ANNOTATION_UI } from '../dom-snapshot-contract';
import type { CameraStore } from './camera-store';
import type { NoteSummary, SessionSummary } from './api';
import { annotationFrameAt, type AnnotationFrame, type AnnotationSemantic } from './annotation-frame-registry';

/** A drag snapped to a semantic block; `rect` is in screen coordinates. */
export interface CommentSnap {
  noteId: string;
  rect: CommentRect;
  semantic?: AnnotationSemantic;
}

/** The capture-time probe keeps precedence; a drag snap fills in when the probe lost the block. */
export function probeSurfaceAnchor(probe: { semantic?: AnnotationSemantic; block?: { rect: CommentRect; semantic?: AnnotationSemantic } } | undefined,
  fallback: CommentRect, snap?: { rect: CommentRect; semantic?: AnnotationSemantic }): { rect: CommentRect; semantic?: AnnotationSemantic } {
  const semantic = probe?.semantic || probe?.block?.semantic || snap?.semantic
    ? { ...snap?.semantic, ...probe?.block?.semantic, ...probe?.semantic } : undefined;
  return { rect: probe?.block?.rect ?? snap?.rect ?? fallback, semantic };
}

const intersect = (a: CommentRect, b: CommentRect): CommentRect | undefined => {
  const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y);
  const width = Math.min(a.x + a.width, b.x + b.width) - x, height = Math.min(a.y + a.height, b.y + b.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : undefined;
};
const box = (rect: DOMRect): CommentRect => ({ x: rect.left, y: rect.top, width: rect.width, height: rect.height });
const local = (screen: CommentRect, frame: HTMLIFrameElement): CommentRect => {
  const actual = frame.getBoundingClientRect();
  const sx = frame.clientWidth / Math.max(1, actual.width), sy = frame.clientHeight / Math.max(1, actual.height);
  return { x: (screen.x - actual.left) * sx, y: (screen.y - actual.top) * sy, width: screen.width * sx, height: screen.height * sy };
};
const topAt = (x: number, y: number) => document.elementsFromPoint?.(x, y).find(element => !element.closest(ANNOTATION_UI));
async function visibleHostText(element: HTMLElement, cells: CommentRect[]) {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const parts: string[] = []; let examined = 0, scanned = 0, size = 0, truncated = false;
  let yieldedAt = performance.now();
  while (walker.nextNode() && examined++ < 1200) {
    if (performance.now() - yieldedAt > 8) { await new Promise<void>(resolve => setTimeout(resolve, 0)); yieldedAt = performance.now(); }
    const node = walker.currentNode, parent = node.parentElement;
    if (!parent || parent.closest('script,style,noscript,input,textarea,select,[hidden],[aria-hidden=true]') || !node.textContent) continue;
    const style = getComputedStyle(parent);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue;
    const source = node.textContent;
    const range = document.createRange();
    range.selectNodeContents(node);
    if (![...range.getClientRects()].some(rect => cells.some(cell => intersect(box(rect), cell)))) continue;
    let part = '';
    // Test short ranges before individual glyphs, so a long text node outside
    // the selected rectangle does not become reference text merely by sharing a node.
    for (let start = 0; start < source.length; start += 64) {
      if (performance.now() - yieldedAt > 8) { await new Promise<void>(resolve => setTimeout(resolve, 0)); yieldedAt = performance.now(); }
      const end = Math.min(source.length, start + 64);
      if ((scanned += end - start) > 50_000) { truncated = true; break; }
      range.setStart(node, start); range.setEnd(node, end);
      if (![...range.getClientRects()].some(rect => cells.some(cell => intersect(box(rect), cell)))) continue;
      for (let offset = start; offset < end; offset++) {
        if (performance.now() - yieldedAt > 8) { await new Promise<void>(resolve => setTimeout(resolve, 0)); yieldedAt = performance.now(); }
        range.setStart(node, offset); range.setEnd(node, offset + 1);
        if (![...range.getClientRects()].some(rect => cells.some(cell => {
          const piece = intersect(box(rect), cell);
          if (!piece) return false;
          const top = topAt(piece.x + piece.width / 2, piece.y + piece.height / 2);
          return !!top && parent.contains(top);
        }))) continue;
        if (size + part.length >= 4096) { truncated = true; break; }
        part += source[offset];
      }
      if (truncated) break;
    }
    if (part) { parts.push(part); size += part.length; }
    if (truncated) break;
  }
  return { exact: parts.join('').slice(0, 4096), truncated: truncated || examined >= 1200 };
}

/** Samples the visible top surface over each screen cell; occluded and unmounted frames are never queried. */
function visibleCells(selection: CommentRect, kind: 'point' | 'rect') {
  const result = new Map<AnnotationFrame, CommentRect[]>();
  const host = new Map<HTMLElement, CommentRect[]>();
  const cols = kind === 'point' ? 1 : Math.max(1, Math.min(12, Math.ceil(selection.width / 22)));
  const rows = kind === 'point' ? 1 : Math.max(1, Math.min(12, Math.ceil(selection.height / 22)));
  const cellWidth = Math.max(1, selection.width / cols), cellHeight = Math.max(1, selection.height / rows);
  for (let row = 0; row < rows; row++) for (let col = 0; col < cols; col++) {
    const cell = { x: selection.x + col * cellWidth, y: selection.y + row * cellHeight, width: cellWidth, height: cellHeight };
    const element = topAt(cell.x + cell.width / 2, cell.y + cell.height / 2);
    const frame = annotationFrameAt(element ?? null);
    if (frame && frame.frame()) {
      const piece = intersect(cell, box(frame.frame()!.getBoundingClientRect()));
      if (piece) result.set(frame, [...result.get(frame) ?? [], piece]);
    } else if (element) {
      const surface = element.closest<HTMLElement>('[data-comment-note-id], [data-note-id], .widget-modal, .desktop-popover, .topbar, .canvas-board');
      if (surface) {
        const piece = intersect(cell, box(surface.getBoundingClientRect()));
        if (piece) host.set(surface, [...host.get(surface) ?? [], piece]);
      }
    }
  }
  return { frames: result, hosts: host };
}

/** Coalesce adjacent visible samples so large selections retain all rows within the bridge limit. */
export function compactVisibleCells(cells: CommentRect[], limit = 32): CommentRect[] {
  const result: CommentRect[] = [];
  for (const cell of cells) {
    const last = result.at(-1);
    if (last && Math.abs(last.y - cell.y) < 0.01 && Math.abs(last.height - cell.height) < 0.01
      && Math.abs(last.x + last.width - cell.x) < 0.01) last.width = cell.x + cell.width - last.x;
    else result.push({ ...cell });
  }
  return result.slice(0, limit);
}

export function initialCommentContext(desktopId: string, rect: CommentRect, kind: 'point' | 'rect', cameraStore: CameraStore, expandedNoteId?: string): CommentContextV1 {
  const camera = cameraStore.getSnapshot();
  const expanded = expandedNoteId ? document.querySelector<HTMLElement>(`.widget-modal[data-comment-note-id="${CSS.escape(expandedNoteId)}"]`) : null;
  const bounds = expanded?.getBoundingClientRect();
  const clipped = bounds && intersect({ ...rect, width: Math.max(1, rect.width), height: Math.max(1, rect.height) }, box(bounds));
  const surfaces: CapturedSurface[] = bounds && clipped ? [{
    surfaceId: `host-note:${expandedNoteId}:expanded`, kind: 'note', noteId: expandedNoteId, mode: 'expanded',
    viewport: { width: bounds.width, height: bounds.height },
    normalizedRect: { x: (clipped.x - bounds.left) / bounds.width, y: (clipped.y - bounds.top) / bounds.height,
      width: clipped.width / bounds.width, height: clipped.height / bounds.height },
    capture: 'partial', missing: ['surface-probe', 'image'],
  }] : [];
  return { schemaVersion: 1, capturedAt: Date.now(), desktopId,
    selection: { kind, screenRect: rect, ...(expandedNoteId ? {} : {
      canvasRect: { x: (rect.x - camera.x) / camera.scale, y: (rect.y - camera.y) / camera.scale, width: rect.width / camera.scale, height: rect.height / camera.scale },
      camera: { ...camera } }) }, surfaces, relatedSessionIds: [], relatedRunIds: [], capture: 'partial', missing: ['surface-probe', 'image'] };

}

export async function captureCommentContext(base: CommentContextV1, notes: readonly NoteSummary[], sessions: readonly SessionSummary[], snap?: CommentSnap): Promise<CommentContextV1> {
  const { screenRect } = base.selection;
  const touched = visibleCells(screenRect, base.selection.kind);
  const surfaces: CapturedSurface[] = [];
  const frameSurfaces: CapturedSurface[] = [];
  for (const [frame, pieces] of [...touched.frames].slice(0, 64)) {
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    const surface = await (async (): Promise<CapturedSurface | undefined> => {
    const iframe = frame.frame();
    if (!iframe) return undefined;
    const generation = frame.generation();
    const note = notes.find(item => item.id === frame.noteId);
    const localRects = compactVisibleCells(pieces).map(piece => local(piece, iframe));
    const localSelection = local(screenRect, iframe);
    const response = await frame.probe(localRects, { x: localSelection.x + localSelection.width / 2, y: localSelection.y + localSelection.height / 2 }, 600);
    const probe = frame.generation() === generation && frame.frame() === iframe ? response : undefined;
    const union = localRects.reduce((current, item) => ({ x: Math.min(current.x, item.x), y: Math.min(current.y, item.y), width: Math.max(current.x + current.width, item.x + item.width) - Math.min(current.x, item.x), height: Math.max(current.y + current.height, item.y + item.height) - Math.min(current.y, item.y) }));
    const width = probe?.viewport.width ?? iframe.clientWidth, height = probe?.viewport.height ?? iframe.clientHeight;
    const found = probeSurfaceAnchor(probe, union, snap && snap.noteId === frame.noteId ? { rect: local(snap.rect, iframe), semantic: snap.semantic } : undefined);
    const anchor = base.selection.kind === 'rect' ? { ...found, rect: union } : found;
    const referenceBox = base.selection.kind === 'rect' && found.semantic && (probe?.block?.rect.width ?? 0) > 0 && (probe?.block?.rect.height ?? 0) > 0
      ? probe!.block!.rect : { x: 0, y: 0, width: Math.max(1, width), height: Math.max(1, height) };
    return { surfaceId: `${frame.noteId}:${frame.mode}:${generation}`, kind: 'note', noteId: frame.noteId, mode: frame.mode,
      frameGeneration: generation, objectRevision: note?.revision, stateRef: note?.storeRef,
      stateRevision: note?.stateRevision, viewVersion: frame.viewVersion(), viewport: { width, height },
      scroll: probe?.scroll, localRect: anchor.rect, visibleRects: localRects,
      normalizedRect: {
        x: Math.min(1, Math.max(0, (anchor.rect.x - referenceBox.x) / Math.max(1, referenceBox.width))),
        y: Math.min(1, Math.max(0, (anchor.rect.y - referenceBox.y) / Math.max(1, referenceBox.height))),
        width: Math.min(1, Math.max(0, anchor.rect.width / Math.max(1, referenceBox.width))),
        height: Math.min(1, Math.max(0, anchor.rect.height / Math.max(1, referenceBox.height))),
      },
      ...(anchor.semantic ? { semantic: anchor.semantic } : {}), text: probe?.text, capture: probe?.capture ?? 'partial', missing: probe?.missing ?? ['surface-probe', 'iframe-unavailable', 'image'] };
    })();
    if (surface) frameSurfaces.push(surface);
  }
  surfaces.push(...frameSurfaces);
  for (const [element, cells] of [...touched.hosts].slice(0, Math.max(0, 64 - surfaces.length))) {
    const noteId = element.dataset.commentNoteId ?? element.dataset.noteId ?? element.closest<HTMLElement>('[data-note-id]')?.dataset.noteId;
    const note = notes.find(item => item.id === noteId);
    const mode = element.closest('.widget-modal') ? 'expanded' as const : 'compact' as const;
    const actual = box(element.getBoundingClientRect());
    const visible = compactVisibleCells(cells).map(cell => ({ x: cell.x - actual.x, y: cell.y - actual.y, width: cell.width, height: cell.height }));
    const part = visible.length ? visible.reduce((current, item) => ({ x: Math.min(current.x, item.x), y: Math.min(current.y, item.y),
      width: Math.max(current.x + current.width, item.x + item.width) - Math.min(current.x, item.x),
      height: Math.max(current.y + current.height, item.y + item.height) - Math.min(current.y, item.y) })) : { x: 0, y: 0, width: 0, height: 0 };
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    const { exact, truncated } = await visibleHostText(element, cells);
    surfaces.push({ surfaceId: noteId ? `host-note:${noteId}:${mode}` : `host:${element.className || element.tagName}`, kind: noteId ? 'note' : element.matches('.canvas-board') ? 'canvas' : 'host',
      ...(noteId ? { noteId } : { hostSurface: element.className || element.tagName }),
      ...(noteId ? { mode } : {}),
      objectRevision: note?.revision, stateRef: note?.storeRef, stateRevision: note?.stateRevision,
      viewport: { width: actual.width, height: actual.height }, localRect: part, visibleRects: visible,
      normalizedRect: { x: part.x / Math.max(1, actual.width), y: part.y / Math.max(1, actual.height), width: part.width / Math.max(1, actual.width), height: part.height / Math.max(1, actual.height) },
      ...(exact ? { text: { exact, method: 'region-intersection', truncated } as const } : {}),
      capture: 'partial', missing: ['precise-host-text', 'image'] });
  }
  if (!surfaces.length) return { ...base, capture: base.surfaces.length ? 'partial' : 'unavailable', missing: ['visible-surface', 'image'] };
  // The server enforces a byte limit across every surface, including UTF-8 Chinese text.
  let remainingTextBytes = 16 * 1024;
  const encoder = new TextEncoder();
  for (const surface of surfaces) {
    if (!surface.text) continue;
    const original = surface.text.exact;
    let accepted = '';
    for (const char of original) {
      const cost = encoder.encode(char).length;
      if (cost > remainingTextBytes) break;
      accepted += char; remainingTextBytes -= cost;
    }
    if (accepted.length !== original.length) {
      surface.text = { ...surface.text, exact: accepted, truncated: true };
      surface.capture = 'partial';
      surface.missing = [...new Set([...(surface.missing ?? []), 'text-truncated'])];
    }
  }
  const noteIds = new Set(surfaces.map(item => item.noteId).filter(Boolean));
  const relatedSessionIds = sessions.filter(item => noteIds.has(item.noteId)).map(item => item.id).slice(0, 32);
  const relatedRunIds = notes.filter(item => noteIds.has(item.id)).flatMap(item => [item.activeRunId, item.latestRun?.id]).filter((value): value is string => !!value).slice(0, 32);
  return { ...base, surfaces, relatedSessionIds, relatedRunIds, capture: surfaces.every(item => item.capture === 'complete') ? 'complete' : 'partial',
    missing: [...new Set(surfaces.flatMap(item => item.missing ?? []))] };
}

export function pointRect(point: CommentPoint): CommentRect { return { x: point.x, y: point.y, width: 0, height: 0 }; }
export function dragRect(start: CommentPoint, end: CommentPoint): CommentRect {
  return { x: Math.min(start.x, end.x), y: Math.min(start.y, end.y), width: Math.abs(end.x - start.x), height: Math.abs(end.y - start.y) };
}

/** A moved pointer keeps the user's rectangle; a click can select a probed block. */
export function selectionFromDrag(start: CommentPoint, end: CommentPoint, snap?: CommentSnap | null, moved = start.x !== end.x || start.y !== end.y) {
  const raw = dragRect(start, end);
  if (!moved) return snap
    ? { rect: snap.rect, kind: 'rect' as const, snap }
    : { rect: pointRect(start), kind: 'point' as const, snap: undefined };
  return { rect: raw, kind: 'rect' as const, snap: undefined };
}
