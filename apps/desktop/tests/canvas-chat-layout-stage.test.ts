import { expect, jest, test } from 'bun:test';
import { CanvasDesktopHost } from '../../../src/web/desktop/canvas/host';

test('layout waits for the visible old chat to exit and ignores a superseded exit acknowledgement', () => {
  jest.useFakeTimers();
  try {
    const host = Object.create(CanvasDesktopHost.prototype) as any;
    const exits = new Map<string, () => void>(), posted: any[] = [], prepared: string[] = [];
    Object.assign(host, { captureBindings: new Map(), chatLayoutSequence: 0,
      post(message: unknown) { posted.push(message); },
      beginConversationExit(owner: string, done: () => void) { exits.set(owner, done); return () => {}; },
      bindChatFlight(_id: string, _flightId: string, _phase: string, captured: () => void) { captured(); },
      activateChatMotion() {}, endChatMotion() {}, cancelConversationExit() {} });
    host.transitionChat(() => prepared.push('old'), 380, true);
    host.transitionChat(() => prepared.push('new'), 380, true);
    expect(prepared).toEqual([]);
    exits.get('layout-1')!();
    expect(prepared).toEqual([]);
    exits.get('layout-2')!();
    expect(prepared).toEqual(['new']);
    expect(posted.filter(message => message.kind === 'chat-transition').map(message => message.id)).toEqual(['layout-2']);
  } finally { jest.useRealTimers(); }
});

test('a layout capture that never arrives releases its parked exit after the capture deadline', () => {
  jest.useFakeTimers();
  try {
    const host = Object.create(CanvasDesktopHost.prototype) as any;
    const exits = new Map<string, () => void>(), cancelled: string[] = [], ended: string[] = [];
    Object.assign(host, { captureBindings: new Map(), chatLayoutSequence: 0, post() {},
      beginConversationExit(owner: string, done: () => void) { exits.set(owner, done); return () => {}; },
      bindChatFlight() { /* The element never produces a capture. */ },
      cancelConversationExit(owner: string) { cancelled.push(owner); },
      endChatMotion(owner: string) { ended.push(owner); } });
    let prepared = 0;
    host.transitionChat(() => prepared++, 380, true);
    exits.get('layout-1')!();
    expect(prepared).toBe(1);
    jest.advanceTimersByTime(749);
    expect(host.chatLayout?.id).toBe('layout-1');
    jest.advanceTimersByTime(1);
    expect(host.chatLayout).toBeUndefined();
    expect(cancelled).toEqual(['layout-1']);
    expect(ended).toEqual(['layout-1']);
    jest.advanceTimersByTime(2000);
    expect(cancelled).toEqual(['layout-1']);
  } finally { jest.useRealTimers(); }
});

test('a failed layout during a selection exit restores the independently owned parked conversation', () => {
  jest.useFakeTimers();
  try {
    const host = Object.create(CanvasDesktopHost.prototype) as any, restores: string[] = [];
    Object.assign(host, { chatInput: { owner: 'selection', motion: { clear() {} }, done() {} },
      captureBindings: new Map(), chatLayoutSequence: 0, listeners: new Set(), surfaces: new Map(),
      viewport: () => ({ width: 800, height: 600, dpr: 1 }), post() {},
      bindChatFlight(id: string, flightId: string, phase: string) { this.captureBindings.set('conversation', { owner: id, flightId, phase }); },
      restoreConversationExit(owner: string) { restores.push(owner); } });
    host.transitionChat(() => {}, 380);
    host.receive({ kind: 'chat-exit-end', id: 'selection' });
    jest.advanceTimersByTime(750);
    expect(host.chatLayout).toBeUndefined();
    expect(host.captureBindings.has('conversation')).toBe(false);
    expect(restores).toEqual(['selection']);
    jest.advanceTimersByTime(2500);
    expect(restores).toEqual(['selection']);
  } finally { jest.useRealTimers(); }
});

