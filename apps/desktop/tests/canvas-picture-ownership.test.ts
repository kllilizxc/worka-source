import { expect, jest, test } from 'bun:test';
import { Window } from 'happy-dom';
import { ChatPictures } from '../../../src/web/desktop/canvas/chat-handoff';
import { CanvasDesktopHost } from '../../../src/web/desktop/canvas/host';
import { ChatCaptureVisibility } from '../../../src/web/desktop/canvas/chat-capture-visibility';

// These fixtures bypass the constructor, so initialise its capture callbacks.
function hostFixture(): any {
  // These tests cover picture leases after an exit has completed; staging and
  // cancellation of the live exit have their own focused host regressions.
  return Object.assign(Object.create(CanvasDesktopHost.prototype), { afterChatCapture: new Set(),
    beginConversationExit(_owner: string, done: () => void) { done(); return () => {}; } });
}

test('ownership uses per-picture policy for arbitrary ids, including missing replacement surfaces', () => {
  const pictures = new Map([['panel-a:glass', 'old panel'], ['unrelated:picture', 'unrelated']]);
  const released: string[] = [], owner = new ChatPictures(pictures, value => released.push(value));
  owner.prepare('one');
  owner.update('one', 'panel-a:glass', 'new panel', { preservePrevious: true });
  owner.update('one', 'odd:transient', 'old transient', { transient: true });
  expect(owner.activate('one', true)).toBe(true);
  expect(owner.previous.get('panel-a:glass')).toBe('old panel');
  owner.prepare('two');
  owner.update('two', 'panel-b:glass', 'new b', { preservePrevious: true });
  owner.update('two', 'odd:other', 'new transient', { transient: true });
  expect(owner.activate('two', false)).toBe(true);
  expect(released).toContain('old transient');
  expect(pictures.has('odd:transient')).toBe(false);
  owner.cancel('one');
  expect(pictures.get('odd:other')).toBe('new transient');
  owner.cancel('two');
  expect(pictures.has('odd:other')).toBe(false);
  expect(pictures.get('panel-b:glass')).toBe('new b');
  expect(pictures.get('unrelated:picture')).toBe('unrelated');
});

test('a late cancellation cannot release the replacement slide predecessor', () => {
  const pictures = new Map([['chat', 'initial']]), released: string[] = [];
  const owner = new ChatPictures(pictures, picture => released.push(picture));
  owner.prepare('old'); owner.update('old', 'chat', 'old', { preservePrevious: true }); owner.activate('old', true);
  owner.prepare('next'); owner.update('next', 'chat', 'next', { preservePrevious: true }); owner.activate('next', true);
  expect(released).toEqual(['initial']);
  owner.cancel('old');
  expect(owner.previous.get('chat')).toBe('old');
  expect(pictures.get('chat')).toBe('next');
  owner.cancel('next');
  expect(released).toEqual(['initial', 'old']);
  expect(pictures.get('chat')).toBe('next');
});

test('a layout keeps a landed flight identity until that flight hands off', () => {
  const pictures = new Map<string, string>(), released: string[] = [];
  const owner = new ChatPictures(pictures, picture => released.push(picture));
  owner.prepare('flight');
  owner.update('flight', 'chat', 'chat-before');
  owner.update('flight', 'identity', 'landed-icon', { transient: true });
  owner.update('flight', 'tail', 'landed-tail', { transient: true });
  owner.activate('flight', false);
  owner.prepare('layout'); owner.update('layout', 'chat', 'chat-after', { preservePrevious: true });
  owner.activate('layout', true, 'flight');
  expect(pictures.get('identity')).toBe('landed-icon');
  expect(pictures.get('tail')).toBe('landed-tail');
  expect(released).not.toContain('landed-icon');
  owner.cancel('flight');
  expect(pictures.has('identity')).toBe(false); expect(pictures.has('tail')).toBe(false);
  expect(released.filter(picture => picture === 'landed-icon')).toHaveLength(1);
  expect(pictures.get('chat')).toBe('chat-after');
});

