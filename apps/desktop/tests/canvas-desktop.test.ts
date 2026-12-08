import { expect, jest, test } from 'bun:test';
import { Host } from '../src/host';
import { Window } from 'happy-dom';
import type { CanvasDesktopHost } from '../../../src/web/desktop/canvas/host';

test.each([undefined, '0', '1', 'picture'])('the embedded host inherits the Canvas policy %s', value => {
  const previous = process.env.WORKA_CANVAS_DESKTOP;
  try {
    if (value === undefined) delete process.env.WORKA_CANVAS_DESKTOP;
    else process.env.WORKA_CANVAS_DESKTOP = value;
    const host = new Host('/runtime', '/home', '/patch', '/workspace', () => {});
    expect(host.environment().WORKA_CANVAS_DESKTOP).toBe(value);
  } finally {
    if (previous === undefined) delete process.env.WORKA_CANVAS_DESKTOP;
    else process.env.WORKA_CANVAS_DESKTOP = previous;
  }
});

test('chat flight waits for pictures, ignores stale completion and hands over after the final chat capture', async () => {
  const { CanvasIdentityMotion } = await import('../../../src/web/desktop/canvas/chat-motion');
  const previousStyle = globalThis.getComputedStyle;
  const previousWindow = globalThis.window;
  let closeWindow: (() => void) | undefined;
  let motion: InstanceType<typeof CanvasIdentityMotion> | undefined;
  try {
    jest.useFakeTimers();
    const window = new Window({ url: 'http://localhost/' });
    closeWindow = () => window.close();
    globalThis.window = window as unknown as typeof globalThis.window;
    globalThis.getComputedStyle = window.getComputedStyle.bind(window) as typeof getComputedStyle;
    const doc = window.document;
    const canvas = doc.createElement('canvas');
    const panel = doc.createElement('section');
    panel.className = 'native-conversation-popover'; panel.dataset.presentation = 'expanded';
    const icon = doc.createElement('div');
    icon.innerHTML = '<span class="native-conversation-identity-tail"></span>';
    const rect = { x: 200, y: 200, width: 24, height: 24, left: 200, top: 200, right: 224, bottom: 224, toJSON() {} };
    icon.getBoundingClientRect = () => rect as DOMRect;
    panel.getBoundingClientRect = () => rect as DOMRect;
    panel.append(icon); doc.body.append(canvas, panel);
    const listeners = new Set<(message: any) => void>();
    const disposal = new Set<() => void>();
    const registrations = new Map<string, { captured(): void }>();
    const sent: any[] = [];
    let prepared: (() => void) | undefined, finalCapture: (() => void) | undefined, inheritedCapture: (() => void) | undefined;
    const host = {
      canvas,
      onDispose(listener: () => void) { disposal.add(listener); return () => disposal.delete(listener); },
      register(_element: HTMLElement, surface: { role(): string; captured(): void }) {
        registrations.set(surface.role(), surface);
        return () => { if (registrations.get(surface.role()) === surface) registrations.delete(surface.role()); };
      },
      onMessage(listener: (message: any) => void) { listeners.add(listener); return () => listeners.delete(listener); },
      post(message: any) { sent.push(message); },
      beginChatMotion(_id: string, callback: () => void, onStage?: () => void) { onStage?.(); prepared = callback; inheritedCapture = finalCapture; finalCapture = undefined; },
      retryChatCapture() { return true; },
      activateChatMotion() { const done = inheritedCapture; inheritedCapture = undefined; done?.(); },
      endChatMotion(_id: string, callback?: () => void) { prepared = undefined; finalCapture = callback; },
    } as unknown as CanvasDesktopHost;
    const receive = (message: any) => { for (const listener of [...listeners]) listener(message); };
    motion = new CanvasIdentityMotion(host);
    const ended: boolean[] = [];
    motion.move(icon as unknown as HTMLElement, { x: 10, y: 10 }, false, { reveal: true, onEnd: landed => ended.push(landed) });
    const input = doc.createElement('input'); panel.append(input); input.focus();
    const typing = new window.KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true });
    input.dispatchEvent(typing); expect(typing.defaultPrevented).toBe(false);
    expect(doc.activeElement).toBe(input);
    prepared!(); registrations.get('chat-identity')!.captured();
    expect(sent).toHaveLength(0);
    registrations.get('chat-tail')!.captured();
    const firstFlight = sent.findLast(message => message.kind === 'chat-flight');
    const first = firstFlight.id;
    expect(firstFlight.kind).toBe('chat-flight');
    expect(firstFlight.reveal.rect).toEqual({ x: 200, y: 200, width: 24, height: 24 });
    motion.move(icon as unknown as HTMLElement, { x: 20, y: 20 }, false, { onEnd: landed => ended.push(landed) });
    expect(ended).toEqual([false]);
    receive({ kind: 'chat-flight-end', id: first, landed: true, segment: 0 });
    expect(ended).toEqual([false]);
    prepared!(); registrations.get('chat-identity')!.captured(); registrations.get('chat-tail')!.captured();
    const secondFlight = sent.findLast(message => message.kind === 'chat-flight');
    const second = secondFlight.id;
    expect(second).not.toBe(first);
    expect(secondFlight.previousId).toBe(first);
    expect(secondFlight.reveal).toBeUndefined();
    receive({ kind: 'chat-flight-end', id: second, landed: true, segment: 0 });
    expect(ended).toEqual([false, true]);
    expect(sent.at(-1).kind).toBe('chat-flight-chat');
    motion.move(icon as unknown as HTMLElement, { x: 100, y: 100 }, false);
    prepared!(); registrations.get('chat-identity')!.captured(); registrations.get('chat-tail')!.captured();
    expect(sent.findLast(message => message.kind === 'chat-flight').previousId).toBeUndefined();
    const replacement = sent.at(-1).id;
    expect(sent.at(-1).id).toBe(replacement);
    motion.cancel();
    motion.move(icon as unknown as HTMLElement, { x: 20, y: 20 }, false, { onEnd: landed => ended.push(landed) });
    motion.cancel();
    expect(ended).toEqual([false, true, false]);
    expect(sent.at(-1).kind).toBe('chat-flight-end');
    motion.cancel();
    motion.move(icon as unknown as HTMLElement, { x: 20, y: 20 }, false, { onEnd: landed => ended.push(landed) });
    jest.advanceTimersByTime(800);
    expect(ended).toEqual([false, true, false, false]);
    expect(icon.style.opacity).toBe('');
    expect(registrations.size).toBe(0);
    expect(sent.at(-1).kind).toBe('chat-flight-end');
    motion.move(icon as unknown as HTMLElement, { x: 20, y: 20 }, false, { onEnd: landed => ended.push(landed) });
    prepared!(); registrations.get('chat-identity')!.captured(); registrations.get('chat-tail')!.captured();
    const visibleId = sent.at(-1).id;
    motion.move(icon as unknown as HTMLElement, { x: 20, y: 20 }, false, { onEnd: landed => ended.push(landed) });
    motion.cancel();
    expect(sent.at(-1).kind).toBe('chat-flight-end');
    expect(sent.at(-1).id).not.toBe(visibleId); // Keep the visible predecessor until fallback capture.
    finalCapture!();
    expect(sent.at(-1)).toEqual({ kind: 'chat-flight-end', id: visibleId });
    expect(ended.slice(-2)).toEqual([false, false]);
    motion.move(icon as unknown as HTMLElement, { x: 20, y: 20 }, false, { onEnd: landed => ended.push(landed) });
    prepared!(); registrations.get('chat-identity')!.captured(); registrations.get('chat-tail')!.captured();
    const handoffId = sent.at(-1).id;
    receive({ kind: 'chat-flight-end', id: handoffId, landed: true, segment: 0 });
    jest.advanceTimersByTime(800);
    expect(sent.at(-1).kind).toBe('chat-flight-chat');
    finalCapture!();
    expect(sent.at(-1)).toEqual({ kind: 'chat-flight-end', id: handoffId });
    motion.move(icon as unknown as HTMLElement, { x: 20, y: 20 }, false);
    prepared!(); registrations.get('chat-identity')!.captured(); registrations.get('chat-tail')!.captured();
    for (const dispose of [...disposal]) dispose();
    expect(icon.style.opacity).toBe('');
    expect(disposal.size).toBe(0);
    motion.move(icon as unknown as HTMLElement, { x: 20, y: 20 }, false);
    prepared!(); registrations.get('chat-identity')!.captured(); registrations.get('chat-tail')!.captured();
    jest.advanceTimersByTime(3100);
    expect(icon.style.opacity).toBe('');
    expect(registrations.size).toBe(0);
    // Preparation and each valid retarget have independent deadlines, not one total clock.
    let longFlightResult: boolean | undefined;
    motion.move(icon as unknown as HTMLElement, { x: 20, y: 20 }, false, { onEnd: landed => { longFlightResult = landed; } });
    jest.advanceTimersByTime(500);
    prepared!(); registrations.get('chat-identity')!.captured(); registrations.get('chat-tail')!.captured();
    const longId = sent.at(-1).id;
    for (let i = 0; i < 3; i++) {
      jest.advanceTimersByTime(1000);
      motion.reseat(() => { rect.x += 1; });
      expect(longFlightResult).toBeUndefined();
    }
    receive({ kind: 'chat-flight-end', id: longId, landed: true, segment: 3 });
    expect(longFlightResult).toBe(true);
    finalCapture!();
    const remounted = new CanvasIdentityMotion(host);
    remounted.move(icon as unknown as HTMLElement, { x: 20, y: 20 }, false);
    prepared!(); registrations.get('chat-identity')!.captured(); registrations.get('chat-tail')!.captured();
    expect(sent.at(-1).id).not.toBe(first);
    remounted.cancel();
    prepared = undefined;
    motion.move(icon as unknown as HTMLElement, { x: 20, y: 20 }, false);
    expect(prepared).toBeDefined();
    prepared!(); registrations.get('chat-identity')!.captured(); registrations.get('chat-tail')!.captured();
    motion.cancel();
    expect(icon.style.opacity).toBe('');
    expect(registrations.size).toBe(0);
  } finally {
    try { motion?.cancel(); } finally {
      globalThis.getComputedStyle = previousStyle; globalThis.window = previousWindow;
      try { closeWindow?.(); } finally { jest.useRealTimers(); }
    }
  }
});