test('only the matching exit commits, and a rejected incoming motion restores the parked chat', () => {
  const host = Object.create(CanvasDesktopHost.prototype) as any;
  const restores: string[] = [];
  let exits = 0;
  Object.assign(host, { chatInput: { owner: 'owner-b', motion: { clear() {} }, done: () => exits++ },
    viewport: () => ({ width: 800, height: 600, dpr: 1 }), listeners: new Set(),
    restoreConversationExit: (owner: string) => restores.push(owner) });
  host.receive({ kind: 'chat-exit-end', id: 'owner-a' });
  expect(exits).toBe(0);
  host.receive({ kind: 'chat-exit-end', id: 'owner-b' });
  host.receive({ kind: 'chat-exit-end', id: 'owner-b' });
  expect(exits).toBe(1);
  host.chatInput.pendingOwner = 'flight-b';
  host.receive({ kind: 'chat-flight-end', id: 'flight-a', segment: 0, landed: false });
  expect(restores).toEqual([]);
  host.receive({ kind: 'chat-flight-end', id: 'flight-b', segment: 0, landed: false });
  expect(restores).toEqual(['owner-b']);
});

test('a destination lays out during exit while its capture waits for the outgoing picture', () => {
  jest.useFakeTimers();
  try {
    const host = Object.create(CanvasDesktopHost.prototype) as any, steps: string[] = [];
    Object.assign(host, { chatInput: { owner: 'selection', motion: { clear() {} }, done: () => steps.push('selection') },
      captureBindings: new Map(), chatLayoutSequence: 0, listeners: new Set(), surfaces: new Map(),
      viewport: () => ({ width: 800, height: 600, dpr: 1 }), post() {},
      bindChatFlight(_id: string, _flightId: string, _phase: string, captured: () => void) { captured(); },
      activateChatMotion() {}, endChatMotion() {} });
    host.transitionChat(() => steps.push('layout'), 380);
    expect(steps).toEqual(['layout']);
    host.receive({ kind: 'chat-exit-end', id: 'selection' });
    expect(steps).toEqual(['layout', 'selection']);
  } finally { jest.useRealTimers(); }
});

test('identity starts during exit while only the latest flight may stage chat afterward', () => {
  const host = Object.create(CanvasDesktopHost.prototype) as any;
  const posted: any[] = [], bound: string[] = [];
  Object.assign(host, { chatInput: { owner: 'exit', motion: { clear() {} }, done() {} },
    captureBindings: new Map(), listeners: new Set(), viewport: () => ({ width: 800, height: 600, dpr: 1 }),
    stopChatLayout() {}, post(message: any) { posted.push(message); },
    bindChatFlight(id: string) { bound.push(id); } });
  host.beginChatMotion('cancelled', () => {});
  host.endChatMotion('cancelled');
  host.beginChatMotion('replaced', () => {});
  host.beginChatMotion('current', () => {});
  expect(posted).toEqual(['cancelled', 'cancelled:chat', 'replaced', 'replaced:chat', 'current', 'current:chat'].map(id => ({ kind: 'chat-flight-prepare', id })));
  expect(bound).toEqual([]);
  host.receive({ kind: 'chat-exit-end', id: 'stale-exit' });
  expect(bound).toEqual([]);
  host.receive({ kind: 'chat-exit-end', id: 'exit' });
  expect(posted).toHaveLength(6);
  expect(bound).toEqual(['current']);
});

test('a flight that times out before exit acknowledgement restores the outgoing composer', () => {
  const host = Object.create(CanvasDesktopHost.prototype) as any, restores: string[] = [];
  Object.assign(host, { chatInput: { owner: 'exit', motion: { clear() {} }, done() {} },
    captureBindings: new Map(), listeners: new Set(), viewport: () => ({ width: 800, height: 600, dpr: 1 }),
    stopChatLayout() {}, post() {}, bindChatFlight() { throw new Error('cancelled flight must not stage'); },
    restoreConversationExit(owner: string) { restores.push(owner); } });
  host.beginChatMotion('timed-out', () => {});
  host.endChatMotion('timed-out');
  host.receive({ kind: 'chat-exit-end', id: 'exit' });
  expect(restores).toEqual(['exit']);
});

test('disposing the host commits a pending selection whose exit can no longer be acknowledged', () => {
  const host = Object.create(CanvasDesktopHost.prototype) as any;
  let committed = 0, cleared = 0;
  Object.assign(host, { doc: {}, disposed: false, chatInput: { owner: 'selection', motion: { clear: () => cleared++ }, done: () => committed++ },
    stopChatLayout() {}, avatarCache: { dispose() {} }, disposeListeners: new Set(), captureBindings: new Map(), captureRetryTimers: new Map(),
    cleanup: [], worker: { terminate() {} }, surfaces: new Map(), pending: new Set(), listeners: new Set(), canvas: { remove() {} } });
  host.dispose(); host.dispose();
  expect(committed).toBe(1); expect(cleared).toBe(1); expect(host.disposed).toBe(true);
});