test('a replacement flight can reuse a retained identity without a late double release', () => {
  const pictures = new Map<string, string>(), released: string[] = [];
  const owner = new ChatPictures(pictures, picture => released.push(picture));
  owner.prepare('old'); owner.update('old', 'identity', 'old-icon', { transient: true }); owner.activate('old', false);
  owner.prepare('layout'); owner.update('layout', 'chat', 'layout'); owner.activate('layout', true, 'old');
  owner.prepare('new'); owner.update('new', 'identity', 'new-icon', { transient: true }); owner.activate('new', false);
  owner.cancel('old');
  expect(pictures.get('identity')).toBe('new-icon');
  expect(released.filter(picture => picture === 'old-icon')).toHaveLength(1);
});

test('surface replacement inherits its prepared owner without invoking unrelated dynamic roles', () => {
  const window = new Window(), doc = window.document;
  try {
    const host = hostFixture(), messages: any[] = [];
    Object.assign(host, { surfaces: new Map(), placed: new Map(), pending: new Set(), settling: new Set(), captureBindings: new Map(),
      capturedAt: new WeakMap(), captureRetries: new WeakMap(), captureRetryTimers: new Map(), moving: false, paints: 0,
      canvas: { dataset: {}, requestPaint() {}, captureElementImage() { return {}; } }, post(message: any) { messages.push(message); } });
    const first = doc.createElement('div'), next = doc.createElement('div'), note = doc.createElement('div'); doc.body.append(first, next, note);
    const surface = () => ({ id: 'arbitrary', captureGroup: 'conversation', role: () => 'chat', rect: () => ({ x: 0, y: 0, width: 1, height: 1 }) });
    const unbind = host.register(first, surface());
    // Binding and registration must not read geometry or start fallback clocks on notes.
    const unbindNote = host.register(note, { id: 'note', role() { throw new Error('dynamic role read by binding'); }, rect: () => ({}) });
    host.pending.delete(note);
    let prepared = 0;
    host.beginChatMotion('owner', () => prepared++);
    unbind();
    const unbindNext = host.register(next, surface());
    host.paint({ changedElements: [next] });
    host.paint({ changedElements: [next] });
    expect(prepared).toBe(1);
    expect(messages.filter(message => message.kind === 'surface').map(message => message.flightId)).toEqual(['owner:chat']);
    host.activateChatMotion('owner');
    host.paint({ changedElements: [next] });
    expect(messages.filter(message => message.kind === 'surface').map(message => message.flightId)).toEqual(['owner:chat', 'owner']);
    host.endChatMotion('owner');
    unbindNext(); unbindNote();
  } finally { window.close(); }
});

test('natural repaint respects capture backoff on ordinary surfaces too', () => {
  jest.useFakeTimers();
  try {
    const host = hostFixture(), element = { isConnected: true, style: { transform: '' } };
    let attempts = 0, fail = true;
    Object.assign(host, { surfaces: new Map([[element, { id: 'note', role: () => 'card', rect: () => ({ x: 0, y: 0, width: 1, height: 1 }) }]]),
      captureBindings: new Map(), pending: new Set(), settling: new Set(), capturedAt: new WeakMap(), captureRetries: new WeakMap(),
      captureRetryTimers: new Map(), moving: false, paints: 0, canvas: { dataset: {}, requestPaint() {}, captureElementImage() { attempts++; if (fail) throw Error(); return {}; } }, post() {} });
    host.invalidate(element);
    for (let i = 0; i < 4; i++) host.paint({ changedElements: [] });
    expect(host.captureRetryTimers.size).toBe(1);
    fail = false;
    host.paint({ changedElements: [element] });
    expect(attempts).toBe(4);
    jest.advanceTimersByTime(500);
    host.paint({ changedElements: [element] });
    expect(attempts).toBe(5);
    expect(host.captureRetryTimers.size).toBe(0);
  } finally { jest.useRealTimers(); }
});