test('every chat capture has one surface owner before, during and after the flight', async () => {
  const { CanvasDesktopHost } = await import('../../../src/web/desktop/canvas/host');
  const host = Object.create(CanvasDesktopHost.prototype) as any;
  const element = { isConnected: true, style: { transform: '' } };
  const messages: any[] = [];
  Object.assign(host, {
    surfaces: new Map([[element, { id: 'chat', captureGroup: 'conversation', role: () => 'chat', rect: () => ({ x: 0, y: 0, width: 10, height: 10 }) }]]),
    pending: new Set(), afterChatCapture: new Set(), settling: new Set(), capturedAt: new WeakMap(), captureRetries: new WeakMap(), captureRetryTimers: new Map(), captureBindings: new Map(), moving: false, paints: 0, chatContentRevision: 0,
    canvas: { dataset: { glass: 'frost' }, requestPaint() {}, captureElementImage() { return {}; } },
    post(message: any) { messages.push(message); },
  });
  const paint = () => host.paint({ changedElements: [element] });
  const captures = () => messages.filter(message => message.kind === 'surface');
  let prepared = 0, handedOver = false;
  host.beginChatMotion('flight', () => prepared++);
  expect(messages[0]).toEqual({ kind: 'chat-flight-prepare', id: 'flight' });
  paint(); paint(); paint();
  expect(prepared).toBe(1);
  expect(captures().map(message => message.flightId)).toEqual(['flight:chat']);
  host.activateChatMotion('flight');
  paint(); paint();
  expect(captures().map(message => message.flightId)).toEqual(['flight:chat', 'flight', 'flight']);
  host.endChatMotion('flight', () => { handedOver = true; });
  paint(); expect(handedOver).toBe(false);
  host.chatCapturePublished(captures().at(-1).chatCapture);
  expect(handedOver).toBe(true);
  expect(captures().at(-1).flightId).toBeUndefined();
  const count = captures().length;
  host.moving = true;
  for (let i = 0; i < 6; i++) paint();
  expect(captures()).toHaveLength(count + 3);
  host.moving = false; paint();
  expect(captures()).toHaveLength(count + 4);
  // Coalesce real updates into the next picture, including while staging.
  const surface = host.surfaces.get(element); surface.held = true;
  const messagesBefore = messages.length;
  host.invalidateChatContent(element, true);
  host.invalidateChatContent(element, true);
  expect(messages).toHaveLength(messagesBefore);
  expect(surface.heldDirty).toBe(true);
  surface.held = false; paint();
  expect(captures().at(-1).chatContentRevision).toBe(2);
});

