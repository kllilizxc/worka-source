import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import type { CanvasDesktopHost } from '../../../src/web/desktop/canvas/host';
import { departCanvasIdentity } from '../../../src/web/desktop/canvas/chat-motion';

test('only an offscreen non-flying tag owned by a parked conversation is discarded', async () => {
  const view = new Window(), doc = view.document, canvas = doc.createElement('canvas');
  doc.body.append(canvas);
  let parked = true, captures = 0, releases = 0, ended = 0;
  const messages: any[] = [];
  const host = {
    canvas,
    isConversationParked: () => parked,
    register(_element: unknown, next: { captured(): void }) { captures++; next.captured(); return () => { releases++; }; },
    onMessage() { return () => {}; },
    post(message: unknown) { messages.push(message); },
  } as unknown as CanvasDesktopHost;
  const pivot = { x: 12, y: 12 }, below = { x: 10, y: 2 * view.innerHeight + 200, width: 80, height: 24 };
  const element = () => { const el = doc.createElement('div'); doc.body.append(el); return el as unknown as HTMLElement; };
  const skipped = element();
  departCanvasIdentity(host, 'parked', skipped, below, pivot, false, () => ended++);
  expect(skipped.isConnected).toBe(false);
  expect(captures).toBe(0);
  await Promise.resolve();
  expect(ended).toBe(1);
  const cancelled = departCanvasIdentity(host, 'cancelled', element(), below, pivot, false, () => ended++);
  cancelled();
  await Promise.resolve();
  expect(ended).toBe(1);
  const flying = departCanvasIdentity(host, 'flying', element(), below, pivot, true, () => ended++, 0, undefined, 'flight');
  expect(messages.at(-1)).toMatchObject({ kind: 'chat-tag-exit', id: 'flying', flying: true, flightId: 'flight' });
  flying();
  parked = false; // A cancelled or restored owner cannot suppress later exits.
  const restored = departCanvasIdentity(host, 'restored', element(), below, pivot, false, () => ended++);
  expect(messages.at(-1)).toMatchObject({ kind: 'chat-tag-exit', id: 'restored', flying: false });
  restored();
  parked = true;
  const visible = departCanvasIdentity(host, 'visible', element(), { ...below, y: 10 }, pivot, false, () => ended++);
  expect(messages.at(-1)).toMatchObject({ kind: 'chat-tag-exit', id: 'visible', flying: false });
  visible();
  expect(captures).toBe(3);
  expect(releases).toBe(3);
  view.close();
});
