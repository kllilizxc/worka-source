import { expect, jest, test } from 'bun:test';
import { Window } from 'happy-dom';
import { ConversationSwitchInput } from '../../../src/web/conversation-switch-input';
import { conversationIdentityKey, conversationInputKey, resolveConversationNote } from '../../../src/web/conversation-owner';

test('pending input stays with its requested destination and waits for IME completion', async () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document;
    const frame = document.createElement('iframe'); document.body.append(frame);
    const native = frame.contentDocument!;
    const composer = native.createElement('div'); composer.dataset.conversationRegion = 'composer';
    const editor = native.createElement('textarea'); composer.append(editor); native.body.append(composer); frame.focus(); editor.focus();
    const pending = new ConversationSwitchInput(document);
    pending.select('b', frame);
    const buffer = document.activeElement as HTMLTextAreaElement;
    expect(buffer).not.toBe(editor);
    buffer.value = 'b draft'; buffer.dispatchEvent(new window.Event('input'));
    const file = new window.File(['image'], 'image.png', { type: 'image/png' });
    const paste = new window.Event('paste', { cancelable: true });
    Object.defineProperty(paste, 'clipboardData', { value: { files: [file], getData: () => '' } });
    buffer.dispatchEvent(paste);
    expect(paste.defaultPrevented).toBe(true);
    pending.select('c', frame);
    buffer.value = 'c draft'; buffer.dispatchEvent(new window.Event('input'));
    pending.select('b', frame);
    expect(buffer.value).toBe('b draft');
    buffer.dispatchEvent(new window.Event('compositionstart'));
    let ready = false;
    expect(pending.snapshot('b', () => { ready = true; })).toBeUndefined();
    buffer.dispatchEvent(new window.Event('compositionend'));
    await Promise.resolve();
    expect(ready).toBe(true);
    expect(pending.snapshot('b', () => {})?.text).toBe('b draft');
    const files = pending.snapshot('b', () => {})!.files;
    expect(files.map(item => item.file.name)).toEqual(['image.png']);
    pending.acknowledgeFiles('b', ['unrelated']);
    expect(pending.pendingFiles('b').map(item => item.name)).toEqual(['image.png']);
    expect(pending.acknowledge('c', 'c draft')).toBe(false);
    expect(pending.acknowledge('b', 'b draft')).toBe(false);
    expect(pending.acknowledge('b', 'b draft', files.map(item => item.id))).toBe(true);
    frame.focus(); editor.focus(); pending.select('c', frame);
    expect((document.activeElement as HTMLTextAreaElement).value).toBe('c draft');
    pending.park();
  } finally { window.close(); }
});

test('forced parking preserves the final IME commit and yields focus', async () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document;
    const frame = document.createElement('iframe'), other = document.createElement('button'); document.body.append(frame, other);
    const native = frame.contentDocument!, composer = native.createElement('div'); composer.dataset.conversationRegion = 'composer';
    const editor = native.createElement('textarea'); composer.append(editor); native.body.append(composer); frame.focus(); editor.focus();
    const pending = new ConversationSwitchInput(document); pending.select('b', frame);
    const buffer = document.activeElement as HTMLTextAreaElement;
    buffer.dispatchEvent(new window.Event('compositionstart'));
    buffer.value = '拼'; buffer.dispatchEvent(new window.Event('input'));
    pending.park(); other.focus();
    expect(buffer.isConnected).toBe(true); expect(document.activeElement).toBe(other);
    buffer.dispatchEvent(new window.Event('compositionend'));
    buffer.value = '拼音'; buffer.dispatchEvent(new window.Event('input'));
    await Promise.resolve();
    expect(buffer.isConnected).toBe(false); expect(document.activeElement).toBe(other);
    pending.select('b', frame);
    expect(pending.snapshot('b', () => {})?.text).toBe('拼音');
    // A late event on the removed control cannot write into a new owner.
    pending.select('c', frame); buffer.value = 'stale'; buffer.dispatchEvent(new window.Event('input'));
    expect(pending.snapshot('c', () => {})?.text).toBe('');
    pending.park();
  } finally { window.close(); }
});

test('forced parking releases an input method that never ends composition', () => {
  const window = new Window();
  jest.useFakeTimers();
  try {
    const document = window.document as unknown as Document;
    const frame = document.createElement('iframe'); document.body.append(frame);
    const native = frame.contentDocument!, composer = native.createElement('div'); composer.dataset.conversationRegion = 'composer';
    const editor = native.createElement('textarea'); composer.append(editor); native.body.append(composer); frame.focus(); editor.focus();
    const pending = new ConversationSwitchInput(document); pending.select('b', frame);
    const buffer = document.activeElement as HTMLTextAreaElement;
    buffer.dispatchEvent(new window.Event('compositionstart')); buffer.value = 'partial'; buffer.dispatchEvent(new window.Event('input'));
    pending.park();
    jest.advanceTimersByTime(5000);
    expect(buffer.isConnected).toBe(false);
    pending.select('b', frame);
    expect(pending.snapshot('b', () => {})?.text).toBe('partial');
    pending.park();
  } finally { jest.useRealTimers(); window.close(); }
});

