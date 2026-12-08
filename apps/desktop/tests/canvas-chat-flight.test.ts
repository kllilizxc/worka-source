import { expect, jest, test } from 'bun:test';
import { Window } from 'happy-dom';
import type { CanvasDesktopHost } from '../../../src/web/desktop/canvas/host';
import { CanvasIdentityMotion } from '../../../src/web/desktop/canvas/chat-motion';
import { cardLaunch } from '../../../src/web/desktop/canvas/card-launch';
import { restingPose, transitionFrom } from '../../../src/web/desktop/canvas/scene';
import { FlightExitSamples, flightExitGeometry } from '../../../src/web/desktop/canvas/chat-flight-exit';
import { displayedFlightContinuation } from '../../../src/web/desktop/canvas/chat-handoff';
import { CHAT_SWITCH_DURATION } from '../../../src/web/desktop/canvas/chat-switch';
import { FLIGHT_SAMPLE_MS } from '../../../src/web/conversation-surface/flight-trajectory';
import { NOTE_COMPACT_LAUNCH_DELAY } from '../../../src/web/note-surface-motion';

test('a ready destination avatar starts from its owned cache without waiting for chat capture', () => {
  const previousWindow = globalThis.window, previousStyle = globalThis.getComputedStyle;
  let view: Window | undefined, motion: CanvasIdentityMotion | undefined;
  try {
    jest.useFakeTimers(); view = new Window({ url: 'http://localhost/' });
    globalThis.window = view as unknown as typeof window;
    globalThis.getComputedStyle = view.getComputedStyle.bind(view) as typeof getComputedStyle;
    const canvas = view.document.createElement('canvas'), icon = view.document.createElement('div'); view.document.body.append(canvas, icon);
    icon.getBoundingClientRect = () => ({ x: 100, y: 100, width: 24, height: 24, left: 100, top: 100, right: 124, bottom: 124, toJSON() {} }) as DOMRect;
    const events: string[] = [], messages: any[] = [];
    const host = { canvas, disposed: false, onDispose() { return () => {}; }, onMessage() { return () => {}; },
      register() { events.push('capture'); return () => {}; },
      post(message: any) { events.push(message.kind); messages.push(message); },
      beginChatMotion(id: string, _done: () => void, onStage?: () => void) { events.push(`prepare:${id}`); onStage?.(); },
      takeChatAvatar(session: string, element: HTMLElement, id: string) { events.push(`adopt:${id}`); expect(session).toBe('b'); expect(element).toBe(icon); return true; },
      activateChatMotion() {}, endChatMotion() {} } as unknown as CanvasDesktopHost;
    motion = new CanvasIdentityMotion(host);
    motion.move(icon as unknown as HTMLElement, { x: 10, y: 10 }, false, { sessionId: 'b' });
    const id = messages.find(message => message.kind === 'chat-flight').id;
    expect(events).toEqual([`prepare:${id}`, `adopt:${id}`, 'chat-flight']);
  } finally {
    motion?.cancel(); jest.useRealTimers(); globalThis.window = previousWindow; globalThis.getComputedStyle = previousStyle; view?.close();
  }
});

test('a delayed worker activation renews only its own flight watchdog', () => {
  const previousWindow = globalThis.window, previousStyle = globalThis.getComputedStyle;
  let view: Window | undefined, motion: CanvasIdentityMotion | undefined;
  try {
    jest.useFakeTimers(); view = new Window({ url: 'http://localhost/' });
    globalThis.window = view as unknown as typeof window;
    globalThis.getComputedStyle = view.getComputedStyle.bind(view) as typeof getComputedStyle;
    const canvas = view.document.createElement('canvas'), icon = view.document.createElement('div'); view.document.body.append(canvas, icon);
    icon.getBoundingClientRect = () => ({ x: 100, y: 100, width: 24, height: 24, left: 100, top: 100, right: 124, bottom: 124, toJSON() {} }) as DOMRect;
    const captures = new Map<string, () => void>(), listeners = new Set<(message: any) => void>(), messages: any[] = [], ended: boolean[] = [];
    let prepared: (() => void) | undefined;
    const host = { canvas, disposed: false, onDispose() { return () => {}; }, onMessage(fn: (message: any) => void) { listeners.add(fn); return () => listeners.delete(fn); },
      register(_element: HTMLElement, surface: { role(): string; captured(): void }) { captures.set(surface.role(), surface.captured); return () => {}; },
      post(message: any) { messages.push(message); }, beginChatMotion(_id: string, done: () => void, onStage?: () => void) { onStage?.(); prepared = done; }, activateChatMotion() {}, endChatMotion() {} } as unknown as CanvasDesktopHost;
    motion = new CanvasIdentityMotion(host);
    motion.move(icon as unknown as HTMLElement, { x: 10, y: 10 }, false, { switching: true, onEnd: landed => ended.push(landed) });
    prepared!(); captures.get('chat-identity')!();
    const id = messages.find(message => message.kind === 'chat-flight').id;
    jest.advanceTimersByTime(1000);
    for (const listener of [...listeners]) listener({ kind: 'chat-motion-activated', id: 'older' });
    for (const listener of [...listeners]) listener({ kind: 'chat-motion-activated', id });
    jest.advanceTimersByTime(1000);
    expect(ended).toEqual([]);
    expect(icon.style.opacity).toBe('0');
    for (const listener of [...listeners]) listener({ kind: 'chat-flight-end', id, segment: 0, landed: true });
    expect(ended).toEqual([true]);
  } finally {
    motion?.cancel(); jest.useRealTimers(); globalThis.window = previousWindow; globalThis.getComputedStyle = previousStyle; view?.close();
  }
});