test('only the staging interval holds natural chat repaints; activation catches up and continues live', () => {
  const host = hostFixture(), messages: any[] = [];
  const element = { isConnected: true, style: { transform: '' } };
  Object.assign(host, { surfaces: new Map([[element, { id: 'conversation', captureGroup: 'conversation', role: () => 'chat', rect: () => ({ x: 0, y: 0, width: 1, height: 1 }) }]]),
    captureBindings: new Map(), pending: new Set(), settling: new Set(), capturedAt: new WeakMap(), captureRetries: new WeakMap(), captureRetryTimers: new Map(), moving: false,
    canvas: { dataset: {}, requestPaint() {}, captureElementImage() { return {}; } }, post(message: any) { messages.push(message); } });
  host.beginChatMotion('one', () => {});
  host.paint({ changedElements: [element] });
  host.invalidateChatContent(element); host.paint({ changedElements: [] });
  expect(messages.filter(m => m.kind === 'surface')).toHaveLength(1);
  for (let i = 0; i < 60; i++) host.paint({ changedElements: [element] });
  expect(messages.filter(m => m.kind === 'surface')).toHaveLength(1);
  // Explicit geometry invalidation must also wait for the prepared owner.
  host.invalidate(element); host.paint({ changedElements: [] });
  expect(messages.filter(m => m.kind === 'surface')).toHaveLength(1);
  host.activateChatMotion('obsolete'); host.paint({ changedElements: [element] });
  expect(messages.filter(m => m.kind === 'surface')).toHaveLength(1);
  host.activateChatMotion('one'); host.paint({ changedElements: [] }); // changed while held, but browser reports no new change
  expect(messages.filter(m => m.kind === 'surface')).toHaveLength(2);
  // A streamed reply, focus/caret update or drag is not filtered after activation.
  host.paint({ changedElements: [element] });
  expect(messages.filter(m => m.kind === 'surface')).toHaveLength(3);
  host.endChatMotion('one'); host.paint({ changedElements: [element] });
  expect(messages.filter(m => m.kind === 'surface').at(-1).flightId).toBeUndefined();
});

test('layout transition uses the same ownership and a replacement flight cancels its timer', () => {
  jest.useFakeTimers();
  try {
    const host = hostFixture(), messages: any[] = [];
    const element = { isConnected: true, style: { transform: '' } };
    Object.assign(host, { chatLayoutSequence: 0, surfaces: new Map([[element, { id: 'conversation', captureGroup: 'conversation', role: () => 'chat', rect: () => ({ x: 0, y: 0, width: 1, height: 1 }) }]]),
      captureBindings: new Map(), pending: new Set(), settling: new Set(), capturedAt: new WeakMap(), captureRetries: new WeakMap(), captureRetryTimers: new Map(), moving: false,
      canvas: { dataset: {}, requestPaint() {}, captureElementImage() { return {}; } }, post(message: any) { messages.push(message); } });
    let prepared = false;
    host.transitionChat(() => { prepared = true; }, 380);
    expect(prepared).toBe(true);
    host.paint({ changedElements: [element] });
    expect(messages.at(-1)).toMatchObject({ kind: 'chat-transition', id: 'layout-1' });
    host.beginChatMotion('next', () => {});
    jest.advanceTimersByTime(800);
    expect(host.captureBindings.get('conversation').flightId).toBe('next:chat');
    expect(messages.filter(m => m.kind === 'chat-flight-end').map(m => m.id)).toEqual(['layout-1']);
    expect(messages.find(m => m.kind === 'chat-flight-end')).toEqual({ kind: 'chat-flight-end', id: 'layout-1', replacing: true });
  } finally { jest.useRealTimers(); }
});

test('a layout remains owned until the presenter reports its own transition complete', () => {
  jest.useFakeTimers();
  try {
    const host = hostFixture(), messages: any[] = [];
    const element = { isConnected: true, style: { transform: '' } };
    Object.assign(host, { chatLayoutSequence: 0, surfaces: new Map([[element, { id: 'conversation', captureGroup: 'conversation', role: () => 'chat', rect: () => ({ x: 0, y: 0, width: 1, height: 1 }) }]]),
      captureBindings: new Map(), listeners: new Set(), pending: new Set(), settling: new Set(), capturedAt: new WeakMap(), captureRetries: new WeakMap(), captureRetryTimers: new Map(), moving: false,
      canvas: { dataset: {}, requestPaint() {}, captureElementImage() { return {}; } }, post(message: any) { messages.push(message); } });
    host.transitionChat(() => {}, 380); host.paint({ changedElements: [element] });
    jest.advanceTimersByTime(450); // upload delay means the worker may still be cross-fading
    expect(messages.filter(m => m.kind === 'chat-flight-end')).toHaveLength(0);
    host.receive({ kind: 'chat-transition-end', id: 'stale' });
    expect(host.captureBindings.get('conversation')?.owner).toBe('layout-1');
    host.receive({ kind: 'chat-transition-end', id: 'layout-1' });
    expect(messages.at(-1)).toEqual({ kind: 'chat-flight-end', id: 'layout-1' });
    expect(host.captureBindings.has('conversation')).toBe(false);
  } finally { jest.useRealTimers(); }
});