test('a note pointer preserves the editor focus intent before the browser focuses its button', () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document;
    const frame = document.createElement('iframe'); document.body.append(frame);
    const native = frame.contentDocument!;
    const composer = native.createElement('div'); composer.dataset.conversationRegion = 'composer';
    const editor = native.createElement('textarea'); composer.append(editor); native.body.append(composer);
    const canvas = document.createElement('div'); document.body.append(canvas);
    const note = document.createElement('button'); note.className = 'note-card'; canvas.append(note);
    frame.focus(); editor.focus();
    const pending = new ConversationSwitchInput(document);
    const unwatch = pending.watchPointer(() => frame, canvas);
    note.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true }));
    note.focus();
    pending.select('b', frame);
    expect(document.activeElement).toBe(note);
    note.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'x', bubbles: true, cancelable: true }));
    expect(document.activeElement?.tagName).toBe('TEXTAREA');
    expect((document.activeElement as HTMLTextAreaElement).value).toBe('x');
    pending.park(); unwatch();
  } finally { window.close(); }
});

test('an accepted direct bubble change owns typing before the new native session binds', () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document;
    const frame = document.createElement('iframe'); document.body.append(frame);
    const oldEditor = frame.contentDocument!.createElement('textarea');
    oldEditor.value = 'A draft'; frame.contentDocument!.body.append(oldEditor);
    const canvas = document.createElement('div'); document.body.append(canvas);
    const bubble = document.createElement('button'); bubble.className = 'conversation-bubble-open'; canvas.append(bubble);
    const pending = new ConversationSwitchInput(document), unwatch = pending.watchPointer(() => frame, canvas);
    bubble.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true })); bubble.focus();
    expect(pending.commitDirect('a', 'b', frame, () => true)).toBe(true);
    expect(pending.active).toBe(false); // Selecting alone does not focus-expand B.
    const buffer = document.activeElement as HTMLTextAreaElement;
    expect(buffer.dataset.workaSwitchOwner).toBe('b');
    bubble.remove(); // A replaced entry can disappear before the next key.
    buffer.value = 'x'; buffer.dispatchEvent(new window.Event('input', { bubbles: true }));
    expect(pending.snapshot('b', () => {})?.text).toBe('x');
    expect(pending.snapshot('a', () => {})).toBeUndefined();
    expect(oldEditor.value).toBe('A draft');
    pending.park(); unwatch();
  } finally { window.close(); }
});

test('direct selection neither buffers a rejected target nor changes focus for the same identity', () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document;
    const frame = document.createElement('iframe'), control = document.createElement('button'); document.body.append(frame, control);
    control.focus(); const pending = new ConversationSwitchInput(document);
    expect(pending.commitDirect('a', 'b', frame, () => false)).toBe(false);
    expect(pending.isCurrent('b')).toBe(false);
    expect(pending.commitDirect('a', 'a', frame, () => true)).toBe(true);
    expect(document.activeElement).toBe(control);
    expect(pending.active).toBe(false);
    expect(pending.commitDirect('a', 'b', frame, () => true)).toBe(true);
    expect(pending.isCurrent('b')).toBe(true);
    expect(pending.active).toBe(false);
    const buffer = document.activeElement as HTMLTextAreaElement;
    buffer.value = 'typed'; buffer.dispatchEvent(new window.Event('input', { bubbles: true }));
    expect(pending.snapshot('b', () => {})?.text).toBe('typed');
    pending.park();
  } finally { window.close(); }
});

test('opening a first bubble without an iframe preserves immediate typing without stealing unrelated focus', () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document;
    const canvas = document.createElement('div'), unrelated = document.createElement('input'); document.body.append(canvas, unrelated);
    const bubble = document.createElement('button'); bubble.className = 'conversation-bubble-open'; canvas.append(bubble);
    const pending = new ConversationSwitchInput(document), unwatch = pending.watchPointer(() => null, canvas);
    unrelated.focus(); pending.commitDirect('', 'restored', null, () => true);
    expect(document.activeElement).toBe(unrelated);
    expect(pending.isCurrent('restored')).toBe(false);
    bubble.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true })); bubble.focus();
    pending.commitDirect('', 'first', null, () => true);
    expect(pending.active).toBe(false);
    const buffer = document.activeElement as HTMLTextAreaElement;
    expect(buffer.dataset.workaSwitchOwner).toBe('first');
    bubble.remove();
    buffer.value = 'x'; buffer.dispatchEvent(new window.Event('input', { bubbles: true }));
    expect(pending.snapshot('first', () => {})?.text).toBe('x');
    pending.park(); unwatch();
  } finally { window.close(); }
});

