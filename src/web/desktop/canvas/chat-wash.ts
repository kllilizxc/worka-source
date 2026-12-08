import { cubicBezierAt, unit } from '../../surface-motion';
import { WAVE_EASING } from '../../conversation-surface/composer-button-tint';
import type { Point, Rect } from './scene';
import type { ChatWashFrame } from './protocol';

/** Move every piece of the rebuilt material with its captured chat picture. */
export function shiftedChatWash(wash: Extract<ChatWashFrame, { kind: 'start' }>, dy: number) {
  if (!dy) return wash;
  const shift = <T extends { y: number }>(value: T): T => ({ ...value, y: value.y + dy });
  return { ...wash, rect: shift(wash.rect), center: shift(wash.center),
    waveRect: wash.waveRect && shift(wash.waveRect),
    material: wash.material && { ...wash.material,
      peek: wash.material.peek && { ...wash.material.peek, rect: shift(wash.material.peek.rect) } } };
}

/** Own the picture below the live chat while the native tint is handed back. */
export class ChatWashHandoff<T, W> {
  current?: { id: string; picture: T; wash: W; start: number; revision: number };
  constructor(private readonly release: (picture: T) => void) {}
  begin(id: string, picture: T, wash: W, time: number, revision = 0) {
    this.clear(); this.current = { id, picture, wash, start: time, revision };
  }
  contentChanged(revision: number) { if (this.current && revision > this.current.revision) this.clear(); }
  progress(time: number) { return this.current ? unit((time - this.current.start) / 120) : 1; }
  clear(id?: string) {
    if (!this.current || (id !== undefined && id !== this.current.id)) return;
    const { picture } = this.current; this.current = undefined; this.release(picture);
  }
}

/** Radius and fade of the composer's feathered accent wave. */
export function chatWashPose(rect: Rect, center: Point, elapsed: number, duration: number, waveRect = rect) {
  const progress = unit(elapsed / Math.max(1, duration));
  const scale = cubicBezierAt(progress, WAVE_EASING);
  const feather = 56;
  const radius = Math.hypot(Math.max(center.x - waveRect.x, waveRect.x + waveRect.width - center.x), Math.max(center.y - waveRect.y, waveRect.y + waveRect.height - center.y)) + feather + 2;
  return { radius: radius * scale, feather: feather * scale, opacity: 1, scale, done: progress >= 1 };
}