test('a conversation switch without a flight requests a sequential presentation even at the same seat', () => {
  jest.useFakeTimers();
  try {
    const host = hostFixture(), messages: any[] = [];
    const element = { isConnected: true, style: { transform: '' } };
    Object.assign(host, { chatLayoutSequence: 0, surfaces: new Map([[element, { id: 'conversation', captureGroup: 'conversation', role: () => 'chat', rect: () => ({ x: 0, y: 0, width: 1, height: 1 }) }]]),
      captureBindings: new Map(), pending: new Set(), settling: new Set(), capturedAt: new WeakMap(), captureRetries: new WeakMap(), captureRetryTimers: new Map(), moving: false,
      canvas: { dataset: {}, requestPaint() {}, captureElementImage() { return {}; } }, post(message: any) { messages.push(message); } });
    host.transitionChat(() => {}, 500, true);
    host.paint({ changedElements: [element] });
    expect(messages.at(-1)).toMatchObject({ kind: 'chat-transition', id: 'layout-1' });
  } finally { jest.useRealTimers(); }
});

test('the live chat is captured every paint while its own reveal animates, even as the desk moves', () => {
  for (const revealing of [true, false]) {
    const host = hostFixture(), messages: any[] = [];
    const element = { isConnected: true, style: { transform: '' }, querySelector: (selector: string) => revealing && selector.includes('data-reveal-moving') ? {} : null };
    Object.assign(host, { chatLayoutSequence: 0, paints: 0, surfaces: new Map([[element, { id: 'conversation', captureGroup: 'conversation', role: () => 'chat', rect: () => ({ x: 0, y: 0, width: 1, height: 1 }) }]]),
      captureBindings: new Map(), pending: new Set(), settling: new Set(), capturedAt: new WeakMap(), captureRetries: new WeakMap(), captureRetryTimers: new Map(), moving: true,
      canvas: { dataset: {}, requestPaint() {}, captureElementImage() { return {}; } }, post(message: any) { messages.push(message); } });
    host.paint({ changedElements: [element] });
    expect(messages.filter(message => message.kind === 'surface')).toHaveLength(revealing ? 1 : 0);
  }
});

test('a wash handover travels with the next chat picture and old cancellation cannot erase a replacement', () => {
  jest.useFakeTimers();
  try {
    const host = hostFixture(), messages: any[] = [];
    const element = { isConnected: true, style: { transform: '' } };
    Object.assign(host, { surfaces: new Map([[element, { id: 'conversation', captureGroup: 'conversation', role: () => 'chat', rect: () => ({ x: 0, y: 0, width: 1, height: 1 }) }]]),
      captureBindings: new Map(), pending: new Set(), settling: new Set(), capturedAt: new WeakMap(), captureRetries: new WeakMap(), captureRetryTimers: new Map(), moving: false,
      canvas: { dataset: {}, requestPaint() {}, captureElementImage() { return {}; } }, post(message: any) { messages.push(message); } });
    let failed = 0, captured = 0;
    const cancel = host.stageChatWash({ kind: 'finish', id: 'old' }, () => {}, () => failed++);
    host.stageChatWash({ kind: 'finish', id: 'new' }, () => captured++, () => failed++);
    expect(failed).toBe(1);
    host.stageChatWash({ kind: 'finish', id: 'late' }, () => {}, () => failed++, { replace: false });
    expect(failed).toBe(2); // a discarded older owner's retry cannot take a newer wash's slot
    cancel(); host.paint({ changedElements: [element] });
    expect(messages.at(-1).chatWash).toEqual({ kind: 'finish', id: 'new' });
    expect(captured).toBe(1);
    jest.advanceTimersByTime(750);
    expect(failed).toBe(2);
    host.stageChatWash({ kind: 'finish', id: 'failed' }, () => captured++, () => failed++);
    jest.advanceTimersByTime(750);
    expect(failed).toBe(3);
  } finally { jest.useRealTimers(); }
});

