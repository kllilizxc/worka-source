import type { Rect } from './scene';

/** The old and new seats can differ in width or position. Exclude their union
 * from both fading pictures and draw the incoming seat once at full opacity. */
export function composerCutout(current: Rect | undefined, previous: readonly (Rect | undefined)[]): Rect | undefined {
  if (!current || current.width <= 0 || current.height <= 0) return;
  const seats = [current, ...previous.filter((rect): rect is Rect => Boolean(rect && rect.width > 0 && rect.height > 0))];
  const left = Math.min(...seats.map(rect => rect.x)), top = Math.min(...seats.map(rect => rect.y));
  const right = Math.max(...seats.map(rect => rect.x + rect.width)), bottom = Math.max(...seats.map(rect => rect.y + rect.height));
  return { x: left, y: top, width: right - left, height: bottom - top };
}
