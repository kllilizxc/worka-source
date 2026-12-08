import type { CoreStore } from './core/store';
import type { SessionRef } from './core/types';
import type { Desktops } from './desktops';
import { DEFAULT_COMPACT_HEIGHT, DEFAULT_COMPACT_WIDTH, DEFAULT_NOTE_POSITION, DEFAULT_VIEW } from './widget-layout';
import { freeBubblePosition } from './web/bubble-placement';

// Concurrent handoffs on a desktop must observe the seats reserved by earlier
// handoffs before choosing a seat. The queue is scoped to the owning store.
const placements = new WeakMap<CoreStore, Map<string, Promise<unknown>>>();

/** Place a newly created Home handoff using the ordinary desktop bubble seat. */
export async function placeHandoffBubble(core: CoreStore, desktops: Pick<Desktops, 'get'>, desktopId: string, sessionId: string) {
  let queues = placements.get(core);
  if (!queues) placements.set(core, queues = new Map());
  const previous = queues.get(desktopId) ?? Promise.resolve();
  const task = previous.catch(() => undefined).then(async () => {
    const session = await core.getSession(sessionId);
    // null is an explicit user removal; retries must not put it back.
    if (!session || session.value.canvasPosition !== undefined) return;
    const [desktop, notes, canvas, sessions] = await Promise.all([
      desktops.get(desktopId), core.listNotes({ desktopId }), core.getCanvas(desktopId), core.listSessions(),
    ]);
    const layouts = new Map(canvas.layouts.map(row => [row.key, row.value]));
    const noteRects = notes.map(({ key }) => {
      const layout = layouts.get(key);
      return { x: layout?.x ?? DEFAULT_NOTE_POSITION.x, y: layout?.y ?? DEFAULT_NOTE_POSITION.y,
        width: layout?.width ?? DEFAULT_COMPACT_WIDTH, height: layout?.height ?? DEFAULT_COMPACT_HEIGHT };
    });
    const bubbles = sessions.flatMap(({ value }) => value.desktopId === desktopId && value.canvasPosition ? [value.canvasPosition] : []);
    const seat = freeBubblePosition({ ...DEFAULT_VIEW, camera: desktop.camera ?? { x: 54, y: 76, scale: 1 } }, noteRects, bubbles);
    await core.updateRecord<SessionRef>('sessions', sessionId, current => {
      if (!current) throw new Error('找不到工作台会话');
      if (current.canvasPosition !== undefined) return current;
      return { ...current, canvasPosition: seat };
    });
  });
  queues.set(desktopId, task);
  try { await task; } finally { if (queues.get(desktopId) === task) queues.delete(desktopId); }
}