test('chat captures are halved during scene motion except when a flight owns them', () => {
  const host = hostFixture(), messages: any[] = [];
  const element = { isConnected: true, style: { transform: '' } };
  const surface = { id: 'conversation', captureGroup: 'conversation', flightId: 'flight' as string | undefined, role: () => 'chat', rect: () => ({ x: 0, y: 0, width: 1, height: 1 }) };
  Object.assign(host, { surfaces: new Map([[element, surface]]), captureBindings: new Map(), pending: new Set(), settling: new Set(), capturedAt: new WeakMap(), captureRetries: new WeakMap(), captureRetryTimers: new Map(), moving: true, paints: 0,
    canvas: { dataset: {}, requestPaint() {}, captureElementImage() { return {}; } }, post(message: any) { messages.push(message); } });
  host.paint({ changedElements: [element] });
  expect(messages).toHaveLength(1); // staging must not wait for the next frame
  surface.flightId = undefined; host.paints = 0;
  host.paint({ changedElements: [element] });
  expect(messages).toHaveLength(1);
  host.paint({ changedElements: [element] });
  expect(messages).toHaveLength(2); // real chat changes remain visible on the next frame
});

test('a note flight captures live chat and identity before noncritical decoration without starvation', () => {
  const host = hostFixture(), messages: any[] = [];
  const element = () => ({ isConnected: true, style: { transform: '' } });
  const chat = element(), icon = element(), tail = element(), tag = element(), detail = element(), identity = element();
  const surface = (role: string, extra: Record<string, unknown> = {}) => ({ id: role, role: () => role, rect: () => ({ x: 0, y: 0, width: 1, height: 1 }), ...extra });
  Object.assign(host, { surfaces: new Map([[chat, surface('chat')], [icon, surface('chat-identity', { flightTransient: true })],
    [tail, surface('chat-tail', { flightTransient: true })], [tag, surface('chat-tag')], [detail, surface('detail')], [identity, surface('identity')]]),
    captureBindings: new Map(), pending: new Set(), settling: new Set(), capturedAt: new WeakMap(), captureRetries: new WeakMap(), captureRetryTimers: new Map(), moving: false,
    canvas: { dataset: {}, requestPaint() {}, captureElementImage() { return {}; } }, post(message: any) { messages.push(message); } });
  host.paint({ changedElements: [chat, icon, tail, tag, detail, identity] });
  expect(messages.map(m => m.role)).toEqual(['chat-identity', 'chat-tail']);
  // Even when the browser reports the transient pictures again, delayed
  // decorations cannot be starved by repeated flight paints.
  host.paint({ changedElements: [icon, tail] });
  expect(messages.slice(2).map(m => m.role)).toEqual(['chat-identity', 'chat-tail', 'chat', 'chat-tag', 'detail', 'identity']);
});


test('handoff and a newer layout cannot end or rebind one another', () => {
  jest.useFakeTimers();
  try {
    const host = hostFixture(), messages: any[] = [];
    const element = { isConnected: true, style: { transform: '' } };
    Object.assign(host, { chatLayoutSequence: 0, surfaces: new Map([[element, { id: 'conversation', captureGroup: 'conversation', role: () => 'chat', rect: () => ({ x: 0, y: 0, width: 1, height: 1 }) }]]),
      captureBindings: new Map(), pending: new Set(), settling: new Set(), capturedAt: new WeakMap(), captureRetries: new WeakMap(), captureRetryTimers: new Map(), moving: false,
      canvas: { dataset: {}, requestPaint() {}, captureElementImage() { return {}; } }, post(message: any) { messages.push(message); } });
    host.beginChatMotion('flight', () => {}); host.paint({ changedElements: [element] }); host.activateChatMotion('flight');
    let landedCapture = 0;
    host.endChatMotion('flight', () => landedCapture++);
    host.transitionChat(() => {}, 380);
    expect(landedCapture).toBe(0); // Do not release the old landing until the new picture is activated.
    const binding = host.captureBindings.get('conversation');
    expect(binding.owner).toBe('layout-1');
    host.endChatMotion('flight'); host.activateChatMotion('flight');
    expect(host.captureBindings.get('conversation')).toBe(binding);
    host.paint({ changedElements: [element] });
    expect(landedCapture).toBe(0); // Posting the transition does not mean its picture was published.
    host.chatMotionActivated('flight'); expect(landedCapture).toBe(0);
    host.chatMotionActivated('layout-1');
    expect(landedCapture).toBe(1);
    expect(messages.at(-1)).toMatchObject({ kind: 'chat-transition', id: 'layout-1' });
    host.beginChatMotion('next', () => {});
    host.endChatMotion('layout-1'); host.activateChatMotion('layout-1');
    jest.advanceTimersByTime(800);
    expect(host.captureBindings.get('conversation').owner).toBe('next');
    expect(host.captureBindings.get('conversation').flightId).toBe('next:chat');
  } finally { jest.useRealTimers(); }
});