test('failed canvas capture requests a bounded retry and preserves the next successful image', async () => {
  const { CanvasDesktopHost } = await import('../../../src/web/desktop/canvas/host');
  const host = Object.create(CanvasDesktopHost.prototype) as any;
  const element = { isConnected: true, style: { transform: '' } };
  let attempts = 0, requested = 0, captured = 0, failAlways = false;
  const messages: any[] = [];
  Object.assign(host, {
    surfaces: new Map([[element, { id: 'chat', captureGroup: 'conversation', role: () => 'chat', rect: () => ({ x: 0, y: 0, width: 10, height: 10 }) }]]),
    pending: new Set(), afterChatCapture: new Set(), settling: new Set(), capturedAt: new WeakMap(), captureRetries: new WeakMap(), captureRetryTimers: new Map(), captureBindings: new Map(), moving: false, paints: 0,
    canvas: { dataset: { glass: 'frost' }, requestPaint() { requested++; }, captureElementImage() { if (++attempts === 1 || failAlways) throw new Error('not ready'); return {}; } },
    post(message: any) { if (message.kind === 'surface') messages.push(message); },
  });
  host.beginChatMotion('flight', () => captured++);
  host.paint({ changedElements: [element] });
  expect(requested).toBe(2);
  expect(captured).toBe(0);
  host.paint({ changedElements: [] });
  expect(captured).toBe(1);
  expect(messages).toHaveLength(1);
  expect(messages[0].flightId).toBe('flight:chat');
  failAlways = true; requested = 0;
  host.beginChatMotion('flight', () => captured++);
  for (let i = 0; i < 5; i++) host.paint({ changedElements: [] });
  expect(requested).toBe(4); // Initial request and at most three retries.
  expect(host.pending.size).toBe(0);
  expect(captured).toBe(1);
  const failedAttempts = attempts;
  for (let i = 0; i < 30; i++) host.paint({ changedElements: [element] });
  expect(attempts).toBe(failedAttempts);
  expect(requested).toBe(4);
  failAlways = false;
  await new Promise(resolve => setTimeout(resolve, 550));
  expect(requested).toBe(5);
  host.paint({ changedElements: [] });
  expect(captured).toBe(2);
});