test('only current exit progress extends a flight, and a stalled phase still times out', () => {
  const previousWindow = globalThis.window, previousStyle = globalThis.getComputedStyle;
  let view: Window | undefined, motion: CanvasIdentityMotion | undefined;
  try {
    jest.useFakeTimers(); view = new Window({ url: 'http://localhost/' });
    globalThis.window = view as unknown as typeof window;
    globalThis.getComputedStyle = view.getComputedStyle.bind(view) as typeof getComputedStyle;
    const canvas = view.document.createElement('canvas'), icon = view.document.createElement('div'); view.document.body.append(canvas, icon);
    icon.getBoundingClientRect = () => ({ x: 100, y: 100, width: 24, height: 24, left: 100, top: 100, right: 124, bottom: 124, toJSON() {} }) as DOMRect;
    const captures = new Map<string, () => void>(), listeners = new Set<(message: any) => void>(), messages: any[] = [], ended: boolean[] = [];
    let prepared: (() => void) | undefined;
    const host = { canvas, disposed: false, onDispose() { return () => {}; }, onMessage(fn: (message: any) => void) { listeners.add(fn); return () => listeners.delete(fn); },
      ownsConversationExit(owner: string) { return owner === 'current-exit'; },
      register(_element: HTMLElement, surface: { role(): string; captured(): void }) { captures.set(surface.role(), surface.captured); return () => {}; },
      post(message: any) { messages.push(message); }, beginChatMotion(_id: string, done: () => void, onStage?: () => void) { onStage?.(); prepared = done; }, activateChatMotion() {}, endChatMotion() {} } as unknown as CanvasDesktopHost;
    motion = new CanvasIdentityMotion(host);
    const start = () => {
      motion!.move(icon as unknown as HTMLElement, { x: 10, y: 10 }, false, { switching: true, onEnd: landed => ended.push(landed) });
      prepared!(); captures.get('chat-identity')!();
      return messages.filter(message => message.kind === 'chat-flight').at(-1).id;
    };
    const emit = (message: object) => { for (const listener of [...listeners]) listener(message); };
    let id = start();
    jest.advanceTimersByTime(1000);
    emit({ kind: 'chat-exit-start', id: 'old-exit' });
    jest.advanceTimersByTime(501);
    expect(ended).toEqual([false]); // a stale owner cannot keep it alive
    id = start();
    jest.advanceTimersByTime(1000);
    emit({ kind: 'chat-exit-start', id: 'current-exit' });
    jest.advanceTimersByTime(1000);
    emit({ kind: 'chat-enter-start', id: 'current-exit' });
    jest.advanceTimersByTime(1000);
    emit({ kind: 'chat-switch-rebase', id: 'current-exit' });
    jest.advanceTimersByTime(1000);
    expect(ended).toEqual([false]);
    emit({ kind: 'chat-flight-end', id, segment: 0, landed: true });
    expect(ended).toEqual([false, true]);
    start();
    emit({ kind: 'chat-exit-start', id: 'current-exit' });
    jest.advanceTimersByTime(1000);
    emit({ kind: 'chat-exit-start', id: 'current-exit' }); // repeated resize/rebase
    jest.advanceTimersByTime(501);
    expect(ended).toEqual([false, true, false]);
    expect(icon.style.opacity).toBe('');
  } finally {
    motion?.cancel(); jest.useRealTimers(); globalThis.window = previousWindow; globalThis.getComputedStyle = previousStyle; view?.close();
  }
});

test('a flight gets its capture deadline after a delayed exit has staged it', () => {
  const previousWindow = globalThis.window, previousStyle = globalThis.getComputedStyle;
  let view: Window | undefined, motion: CanvasIdentityMotion | undefined;
  try {
    jest.useFakeTimers(); view = new Window({ url: 'http://localhost/' });
    globalThis.window = view as unknown as typeof window;
    globalThis.getComputedStyle = view.getComputedStyle.bind(view) as typeof getComputedStyle;
    const canvas = view.document.createElement('canvas'), icon = view.document.createElement('div'); view.document.body.append(canvas, icon);
    icon.getBoundingClientRect = () => ({ x: 100, y: 100, width: 24, height: 24, left: 100, top: 100, right: 124, bottom: 124, toJSON() {} }) as DOMRect;
    const captures = new Map<string, () => void>(), listeners = new Set<(message: any) => void>(), messages: any[] = [], ended: boolean[] = [];
    let prepared: (() => void) | undefined, stage: (() => void) | undefined;
    const host = { canvas, disposed: false, onDispose() { return () => {}; }, onMessage(fn: (message: any) => void) { listeners.add(fn); return () => listeners.delete(fn); },
      register(_element: HTMLElement, surface: { role(): string; captured(): void }) { captures.set(surface.role(), surface.captured); return () => {}; },
      post(message: any) { messages.push(message); }, beginChatMotion(_id: string, done: () => void, onStage: () => void) { prepared = done; stage = onStage; }, activateChatMotion() {}, endChatMotion() {} } as unknown as CanvasDesktopHost;
    motion = new CanvasIdentityMotion(host);
    motion.move(icon as unknown as HTMLElement, { x: 10, y: 10 }, false, { switching: true, onEnd: landed => ended.push(landed) });
    captures.get('chat-identity')!();
    jest.advanceTimersByTime(600); // the flight runs while chat preparation waits
    expect(ended).toEqual([]);
    stage!(); jest.advanceTimersByTime(700); prepared!();
    const id = messages.find(message => message.kind === 'chat-flight').id;
    for (const listener of [...listeners]) listener({ kind: 'chat-flight-end', id, segment: 0, landed: true });
    expect(ended).toEqual([true]);
  } finally {
    motion?.cancel(); jest.useRealTimers(); globalThis.window = previousWindow; globalThis.getComputedStyle = previousStyle; view?.close();
  }
});

test('a replacement before the next frame continues from the last displayed flight', () => {
  const visibleA = { id: 'a', sample: { x: 10, y: 20 } };
  // B has activated, but no frame displaying B was submitted before C arrived.
  expect(displayedFlightContinuation({ id: 'b' }, 'b', visibleA)).toBe(visibleA);
  expect(displayedFlightContinuation({ id: 'b' }, 'older', visibleA)).toBeUndefined();
  expect(displayedFlightContinuation({ id: 'b' }, 'b', undefined)).toBeUndefined();
});

test('an offscreen or non-flying conversation switch still presents unless motion is reduced', () => {
  const view = new Window({ url: 'http://localhost/' });
  try {
    const icon = view.document.createElement('div'); view.document.body.append(icon);
    icon.getBoundingClientRect = () => ({ x: 100, y: 100, width: 24, height: 24, left: 100, top: 100, right: 124, bottom: 124, toJSON() {} }) as DOMRect;
    const calls: Array<{ duration: number; switching: boolean }> = [];
    const host = { transitionChat(prepare: () => void, duration: number, switching: boolean) { prepare(); calls.push({ duration, switching }); } } as unknown as CanvasDesktopHost;
    const motion = new CanvasIdentityMotion(host);
    motion.move(icon as unknown as HTMLElement, { x: -10, y: -10 }, false, { switching: true });
    motion.switchWithoutFlight(false);
    motion.move(icon as unknown as HTMLElement, { x: -10, y: -10 }, true, { switching: true });
    motion.switchWithoutFlight(true);
    expect(calls).toEqual([{ duration: CHAT_SWITCH_DURATION, switching: true }, { duration: CHAT_SWITCH_DURATION, switching: true }]);
  } finally { void view.close(); }
});