test('a bubble release buffers immediate input for its resolved owner before worker acceptance', () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document;
    const frame = document.createElement('iframe'), canvas = document.createElement('div'); document.body.append(frame, canvas);
    const oldEditor = frame.contentDocument!.createElement('textarea'); oldEditor.value = 'A'; frame.contentDocument!.body.append(oldEditor);
    const shell = document.createElement('div'); shell.className = 'conversation-bubble'; shell.dataset.sessionId = 'b'; canvas.append(shell);
    const button = document.createElement('button'); button.className = 'conversation-bubble-open'; shell.append(button);
    const pending = new ConversationSwitchInput(document), unwatch = pending.watchPointer(() => frame, canvas);
    pending.setBubbleOwnerResolver(id => id === 'b' ? 'owner-b' : undefined);
    button.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true, pointerId: 7, clientX: 20, clientY: 20 }));
    canvas.dispatchEvent(new window.PointerEvent('pointerup', { bubbles: true, pointerId: 7, clientX: 20, clientY: 20 }));
    const buffer = document.activeElement as HTMLTextAreaElement;
    expect(buffer.dataset.workaSwitchOwner).toBe('owner-b');
    expect(pending.active).toBe(false);
    buffer.value = 'early'; buffer.dispatchEvent(new window.Event('input', { bubbles: true }));
    expect(pending.snapshot('owner-b', () => {})?.text).toBe('early');
    expect(oldEditor.value).toBe('A');
    pending.commitDirect('owner-a', 'owner-b', frame, () => true);
    expect(pending.snapshot('owner-b', () => {})?.text).toBe('early');
    pending.park(); unwatch();
  } finally { window.close(); }
});

test('bubble drags and cancelled or rejected empty taps do not strand input focus', () => {
  jest.useFakeTimers(); const window = new Window();
  try {
    const document = window.document as unknown as Document;
    const canvas = document.createElement('div'), previous = document.createElement('input'); document.body.append(canvas, previous);
    const shell = document.createElement('div'); shell.className = 'conversation-bubble'; shell.dataset.sessionId = 'b'; canvas.append(shell);
    const button = document.createElement('button'); button.className = 'conversation-bubble-open'; shell.append(button);
    const pending = new ConversationSwitchInput(document), unwatch = pending.watchPointer(() => null, canvas);
    pending.setBubbleOwnerResolver(() => 'owner-b'); previous.focus();
    const down = () => button.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true, pointerId: 1, clientX: 10, clientY: 10 }));
    down(); canvas.dispatchEvent(new window.PointerEvent('pointermove', { bubbles: true, pointerId: 1, clientX: 20, clientY: 10 }));
    canvas.dispatchEvent(new window.PointerEvent('pointerup', { bubbles: true, pointerId: 1, clientX: 20, clientY: 10 }));
    expect(document.activeElement).toBe(previous); expect(pending.isCurrent('owner-b')).toBe(false);
    down(); canvas.dispatchEvent(new window.PointerEvent('pointercancel', { bubbles: true, pointerId: 1 }));
    canvas.dispatchEvent(new window.PointerEvent('pointerup', { bubbles: true, pointerId: 1, clientX: 10, clientY: 10 }));
    expect(document.activeElement).toBe(previous); expect(pending.isCurrent('owner-b')).toBe(false);
    down(); canvas.dispatchEvent(new window.PointerEvent('pointerup', { bubbles: true, pointerId: 1, clientX: 10, clientY: 10 }));
    expect(pending.isCurrent('owner-b')).toBe(true);
    expect(pending.commitDirect('owner-a', 'owner-b', null, () => false)).toBe(false);
    expect(document.activeElement).toBe(previous); expect(pending.isCurrent('owner-b')).toBe(false);
    down(); canvas.dispatchEvent(new window.PointerEvent('pointerup', { bubbles: true, pointerId: 1, clientX: 10, clientY: 10 }));
    jest.advanceTimersByTime(1500);
    expect(document.activeElement).toBe(previous); expect(pending.isCurrent('owner-b')).toBe(false);
    pending.park(); unwatch();
  } finally { jest.useRealTimers(); window.close(); }
});

test('a rejected bubble keeps already typed input with that destination', () => {
  const window = new Window();
  try {
    jest.useFakeTimers();
    const document = window.document as unknown as Document;
    const canvas = document.createElement('div'), previous = document.createElement('input'); document.body.append(canvas, previous);
    const shell = document.createElement('div'); shell.className = 'conversation-bubble'; shell.dataset.sessionId = 'b'; canvas.append(shell);
    const button = document.createElement('button'); button.className = 'conversation-bubble-open'; shell.append(button);
    const pending = new ConversationSwitchInput(document), unwatch = pending.watchPointer(() => null, canvas);
    pending.setBubbleOwnerResolver(() => 'owner-b'); previous.focus();
    button.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true, pointerId: 1 }));
    canvas.dispatchEvent(new window.PointerEvent('pointerup', { bubbles: true, pointerId: 1 }));
    const buffer = document.activeElement as HTMLTextAreaElement;
    buffer.value = 'for B'; buffer.dispatchEvent(new window.Event('input', { bubbles: true }));
    jest.advanceTimersByTime(1500);
    expect(document.activeElement).toBe(buffer); // Slow acceptance still owns the typed input.
    expect(pending.commitDirect('owner-a', 'owner-b', null, () => false)).toBe(false);
    expect(document.activeElement).toBe(previous);
    expect(pending.isCurrent('owner-b')).toBe(false);
    pending.select('owner-c', null, true);
    expect(pending.snapshot('owner-a', () => {})).toBeUndefined();
    pending.select('owner-b', null, true);
    expect(pending.snapshot('owner-b', () => {})?.text).toBe('for B');
    pending.park(); unwatch();
  } finally { jest.useRealTimers(); window.close(); }
});

