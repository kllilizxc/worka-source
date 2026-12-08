import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { BufferedNavigation, bufferedActiveElement, canReplayNativeChoiceKey, isOwnedSwitchBuffer, mayStartBufferedFocus, mayRestoreBufferedFocus, performBufferedKey, performBufferedNavigation, type BufferedNavigationAction } from '../../../src/native-client/buffered-navigation';

const key = (value: string, modifiers: Partial<{ ctrl: boolean; meta: boolean; alt: boolean; shift: boolean }> = {}) =>
  ({ kind: 'key' as const, key: value, code: '', ctrl: false, meta: false, alt: false, shift: false, ...modifiers });

test('replayed native select keys change the choice and notify its listeners', () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document;
    const select = document.createElement('select');
    select.innerHTML = '<option>first</option><option disabled>disabled</option><optgroup disabled><option>disabled group</option></optgroup><option>last</option>';
    document.body.append(select);
    const events: string[] = [];
    select.addEventListener('input', () => events.push('input'));
    select.addEventListener('change', () => events.push('change'));
    expect(performBufferedKey(select, key('ArrowDown'))).toBe(true);
    expect(select.selectedIndex).toBe(3);
    expect(events).toEqual(['input', 'change']);
    expect(performBufferedKey(select, key('ArrowDown'))).toBe(true);
    expect(events).toHaveLength(2); // An edge key does not emit a change.
    expect(performBufferedKey(select, key('Home'))).toBe(true);
    expect(select.selectedIndex).toBe(0);
    expect(events).toEqual(['input', 'change', 'input', 'change']);
    expect(canReplayNativeChoiceKey(select, key('ArrowDown', { alt: true }))).toBe(false);
    expect(canReplayNativeChoiceKey(select, key(' '))).toBe(false); // Native popup needs a real gesture.
    let dispatched = 0;
    select.addEventListener('keydown', () => { dispatched++; });
    expect(performBufferedKey(select, key(' '))).toBe(false);
    expect(dispatched).toBe(0); // A retry cannot repeat a partially handled event.
    select.addEventListener('keydown', event => event.preventDefault());
    expect(performBufferedKey(select, key('ArrowDown'))).toBe(true);
    expect(select.selectedIndex).toBe(0); // App handler overrides the default.
    select.multiple = true;
    expect(canReplayNativeChoiceKey(select, key('ArrowDown'))).toBe(false);
  } finally { window.close(); }
});

test('replayed Space toggles a checkbox or selects a radio exactly once', () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document;
    const checkbox = document.createElement('input'); checkbox.type = 'checkbox';
    const radio = document.createElement('input'); radio.type = 'radio';
    document.body.append(checkbox, radio);
    let changes = 0; checkbox.addEventListener('change', () => { changes++; });
    expect(performBufferedKey(checkbox, key(' '))).toBe(true);
    expect(checkbox.checked).toBe(true); expect(changes).toBe(1);
    expect(performBufferedKey(radio, key(' '))).toBe(true);
    expect(radio.checked).toBe(true);
    expect(canReplayNativeChoiceKey(checkbox, key(' ', { meta: true }))).toBe(false);
    expect(canReplayNativeChoiceKey(radio, key('ArrowDown'))).toBe(false);
  } finally { window.close(); }
});

test('duplicate delivery and a replaced session cannot repeat acknowledged actions', () => {
  const jobs: Array<() => void> = [], played: string[] = [], reports: number[] = [];
  const replay = new BufferedNavigation(task => jobs.push(task));
  const actions: BufferedNavigationAction[] = [{ kind: 'tab', direction: 1 }, { kind: 'key', key: 'Enter', code: '', ctrl: false, meta: false, alt: false, shift: false }];
  let current = true;
  const perform = (action: BufferedNavigationAction) => { played.push(action.kind); return true; };
  replay.run('b', actions, 0, () => current, perform, value => reports.push(value));
  jobs.shift()!();
  current = false; jobs.shift()!();
  expect(played).toEqual(['tab']); expect(reports).toEqual([1]);
  current = true;
  replay.run('b', actions, 0, () => current, perform, value => reports.push(value));
  replay.run('b', actions, 1, () => current, perform, value => reports.push(value));
  jobs.shift()!(); jobs.shift()!();
  expect(played).toEqual(['tab', 'key']); expect(reports).toEqual([1, 2]);
});