test('same-conversation view changes post no worker chat motion and hold no capture', () => {
  const view = new Window({ url: 'http://localhost/' });
  try {
    const icon = view.document.createElement('div'); view.document.body.append(icon);
    icon.getBoundingClientRect = () => ({ x: 100, y: 100, width: 24, height: 24, left: 100, top: 100, right: 124, bottom: 124, toJSON() {} }) as DOMRect;
    const calls: string[] = [];
    const host = { post: (m: any) => calls.push(m.kind), transitionChat: () => calls.push('transition'), beginChatMotion: () => calls.push('begin'),
      activateChatMotion: () => calls.push('activate'), endChatMotion: () => calls.push('end'), register: () => { calls.push('register'); return () => {}; },
      onMessage: () => () => {}, onDispose: () => () => {}, takeChatAvatar: () => false, canvas: view.document.body } as unknown as CanvasDesktopHost;
    const motion = new CanvasIdentityMotion(host);
    for (const reveal of [false, true]) {
      motion.move(icon as unknown as HTMLElement, { x: 10, y: 10 }, false, { inPlace: true, reveal, switching: false });
      motion.move(icon as unknown as HTMLElement, { x: -10, y: -10 }, false, { inPlace: true, reveal, switching: false });
    }
    expect(calls).toEqual([]);
    motion.move(icon as unknown as HTMLElement, { x: -10, y: -10 }, false, { switching: true });
    expect(calls).toEqual(['transition']);
  } finally { void view.close(); }
});

test('a non-flying replacement carries the active switch before staging the next chat', () => {
  const previousStyle = globalThis.getComputedStyle, view = new Window({ url: 'http://localhost/' });
  try {
    globalThis.getComputedStyle = view.getComputedStyle.bind(view) as typeof getComputedStyle;
    const icon = view.document.createElement('div'), canvas = view.document.createElement('canvas');
    view.document.body.append(canvas, icon);
    icon.getBoundingClientRect = () => ({ x: 100, y: 100, width: 24, height: 24, left: 100, top: 100, right: 124, bottom: 124, toJSON() {} }) as DOMRect;
    const messages: any[] = [], captures = new Map<string, () => void>(); let prepared: (() => void) | undefined;
    const host = { canvas, onDispose() { return () => {}; }, onMessage() { return () => {}; },
      register(_node: HTMLElement, surface: { role(): string; captured(): void }) { captures.set(surface.role(), surface.captured); return () => {}; },
      post(message: any) { messages.push(message); }, beginChatMotion(_id: string, done: () => void, onStage?: () => void) { onStage?.(); prepared = done; },
      activateChatMotion() {}, endChatMotion() {}, transitionChat(_prepare: () => void, duration: number, switching: boolean) { messages.push({ kind: 'layout', duration, switching }); },
    } as unknown as CanvasDesktopHost;
    const motion = new CanvasIdentityMotion(host);
    motion.move(icon as unknown as HTMLElement, { x: 10, y: 10 }, false, { switching: true });
    prepared!(); captures.get('chat-identity')!();
    const id = messages.find(message => message.kind === 'chat-flight').id;
    motion.switchWithoutFlight(false);
    expect(messages.slice(-2)).toEqual([{ kind: 'chat-flight-end', id, replacing: true }, { kind: 'layout', duration: CHAT_SWITCH_DURATION, switching: true }]);
  } finally { globalThis.getComputedStyle = previousStyle; void view.close(); }
});

test('a late exit uses its replaced flight pose and starts at the displayed swell', () => {
  jest.useFakeTimers();
  try {
    const exits = new FlightExitSamples();
    const pose = { x: 150, y: 80, vx: 40, vy: -3, scale: 1.25, vs: 0, age: 20 };
    const old = { id: 'old', start: 100, samples: [pose] };
    const next = { id: 'new', start: 200, samples: [{ ...pose, x: 500 }] };
    exits.remember(old, 200, { ...pose, x: 145 });
    expect(exits.take(next, 'new', 201)?.x).toBe(500);
    const sample = exits.take(next, 'old', 205)!;
    expect(sample).toEqual({ ...pose, x: 145 });
    expect(flightExitGeometry({ x: 0, y: 0, width: 24, height: 24 }, { x: 12, y: 12 }, sample)).toEqual({
      rect: { x: 130, y: 65, width: 30, height: 30 }, pivot: { x: 15, y: 15 },
    });
    expect(exits.take(next, 'old', 206)).toBeUndefined();
    exits.remember(old, 200);
    jest.advanceTimersByTime(750);
    expect(exits.take(next, 'old', 1000)).toBeUndefined();
  } finally { jest.useRealTimers(); }
});

