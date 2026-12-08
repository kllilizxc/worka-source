import { freshNoteTagLaunch, noteExpandBox, NOTE_COMPACT_LAUNCH_DELAY, NOTE_EXPAND_DURATION, NOTE_TAG_LAUNCH_MAX_AGE, type NoteTagLaunch } from '../../note-surface-motion';
import { springTrajectory, trajectoryAt } from '../../surface-motion';
import { FLIGHT_SAMPLE_MS } from '../../conversation-surface/flight-trajectory';
import { contains, type Point, type Rect, type Transition } from './scene';

/** The tag follows the same compact-card preparation and shell motion as the DOM. */
export function cardLaunch(transition: Transition | undefined, launchAt: number, card: Rect | undefined,
  origin: Point, scale: number, time: number): NoteTagLaunch | undefined {
  if (!transition || transition.targetOpen !== 1 || !freshNoteTagLaunch(time, launchAt) || time < launchAt - NOTE_TAG_LAUNCH_MAX_AGE || !card?.width || !card.height) return;
  const anchor = contains(card, origin) ? origin : { x: card.x + Math.min(28 * scale, card.width / 2), y: card.y + Math.min(28 * scale, card.height / 2) };
  const from = { x: card.x, y: card.y, w: card.width, h: card.height };
  const rect = transition.targetRect, to = { x: rect.x, y: rect.y, w: rect.width, h: rect.height };
  const x = anchor.x - from.x - from.w / 2, y = anchor.y - from.y - from.h / 2;
  const extent = Math.max(to.w, to.h, Math.abs(to.x - from.x), Math.abs(to.y - from.y));
  const trajectory = springTrajectory({ x: 0, v: 0 }, 1, NOTE_EXPAND_DURATION - NOTE_COMPACT_LAUNCH_DELAY,
    { response: .32, damping: .8, overshoot: 6 / extent });
  const point = (at: number) => {
    const p = trajectoryAt(trajectory, Math.max(0, at - NOTE_COMPACT_LAUNCH_DELAY)).x;
    const box = noteExpandBox(from, to, p);
    return { x: box.x + box.w / 2 + x * box.w / from.w, y: box.y + box.h / 2 + y * box.h / from.h };
  };
  const initial = point(0), points: NoteTagLaunch['points'] = [];
  for (let i = 0; i <= 8; i++) {
    const at = i * FLIGHT_SAMPLE_MS, p = point(at), before = point(Math.max(0, at - .1)), after = point(at + .1);
    const interval = at === 0 ? .1 : .2;
    points.push({ x: origin.x + p.x - initial.x, y: origin.y + p.y - initial.y,
      vx: (after.x - before.x) / interval * 1000, vy: (after.y - before.y) / interval * 1000 });
  }
  return { startTime: launchAt, points };
}