test('rejection restores focus while preserving the destination IME commit for retry', async () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document;
    const canvas = document.createElement('div'), previous = document.createElement('input'); document.body.append(canvas, previous);
    const shell = document.createElement('div'); shell.className = 'conversation-bubble'; shell.dataset.sessionId = 'b'; canvas.append(shell);
    const button = document.createElement('button'); button.className = 'conversation-bubble-open'; shell.append(button);
    const pending = new ConversationSwitchInput(document), unwatch = pending.watchPointer(() => null, canvas);
    pending.setBubbleOwnerResolver(() => 'owner-b'); previous.focus();
    button.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true, pointerId: 1 }));
    canvas.dispatchEvent(new window.PointerEvent('pointerup', { bubbles: true, pointerId: 1 }));
    const buffer = document.activeElement as HTMLTextAreaElement;
    buffer.dispatchEvent(new window.CompositionEvent('compositionstart', { bubbles: true }));
    expect(pending.commitDirect('owner-a', 'owner-b', null, () => false)).toBe(false);
    expect(document.activeElement).toBe(previous);
    buffer.dispatchEvent(new window.CompositionEvent('compositionend', { bubbles: true }));
    buffer.value = '中文'; buffer.dispatchEvent(new window.Event('input', { bubbles: true }));
    await Promise.resolve();
    pending.select('owner-b', null, true);
    expect(pending.snapshot('owner-b', () => {})?.text).toBe('中文');
    pending.park(); unwatch();
  } finally { window.close(); }
});

test('a session keeps early text and navigation if its note association changes before acceptance', () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document;
    const canvas = document.createElement('div'); document.body.append(canvas);
    const shell = document.createElement('div'); shell.className = 'conversation-bubble'; shell.dataset.sessionId = 'b'; canvas.append(shell);
    const button = document.createElement('button'); button.className = 'conversation-bubble-open'; shell.append(button);
    const before = { desktopId: 'desk', noteId: 'old', sessionId: 'b' }, after = { ...before, noteId: 'new' };
    expect(conversationIdentityKey(before)).not.toBe(conversationIdentityKey(after));
    expect(conversationInputKey(before)).toBe(conversationInputKey(after));
    expect(conversationInputKey({ ...after, sessionId: 'other' })).not.toBe(conversationInputKey(after));
    const notes = [{ id: 'old' }, { id: 'new', sessionId: 'b' }];
    expect(resolveConversationNote(notes, undefined, 'old', 'b')?.id).toBe('old');
    expect(resolveConversationNote(notes, undefined, 'new', 'b')?.id).toBe('new');
    const pending = new ConversationSwitchInput(document), unwatch = pending.watchPointer(() => null, canvas);
    pending.setBubbleOwnerResolver(() => conversationInputKey(before));
    button.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true, pointerId: 1 }));
    canvas.dispatchEvent(new window.PointerEvent('pointerup', { bubbles: true, pointerId: 1 }));
    const buffer = document.activeElement as HTMLTextAreaElement;
    buffer.value = 'for B'; buffer.dispatchEvent(new window.Event('input', { bubbles: true }));
    buffer.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    pending.rememberGesture(conversationIdentityKey(after), null);
    pending.commitDirect('owner-a', conversationInputKey(after), null, () => true, conversationIdentityKey(after));
    expect(pending.snapshot(conversationInputKey(after), () => {})).toMatchObject({ text: 'for B', actions: [{ kind: 'tab', direction: 1 }] });
    expect(pending.gestureTime(conversationIdentityKey(after))).toBeDefined();
    pending.park(); unwatch();
  } finally { window.close(); }
});

test('a direct note selection also arms input when the old editor was not focused', () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document;
    const frame = document.createElement('iframe'); document.body.append(frame);
    const canvas = document.createElement('div'); document.body.append(canvas);
    const note = document.createElement('button'); note.className = 'note-card'; canvas.append(note);
    const pending = new ConversationSwitchInput(document), unwatch = pending.watchPointer(() => frame, canvas);
    note.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true })); note.focus();
    pending.select('b', frame);
    expect(document.activeElement).toBe(note);
    note.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'x', bubbles: true, cancelable: true }));
    expect(document.activeElement?.tagName).toBe('TEXTAREA');
    pending.park(); unwatch();
  } finally { window.close(); }
});

test('the first Enter or Tab after a pointer selection belongs to the destination, not the note button', () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document;
    const frame = document.createElement('iframe'); document.body.append(frame);
    const canvas = document.createElement('div'); document.body.append(canvas);
    const note = document.createElement('button'); note.className = 'note-card'; canvas.append(note);
    const pending = new ConversationSwitchInput(document), unwatch = pending.watchPointer(() => frame, canvas);
    let notifications = 0; pending.watch(() => { if (pending.active) notifications++; });
    note.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true })); note.focus(); pending.select('b', frame);
    const enter = new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }); note.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(true); expect(notifications).toBe(1);
    expect(pending.snapshot('b', () => {})?.actions).toEqual([{ kind: 'submit', ctrl: false, meta: false }]);
    pending.park(); note.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true })); note.focus(); pending.select('c', frame);
    const tab = new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }); note.dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(true);
    expect(pending.snapshot('c', () => {})?.actions).toEqual([{ kind: 'tab', direction: 1 }]);
    pending.park(); unwatch();
  } finally { window.close(); }
});