test('departing tag is captured separately and cancellation removes it before or after capture', async () => {
  const { departCanvasIdentity } = await import('../../../src/web/desktop/canvas/chat-motion');
  const window = new Window();
  const canvas = window.document.createElement('canvas');
  const chat = window.document.createElement('div');
  canvas.append(chat);
  let surface: { captured(): void } | undefined, released = 0, ended = 0;
  const messages: any[] = [], listeners = new Set<(message: any) => void>();
  const host = {
    canvas,
    register(_element: HTMLElement, next: { captured(): void }) { surface = next; return () => { released++; }; },
    onMessage(listener: (message: any) => void) { listeners.add(listener); return () => listeners.delete(listener); },
    post(message: any) { messages.push(message); },
  } as unknown as CanvasDesktopHost;
  const rect = { x: 10, y: 20, width: 80, height: 24 }, pivot = { x: 12, y: 12 };
  const element = window.document.createElement('div'); chat.append(element);
  const cancel = departCanvasIdentity(host, 'tag-1', element as unknown as HTMLElement, rect, pivot, false, () => ended++);
  expect(element.parentElement).toBe(canvas);
  expect(chat.contains(element)).toBe(false);
  cancel();
  surface!.captured();
  expect(messages).toHaveLength(0);
  expect(released).toBe(1);
  expect(ended).toBe(0);
  const next = window.document.createElement('div');
  const cancelNext = departCanvasIdentity(host, 'tag-2', next as unknown as HTMLElement, rect, pivot, false, () => ended++);
  surface!.captured();
  expect(messages[0]).toEqual({ kind: 'chat-tag-exit', id: 'tag-2', rect, pivot, flying: false });
  cancelNext();
  expect(messages[1]).toEqual({ kind: 'chat-tag-cancel', id: 'tag-2' });
  expect(next.isConnected).toBe(false);
  expect(released).toBe(2);
  expect(ended).toBe(0);
  window.close();
});


