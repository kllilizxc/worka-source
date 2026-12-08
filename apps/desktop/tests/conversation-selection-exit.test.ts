import { expect, test } from 'bun:test';
import { ConversationSelectionExit, needsConversationExit, type ConversationExitPresenter } from '../../../src/web/conversation-selection-exit';

function fixture() {
  const events: string[] = [], callbacks = new Map<string, () => void>();
  const presenter: ConversationExitPresenter = {
    begin(owner, done) { events.push(`begin:${owner}`); callbacks.set(owner, done); return () => events.push(`cancel:${owner}`); },
    restore(owner) { events.push(`restore:${owner}`); },
    discard(owner) { events.push(`discard:${owner}`); },
  };
  const gate = new ConversationSelectionExit(); gate.setPresenter(presenter);
  return { gate, events, callbacks };
}

test('rapid replacements mount immediately while the outgoing owner remains guarded', () => {
  const { gate, events, callbacks } = fixture();
  gate.request('a', 'b', () => { events.push('commit:b'); });
  gate.request('b', 'c', () => { events.push('commit:c'); });
  expect(events).toEqual(['begin:selection-1', 'commit:b', 'commit:c']);
  expect(gate.destination).toBe('c');
  callbacks.get('selection-1')!();
  expect(events).toEqual(['begin:selection-1', 'commit:b', 'commit:c']);
  expect(gate.active).toBe(false);
  callbacks.get('selection-1')!();
  expect(events).toEqual(['begin:selection-1', 'commit:b', 'commit:c']);
});

test('returning restores the parked picture while closing discards it', () => {
  const { gate, events, callbacks } = fixture();
  gate.request('a', 'b', () => { events.push('commit:b'); });
  gate.request('b', 'a', () => { events.push('commit:a'); });
  callbacks.get('selection-1')!();
  gate.request('a', '', () => { events.push('close:a'); });
  callbacks.get('selection-2')!();
  expect(events).toEqual(['begin:selection-1', 'commit:b', 'commit:a', 'restore:selection-1', 'begin:selection-2', 'close:a', 'discard:selection-2']);
});

test('cancellation and stale acknowledgements cannot commit an old destination', () => {
  const { gate, events, callbacks } = fixture();
  gate.request('a', 'b', () => { events.push('commit:b'); });
  gate.cancel();
  gate.request('a', 'c', () => { events.push('commit:c'); });
  callbacks.get('selection-1')!();
  expect(events).toEqual(['begin:selection-1', 'commit:b', 'cancel:selection-1', 'begin:selection-2', 'commit:c']);
  callbacks.get('selection-2')!();
  expect(events.at(-1)).toBe('commit:c');
});

test('a synchronous exit acknowledges only after the destination has committed', () => {
  const events: string[] = [], gate = new ConversationSelectionExit();
  gate.setPresenter({ begin(owner, done) { events.push('begin'); done(); return () => {}; },
    restore() { events.push('restore'); }, discard() { events.push('discard'); } });
  gate.request('a', '', () => { events.push('close'); });
  expect(events).toEqual(['begin', 'close', 'discard']);
  expect(gate.active).toBe(false);
});

test('a rejected replacement keeps the last accepted destination', () => {
  const { gate, events, callbacks } = fixture();
  gate.request('a', 'b', () => { events.push('commit:b'); });
  gate.request('b', 'c', () => false);
  expect(gate.destination).toBe('b');
  callbacks.get('selection-1')!();
  expect(events).toEqual(['begin:selection-1', 'commit:b']);
});

test('a throwing presenter or commit cannot strand the next selection', () => {
  const events: string[] = [], gate = new ConversationSelectionExit();
  let fails = true;
  gate.setPresenter({ begin() { if (fails) throw new Error('begin'); return () => events.push('cancel'); },
    restore() {}, discard() {} });
  expect(() => gate.request('a', 'b', () => {})).toThrow('begin');
  expect(gate.active).toBe(false);
  fails = false;
  expect(() => gate.request('a', 'b', () => { throw new Error('commit'); })).toThrow('commit');
  expect(gate.active).toBe(false);
  expect(events).toEqual(['cancel']);
  gate.request('a', 'c', () => { events.push('commit:c'); });
  expect(gate.destination).toBe('c');
  expect(events).toEqual(['cancel', 'commit:c']);
});

test('an invalidated navigation restores the old conversation instead of stranding it offscreen', () => {
  const { gate, events, callbacks } = fixture();
  gate.request('a', 'b', () => false);
  callbacks.get('selection-1')!();
  expect(events).toEqual(['begin:selection-1', 'restore:selection-1']);
});

test('DOM and unavailable presenters commit immediately', () => {
  const gate = new ConversationSelectionExit(), events: string[] = [];
  gate.request('a', 'b', () => { events.push('dom'); });
  gate.setPresenter({ begin: () => undefined, restore: () => {}, discard: () => {} });
  gate.request('a', 'b', () => { events.push('unavailable'); });
  expect(events).toEqual(['dom', 'unavailable']);
});


test('only note transitions start an outgoing slide; an existing note exit stays owned', () => {
  const home = {}, note = { noteId: 'n' };
  expect(needsConversationExit(false, home, {})).toBe(false);
  expect(needsConversationExit(false, home, null)).toBe(false);
  expect(needsConversationExit(false, home, note)).toBe(true);
  expect(needsConversationExit(false, note, home)).toBe(true);
  expect(needsConversationExit(false, note, { noteId: 'n' })).toBe(false);
  expect(needsConversationExit(false, note, { noteId: 'other' })).toBe(true);
  expect(needsConversationExit(true, home, {})).toBe(true);
});