test('the presenter immediately reports a flight whose staged pictures are unavailable', async () => {
  const previous = (globalThis as any).self, sent: any[] = [];
  let rejectUpload = false, closed = 0, deleted = 0;
  // No frame is drawn in this protocol test; the GL stub only permits the
  // presenter to initialise so it exercises the failed activation branch.
  const gl = new Proxy({} as Record<string, any>, { get(_target, name: string) {
    if (name === 'getShaderParameter' || name === 'getProgramParameter') return () => true;
    if (name.startsWith('create')) return () => ({});
    if (name === 'texElementImage2D') return () => { if (rejectUpload) throw new Error('upload rejected'); };
    if (name === 'deleteTexture') return () => { deleted++; };
    if (/^[A-Z0-9_]+$/.test(name)) return 1;
    return () => {};
  } });
  const worker = { postMessage(message: unknown) { sent.push(message); }, requestAnimationFrame() { return 1; }, onmessage: undefined as any };
  try {
    (globalThis as any).self = worker;
    await import('../../../src/web/desktop/canvas/presenter.worker');
    await worker.onmessage({ data: { kind: 'init', canvas: { getContext: () => gl }, viewport: { width: 100, height: 100, dpr: 1 }, theme: { surface: [1, 1, 1, 1], lines: { link: {} }, ring: {} }, camera: { x: 0, y: 0, scale: 1 }, reducedMotion: false } });
    expect(sent.filter(message => message.kind === 'error')).toEqual([]);
    await worker.onmessage({ data: { kind: 'chat-flight', id: 'missing', segment: 3, from: { x: 0, y: 0 }, to: { x: 1, y: 1, width: 24, height: 24 } } });
    expect(sent.at(-1)).toEqual({ kind: 'chat-flight-end', id: 'missing', segment: 3, landed: false });
    await worker.onmessage({ data: { kind: 'chat-flight-prepare', id: 'failed' } });
    rejectUpload = true;
    await worker.onmessage({ data: { kind: 'surface', id: 'conversation', role: 'chat', flightId: 'failed', rect: { x: 0, y: 0, width: 100, height: 100 }, image: { close() { closed++; } } } });
    await worker.onmessage({ data: { kind: 'chat-flight', id: 'failed', segment: 1, from: { x: 0, y: 0 }, to: { x: 1, y: 1, width: 24, height: 24 } } });
    expect(sent.at(-1)).toEqual({ kind: 'chat-flight-end', id: 'failed', segment: 1, landed: false });
    expect(closed).toBe(1);
    expect(deleted).toBe(1);
    await worker.onmessage({ data: { kind: 'chat-flight-prepare', id: 'cancelled' } });
    await worker.onmessage({ data: { kind: 'surface', id: 'conversation', role: 'chat', flightId: 'cancelled', rect: { x: 0, y: 0, width: 100, height: 100 }, image: { close() { closed++; } } } });
    await worker.onmessage({ data: { kind: 'chat-flight-end', id: 'cancelled' } });
    expect(closed).toBe(2);
    expect(deleted).toBe(2);
    // A partial arrival cannot replace the landed identity. The missing
    // content upload throws after its plane was captured successfully.
    rejectUpload = false;
    const rect = { x: 0, y: 0, width: 24, height: 24 };
    const surface = (id: string, role: string) => ({ kind: 'surface', id, role, rect, image: { close() { closed++; } } });
    await worker.onmessage({ data: surface('conversation', 'chat-identity') });
    await worker.onmessage({ data: surface('arrival-old', 'chat-arrival-plane') });
    await worker.onmessage({ data: surface('arrival-old', 'chat-arrival-content') });
    await worker.onmessage({ data: { kind: 'chat-arrival', id: 'arrival-old', rect, circle: rect, label: rect, elapsed: 0 } });
    expect(sent.at(-1)).toEqual({ kind: 'chat-arrival-accepted', id: 'arrival-old' });
    await worker.onmessage({ data: surface('arrival-partial', 'chat-arrival-plane') });
    rejectUpload = true;
    await worker.onmessage({ data: surface('arrival-partial', 'chat-arrival-content') });
    await worker.onmessage({ data: { kind: 'chat-arrival', id: 'arrival-partial', rect, circle: rect, label: rect, elapsed: 0 } });
    expect(sent.at(-1)).toEqual({ kind: 'chat-arrival-rejected', id: 'arrival-partial' });
    expect(deleted).toBe(4); // The rejected content and its partial plane were released.
    await worker.onmessage({ data: { kind: 'snapshot' } });
    expect(sent.at(-1).state.pictures.map((picture: { id: string }) => picture.id)).toContain('conversation:chat-identity');
    expect(sent.at(-1).state.pictures.map((picture: { id: string }) => picture.id)).toContain('arrival-old:chat-arrival-plane');
    expect(sent.at(-1).state.pictures.map((picture: { id: string }) => picture.id)).toContain('arrival-old:chat-arrival-content');
    expect(sent.at(-1).state.pictures.map((picture: { id: string }) => picture.id)).not.toContain('arrival-partial:chat-arrival-plane');
  } finally { (globalThis as any).self = previous; }
});

test('flight follows the current destination, ignores old segments and limits moving-seat followups', () => {
  const previousWindow = globalThis.window, previousStyle = globalThis.getComputedStyle;
  let view: Window | undefined, motion: CanvasIdentityMotion | undefined;
  try {
    jest.useFakeTimers();
    view = new Window({ url: 'http://localhost/' });
    globalThis.window = view as unknown as typeof window;
    globalThis.getComputedStyle = view.getComputedStyle.bind(view) as typeof getComputedStyle;
    const doc = view.document, canvas = doc.createElement('canvas'), panel = doc.createElement('section'), icon = doc.createElement('div');
    panel.className = 'native-conversation-popover'; panel.dataset.presentation = 'expanded';
    icon.style.setProperty('--note-accent', 'rgb(20, 30, 40)'); icon.style.backgroundColor = 'rgb(100, 110, 120)';
    panel.append(icon); doc.body.append(canvas, panel);
    const box = { x: 100, y: 200, width: 24, height: 24, left: 100, top: 200, right: 124, bottom: 224, toJSON() {} };
    icon.getBoundingClientRect = () => ({ ...box }) as DOMRect;
    panel.getBoundingClientRect = () => ({ ...box }) as DOMRect;
    const listeners = new Set<(message: any) => void>(), registrations = new Map<string, { captured(): void }>();
    const sent: any[] = [], activated: string[] = [];
    let prepared: (() => void) | undefined, captured: (() => void) | undefined;
    const host = {
      canvas,
      onDispose() { return () => {}; },
      register(_element: HTMLElement, surface: { role(): string; captured(): void }) { registrations.set(surface.role(), surface); return () => registrations.delete(surface.role()); },
      onMessage(listener: (message: any) => void) { listeners.add(listener); return () => listeners.delete(listener); },
      post(message: any) { sent.push(message); },
      beginChatMotion(_id: string, callback: () => void, onStage?: () => void) { onStage?.(); prepared = callback; },
      activateChatMotion(id: string) { activated.push(id); },
      endChatMotion(_id: string, callback?: () => void) { captured = callback; },
      cancelChatWash() {},
    } as unknown as CanvasDesktopHost;
    const receive = (message: any) => { for (const listener of [...listeners]) listener(message); };
    const capture = () => { prepared!(); registrations.get('chat-identity')!.captured(); };
    motion = new CanvasIdentityMotion(host);
    const ended: boolean[] = [];
    motion.move(icon as unknown as HTMLElement, { x: 10, y: 20 }, false, { onEnd: result => ended.push(result) });
    const clone = canvas.querySelector('div')!;
    expect(clone.style.getPropertyValue('--note-accent')).toBe('rgb(20, 30, 40)');
    expect(clone.style.backgroundColor).toBe('rgb(100, 110, 120)');
    expect(clone.style.boxShadow).toBe('');
    box.x = 145; capture();
    const first = sent.findLast(message => message.kind === 'chat-flight');
    expect(first).toMatchObject({ kind: 'chat-flight', segment: 0, to: { x: 145 } });
    expect(activated).toEqual([first.id]);
    motion.move(icon as unknown as HTMLElement, { x: -100, y: -100 }, false, { onEnd: result => ended.push(result), switching: true });
    expect(motion.visibleFlightId()).toBeUndefined();
    capture();
    const second = sent.findLast(message => message.kind === 'chat-flight');
    expect(second).toMatchObject({ kind: 'chat-flight', previousId: first.id, from: { x: -100, y: -100 }, segment: 0, switching: true });
    box.x = 170; motion.reseat(() => {});
    expect(sent.at(-1)).toMatchObject({ kind: 'chat-flight-retarget', id: second.id, segment: 1, to: { x: 170 } });
    receive({ kind: 'chat-flight-end', id: second.id, segment: 0, landed: true });
    expect(ended).toEqual([false]);
    // Every arrival sees a new position. Three follows are allowed; the fourth lands.
    for (let segment = 1; segment <= 3; segment++) {
      box.x += 20;
      receive({ kind: 'chat-flight-end', id: second.id, segment, landed: true });
      expect(sent.at(-1)).toMatchObject({ kind: 'chat-flight-retarget', segment: segment + 1 });
      expect(ended).toEqual([false]);
    }
    box.x += 20;
    receive({ kind: 'chat-flight-end', id: second.id, segment: 4, landed: true });
    expect(ended).toEqual([false, true]);
    expect(sent.filter(message => message.kind === 'chat-flight-retarget' && message.id === second.id)).toHaveLength(4);
    expect(icon.style.opacity).toBe('');
    captured!();
    motion.move(icon as unknown as HTMLElement, { x: 10, y: 20 }, false);
    capture();
    jest.advanceTimersByTime(1500);
    expect(icon.style.opacity).toBe('');
  } finally {
    motion?.cancel(); jest.useRealTimers(); globalThis.window = previousWindow; globalThis.getComputedStyle = previousStyle; view?.close();
  }
});