test('a departing tag cannot be recaptured after its worker exit has started', async () => {
  const { CanvasDesktopHost } = await import('../../../src/web/desktop/canvas/host');
  const { departCanvasIdentity } = await import('../../../src/web/desktop/canvas/chat-motion');
  const window = new Window(), canvas = window.document.createElement('canvas');
  window.document.body.append(canvas);
  Object.assign(canvas, { requestPaint() {}, captureElementImage() { return {}; } });
  const listeners = new Set<(message: any) => void>(), messages: any[] = [];
  const host = Object.create(CanvasDesktopHost.prototype) as any;
  Object.assign(host, {
    canvas, surfaces: new Map(), placed: new Map(), pending: new Set(), settling: new Set(),
    capturedAt: new WeakMap(), captureRetries: new WeakMap(), captureRetryTimers: new Map(), captureBindings: new Map(), moving: false, paints: 0,
    onMessage(listener: (message: any) => void) { listeners.add(listener); return () => listeners.delete(listener); },
    post(message: any) { messages.push(message); },
  });
  const element = window.document.createElement('div');
  departCanvasIdentity(host, 'exit', element as unknown as HTMLElement, { x: 10, y: 20, width: 40, height: 24 }, { x: 12, y: 12 }, false, () => {});
  host.paint({ changedElements: [element] });
  expect(messages.map(message => message.kind)).toEqual(['surface', 'chat-tag-exit']);
  host.paint({ changedElements: [element] });
  expect(messages.map(message => message.kind)).toEqual(['surface', 'chat-tag-exit']);
  for (const listener of [...listeners]) listener({ kind: 'chat-tag-end', id: 'exit' });
  host.paint({ changedElements: [element] });
  expect(messages.map(message => message.kind)).toEqual(['surface', 'chat-tag-exit', 'chat-tag-cancel']);
  expect(element.isConnected).toBe(false);
  messages.length = 0;
  const unfolding = window.document.createElement('div');
  departCanvasIdentity(host, 'unfolding', unfolding as unknown as HTMLElement, { x: 10, y: 20, width: 40, height: 24 }, { x: 12, y: 12 }, false, () => {}, 40);
  host.paint({ changedElements: [unfolding] });
  host.paint({ changedElements: [unfolding] });
  expect(messages.map(message => message.kind)).toEqual(['surface', 'chat-tag-exit', 'surface']);
  await new Promise(resolve => setTimeout(resolve, 50));
  host.paint({ changedElements: [unfolding] });
  expect(messages).toHaveLength(3);
  for (const listener of [...listeners]) listener({ kind: 'chat-tag-end', id: 'unfolding' });
  host.paint({ changedElements: [unfolding] });
  expect(messages).toHaveLength(4);
  expect(unfolding.isConnected).toBe(false);
  window.close();
});

test('Canvas and DOM share the tag exit poses and flight easing', async () => {
  const { identityExitFrames, identityExitPoseAt, IDENTITY_EXIT_DURATION, IDENTITY_FLIGHT_EXIT_DURATION } = await import('../../../src/web/conversation-surface/identity-exit-motion');
  for (const [index, expected] of identityExitFrames.entries()) {
    const actual = identityExitPoseAt(IDENTITY_EXIT_DURATION * index / (identityExitFrames.length - 1), false);
    for (const key of ['x', 'y', 'rotation', 'scale', 'opacity'] as const) expect(actual[key]).toBeCloseTo(expected[key], 6);
  }
  const middle = identityExitPoseAt(IDENTITY_FLIGHT_EXIT_DURATION / 2, true);
  expect(middle.opacity).toBeCloseTo(.22444, 4);
  expect(middle.scale).toBeCloseTo(.68978, 4);
  expect(identityExitPoseAt(IDENTITY_FLIGHT_EXIT_DURATION, true).opacity).toBeCloseTo(0, 6);
});

