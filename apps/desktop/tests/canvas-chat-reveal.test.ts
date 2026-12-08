import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { composerCutout } from '../../../src/web/desktop/canvas/chat-reveal';
import { CanvasDesktopHost } from '../../../src/web/desktop/canvas/host';

test('the reveal excludes both the old and new seats, and leaves unrelated content alone', () => {
  const old = { x: 90, y: 600, width: 400, height: 120 }, next = { x: 40, y: 590, width: 650, height: 130 };
  expect(composerCutout(next, [old])).toEqual(next);
  expect(composerCutout({ x: 200, y: 610, width: 200, height: 80 }, [old])).toEqual(old);
  expect(composerCutout(undefined, [old])).toBeUndefined();
});

test('chat capture carries the actual composer seat with its shadow margins', () => {
  const view = new Window(), previousStyle = globalThis.getComputedStyle;
  try {
    globalThis.getComputedStyle = view.getComputedStyle.bind(view) as typeof getComputedStyle;
    const element = view.document.createElement('div');
    element.innerHTML = '<section class="native-conversation-popover"><div class="native-conversation-composer-material"><div class="native-conversation-composer-plate" style="border-radius: 20px"></div><div class="native-conversation-composer-plate" style="border-radius: 20px"></div></div></section>';
    const material = element.querySelector('.native-conversation-composer-material')!;
    material.getBoundingClientRect = () => ({ x: 100, y: 300, width: 400, height: 56 } as DOMRect);
    const [start, end] = Array.from(element.querySelectorAll('.native-conversation-composer-plate'));
    start!.getBoundingClientRect = () => ({ x: 150, y: 300, left: 150, top: 300, right: 450, bottom: 356, width: 300, height: 56 } as DOMRect);
    end!.getBoundingClientRect = () => ({ x: 150, y: 300, left: 150, top: 300, right: 450, bottom: 356, width: 300, height: 56 } as DOMRect);
    view.document.body.append(element);
    const sent: any[] = [], host = Object.create(CanvasDesktopHost.prototype) as any;
    Object.assign(host, { surfaces: new Map([[element, { id: 'conversation', captureGroup: 'conversation', role: () => 'chat', rect: () => ({ x: 0, y: 0, width: 800, height: 600 }) }]]),
      captureBindings: new Map(), afterChatCapture: new Set(), pending: new Set([element]), settling: new Set(), capturedAt: new WeakMap(), captureRetries: new WeakMap(), captureRetryTimers: new Map(), moving: false,
      canvas: { dataset: {}, requestPaint() {}, captureElementImage() { return {}; } }, post(message: unknown) { sent.push(message); } });
    host.paint({ changedElements: [] });
    expect(sent[0].composer).toEqual({ x: 20, y: 252, width: 560, height: 184 });
    expect(sent[0].composerSeat).toMatchObject({ x: 150, y: 300, width: 300, height: 56 });
    element.querySelector('section')!.setAttribute('hidden', ''); host.pending.add(element);
    host.paint({ changedElements: [] });
    expect(sent[1].composer).toBeUndefined();
  } finally { globalThis.getComputedStyle = previousStyle; void view.close(); }
});