test('a flight started mid-widen targets the settled seat and a later seat change retargets', () => {
  const previousWindow = globalThis.window, previousStyle = globalThis.getComputedStyle;
  let view: Window | undefined, motion: CanvasIdentityMotion | undefined;
  try {
    jest.useFakeTimers();
    view = new Window({ url: 'http://localhost/' });
    globalThis.window = view as unknown as typeof window;
    globalThis.getComputedStyle = view.getComputedStyle.bind(view) as typeof getComputedStyle;
    const doc = view.document, canvas = doc.createElement('canvas'), panel = doc.createElement('section'), icon = doc.createElement('div');
    panel.className = 'native-conversation-popover'; panel.dataset.presentation = 'expanded';
    panel.append(icon); doc.body.append(canvas, panel);
    const box = { x: 300, y: 200, width: 24, height: 24, left: 300, top: 200, right: 324, bottom: 224, toJSON() {} };
    icon.getBoundingClientRect = () => ({ ...box }) as DOMRect;
    panel.getBoundingClientRect = () => ({ ...box }) as DOMRect;
    const registrations = new Map<string, { captured(): void }>(), sent: any[] = [];
    let prepared: (() => void) | undefined;
    const host = {
      canvas, onDispose() { return () => {}; },
      register(_element: HTMLElement, surface: { role(): string; captured(): void }) { registrations.set(surface.role(), surface); return () => registrations.delete(surface.role()); },
      onMessage() { return () => {}; }, post(message: any) { sent.push(message); },
      beginChatMotion(_id: string, callback: () => void, onStage?: () => void) { onStage?.(); prepared = callback; },
      activateChatMotion() {}, endChatMotion() {}, cancelChatWash() {},
    } as unknown as CanvasDesktopHost;
    motion = new CanvasIdentityMotion(host);
    // The spring is still at its narrow pose: the icon is measured at x=300 but settles 120px further toward the start.
    let shift = -120;
    motion.move(icon as unknown as HTMLElement, { x: 10, y: 20 }, false, { seatShift: () => shift });
    prepared!(); registrations.get('chat-identity')!.captured();
    const flight = sent.findLast(message => message.kind === 'chat-flight');
    expect(flight.to.x).toBe(180);
    // A real seat change during the flight retargets at the settled position; an unchanged one does not.
    const count = sent.length;
    motion.reseat(() => {});
    expect(sent.length).toBe(count);
    box.x = 340; motion.reseat(() => { shift = -60; });
    expect(sent.at(-1)).toMatchObject({ kind: 'chat-flight-retarget', id: flight.id, segment: 1, to: { x: 280 } });
    shift = 0; motion.reseat(() => {});
    expect(sent.at(-1)).toMatchObject({ kind: 'chat-flight-retarget', segment: 2, to: { x: 340 } });
  } finally {
    motion?.cancel(); jest.useRealTimers(); globalThis.window = previousWindow; globalThis.getComputedStyle = previousStyle; view?.close();
  }
});
test('a freshly opening card supplies the launch, but stale, closed or absent cards do not', () => {
  const card = { x: 40, y: 80, width: 200, height: 120 };
  const target = { x: 160, y: 40, width: 500, height: 400 }, origin = { x: 70, y: 110 };
  const transition = transitionFrom(restingPose(card, 0), target, 1, 1000);
  const fresh = cardLaunch(transition, 1000, card, origin, 1, 1120);
  expect(fresh?.startTime).toBe(1000);
  const points = fresh!.points;
  const preparation = points.filter((_, index) => index * FLIGHT_SAMPLE_MS < NOTE_COMPACT_LAUNCH_DELAY);
  expect(preparation.length).toBeGreaterThan(0);
  for (const point of preparation) expect(point).toEqual({ ...origin, vx: 0, vy: 0 });
  expect(points.at(-1)!.x).toBeGreaterThan(origin.x);
  expect(points.at(-1)!.vx).toBeGreaterThan(0);
  expect(cardLaunch(transition, 1000, card, origin, 1, 1120.01)).toBeUndefined();
  expect(cardLaunch(transition, 1000, card, origin, 1, 879.99)).toBeUndefined();
  expect(cardLaunch(transition, 1000, undefined, origin, 1, 1100)).toBeUndefined();
  const closed = transitionFrom(restingPose(target, 1), card, 0, 1000);
  expect(cardLaunch(closed, 1000, card, origin, 1, 1100)).toBeUndefined();
});

