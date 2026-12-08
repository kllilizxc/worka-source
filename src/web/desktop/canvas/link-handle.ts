import type { Point, Rect } from './scene';

/** The picture presenter mirrors the DOM card's 12px link handle at its right midpoint. */
export function linkHandleRect(card: Rect, scale: number): Rect {
  const size = 12 * scale;
  return { x: card.x + card.width - size / 2, y: card.y + (card.height - size) / 2, width: size, height: size };
}

/** Keep the tiny visible dot easy to grab, even when zoomed out. */
export function linkHandleHit(card: Rect, scale: number, point: Point): boolean {
  const handle = linkHandleRect(card, scale);
  const centreX = handle.x + handle.width / 2, centreY = handle.y + handle.height / 2;
  return Math.hypot(point.x - centreX, point.y - centreY) <= Math.max(8, handle.width / 2);
}