test('a new flight keeps the previous landing until icon and tail are ready and flight is activated', () => {
  const host = hostFixture(), events: string[] = [];
  const element = { isConnected: true, style: { transform: '' } };
  Object.assign(host, { surfaces: new Map([[element, { id: 'conversation', captureGroup: 'conversation', role: () => 'chat', rect: () => ({ x: 0, y: 0, width: 1, height: 1 }) }]]),
    captureBindings: new Map(), pending: new Set(), settling: new Set(), capturedAt: new WeakMap(), captureRetries: new WeakMap(), captureRetryTimers: new Map(), moving: false,
    canvas: { dataset: {}, requestPaint() {}, captureElementImage() { return {}; } }, post(message: any) { events.push(message.kind + ':' + message.id); } });
  host.beginChatMotion('old', () => {}); host.paint({ changedElements: [element] }); host.activateChatMotion('old');
  let released = 0;
  host.endChatMotion('old', () => { released++; events.push('released:old'); });
  host.beginChatMotion('new', () => events.push('chat-captured:new'));
  expect(released).toBe(0);
  host.paint({ changedElements: [element] }); // Chat arrived, but the identity and tail are still pending.
  expect(events.at(-1)).toBe('chat-captured:new');
  expect(released).toBe(0);
  host.post({ kind: 'chat-flight', id: 'new' }); // Sent only after all pictures are captured.
  host.activateChatMotion('new');
  expect(released).toBe(0);
  host.chatMotionActivated('old'); expect(released).toBe(0);
  host.chatMotionActivated('new');
  expect(events.slice(-2)).toEqual(['chat-flight:new', 'released:old']);
  expect(released).toBe(1);
  host.activateChatMotion('new'); host.endChatMotion('old');
  expect(released).toBe(1);
  host.endChatMotion('new');
});

test('failed or replaced preparations transfer and finally settle the previous landing exactly once', () => {
  const host = hostFixture();
  const element = { isConnected: true, style: { transform: '' } };
  Object.assign(host, { surfaces: new Map([[element, { id: 'conversation', captureGroup: 'conversation', role: () => 'chat', rect: () => ({ x: 0, y: 0, width: 1, height: 1 }) }]]),
    captureBindings: new Map(), pending: new Set(), settling: new Set(), capturedAt: new WeakMap(), captureRetries: new WeakMap(), captureRetryTimers: new Map(), moving: false,
    canvas: { dataset: {}, requestPaint() {}, captureElementImage() { return {}; } }, post() {} });
  host.beginChatMotion('old', () => {}); host.paint({ changedElements: [element] }); host.activateChatMotion('old');
  let released = 0;
  host.endChatMotion('old', () => released++);
  host.beginChatMotion('first', () => {}); host.paint({ changedElements: [element] });
  host.beginChatMotion('second', () => {});
  host.endChatMotion('first'); // A stale cancel cannot settle the inherited handoff.
  expect(released).toBe(0);
  host.endChatMotion('second'); // The last preparation timed out or was canceled.
  expect(released).toBe(0);
  expect(host.captureBindings.get('conversation').phase).toBe('fallback');
  host.paint({ changedElements: [element] }); // The real tag is now in the fallback picture.
  expect(released).toBe(0);
  host.chatCapturePublished(host.chatCaptureSequence);
  expect(released).toBe(1);
  expect(host.captureBindings.has('conversation')).toBe(false);
  host.endChatMotion('second'); host.activateChatMotion('second');
  expect(released).toBe(1);
});