test('each panel departs using its own visible flight even after another panel creates a motion', () => {
  const previousWindow = globalThis.window, previousStyle = globalThis.getComputedStyle;
  const view = new Window({ url: 'http://localhost/' });
  try {
    globalThis.window = view as unknown as typeof window;
    globalThis.getComputedStyle = view.getComputedStyle.bind(view) as typeof getComputedStyle;
    const canvas = view.document.createElement('canvas'), panel = view.document.createElement('section');
    const first = view.document.createElement('div'), second = view.document.createElement('div');
    panel.className = 'native-conversation-popover'; panel.append(first, second); view.document.body.append(canvas, panel);
    const rect = { x: 100, y: 200, width: 24, height: 24, left: 100, top: 200, right: 124, bottom: 224, toJSON() {} };
    first.getBoundingClientRect = second.getBoundingClientRect = () => rect as DOMRect;
    const captures = new Map<string, () => void>(), sent: any[] = [];
    let prepared: (() => void) | undefined;
    const host = { canvas, onDispose() { return () => {}; }, onMessage() { return () => {}; },
      register(_element: HTMLElement, surface: { role(): string; captured(): void }) { captures.set(surface.role(), surface.captured); return () => {}; },
      post(message: any) { sent.push(message); }, beginChatMotion(_id: string, done: () => void, onStage?: () => void) { onStage?.(); prepared = done; }, activateChatMotion() {}, endChatMotion() {} } as unknown as CanvasDesktopHost;
    const a = new CanvasIdentityMotion(host), b = new CanvasIdentityMotion(host);
    const start = (motion: CanvasIdentityMotion, icon: HTMLElement) => {
      motion.move(icon, { x: 10, y: 20 }, false); prepared!(); captures.get('chat-identity')!();
      return sent.filter(message => message.kind === 'chat-flight').at(-1).id;
    };
    const idA = start(a, first as unknown as HTMLElement), idB = start(b, second as unknown as HTMLElement);
    const stop = a.departIdentity(view.document.createElement('div') as unknown as HTMLElement, rect, { x: 10, y: 10 }, true, () => {});
    captures.get('chat-tag')!();
    expect(sent.at(-1)).toMatchObject({ kind: 'chat-tag-exit', flightId: idA });
    expect(idA).not.toBe(idB);
    stop(); a.cancel(); b.cancel();
  } finally { globalThis.window = previousWindow; globalThis.getComputedStyle = previousStyle; view.close(); }
});

test.each(['activate', 'failed capture', 'fallback timeout', 'fallback cancel', 'invalid origin', 'invalid replacement'] as const)(
  'a landed icon survives replacement preparation and is released on %s', outcome => {
    const previousWindow = globalThis.window, previousStyle = globalThis.getComputedStyle;
    let view: Window | undefined, motion: CanvasIdentityMotion | undefined;
    try {
      jest.useFakeTimers();
      view = new Window({ url: 'http://localhost/' });
      globalThis.window = view as unknown as typeof window;
      globalThis.getComputedStyle = view.getComputedStyle.bind(view) as typeof getComputedStyle;
      const doc = view.document, canvas = doc.createElement('canvas'), panel = doc.createElement('section'), icon = doc.createElement('div');
      panel.className = 'native-conversation-popover'; panel.append(icon); doc.body.append(canvas, panel);
      icon.getBoundingClientRect = () => ({ x: 100, y: 200, width: 24, height: 24, left: 100, top: 200, right: 124, bottom: 224, toJSON() {} }) as DOMRect;
      const listeners = new Set<(message: any) => void>(), registrations = new Map<string, { captured(): void }>();
      const sent: any[] = [], endedOwners: string[] = [];
      let prepared: (() => void) | undefined, handoff: (() => void) | undefined;
      const host = {
        canvas, onDispose() { return () => {}; },
        register(_element: HTMLElement, surface: { role(): string; captured(): void }) { registrations.set(surface.role(), surface); return () => registrations.delete(surface.role()); },
        onMessage(listener: (message: any) => void) { listeners.add(listener); return () => listeners.delete(listener); },
        post(message: any) { sent.push(message); },
        beginChatMotion(_id: string, callback: () => void, onStage?: () => void) { onStage?.(); prepared = callback; },
        retryChatCapture() { return true; },
        activateChatMotion() { const done = handoff; handoff = undefined; done?.(); },
        endChatMotion(id: string, callback?: () => void) {
          endedOwners.push(id);
          if (callback) handoff = callback;
        },
        cancelChatWash() {},
      } as unknown as CanvasDesktopHost;
      const capture = () => { prepared!(); registrations.get('chat-identity')!.captured(); };
      motion = new CanvasIdentityMotion(host);
      motion.move(icon as unknown as HTMLElement, { x: 10, y: 20 }, false);
      capture();
      const firstId = sent.find(message => message.kind === 'chat-flight').id;
      for (const listener of [...listeners]) listener({ kind: 'chat-flight-end', id: firstId, segment: 0, landed: true });
      expect(handoff).toBeDefined();
      jest.advanceTimersByTime(700);
      const offset = sent.length;
      motion.move(icon as unknown as HTMLElement, outcome === 'invalid origin' ? { x: -1, y: -1 } : { x: 30, y: 40 }, false);
      const ended = () => sent.slice(offset).filter(message => message.kind === 'chat-flight-end' && message.id === firstId);
      if (outcome === 'invalid replacement') motion.move(icon as unknown as HTMLElement, { x: -1, y: -1 }, false);
      if (outcome === 'invalid origin' || outcome === 'invalid replacement') {
        expect(ended()).toHaveLength(0); // No replacement owner; wait for A's fallback picture.
        if (outcome === 'invalid origin') expect(endedOwners.at(-1)).toBe(firstId);
        else expect(endedOwners.at(-1)).not.toBe(firstId);
        handoff!();
        expect(ended()).toHaveLength(1);
        return;
      }
      jest.advanceTimersByTime(749);
      expect(ended()).toHaveLength(0); // A's original 750ms timer must not fire while B prepares.
      if (outcome === 'activate') {
        capture();
        const later = sent.slice(offset), flightIndex = later.findIndex(message => message.kind === 'chat-flight');
        const endIndex = later.findIndex(message => message.kind === 'chat-flight-end' && message.id === firstId);
        expect(flightIndex).toBeGreaterThanOrEqual(0);
        expect(endIndex).toBeGreaterThan(flightIndex); // Worker receives B before A is released.
        expect(later[flightIndex].previousId).toBeUndefined(); // B still launches from its own origin.
      } else {
        jest.advanceTimersByTime(1);
        expect(ended()).toHaveLength(0); // B failed; A is still shown over the fallback.
        expect(endedOwners.at(-1)).not.toBe(firstId); // B's lease is the one released.
        if (outcome === 'fallback cancel') { motion.cancel(); expect(ended()).toHaveLength(0); }
        if (outcome === 'fallback timeout') {
          jest.advanceTimersByTime(749); expect(ended()).toHaveLength(0);
          jest.advanceTimersByTime(1);
          expect(ended()).toHaveLength(0); // A timeout requests a retry; it cannot release the visible picture.
          handoff!();
        } else handoff!(); // Fallback capture completed.
        expect(ended()).toHaveLength(1);
        expect(icon.style.opacity).toBe('');
      }
    } finally {
      motion?.cancel(); jest.useRealTimers(); globalThis.window = previousWindow; globalThis.getComputedStyle = previousStyle; view?.close();
    }
  },
);