test('same conversation layout prepares without parking the interactive composer', () => {
  jest.useFakeTimers();
  try {
    const host = Object.create(CanvasDesktopHost.prototype) as any;
    const steps: string[] = [], posted: any[] = [];
    Object.assign(host, { captureBindings: new Map(), chatLayoutSequence: 0, surfaces: new Map(),
      post(message: unknown) { posted.push(message); },
      beginConversationExit() { steps.push('exit'); },
      bindChatFlight(_id: string, _flightId: string, _phase: string, captured: () => void) { captured(); },
      activateChatMotion() {}, endChatMotion() {} });
    host.transitionChat(() => steps.push('prepare'), 380);
    expect(steps).toEqual(['prepare']);
    expect(posted.at(-1)).toMatchObject({ kind: 'chat-transition', id: 'layout-1' });
  } finally { jest.useRealTimers(); }
});

test('an unsent replacement retains its predecessor until a deferred handoff capture', () => {
  const host = Object.create(CanvasDesktopHost.prototype) as any, posted: any[] = [];
  const chat = { isConnected: true };
  const surface = { id: 'conversation', captureGroup: 'conversation', flightPrevious: true };
  Object.assign(host, { chatInput: { owner: 'exit', motion: { clear() {} }, done() {} },
    captureBindings: new Map(), surfaces: new Map([[chat, surface]]), listeners: new Set(),
    viewport: () => ({ width: 800, height: 600, dpr: 1 }), stopChatLayout() {}, invalidate() {},
    post(message: any) { posted.push(message); } });
  let handedOff = 0;
  host.beginChatMotion('replacement', () => {});
  host.endChatMotion('replacement', () => handedOff++);
  expect(host.captureBindings.has('conversation')).toBe(false);
  host.receive({ kind: 'chat-exit-end', id: 'exit' });
  expect(host.captureBindings.get('conversation')).toMatchObject({ owner: 'replacement', phase: 'handoff' });
  expect(handedOff).toBe(0);
  const handoff = host.captureBindings.get('conversation');
  handoff.prepared(); handoff.prepared();
  expect(handedOff).toBe(1);
  expect(host.captureBindings.has('conversation')).toBe(false);
});

test('layout refresh during an early flight cannot steal its deferred chat lease', () => {
  const host = Object.create(CanvasDesktopHost.prototype) as any, bound: string[] = [];
  const input = { owner: 'exit', motion: { clear() {} }, done() {} };
  Object.assign(host, { chatInput: input, captureBindings: new Map(), listeners: new Set(),
    viewport: () => ({ width: 800, height: 600, dpr: 1 }), stopChatLayout() {}, post() {}, invalidateChat() {},
    bindChatFlight(owner: string, flightId: string) { bound.push(`${owner}/${flightId}`); } });
  host.beginChatMotion('flight', () => {});
  let layouts = 0;
  host.transitionChat(() => layouts++, 380);
  expect(layouts).toBe(1);
  expect(host.chatLayout).toBeUndefined();
  host.receive({ kind: 'chat-exit-end', id: 'exit' });
  expect(bound).toEqual(['flight/flight:chat']);
});

test('a newer exit callback cannot have its lease replaced by an older deferred handoff', () => {
  const host = Object.create(CanvasDesktopHost.prototype) as any, newer = { owner: 'newer', flightId: 'newer:chat', phase: 'preparing' };
  const input = { owner: 'exit', motion: { clear() {} }, done() {}, afterExit: new Set<() => void>() };
  const bindings = new Map();
  input.afterExit.add(() => bindings.set('conversation', newer));
  Object.assign(host, { chatInput: input, captureBindings: bindings, surfaces: new Map(), listeners: new Set(),
    viewport: () => ({ width: 800, height: 600, dpr: 1 }), stopChatLayout() {}, post() {}, invalidate() {} });
  let stale = 0;
  host.beginChatMotion('older', () => {});
  host.endChatMotion('older', () => stale++);
  host.receive({ kind: 'chat-exit-end', id: 'exit' });
  expect(bindings.get('conversation')).toBe(newer);
  expect(stale).toBe(0);
});