test('first paste can arrive on the clicked control without sending an empty buffer', () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document;
    const frame = document.createElement('iframe'); document.body.append(frame);
    const canvas = document.createElement('div'); document.body.append(canvas);
    const note = document.createElement('button'); note.className = 'note-card'; canvas.append(note);
    const pending = new ConversationSwitchInput(document), unwatch = pending.watchPointer(() => frame, canvas);
    let notifications = 0; pending.watch(() => { if (pending.active) notifications++; });
    note.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true })); note.focus(); pending.select('b', frame);
    note.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'v', metaKey: true, bubbles: true, cancelable: true }));
    expect(notifications).toBe(0);
    const file = new window.File(['a'], 'image.png', { type: 'image/png' });
    const paste = new window.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(paste, 'clipboardData', { value: { files: [file], getData: () => 'pasted text' } });
    note.dispatchEvent(paste);
    expect(paste.defaultPrevented).toBe(true); expect(notifications).toBe(1);
    const snapshot = pending.snapshot('b', () => {})!;
    expect(snapshot.text).toBe('pasted text'); expect(snapshot.files[0]?.file.name).toBe('image.png');
    pending.park(); unwatch();
  } finally { window.close(); }
});

test('restoring a superseded destination delivers its buffer without stealing note focus', () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document;
    const frame = document.createElement('iframe'); document.body.append(frame);
    const native = frame.contentDocument!, composer = native.createElement('div'); composer.dataset.conversationRegion = 'composer';
    const editor = native.createElement('textarea'); composer.append(editor); native.body.append(composer); frame.focus(); editor.focus();
    const canvas = document.createElement('div'); document.body.append(canvas);
    const note = document.createElement('button'); note.className = 'note-card'; canvas.append(note);
    const pending = new ConversationSwitchInput(document), unwatch = pending.watchPointer(() => frame, canvas);
    pending.select('b', frame);
    const buffer = document.activeElement as HTMLTextAreaElement; buffer.value = 'kept'; buffer.dispatchEvent(new window.Event('input'));
    pending.select('c', frame);
    note.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true })); note.focus();
    pending.select('b', frame);
    expect(document.activeElement).toBe(note);
    expect(pending.snapshot('b', () => {})?.text).toBe('kept');
    expect(pending.acknowledge('b', 'kept')).toBe(true);
    expect(document.activeElement).toBe(note);
    note.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'x', bubbles: true, cancelable: true }));
    expect((document.activeElement as HTMLTextAreaElement).value).toBe('x');
    pending.park(); unwatch();
  } finally { window.close(); }
});

test('direct input activates a replacement even if the temporary editor kept focus', () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document;
    const frame = document.createElement('iframe'); document.body.append(frame);
    const native = frame.contentDocument!, composer = native.createElement('div'); composer.dataset.conversationRegion = 'composer';
    const editor = native.createElement('textarea'); composer.append(editor); native.body.append(composer); frame.focus(); editor.focus();
    const canvas = document.createElement('div'); document.body.append(canvas);
    const bubble = document.createElement('button'); bubble.className = 'conversation-bubble-open'; canvas.append(bubble);
    const pending = new ConversationSwitchInput(document), unwatch = pending.watchPointer(() => frame, canvas);
    let notifications = 0; pending.watch(() => { if (pending.active) notifications++; });
    pending.select('b', frame);
    const buffer = document.activeElement as HTMLTextAreaElement;
    bubble.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true }));
    pending.select('c', frame);
    const before = notifications;
    buffer.value = 'c'; buffer.dispatchEvent(new window.Event('input'));
    expect(pending.active).toBe(true); expect(notifications).toBe(before + 1);
    expect(pending.snapshot('c', () => {})?.text).toBe('c');
    pending.park(); unwatch();
  } finally { window.close(); }
});

test('a destination change waits for the current IME composition to settle', async () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document;
    const frame = document.createElement('iframe'); document.body.append(frame);
    const native = frame.contentDocument!, composer = native.createElement('div'); composer.dataset.conversationRegion = 'composer';
    const editor = native.createElement('textarea'); composer.append(editor); native.body.append(composer); frame.focus(); editor.focus();
    const pending = new ConversationSwitchInput(document); pending.select('b', frame);
    const buffer = document.activeElement as HTMLTextAreaElement;
    buffer.dispatchEvent(new window.Event('compositionstart'));
    pending.select('c', frame);
    buffer.value = '拼音'; buffer.dispatchEvent(new window.Event('input'));
    buffer.dispatchEvent(new window.Event('compositionend'));
    await Promise.resolve();
    expect(buffer.value).toBe('');
    pending.select('b', frame);
    expect(buffer.value).toBe('拼音');
    pending.park();
  } finally { window.close(); }
});