test('failed preparation retries its fallback without releasing the visible handoff', () => {
  jest.useFakeTimers();
  try {
    const host = hostFixture();
    const element = { isConnected: true, style: { transform: '' } };
    Object.assign(host, { surfaces: new Map([[element, { id: 'conversation', captureGroup: 'conversation', role: () => 'chat', rect: () => ({ x: 0, y: 0, width: 1, height: 1 }) }]]),
      captureBindings: new Map(), pending: new Set(), settling: new Set(), capturedAt: new WeakMap(), captureRetries: new WeakMap(), captureRetryTimers: new Map(), moving: false,
      canvas: { dataset: {}, requestPaint() {}, captureElementImage() { return {}; } }, post() {} });
    host.beginChatMotion('old', () => {}); host.paint({ changedElements: [element] }); host.activateChatMotion('old');
    let released = 0;
    host.endChatMotion('old', () => released++);
    host.beginChatMotion('first', () => {}); host.endChatMotion('first');
    expect(released).toBe(0);
    host.beginChatMotion('second', () => {}); // Replaces fallback before it captured.
    jest.advanceTimersByTime(750); // Obsolete fallback cannot settle the new owner.
    expect(released).toBe(0);
    host.endChatMotion('second');
    jest.advanceTimersByTime(749); expect(released).toBe(0);
    host.endChatMotion('second'); // Repeated end cannot push the fallback deadline back.
    jest.advanceTimersByTime(1); expect(released).toBe(0);
    host.paint({ changedElements: [element] });
    host.chatCapturePublished(host.chatCaptureSequence);
    expect(released).toBe(1);
    expect(host.captureBindings.has('conversation')).toBe(false);
  } finally { jest.useRealTimers(); }
});

test('a failed preparation with no remaining chat surface settles its inherited handoff immediately', () => {
  const host = hostFixture();
  const element = { isConnected: true, style: { transform: '' } };
  Object.assign(host, { surfaces: new Map([[element, { id: 'conversation', captureGroup: 'conversation', role: () => 'chat', rect: () => ({ x: 0, y: 0, width: 1, height: 1 }) }]]),
    captureBindings: new Map(), pending: new Set(), settling: new Set(), capturedAt: new WeakMap(), captureRetries: new WeakMap(), captureRetryTimers: new Map(), moving: false,
    canvas: { dataset: {}, requestPaint() {}, captureElementImage() { return {}; } }, post() {} });
  host.beginChatMotion('old', () => {}); host.paint({ changedElements: [element] }); host.activateChatMotion('old');
  let released = 0;
  host.endChatMotion('old', () => released++);
  host.beginChatMotion('failed', () => {});
  host.surfaces.delete(element); host.pending.delete(element);
  host.endChatMotion('failed');
  expect(released).toBe(1);
  expect(host.captureBindings.has('conversation')).toBe(false);
});

test('handoff and arrival wait for a newer published chat picture, not a posted or older capture', () => {
  const host = hostFixture(), sent: any[] = [], element = { isConnected: true, style: { transform: '' } };
  Object.assign(host, { surfaces: new Map([[element, { id: 'conversation', captureGroup: 'conversation', role: () => 'chat', rect: () => ({ x: 0, y: 0, width: 1, height: 1 }) }]]),
    captureBindings: new Map(), pending: new Set(), settling: new Set(), capturedAt: new WeakMap(), captureRetries: new WeakMap(), captureRetryTimers: new Map(), moving: false,
    canvas: { dataset: {}, requestPaint() {}, captureElementImage() { return {}; } }, post(message: any) { sent.push(message); } });
  host.beginChatMotion('flight', () => {}); host.paint({ changedElements: [element] }); host.activateChatMotion('flight');
  let landed = 0, arrival = 0;
  host.endChatMotion('flight', () => landed++);
  host.afterNextChatCapture(() => arrival++);
  host.chatCapturePublished(1); // An earlier in-flight picture was acknowledged late.
  expect([landed, arrival]).toEqual([0, 0]);
  host.paint({ changedElements: [element] }); // The upload may still be dropped or pending.
  const capture = sent.filter(message => message.kind === 'surface').at(-1).chatCapture;
  expect([landed, arrival]).toEqual([0, 0]);
  host.chatCapturePublished(capture);
  expect([landed, arrival]).toEqual([1, 1]);
  host.chatCapturePublished(capture); expect([landed, arrival]).toEqual([1, 1]);
});

