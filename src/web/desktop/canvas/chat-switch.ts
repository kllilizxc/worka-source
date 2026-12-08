import { cubicBezierAt, springTrajectory, trajectoryAt, unit } from '../../surface-motion';
import { CHAT_HANDOFF_TIMEOUT } from './chat-timing';

/** Leave enough time for the old card to clear the viewport before the new
 * card appears. Both stages use one clock, so neither picture overlaps. */
export const CHAT_SWITCH_EXIT_MS = 100;
export const CHAT_SWITCH_ENTER_MS = 180;
export const CHAT_SWITCH_DURATION = CHAT_SWITCH_EXIT_MS + CHAT_SWITCH_ENTER_MS;
const entrance = springTrajectory({ x: 1, v: 0 }, 0, CHAT_SWITCH_ENTER_MS,
  { response: .2, damping: .9, overshoot: .03 });

/** Translate the whole captured chat below the viewport before exchanging it. */
export function chatSlideDistance(viewportHeight: number, pictureY: number) {
  return Math.max(0, viewportHeight - pictureY + 1);
}

/** Returning from a note briefly clears the target before restoring the home
 * conversation. The outgoing picture can still be in the capture handoff. */
export class NoteReturnSwitch {
  private departing?: { key: string; noteId: string; at: number };
  resolve(previous: { key: string; noteId?: string } | undefined, key: string, now: number, noteId?: string) {
    if (!key) {
      if (previous?.key && previous.noteId) this.departing = { key: previous.key, noteId: previous.noteId, at: now };
      return false;
    }
    const bridge = this.departing && now - this.departing.at <= CHAT_HANDOFF_TIMEOUT ? this.departing : undefined;
    const candidate = previous?.key || bridge?.key;
    const previousNote = previous?.noteId ?? bridge?.noteId;
    this.departing = undefined;
    return Boolean(candidate && candidate !== key && previousNote !== noteId);
  }
}

/** The live composer must be visible and settled before any flight hands over. */
export function chatLandingReady(time: number, switchState?: { start: number }, exitState?: unknown) {
  return !exitState && (!switchState || time - switchState.start >= CHAT_SWITCH_DURATION);
}

/** Normalised displacement for the only visible chat picture. The picture stays
 * opaque while it is onscreen, so the moving composer does not expose the board. */
export function chatSwitchPose(elapsed: number) {
  if (elapsed < CHAT_SWITCH_EXIT_MS) {
    const progress = cubicBezierAt(unit(elapsed / CHAT_SWITCH_EXIT_MS), [.4, 0, 1, 1]);
    return { phase: 'exit' as const, offset: progress, done: false };
  }
  const into = Math.max(0, elapsed - CHAT_SWITCH_EXIT_MS);
  if (into >= CHAT_SWITCH_ENTER_MS) return { phase: 'enter' as const, offset: 0, done: true };
  const offset = trajectoryAt(entrance, into).x;
  return { phase: 'enter' as const, offset, done: false };
}