test('chat pictures remain owned by their flight during replacement and late completion', async () => {
  const { ChatPictures, continuesFlight } = await import('../../../src/web/desktop/canvas/chat-handoff');
  const pictures = new Map([['conversation:chat', 'old chat'], ['conversation:chat-tail', 'old tail']]);
  const released: string[] = [];
  const staged = new ChatPictures(pictures, picture => released.push(picture));
  staged.prepare('a');
  staged.update('a', 'conversation:chat', 'chat a', { preservePrevious: true });
  staged.update('a', 'conversation:chat-tail', 'tail a', { transient: true });
  staged.activate('a', true);
  expect(staged.previous.get('conversation:chat')).toBe('old chat');
  expect(continuesFlight({ id: 'a' }, 'a')).toBe(true);
  expect(continuesFlight({ id: 'a' }, 'a')).toBe(true);
  expect(continuesFlight({ id: 'a' })).toBe(false);
  expect(continuesFlight({ id: 'a' }, 'other')).toBe(false);
  staged.prepare('b');
  staged.update('b', 'conversation:chat', 'chat b');
  staged.update('b', 'conversation:chat-identity', 'identity b', { transient: true });
  staged.cancel('a');
  expect(staged.picture('b', 'conversation:chat')).toBe('chat b');
  staged.activate('b', false);
  expect(pictures.get('conversation:chat')).toBe('chat b');
  expect(pictures.get('conversation:chat-identity')).toBe('identity b');
  expect(pictures.has('conversation:chat-tail')).toBe(false);
  expect(released).toContain('tail a');
  staged.prepare('c');
  staged.update('c', 'conversation:chat', 'chat c');
  staged.cancel('a');
  expect(staged.picture('c', 'conversation:chat')).toBe('chat c');
  expect(pictures.get('conversation:chat')).toBe('chat b');
  staged.cancel('c');
  expect(released).toContain('chat c');
  staged.cancel('b');
  expect(released).toContain('identity b');
  expect(pictures.has('conversation:chat-identity')).toBe(false);
  expect(staged.previous.size).toBe(0);
});

test('outgoing Canvas tags follow seat movement without restarting or recapturing their exit', async () => {
  const { departCanvasIdentity } = await import('../../../src/web/desktop/canvas/chat-motion');
  const window = new Window(), doc = window.document, canvas = doc.createElement('canvas'), seat = doc.createElement('div'), panel = doc.createElement('section');
  panel.className = 'native-conversation-popover'; panel.append(seat); doc.body.append(canvas, panel);
  let tick: FrameRequestCallback | undefined, capture: (() => void) | undefined, x = 100, moving = false;
  window.requestAnimationFrame = callback => { tick = callback; return 1; };
  window.cancelAnimationFrame = () => { tick = undefined; };
  seat.getAnimations = (() => moving ? [{ playState: 'running', effect: { getKeyframes: () => [{ transform: 'translateX(5px)' }] } }] : []) as unknown as typeof seat.getAnimations;
  seat.getBoundingClientRect = () => ({ x, y: 200 } as DOMRect);
  const messages: any[] = [];
  const host = { canvas, register(_element: HTMLElement, surface: { captured(): void }) { capture = surface.captured; return () => {}; },
    post(message: any) { messages.push(message); }, onMessage() { return () => {}; } } as unknown as CanvasDesktopHost;
  const stop = departCanvasIdentity(host, 'tag', doc.createElement('div') as unknown as HTMLElement,
    { x: 90, y: 190, width: 100, height: 24 }, { x: 12, y: 12 }, false, () => {}, 0, seat as unknown as HTMLElement);
  capture!();
  const fire = () => { const run = tick!; tick = undefined; run(0); };
  fire();
  expect(tick).toBeUndefined(); // no layout reads every frame while the seat is still
  expect(messages.map(message => message.kind)).toEqual(['chat-tag-exit']);
  moving = true; x = 150; panel.dispatchEvent(new window.Event('worka-reveal-motion')); fire();
  expect(messages.map(message => message.kind)).toEqual(['chat-tag-exit', 'chat-tag-retarget']);
  expect(messages[1].rect).toEqual({ x: 140, y: 190, width: 100, height: 24 });
  expect(tick).toBeDefined(); // transform animation continues to move the seat
  moving = false; fire(); expect(tick).toBeUndefined();
  stop(); expect(tick).toBeUndefined(); window.close();
});