test('an acknowledgement cannot discard text typed after its snapshot', () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document;
    const frame = document.createElement('iframe'); document.body.append(frame);
    const native = frame.contentDocument!, composer = native.createElement('div'); composer.dataset.conversationRegion = 'composer';
    const editor = native.createElement('textarea'); composer.append(editor); native.body.append(composer); frame.focus(); editor.focus();
    const pending = new ConversationSwitchInput(document); pending.select('b', frame);
    const buffer = document.activeElement as HTMLTextAreaElement;
    buffer.value = 'first'; buffer.dispatchEvent(new window.Event('input'));
    const sent = pending.snapshot('b', () => {})!;
    buffer.value = 'first later'; buffer.dispatchEvent(new window.Event('input'));
    expect(pending.acknowledge('b', sent.text)).toBe(false);
    expect(pending.snapshot('b', () => {})?.text).toBe('first later');
    expect(pending.acknowledge('b', 'first later')).toBe(true);
  } finally { window.close(); }
});

test('Tab and button activation remain ordered, and button typing does not enter the draft', () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document;
    const frame = document.createElement('iframe'); document.body.append(frame);
    const native = frame.contentDocument!, composer = native.createElement('div'); composer.dataset.conversationRegion = 'composer';
    const editor = native.createElement('textarea'); composer.append(editor); native.body.append(composer); frame.focus(); editor.focus();
    const pending = new ConversationSwitchInput(document); pending.select('b', frame);
    const buffer = document.activeElement as HTMLTextAreaElement;
    buffer.value = 'draft'; buffer.dispatchEvent(new window.Event('input'));
    buffer.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    const key = new window.KeyboardEvent('keydown', { key: 'x', bubbles: true, cancelable: true }); buffer.dispatchEvent(key);
    buffer.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    buffer.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', code: 'ArrowDown', bubbles: true, cancelable: true }));
    const sent = pending.snapshot('b', () => {})!;
    expect(key.defaultPrevented).toBe(true);
    expect(sent.text).toBe('draft'); expect(sent.actions).toEqual([{ kind: 'tab', direction: 1 }, { kind: 'type', text: 'x' }, { kind: 'key', key: 'Enter', code: '', ctrl: false, meta: false, alt: false, shift: false },
      { kind: 'key', key: 'ArrowDown', code: 'ArrowDown', ctrl: false, meta: false, alt: false, shift: false }]);
    expect(pending.acknowledge('b', sent.text, [], 1)).toBe(false);
    expect(pending.acknowledge('b', sent.text, [], 4, true)).toBe(true);
    expect(pending.acknowledgeNavigation('b', 'stale', 4)).toBe(false);
    expect(pending.acknowledgeNavigation('b', sent.requestId, 1)).toBe(false);
    expect(pending.snapshot('b', () => {})?.completed).toBe(1);
    expect(pending.acknowledgeNavigation('b', sent.requestId, 4)).toBe(true);
  } finally { window.close(); }
});

test('a delayed submit acknowledgement keeps the parked owner’s following draft', () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document;
    const frame = document.createElement('iframe'); document.body.append(frame);
    const native = frame.contentDocument!, composer = native.createElement('div'); composer.dataset.conversationRegion = 'composer';
    const editor = native.createElement('textarea'); composer.append(editor); native.body.append(composer); frame.focus(); editor.focus();
    const pending = new ConversationSwitchInput(document); pending.select('b', frame);
    const buffer = document.activeElement as HTMLTextAreaElement;
    buffer.value = 'first'; buffer.dispatchEvent(new window.Event('input'));
    buffer.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    const sent = pending.snapshot('b', () => {})!;
    expect(sent.actions).toEqual([{ kind: 'submit', ctrl: false, meta: false }]);
    buffer.value = 'next'; buffer.dispatchEvent(new window.Event('input'));
    pending.select('c', frame); buffer.value = 'c'; buffer.dispatchEvent(new window.Event('input'));
    expect(pending.acknowledgeNavigation('b', sent.requestId, 1)).toBe(false);
    pending.select('b', frame);
    const resumed = pending.snapshot('b', () => {})!;
    expect(resumed.completed).toBe(1);
    expect(resumed.actions).toEqual([{ kind: 'submit', ctrl: false, meta: false }, { kind: 'text', text: 'next' }]);
    pending.park();
  } finally { window.close(); }
});

test('post-Tab Space and modified Enter retain their key semantics', () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document, frame = document.createElement('iframe'); document.body.append(frame);
    const native = frame.contentDocument!, composer = native.createElement('div'); composer.dataset.conversationRegion = 'composer';
    const editor = native.createElement('textarea'); composer.append(editor); native.body.append(composer); frame.focus(); editor.focus();
    const pending = new ConversationSwitchInput(document); pending.select('b', frame);
    const buffer = document.activeElement as HTMLTextAreaElement;
    for (const options of [{ key: 'Tab', code: 'Tab' }, { key: ' ', code: 'Space' }, { key: 'Enter', code: 'Enter', shiftKey: true }])
      buffer.dispatchEvent(new window.KeyboardEvent('keydown', { ...options, bubbles: true, cancelable: true }));
    const sent = pending.snapshot('b', () => {})!;
    expect(sent.actions).toEqual([{ kind: 'tab', direction: 1 },
      { kind: 'key', key: ' ', code: 'Space', ctrl: false, meta: false, alt: false, shift: false },
      { kind: 'key', key: 'Enter', code: 'Enter', ctrl: false, meta: false, alt: false, shift: true }]);
    pending.park();
  } finally { window.close(); }
});