test('an incoming chat cannot hand off its tag until the slide actually displays it', () => {
  const visibility = new ChatCaptureVisibility(), host = hostFixture();
  const sent: any[] = [], element = { isConnected: true, style: { transform: '' } };
  Object.assign(host, { surfaces: new Map([[element, { id: 'conversation', captureGroup: 'conversation', role: () => 'chat', rect: () => ({ x: 0, y: 0, width: 1, height: 1 }) }]]),
    captureBindings: new Map(), pending: new Set(), settling: new Set(), capturedAt: new WeakMap(), captureRetries: new WeakMap(), captureRetryTimers: new Map(), moving: false,
    canvas: { dataset: {}, requestPaint() {}, captureElementImage() { return {}; } }, post(message: any) { sent.push(message); } });
  let handoffs = 0;
  host.afterNextChatCapture(() => handoffs++);
  host.paint({ changedElements: [element] });
  const capture = sent.at(-1).chatCapture;
  // The staged incoming image exists, but the slide still shows the outgoing image.
  expect(visibility.rendered(capture, true)).toBeUndefined();
  expect(handoffs).toBe(0);
  // The incoming composer has reached its final position in a successful frame.
  const visible = visibility.rendered(capture, false)!;
  host.chatCapturePublished(visible);
  expect(handoffs).toBe(1);
  expect(visibility.rendered(capture, false)).toBeUndefined();
});

test('a failed handoff keeps retrying an open panel but clears a closed or detached one', () => {
  const view = new Window({ url: 'http://localhost/' });
  try {
    jest.useFakeTimers();
    const element = view.document.createElement('div'), panel = view.document.createElement('section');
    panel.className = 'native-conversation-popover'; element.append(panel); view.document.body.append(element);
    const sent: any[] = [], host = hostFixture();
    Object.assign(host, { surfaces: new Map([[element, { id: 'conversation', captureGroup: 'conversation', role: () => 'chat', rect: () => ({ x: 0, y: 0, width: 1, height: 1 }) }]]),
      captureBindings: new Map(), pending: new Set(), settling: new Set(), capturedAt: new WeakMap(), captureRetries: new WeakMap(), captureRetryTimers: new Map(), moving: false,
      canvas: { dataset: {}, requestPaint() {}, captureElementImage() { return {}; } }, post(message: any) { sent.push(message); } });
    host.beginChatMotion('flight', () => {}); host.paint({ changedElements: [element] }); host.activateChatMotion('flight');
    let released = 0;
    host.endChatMotion('flight', () => released++); host.endChatMotion('flight');
    jest.advanceTimersByTime(750);
    expect(released).toBe(0); // An open panel may still recover its capture.
    expect(sent.filter(message => message.kind === 'surface-clear')).toEqual([]);
    panel.hidden = true;
    jest.advanceTimersByTime(750);
    expect(released).toBe(1);
    expect(sent.filter(message => message.kind === 'surface-clear')).toEqual([{ kind: 'surface-clear', id: 'conversation', role: 'chat' }]);
    expect(host.captureBindings.has('conversation')).toBe(false);

    panel.hidden = false;
    expect(host.retryChatCapture()).toBe(true);
    element.remove();
    expect(host.retryChatCapture()).toBe(false);
    expect(sent.filter(message => message.kind === 'surface-clear')).toHaveLength(2);

    // A retry initiated by an arrival, rather than the flight's timer, must
    // also release the landed worker circle when the panel has disappeared.
    view.document.body.append(element);
    host.beginChatMotion('next', () => {}); host.paint({ changedElements: [element] }); host.activateChatMotion('next');
    let ended = 0;
    host.endChatMotion('next', () => ended++);
    element.remove();
    expect(host.retryChatCapture()).toBe(false);
    expect(ended).toBe(1);
    expect(host.captureBindings.has('conversation')).toBe(false);
  } finally { jest.useRealTimers(); void view.close(); }
});

test('a delayed chat joins its active flight without releasing the flying identity', () => {
  const pictures = new Map([['conversation:chat', 'outgoing']]), released: string[] = [];
  const owner = new ChatPictures(pictures, picture => released.push(picture));
  owner.prepare('flight'); owner.prepare('flight:chat');
  owner.update('flight', 'conversation:chat-identity', 'identity', { transient: true });
  expect(owner.activate('flight', false)).toBe(true);
  expect(pictures.get('conversation:chat')).toBe('outgoing');
  owner.update('flight:chat', 'conversation:chat', 'incoming', { preservePrevious: true });
  expect(owner.merge('flight', 'flight:chat', true)).toBe(true);
  expect(pictures.get('conversation:chat-identity')).toBe('identity');
  expect(pictures.get('conversation:chat')).toBe('incoming');
  expect(owner.previous.get('conversation:chat')).toBe('outgoing');
  expect(owner.accepts('flight:chat')).toBe(false);
  owner.cancel('flight');
  expect(released).toEqual(['identity', 'outgoing']);
  expect(pictures.get('conversation:chat')).toBe('incoming');
});