test('Tab advances from a naturally focusable editor even when its tabIndex is -1', () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document;
    const editor = document.createElement('div'); editor.setAttribute('contenteditable', 'true');
    Object.defineProperty(editor, 'tabIndex', { value: -1 });
    const button = document.createElement('button'); document.body.append(editor, button); editor.focus();
    expect(performBufferedNavigation(document, { kind: 'tab', direction: 1 }, () => true)).toBe(true);
    expect(document.activeElement).toBe(button);
  } finally { window.close(); }
});

test('Tab crosses either iframe boundary and continues in the parent document', () => {
  const window = new Window();
  try {
    const outer = window.document as unknown as Document;
    const before = outer.createElement('button'), frame = outer.createElement('iframe'), after = outer.createElement('button'); outer.body.append(before, frame, after);
    const inner = frame.contentDocument!, first = inner.createElement('button'), last = inner.createElement('button'); inner.body.append(first, last);
    Object.defineProperty(inner.defaultView!, 'frameElement', { value: frame }); // happy-dom does not link it automatically
    frame.focus(); last.focus();
    expect(performBufferedNavigation(inner, { kind: 'tab', direction: 1 }, () => true)).toBe(true);
    expect(outer.activeElement).toBe(after); expect(bufferedActiveElement(inner)).toBe(after);
    frame.focus(); first.focus();
    expect(performBufferedNavigation(inner, { kind: 'tab', direction: -1 }, () => true)).toBe(true);
    expect(outer.activeElement).toBe(before); expect(bufferedActiveElement(inner)).toBe(before);
    // A further Tab continues from the real parent focus, not the old editor.
    expect(performBufferedNavigation(inner, { kind: 'tab', direction: -1 }, () => true)).toBe(false);
    expect(outer.activeElement).toBe(before);
  } finally { window.close(); }
});

test('a resumed parked composer restores only from its owner-bound host buffer', () => {
  const window = new Window();
  try {
    const doc = window.document as unknown as Document, buffer = doc.createElement('textarea'), editor = doc.createElement('div'), button = doc.createElement('button');
    buffer.dataset.workaSwitchBuffer = 'true'; buffer.dataset.workaSwitchOwner = 'b'; editor.dataset.composerInput = 'true';
    expect(isOwnedSwitchBuffer(buffer, 'b')).toBe(true);
    expect(mayStartBufferedFocus(buffer, editor, 'b')).toBe(true);
    expect(mayStartBufferedFocus(editor, editor, 'b')).toBe(true);
    expect(mayStartBufferedFocus(button, editor, 'b')).toBe(false);
    expect(mayStartBufferedFocus(null, null, 'b')).toBe(false);
    expect(mayRestoreBufferedFocus(buffer, editor, true, 'b')).toBe(true);
    expect(mayRestoreBufferedFocus(buffer, editor, false, 'b')).toBe(false);
    expect(mayRestoreBufferedFocus(button, editor, true, 'b')).toBe(false);
    expect(mayRestoreBufferedFocus(buffer, button, true, 'b')).toBe(false);
    // A delayed B acknowledgement must not reclaim the textarea after C owns it.
    buffer.dataset.workaSwitchOwner = 'c';
    expect(isOwnedSwitchBuffer(buffer, 'b')).toBe(false);
    expect(mayStartBufferedFocus(buffer, editor, 'b')).toBe(false);
    expect(mayRestoreBufferedFocus(buffer, editor, true, 'b')).toBe(false);
  } finally { window.close(); }
});

test('submit followed by a new draft stays in order and cannot resume on another session', () => {
  const jobs: Array<() => void> = [], performed: string[] = [];
  const replay = new BufferedNavigation(task => jobs.push(task));
  const actions: BufferedNavigationAction[] = [{ kind: 'submit', ctrl: false, meta: false }, { kind: 'text', text: 'new draft' }];
  let current = 'b';
  replay.run('b:req', actions, 0, () => current === 'b', action => { performed.push(action.kind); return true; }, () => {});
  jobs.shift()!(); current = 'c'; jobs.shift()!();
  expect(performed).toEqual(['submit']);
  current = 'b'; replay.run('b:req', actions, 1, () => current === 'b', action => { performed.push(action.kind); return true; }, () => {});
  jobs.shift()!();
  expect(performed).toEqual(['submit', 'text']);
});