test('direct text input after Tab is queued for the actual destination control', () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document;
    const frame = document.createElement('iframe'); document.body.append(frame);
    const native = frame.contentDocument!, composer = native.createElement('div'); composer.dataset.conversationRegion = 'composer';
    const editor = native.createElement('textarea'); composer.append(editor); native.body.append(composer); frame.focus(); editor.focus();
    const pending = new ConversationSwitchInput(document); pending.select('b', frame);
    const buffer = document.activeElement as HTMLTextAreaElement;
    buffer.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    buffer.value = 'ABCD'; buffer.dispatchEvent(new window.Event('input'));
    expect(pending.snapshot('b', () => {})?.actions).toEqual([{ kind: 'tab', direction: 1 }, { kind: 'type', text: 'ABCD' }]);
    pending.park();
  } finally { window.close(); }
});

test('a late navigation acknowledgement cannot release the newer destination buffer', () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document;
    const frame = document.createElement('iframe'); document.body.append(frame);
    const native = frame.contentDocument!, composer = native.createElement('div'); composer.dataset.conversationRegion = 'composer';
    const editor = native.createElement('textarea'); composer.append(editor); native.body.append(composer); frame.focus(); editor.focus();
    const pending = new ConversationSwitchInput(document); pending.select('b', frame);
    const buffer = document.activeElement as HTMLTextAreaElement;
    buffer.value = 'b'; buffer.dispatchEvent(new window.Event('input'));
    buffer.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    const b = pending.snapshot('b', () => {})!;
    expect(pending.acknowledge('b', b.text, [], 1, true)).toBe(true);
    pending.select('c', frame); buffer.value = 'c'; buffer.dispatchEvent(new window.Event('input'));
    expect(pending.acknowledgeNavigation('b', b.requestId, 1)).toBe(true);
    expect(pending.snapshot('c', () => {})?.text).toBe('c');
    pending.park();
  } finally { window.close(); }
});

test('a file pasted during navigation remains recoverable after the owner is parked', () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document;
    const frame = document.createElement('iframe'); document.body.append(frame);
    const native = frame.contentDocument!, composer = native.createElement('div'); composer.dataset.conversationRegion = 'composer';
    const editor = native.createElement('textarea'); composer.append(editor); native.body.append(composer); frame.focus(); editor.focus();
    const pending = new ConversationSwitchInput(document); pending.select('b', frame);
    const notices: Array<{ owner: string; files: File[] }> = [];
    const unwatch = pending.watchDeferred((owner, files) => notices.push({ owner, files }));
    const buffer = document.activeElement as HTMLTextAreaElement;
    buffer.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    const sent = pending.snapshot('b', () => {})!;
    expect(pending.acknowledge('b', sent.text, [], 1, true)).toBe(true);
    const file = new window.File(['late'], 'late.png', { type: 'image/png' });
    const paste = new window.Event('paste', { cancelable: true });
    Object.defineProperty(paste, 'clipboardData', { value: { files: [file], getData: () => '' } });
    buffer.dispatchEvent(paste);
    expect(notices).toEqual([{ owner: 'b', files: [file] }]);
    pending.select('c', frame); buffer.value = 'c draft'; buffer.dispatchEvent(new window.Event('input'));
    expect(pending.acknowledgeNavigation('b', sent.requestId, 1)).toBe(false);
    expect(pending.deferred('b')?.files).toEqual([file]);
    expect(pending.snapshot('c', () => {})?.text).toBe('c draft');
    pending.clearDeferredFiles('b', [file]);
    pending.select('b', frame);
    expect(pending.snapshot('b', () => {})?.completed).toBe(1);
    expect(pending.acknowledgeNavigation('b', sent.requestId, 1)).toBe(true);
    pending.select('c', frame);
    expect(pending.snapshot('c', () => {})?.text).toBe('c draft');
    expect(notices).toHaveLength(1);
    unwatch();
    pending.park();
  } finally { window.close(); }
});

test('Tab queued after a draft snapshot is included in the next acknowledged snapshot', () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document;
    const frame = document.createElement('iframe'); document.body.append(frame);
    const native = frame.contentDocument!, composer = native.createElement('div'); composer.dataset.conversationRegion = 'composer';
    const editor = native.createElement('textarea'); composer.append(editor); native.body.append(composer); frame.focus(); editor.focus();
    const pending = new ConversationSwitchInput(document); pending.select('b', frame);
    const buffer = document.activeElement as HTMLTextAreaElement;
    buffer.value = 'q'; buffer.dispatchEvent(new window.Event('input'));
    const first = pending.snapshot('b', () => {})!;
    buffer.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    expect(pending.acknowledge('b', first.text, [], first.actions.length, true)).toBe(false);
    const second = pending.snapshot('b', () => {})!;
    expect(second.actions).toEqual([{ kind: 'tab', direction: 1 }]);
    expect(pending.acknowledge('b', second.text, [], second.actions.length, true)).toBe(true);
  } finally { window.close(); }
});

