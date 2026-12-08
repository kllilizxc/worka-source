import type { Anchor, Camera } from './ui-types';

type Rect = { x: number; y: number; width: number; height: number };
const STEP = 72;
const NOTE_PAD = 28;
// The anchor is at the center of the avatar; the label and remove button extend right.
const BUBBLE_LEFT = 22;
const BUBBLE_RIGHT = 218;
const BUBBLE_WIDTH = BUBBLE_LEFT + BUBBLE_RIGHT;
const BUBBLE_HEIGHT = 56;

export function bubbleDisplayMode(scale: number) {
  return scale >= 1.25 ? 'expanded' : 'hover';
}

/**
 * World-space seat for a new desktop conversation bubble: the first gap in the visible
 * canvas that touches no note and no other bubble, scanning from the upper left like reading
 * order. Falls back to the right of the placed content when the view is full.
 */
export function freeBubblePosition(view: { width: number; height: number; camera: Camera }, notes: readonly Rect[], bubbles: readonly Anchor[]): Anchor {
  const { camera } = view;
  const left = -camera.x / camera.scale, top = -camera.y / camera.scale;
  const right = left + view.width / camera.scale, bottom = top + view.height / camera.scale;
  const margin = 56 / camera.scale, topInset = 108 / camera.scale, bottomInset = 190 / camera.scale;
  const clear = (x: number, y: number) => !notes.some(note =>
    x + BUBBLE_RIGHT > note.x - NOTE_PAD && x - BUBBLE_LEFT < note.x + note.width + NOTE_PAD
    && y + BUBBLE_HEIGHT / 2 > note.y - NOTE_PAD && y - BUBBLE_HEIGHT / 2 < note.y + note.height + NOTE_PAD)
    && !bubbles.some(bubble => Math.abs(bubble.x - x) < BUBBLE_WIDTH && Math.abs(bubble.y - y) < BUBBLE_HEIGHT);
  for (let y = top + topInset; y < bottom - bottomInset; y += STEP) {
    for (let x = left + margin + 24; x + BUBBLE_RIGHT < right - margin; x += STEP) if (clear(x, y)) return { x: Math.round(x), y: Math.round(y) };
  }
  const noteEdge = notes.reduce((max, note) => Math.max(max, note.x + note.width + NOTE_PAD), left + margin);
  const edge = bubbles.reduce((max, bubble) => Math.max(max, bubble.x + BUBBLE_RIGHT), noteEdge);
  return { x: Math.ceil(edge + BUBBLE_LEFT), y: Math.round(top + topInset) };
}

/** Existing close seats keep their saved coordinates; collapse labels until focused. */
export function crowdedBubbleIds<T extends { id: string; canvasPosition?: Anchor | null }>(bubbles: readonly T[]): Set<string> {
  const crowded = new Set<string>();
  for (const bubble of bubbles) {
    const p = bubble.canvasPosition;
    if (!p) continue;
    if (bubbles.some(other => other.id !== bubble.id && other.canvasPosition && Math.abs(other.canvasPosition.x - p.x) < BUBBLE_WIDTH && Math.abs(other.canvasPosition.y - p.y) < BUBBLE_HEIGHT)) crowded.add(bubble.id);
  }
  return crowded;
}