test('late chat surfaces and icon repaints update the active owner, never an orphan staging map', async () => {
  const { CanvasDesktopHost } = await import('../../../src/web/desktop/canvas/host');
  const { ChatPictures } = await import('../../../src/web/desktop/canvas/chat-handoff');
  const pictures = new Map<string, number>(), released: number[] = [], ownership = new ChatPictures(pictures, picture => released.push(picture));
  const host = Object.create(CanvasDesktopHost.prototype) as any;
  const window = new Window();
  try {
    const doc = window.document;
    let image = 0, prepared = 0;
    Object.assign(host, {
      surfaces: new Map(), placed: new Map(), pending: new Set(), afterChatCapture: new Set(), settling: new Set(), capturedAt: new WeakMap(),
      captureRetries: new WeakMap(), captureRetryTimers: new Map(), captureBindings: new Map(), moving: false, paints: 0,
      canvas: { dataset: { glass: 'frost' }, requestPaint() {}, captureElementImage() { return ++image; } },
      post(message: any) {
        if (message.kind === 'chat-flight-prepare') ownership.prepare(message.id);
        if (message.kind === 'surface') {
          expect(['flight', 'flight:chat']).toContain(message.flightId);
          expect(ownership.accepts(message.flightId)).toBe(true);
          ownership.update(message.flightId, `${message.id}:${message.role}`, message.image, { transient: message.flightTransient });
        }
      },
    });
    host.beginChatMotion('flight', () => prepared++);
    expect(prepared).toBe(1); // No chat layer yet: the icon need not wait for native readiness.
    expect(ownership.activate('flight', false)).toBe(true);
    expect(ownership.merge('flight', 'flight:chat', false)).toBe(true);
    host.activateChatMotion('flight');
    const chat = doc.createElement('div'), icon = doc.createElement('div'); doc.body.append(chat, icon);
    const rect = () => ({ x: 0, y: 0, width: 24, height: 24 });
    const releaseChat = host.register(chat, { id: 'conversation', captureGroup: 'conversation', role: () => 'chat', rect });
    const releaseIcon = host.register(icon, { id: 'conversation', role: () => 'chat-identity', flightId: 'flight', flightTransient: true, rect });
    host.paint({ changedElements: [chat, icon] });
    expect(pictures.has('conversation:chat')).toBe(false);
    expect(pictures.get('conversation:chat-identity')).toBe(1);
    host.paint({ changedElements: [chat, icon] }); // The deferred chat still captures on the next paint.
    expect(pictures.get('conversation:chat')).toBe(3);
    expect(pictures.get('conversation:chat-identity')).toBe(2);
    expect(ownership.picture('flight', 'conversation:chat-identity')).toBe(2);
    expect(pictures.size).toBe(2);
    ownership.cancel('flight');
    expect(released).toContain(2);
    expect(ownership.accepts('flight')).toBe(false);
    ownership.update('flight', 'conversation:chat-identity', 5);
    expect(released).toContain(5);
    expect(pictures.has('conversation:chat-identity')).toBe(false);
    releaseIcon(); releaseChat();
  } finally { window.close(); }
});

test('a tag waits only for its matching wash completion', async () => {
  const { CanvasDesktopHost } = await import('../../../src/web/desktop/canvas/host');
  const host = Object.create(CanvasDesktopHost.prototype) as any;
  Object.assign(host, { listeners: new Set(), chatWashOwner: 'wash-a', disposed: false });
  let done = 0;
  const cancel = host.afterCurrentChatWash(() => done++);
  host.receive({ kind: 'chat-wash-end', id: 'wash-b' });
  expect(done).toBe(0);
  expect(host.chatWashOwner).toBe('wash-a');
  host.receive({ kind: 'chat-wash-end', id: 'wash-a' });
  expect(done).toBe(1);
  expect(host.chatWashOwner).toBeUndefined();
  host.receive({ kind: 'chat-wash-end', id: 'wash-a' });
  expect(done).toBe(1);
  cancel();
});

test('cancelling a wash releases only its waiting tag handoff', async () => {
  const { CanvasDesktopHost } = await import('../../../src/web/desktop/canvas/host');
  const host = Object.create(CanvasDesktopHost.prototype) as any;
  const previous = (globalThis as any).self;
  const worker = { onmessage: undefined as any, postMessage(message: unknown) { host.receive(message); } };
  try {
    (globalThis as any).self = worker;
    const module = '../../../src/web/desktop/canvas/presenter.worker.ts?wash-cancel-waiter';
    await import(module);
    Object.assign(host, { listeners: new Set(), chatWashOwner: 'wash-a', disposed: false,
      worker: { postMessage(message: unknown) { worker.onmessage({ data: message }); } } });
    let done = 0;
    host.afterCurrentChatWash(() => done++);
    host.post({ kind: 'chat-wash-cancel', id: 'wash-b' });
    expect(done).toBe(0);
    host.post({ kind: 'chat-wash-cancel', id: 'wash-a' });
    expect(done).toBe(1);
    host.post({ kind: 'chat-wash-cancel', id: 'wash-a' });
    expect(done).toBe(1);
  } finally { (globalThis as any).self = previous; }
});
