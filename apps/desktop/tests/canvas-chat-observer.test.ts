import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { watchChatContent } from '../../../src/web/desktop/canvas/chat-observer';

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

test('chat mutations and its native iframe invalidate; unrelated notes and disposed documents do not', async () => {
  const window = new Window(), doc = window.document;
  const chat = doc.createElement('div'), hostChild = doc.createElement('span');
  const native = doc.createElement('iframe'), note = doc.createElement('iframe');
  chat.append(hostChild, native); doc.body.append(chat, note);
  const query = chat.querySelectorAll.bind(chat); let frameScans = 0;
  chat.querySelectorAll = ((selector: string) => { if (selector === 'iframe') frameScans++; return query(selector); }) as typeof chat.querySelectorAll;
  let calls = 0;
  const stop = watchChatContent(chat as unknown as HTMLElement, () => calls++);
  try {
    const nativeBody = native.contentDocument!.body, noteBody = note.contentDocument!.body;
    await flush();
    const initial = calls;
    noteBody.textContent = 'unrelated note update';
    noteBody.dispatchEvent(new window.Event('scroll', { bubbles: true }));
    doc.body.dispatchEvent(new window.Event('input', { bubbles: true }));
    await flush(); expect(calls).toBe(initial);

    hostChild.style.visibility = 'hidden';
    const initialScans = frameScans;
    await flush(); expect(calls).toBeGreaterThan(initial); expect(frameScans).toBe(initialScans);
    let previous = calls;
    nativeBody.textContent = 'streamed reply';
    await flush(); expect(calls).toBeGreaterThan(previous); expect(frameScans).toBe(initialScans);
    previous = calls;
    nativeBody.firstChild!.textContent = 'streamed reply continued';
    await flush(); expect(calls).toBeGreaterThan(previous);
    previous = calls;
    nativeBody.setAttribute('data-stream-revision', '42');
    nativeBody.setAttribute('aria-label', 'status metadata');
    await flush(); expect(calls).toBe(previous);
    nativeBody.className = 'selected';
    await flush(); expect(calls).toBeGreaterThan(previous);
    previous = calls;
    nativeBody.setAttribute('data-worka-history-visible', '');
    await flush(); expect(calls).toBeGreaterThan(previous);

    const replacement = doc.createElement('iframe');
    native.replaceWith(replacement);
    await flush(); expect(frameScans).toBeGreaterThan(initialScans); previous = calls;
    nativeBody.textContent = 'old iframe is detached';
    await flush(); expect(calls).toBe(previous);
    replacement.contentDocument!.body.textContent = 'new iframe';
    await flush(); expect(calls).toBeGreaterThan(previous);

    stop(); previous = calls;
    replacement.contentDocument!.body.textContent = 'after release';
    hostChild.style.visibility = '';
    await flush(); expect(calls).toBe(previous);
  } finally { stop(); window.close(); }
});

test('only real native content or interaction interrupts an in-progress chat handoff', async () => {
  const window = new Window(), doc = window.document, chat = doc.createElement('div'), frame = doc.createElement('iframe');
  chat.append(frame); doc.body.append(chat);
  const changes: boolean[] = [], stop = watchChatContent(chat as unknown as HTMLElement, real => changes.push(Boolean(real)));
  try {
    const native = frame.contentDocument!, tag = native.createElement('button'), editor = native.createElement('div'), history = native.createElement('div');
    tag.setAttribute('data-worka-identity-tag', ''); editor.setAttribute('contenteditable', 'true'); history.setAttribute('data-worka-history-owner', 'a');
    native.body.append(tag, editor, history); await flush(); changes.length = 0;
    tag.style.visibility = 'hidden'; tag.textContent = 'arrival'; await flush();
    expect(changes).not.toContain(true); changes.length = 0;
    editor.dispatchEvent(new window.Event('input', { bubbles: true }));
    expect(changes).toContain(true); changes.length = 0;
    history.textContent = 'a streamed reply'; await flush(); expect(changes).toContain(true); changes.length = 0;
    chat.dispatchEvent(new window.Event('pointerdown', { bubbles: true })); expect(changes).toContain(true); changes.length = 0;
    native.body.setAttribute('data-stream-revision', '42'); await flush(); expect(changes).toEqual([]);
    stop(); editor.dispatchEvent(new window.Event('input', { bubbles: true })); expect(changes).toEqual([]);
  } finally { stop(); window.close(); }
});