test.each(['capture failure', 'fallback timeout', 'reduced replacement', 'reduced after fallback'] as const)(
  'an unsent replacement keeps the previous live flight until %s fallback', outcome => {
    const previousWindow = globalThis.window, previousStyle = globalThis.getComputedStyle;
    let view: Window | undefined, motion: CanvasIdentityMotion | undefined;
    try {
      jest.useFakeTimers();
      view = new Window({ url: 'http://localhost/' });
      globalThis.window = view as unknown as typeof window;
      globalThis.getComputedStyle = view.getComputedStyle.bind(view) as typeof getComputedStyle;
      const doc = view.document, canvas = doc.createElement('canvas'), panel = doc.createElement('section'), icon = doc.createElement('div');
      panel.className = 'native-conversation-popover'; panel.append(icon); doc.body.append(canvas, panel);
      icon.getBoundingClientRect = () => ({ x: 100, y: 200, width: 24, height: 24, left: 100, top: 200, right: 124, bottom: 224, toJSON() {} }) as DOMRect;
      const listeners = new Set<(message: any) => void>(), registrations = new Map<string, { captured(): void }>();
      const sent: any[] = [], endedOwners: string[] = [];
      let prepared: (() => void) | undefined, fallback: (() => void) | undefined;
      const host = {
        canvas, onDispose() { return () => {}; },
        register(_element: HTMLElement, surface: { role(): string; captured(): void }) { registrations.set(surface.role(), surface); return () => registrations.delete(surface.role()); },
        onMessage(listener: (message: any) => void) { listeners.add(listener); return () => listeners.delete(listener); },
        post(message: any) { sent.push(message); },
        beginChatMotion(_id: string, callback: () => void, onStage?: () => void) { onStage?.(); prepared = callback; },
        retryChatCapture() { return true; },
        activateChatMotion() {},
        endChatMotion(id: string, callback?: () => void) { endedOwners.push(id); if (callback) fallback = callback; },
        cancelChatWash() {},
      } as unknown as CanvasDesktopHost;
      motion = new CanvasIdentityMotion(host);
      motion.move(icon as unknown as HTMLElement, { x: 10, y: 20 }, false);
      prepared!(); registrations.get('chat-identity')!.captured();
      const predecessor = sent.find(message => message.kind === 'chat-flight').id;
      motion.move(icon as unknown as HTMLElement, { x: 30, y: 40 }, false);
      if (outcome === 'reduced replacement') motion.move(icon as unknown as HTMLElement, { x: 50, y: 60 }, true);
      else jest.advanceTimersByTime(750);
      const fallbackOwner = endedOwners.at(-1);
      if (outcome === 'reduced after fallback') {
        motion.move(icon as unknown as HTMLElement, { x: 50, y: 60 }, true);
        expect(endedOwners.at(-1)).toBe(fallbackOwner); // B owns the pending handoff, not visible predecessor A.
      }
      expect(sent.filter(message => message.kind === 'chat-flight-end' && message.id === predecessor)).toHaveLength(0);
      expect(fallback).toBeDefined();
      expect(endedOwners.at(-1)).not.toBe(predecessor);
      if (outcome === 'fallback timeout') {
        jest.advanceTimersByTime(749);
        expect(sent.filter(message => message.kind === 'chat-flight-end' && message.id === predecessor)).toHaveLength(0);
        jest.advanceTimersByTime(1);
        expect(sent.filter(message => message.kind === 'chat-flight-end' && message.id === predecessor)).toHaveLength(0);
        fallback!();
      } else fallback!();
      expect(sent.filter(message => message.kind === 'chat-flight-end' && message.id === predecessor)).toHaveLength(1);
    } finally {
      motion?.cancel(); jest.useRealTimers(); globalThis.window = previousWindow; globalThis.getComputedStyle = previousStyle; view?.close();
    }
  },
);

test('identity starts before delayed chat capture and preserves click-time launch', () => {
  const previousWindow = globalThis.window, previousStyle = globalThis.getComputedStyle;
  let view: Window | undefined, motion: CanvasIdentityMotion | undefined;
  try {
    jest.useFakeTimers(); view = new Window({ url: 'http://localhost/' });
    globalThis.window = view as unknown as typeof window;
    globalThis.getComputedStyle = view.getComputedStyle.bind(view) as typeof getComputedStyle;
    const canvas = view.document.createElement('canvas'), icon = view.document.createElement('div'); view.document.body.append(canvas, icon);
    icon.getBoundingClientRect = () => ({ x: 100, y: 100, width: 24, height: 24, left: 100, top: 100, right: 124, bottom: 124, toJSON() {} }) as DOMRect;
    const captures = new Map<string, () => void>(), sent: any[] = [];
    let ready: (() => void) | undefined;
    const host = { canvas, disposed: false, onDispose() { return () => {}; }, onMessage() { return () => {}; },
      register(_element: HTMLElement, surface: { role(): string; captured(): void }) { captures.set(surface.role(), surface.captured); return () => {}; },
      post(message: any) { sent.push(message); }, beginChatMotion(_id: string, done: () => void, onStage?: () => void) { ready = done; onStage?.(); }, activateChatMotion() {}, endChatMotion() {} } as unknown as CanvasDesktopHost;
    const launch = { startTime: performance.now(), points: [{ x: 10, y: 20, vx: 20, vy: -30 }] };
    motion = new CanvasIdentityMotion(host);
    motion.move(icon as unknown as HTMLElement, { x: 10, y: 20 }, false, { prepareLaunch: () => launch });
    captures.get('chat-identity')!();
    expect(sent.map(message => message.kind)).toEqual(['chat-flight']);
    expect(sent[0].launch).toEqual({ ...launch, startTime: performance.timeOrigin + launch.startTime });
    expect(sent[0].startedAt).toBe(performance.timeOrigin + launch.startTime);
    ready!();
    expect(sent.map(message => message.kind)).toEqual(['chat-flight', 'chat-flight-chat']);
  } finally {
    motion?.cancel(); jest.useRealTimers(); globalThis.window = previousWindow; globalThis.getComputedStyle = previousStyle; view?.close();
  }
});