test('Enter queues a submit for the selected owner while Shift+Enter remains draft text', () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document;
    const frame = document.createElement('iframe'); document.body.append(frame);
    const native = frame.contentDocument!, composer = native.createElement('div'); composer.dataset.conversationRegion = 'composer';
    const editor = native.createElement('textarea'); composer.append(editor); native.body.append(composer); frame.focus(); editor.focus();
    const pending = new ConversationSwitchInput(document); pending.select('b', frame);
    const buffer = document.activeElement as HTMLTextAreaElement;
    buffer.value = 'first'; buffer.dispatchEvent(new window.Event('input'));
    const shifted = new window.KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }); buffer.dispatchEvent(shifted);
    expect(shifted.defaultPrevented).toBe(false);
    buffer.value = 'first\nsecond'; buffer.dispatchEvent(new window.Event('input'));
    const enter = new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }); buffer.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(true);
    buffer.value = 'next draft'; buffer.dispatchEvent(new window.Event('input'));
    const sent = pending.snapshot('b', () => {})!;
    expect(sent.text).toBe('first\nsecond');
    expect(sent.actions).toEqual([{ kind: 'submit', ctrl: false, meta: false }, { kind: 'text', text: 'next draft' }]);
    expect(pending.acknowledge('b', sent.text, [], sent.actions.length, true, JSON.stringify(sent.actions))).toBe(true);
    expect(pending.acknowledgeNavigation('c', sent.requestId, 2)).toBe(false);
    expect(pending.acknowledgeNavigation('b', sent.requestId, 2)).toBe(true);
  } finally { window.close(); }
});

test('a destination ready before exit transfers only after the outgoing guard releases', () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document, frame = document.createElement('iframe'); document.body.append(frame);
    const input = new ConversationSwitchInput(document); input.select('b', frame);
    const release = input.holdTransfer();
    const releaseReplacement = input.holdTransfer();
    const sent: string[] = [];
    const trySend = () => { if (input.active && input.transferReady) sent.push(input.snapshot('b', () => {})!.text); };
    const unwatch = input.watch(trySend);
    const buffer = document.activeElement as HTMLTextAreaElement;
    buffer.value = 'typed for B'; buffer.dispatchEvent(new window.Event('input'));
    trySend(); // B's native page became ready before A's exit acknowledgement.
    expect(sent).toEqual([]);
    release(); expect(sent).toEqual([]); // A replacing guard must not open a transfer gap.
    releaseReplacement();
    expect(sent).toEqual(['typed for B']);
    releaseReplacement(); expect(sent).toEqual(['typed for B']);
    unwatch(); input.park();
  } finally { window.close(); }
});

test('an ignored outgoing click prepares focus without sending an empty destination', () => {
  const window = new Window();
  try {
    const document = window.document as unknown as Document, frame = document.createElement('iframe'); document.body.append(frame);
    const canvas = document.createElement('div'), bubble = document.createElement('button'); bubble.className = 'conversation-bubble-open'; canvas.append(bubble); document.body.append(canvas);
    const input = new ConversationSwitchInput(document), unwatch = input.watchPointer(() => frame, canvas);
    bubble.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true })); bubble.focus(); input.select('b', frame);
    const release = input.holdTransfer(), sent: string[] = [];
    const send = () => { if (input.active && input.transferReady) sent.push(input.snapshot('b', () => {})!.text); };
    const unsubscribe = input.watch(send);
    input.focusAfterIgnoredClick();
    release();
    expect(input.active).toBe(false);
    expect(sent).toEqual([]); // No native focus request, so preview stays preview.
    const buffer = document.activeElement as HTMLTextAreaElement;
    buffer.value = 'hello'; buffer.dispatchEvent(new window.Event('input', { bubbles: true }));
    expect(sent).toEqual(['hello']);
    unsubscribe(); unwatch(); input.park();
  } finally { window.close(); }
});

test('only the current fresh selection owns the actual click timestamp', () => {
  const window = new Window();
  try {
    jest.useFakeTimers();
    const document = window.document as unknown as Document, frame = document.createElement('iframe'); document.body.append(frame);
    const canvas = document.createElement('div'), note = document.createElement('button'); note.className = 'note-card'; canvas.append(note); document.body.append(canvas);
    let timeline = performance.now() - 5;
    Object.defineProperty(document, 'timeline', { configurable: true, value: { get currentTime() { return timeline; } } });
    const input = new ConversationSwitchInput(document), unwatch = input.watchPointer(() => frame, canvas);
    note.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true }));
    jest.advanceTimersByTime(5);
    note.dispatchEvent(new window.PointerEvent('pointerup', { bubbles: true }));
    jest.advanceTimersByTime(5);
    const clicked = performance.now(); timeline = clicked - 7; note.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    input.rememberGesture('b', frame); // Bubble opens do not need an input hold.
    expect(input.gestureTime('b')).toBe(clicked);
    expect(input.gestureTimeline('b')).toBe(clicked - 7);
    expect(input.gestureTime('c')).toBeUndefined();
    input.select('b', frame);
    expect(input.gestureTime('b')).toBe(clicked);
    expect(input.gestureTime('c')).toBeUndefined();
    jest.advanceTimersByTime(121);
    expect(input.gestureTime('b')).toBeUndefined();
    expect(input.gestureTimeline('b')).toBeUndefined();
    input.select('c', frame);
    expect(input.gestureTime('b')).toBeUndefined();
    expect(input.gestureTime('c')).toBeUndefined();
    unwatch(); input.park();
  } finally { jest.useRealTimers(); window.close(); }
});
