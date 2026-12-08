import { expect, test } from 'bun:test';
import { CHAT_SWITCH_DURATION, CHAT_SWITCH_ENTER_MS, CHAT_SWITCH_EXIT_MS, NoteReturnSwitch, chatLandingReady, chatSlideDistance, chatSwitchPose } from '../../../src/web/desktop/canvas/chat-switch';
import { CHAT_HANDOFF_TIMEOUT } from '../../../src/web/desktop/canvas/chat-timing';

test('conversation change has a single visible picture and settles before landing', () => {
  expect(chatSwitchPose(0)).toMatchObject({ phase: 'exit', offset: 0, done: false });
  const leaving = chatSwitchPose(CHAT_SWITCH_EXIT_MS / 2);
  expect(leaving.phase).toBe('exit'); expect(leaving.offset).toBeGreaterThan(0);
  // There is never an old/new cross-fade; the incoming starts only once the
  // outgoing has completely left the viewport. Keeping each picture opaque
  // prevents the board from bleeding through its composer during the slide.
  expect(chatSwitchPose(CHAT_SWITCH_EXIT_MS)).toMatchObject({ phase: 'enter', offset: 1, done: false });
  const arriving = chatSwitchPose(CHAT_SWITCH_EXIT_MS + CHAT_SWITCH_ENTER_MS / 2);
  expect(arriving.phase).toBe('enter'); expect(arriving.offset).toBeLessThan(1);
  expect(chatSwitchPose(CHAT_SWITCH_DURATION)).toEqual({ phase: 'enter', offset: 0, done: true });
});

test('the outgoing picture clears the viewport before its replacement appears', () => {
  const viewport = 696;
  for (const top of [0, -48, 100]) {
    const distance = chatSlideDistance(viewport, top);
    expect(top + distance).toBeGreaterThan(viewport);
  }
  expect(chatSlideDistance(viewport, 900)).toBe(0);
});

test('landing waits for exit, parked and restore phases and for a replacement entrance', () => {
  for (const phase of ['exit', 'parked', 'restore']) {
    // An old flight can outlive its own trajectory while a newer owner has
    // moved the live composer away. It must not hand over to an invisible tag.
    expect(chatLandingReady(5000, undefined, { id: 'new-owner', phase })).toBe(false);
  }
  const replacement = { id: 'replacement', start: 5000 };
  expect(chatLandingReady(5000 + CHAT_SWITCH_DURATION - 1, replacement)).toBe(false);
  expect(chatLandingReady(5000 + CHAT_SWITCH_DURATION, replacement)).toBe(true);
  expect(chatLandingReady(5000)).toBe(true); // cancellation or completed restore
});

test('returning from a note bridges only a bounded, different-identity handoff', () => {
  const note = { key: 'note', noteId: 'n' }, home = { key: 'home' }, empty = { key: '' };
  const bridge = new NoteReturnSwitch();
  expect(bridge.resolve(note, 'home', 0)).toBe(true);
  expect(bridge.resolve(note, '', 10)).toBe(false);
  expect(bridge.resolve(empty, '', 11)).toBe(false);
  expect(bridge.resolve(empty, 'home', 20)).toBe(true);
  expect(bridge.resolve(empty, 'other', 21)).toBe(false); // consumed
  expect(bridge.resolve(note, '', 30)).toBe(false);
  expect(bridge.resolve(empty, 'note', 40)).toBe(false);
  expect(bridge.resolve(note, '', 50)).toBe(false);
  expect(bridge.resolve(empty, 'home', 51 + CHAT_HANDOFF_TIMEOUT)).toBe(false);
  expect(bridge.resolve(home, 'bubble-b', 900)).toBe(false);
  expect(bridge.resolve(home, 'note', 901, 'n')).toBe(true);
  expect(bridge.resolve(note, 'note-second-session', 902, 'n')).toBe(false);
  expect(bridge.resolve(note, 'other-note', 903, 'other')).toBe(true);
  expect(bridge.resolve(home, '', 1000)).toBe(false);
  expect(bridge.resolve(empty, 'other', 1001)).toBe(false);
});