test('replacement layout updates the seat without retargeting the visible predecessor', () => {
  const previousWindow = globalThis.window, previousStyle = globalThis.getComputedStyle;
  let view: Window | undefined, motion: CanvasIdentityMotion | undefined;
  try {
    jest.useFakeTimers(); view = new Window({ url: 'http://localhost/' });
    globalThis.window = view as unknown as typeof window;
    globalThis.getComputedStyle = view.getComputedStyle.bind(view) as typeof getComputedStyle;
    const canvas = view.document.createElement('canvas'), icon = view.document.createElement('div'), panel = view.document.createElement('section');
    panel.className = 'native-conversation-popover'; panel.dataset.presentation = 'expanded'; panel.append(icon); view.document.body.append(canvas, panel);
    let x = 100;
    icon.getBoundingClientRect = () => ({ x, y: 100, width: 24, height: 24, left: x, top: 100, right: x + 24, bottom: 124, toJSON() {} }) as DOMRect;
    const captures = new Map<string, () => void>(), sent: any[] = [];
    const host = { canvas, disposed: false, onDispose() { return () => {}; }, onMessage() { return () => {}; },
      register(_element: HTMLElement, surface: { role(): string; captured(): void }) { captures.set(surface.role(), surface.captured); return () => {}; },
      post(message: any) { sent.push(message); }, beginChatMotion(_id: string, _done: () => void, onStage?: () => void) { onStage?.(); }, activateChatMotion() {}, endChatMotion() {} } as unknown as CanvasDesktopHost;
    motion = new CanvasIdentityMotion(host);
    motion.move(icon as unknown as HTMLElement, { x: 10, y: 10 }, false); captures.get('chat-identity')!();
    const first = sent.find(message => message.kind === 'chat-flight').id;
    motion.reseat(() => { x = 120; });
    expect(sent.at(-1)).toMatchObject({ kind: 'chat-flight-retarget', id: first, to: { x: 120 } });
    motion.preflightSeat('b', 60);
    const seat = sent.findLast(message => message.kind === 'chat-flight-seat');
    expect(seat).toMatchObject({ id: first, from: { x: 120 }, to: { x: 180 } });
    motion.beginReplacement('b');
    motion.reseat(() => { x = 180; });
    expect(sent.filter(message => message.kind === 'chat-flight-retarget')).toHaveLength(1);
    expect(sent.filter(message => message.kind === 'chat-flight-seat')).toHaveLength(1);
    motion.move(icon as unknown as HTMLElement, { x: 20, y: 20 }, false, { reveal: true, seatBefore: { x: 120, y: 100, width: 24, height: 24 } }); captures.get('chat-identity')!();
    expect(sent.findLast(message => message.kind === 'chat-flight')).toMatchObject({ previousId: first, to: { x: 180 }, seatMotion: { from: { x: 120 }, startedAt: seat.startedAt, replacement: true } });
    motion.reseat(() => { x = 190; });
    expect(sent.at(-1)).toMatchObject({ kind: 'chat-flight-retarget', to: { x: 190 } });
  } finally {
    motion?.cancel(); jest.useRealTimers(); globalThis.window = previousWindow; globalThis.getComputedStyle = previousStyle; view?.close();
  }
});


test('preflight is owned by the latest accepted target and is safe on cancellation, reduced motion and disposal', () => {
  const previousWindow = globalThis.window, previousStyle = globalThis.getComputedStyle;
  let view: Window | undefined, motion: CanvasIdentityMotion | undefined;
  try {
    jest.useFakeTimers(); view = new Window({ url: 'http://localhost/' });
    globalThis.window = view as unknown as typeof window; globalThis.getComputedStyle = view.getComputedStyle.bind(view) as typeof getComputedStyle;
    const canvas = view.document.createElement('canvas'), icon = view.document.createElement('div'), panel = view.document.createElement('section');
    panel.className = 'native-conversation-popover'; panel.dataset.presentation = 'expanded'; panel.append(icon); view.document.body.append(canvas, panel);
    icon.getBoundingClientRect = () => ({ x: 100, y: 100, width: 24, height: 24, left: 100, top: 100, right: 124, bottom: 124, toJSON() {} }) as DOMRect;
    const captures = new Map<string, () => void>(), sent: any[] = [];
    const host = { canvas, disposed: false, onDispose() { return () => {}; }, onMessage() { return () => {}; },
      register(_element: HTMLElement, surface: { role(): string; captured(): void }) { captures.set(surface.role(), surface.captured); return () => {}; },
      post(message: any) { sent.push(message); }, beginChatMotion(_id: string, _done: () => void, onStage?: () => void) { onStage?.(); }, activateChatMotion() {}, endChatMotion() {} } as unknown as CanvasDesktopHost;
    motion = new CanvasIdentityMotion(host); motion.move(icon as unknown as HTMLElement, { x: 10, y: 10 }, false); captures.get('chat-identity')!();
    motion.preflightSeat('b', -40); motion.preflightSeat('c', -40);
    expect(sent.filter(message => message.kind === 'chat-flight-seat')).toHaveLength(1);
    motion.beginReplacement('note'); // A note selection supersedes the bubble preflight.
    expect(sent.filter(message => message.kind === 'chat-flight-seat')).toHaveLength(2);
    expect(sent.at(-1)).toMatchObject({ kind: 'chat-flight-seat', from: { x: 60 }, to: { x: 100 } });
    motion.endReplacement();
    const original = view.matchMedia;
    view.matchMedia = (() => ({ matches: true })) as unknown as typeof view.matchMedia;
    motion.preflightSeat('reduced', -40);
    view.matchMedia = original;
    (host as unknown as { disposed: boolean }).disposed = true;
    motion.preflightSeat('disposed', -40);
    expect(sent.filter(message => message.kind === 'chat-flight-seat')).toHaveLength(2);
  } finally { motion?.cancel(); jest.useRealTimers(); globalThis.window = previousWindow; globalThis.getComputedStyle = previousStyle; view?.close(); }
});
