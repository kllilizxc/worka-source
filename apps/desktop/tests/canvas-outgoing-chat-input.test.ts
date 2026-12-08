import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { ignoreOutgoingChatInput } from '../../../src/web/desktop/canvas/outgoing-chat-input';
import { ConversationSwitchInput } from '../../../src/web/conversation-switch-input';

test('outgoing host and iframe controls ignore pointer and keyboard activation while destination input stays live', () => {
  const window = new Window();
  try {
    const doc = window.document as unknown as Document;
    const board = doc.createElement('button'), canvas = doc.createElement('div'), bubble = doc.createElement('button');
    const surface = doc.createElement('div'), hostButton = doc.createElement('button');
    const wrap = doc.createElement('div'), frame = doc.createElement('iframe');
    surface.className = 'desktop-chat-surface'; wrap.className = 'native-conversation-frame-wrap';
    bubble.className = 'conversation-bubble-open'; canvas.append(bubble);
    wrap.append(frame); surface.append(hostButton, wrap); doc.body.append(board, canvas, surface);
    const native = frame.contentDocument!, send = native.createElement('button'), attachment = native.createElement('button');
    native.body.append(send, attachment);
    let sentA = 0, sentB = 0, attached = 0, outside = 0, started = 0, moved = 0;
    send.addEventListener('click', () => sentA++); hostButton.addEventListener('click', () => sentA++);
    send.addEventListener('keydown', () => sentA++); attachment.addEventListener('click', () => attached++);
    send.addEventListener('pointerdown', () => started++); send.addEventListener('pointermove', () => moved++);
    board.addEventListener('click', () => { outside++; sentB++; });
    send.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
    frame.focus(); send.focus();
    const pending = new ConversationSwitchInput(doc);
    const unwatch = pending.watchPointer(() => frame, canvas);
    bubble.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
    bubble.focus();
    pending.select('b', frame);
    const buffer = doc.querySelector<HTMLTextAreaElement>('[data-worka-switch-buffer]')!;
    expect(buffer.dataset.workaSwitchBuffer).toBe('true');
    expect(pending.active).toBe(false);
    expect(doc.activeElement).not.toBe(frame);
    // The gesture began before the switch; neither its completion nor a later
    // click/keyboard activation is allowed to reach the old controls.
    const stop = ignoreOutgoingChatInput(surface, () => pending.focusAfterIgnoredClick());
    expect(doc.activeElement).toBe(buffer);
    expect(pending.active).toBe(false); // Focusing without input must not expand B.
    buffer.value = 'typed for B'; buffer.dispatchEvent(new window.Event('input', { bubbles: true }));
    expect(pending.snapshot('b', () => {})?.text).toBe('typed for B');
    // Simulate the browser focusing the outgoing frame before delivering a
    // click to its document. Subsequent typing must target B, not BODY or A.
    frame.focus();
    send.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
    expect(doc.activeElement).toBe(buffer);
    expect(pending.active).toBe(true);
    const pointerup = new window.PointerEvent('pointerup', { bubbles: true, cancelable: true });
    send.dispatchEvent(pointerup);
    expect(pointerup.defaultPrevented).toBe(true);
    send.dispatchEvent(new window.PointerEvent('pointermove', { bubbles: true, cancelable: true }));
    send.click(); attachment.click(); hostButton.click();
    send.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect([started, moved, sentA, sentB, attached]).toEqual([1, 0, 0, 0, 0]);
    expect(pending.snapshot('b', () => {})?.text).toBe('typed for B');
    board.click(); expect(outside).toBe(1); expect(sentB).toBe(1);
    stop(); send.click(); expect(sentA).toBe(1);
    pending.park(); unwatch();
  } finally { window.close(); }
});

test('guard follows a replaced iframe and releases its listeners on cancellation', async () => {
  const window = new Window();
  try {
    const doc = window.document as unknown as Document, surface = doc.createElement('div'), wrap = doc.createElement('div');
    wrap.className = 'native-conversation-frame-wrap'; surface.append(wrap); doc.body.append(surface);
    const first = doc.createElement('iframe'); wrap.append(first);
    const stop = ignoreOutgoingChatInput(surface);
    const replacement = doc.createElement('iframe'); wrap.replaceChildren(replacement);
    await Promise.resolve();
    const button = replacement.contentDocument!.createElement('button'); replacement.contentDocument!.body.append(button);
    let clicks = 0; button.addEventListener('click', () => clicks++);
    button.click(); expect(clicks).toBe(0);
    stop(); button.click(); expect(clicks).toBe(1);
  } finally { window.close(); }
});

test('late native focus returns keyboard ownership to the selected destination', () => {
  const window = new Window();
  try {
    const doc = window.document as unknown as Document, surface = doc.createElement('div'), wrap = doc.createElement('div');
    wrap.className = 'native-conversation-frame-wrap';
    const frame = doc.createElement('iframe'); wrap.append(frame); surface.append(wrap); doc.body.append(surface);
    const oldEditor = frame.contentDocument!.createElement('textarea'); frame.contentDocument!.body.append(oldEditor);
    const pending = new ConversationSwitchInput(doc);
    pending.select('b', frame, true);
    const buffer = doc.querySelector<HTMLTextAreaElement>('[data-worka-switch-buffer]')!;
    const stop = ignoreOutgoingChatInput(surface, () => pending.focusAfterIgnoredClick());
    // An asynchronous focus request from A can arrive after the selection,
    // independently of any pointer event on the outgoing picture.
    oldEditor.focus();
    expect(doc.activeElement).toBe(buffer);
    expect(frame.contentDocument!.activeElement).not.toBe(oldEditor);
    buffer.value = 'for B'; buffer.dispatchEvent(new window.Event('input', { bubbles: true }));
    expect(pending.snapshot('b', () => {})?.text).toBe('for B');
    stop(); pending.park();
  } finally { window.close(); }
});

test('guard follows a same-frame document reload without retaining the old document', () => {
  const window = new Window();
  try {
    const doc = window.document as unknown as Document, surface = doc.createElement('div'), wrap = doc.createElement('div');
    wrap.className = 'native-conversation-frame-wrap'; const frame = doc.createElement('iframe'); wrap.append(frame); surface.append(wrap); doc.body.append(surface);
    const before = frame.contentDocument!, after = doc.implementation.createHTMLDocument('reloaded');
    const oldButton = before.createElement('button'), newButton = after.createElement('button'); before.body.append(oldButton); after.body.append(newButton);
    let oldClicks = 0, newClicks = 0; oldButton.addEventListener('click', () => oldClicks++); newButton.addEventListener('click', () => newClicks++);
    const stop = ignoreOutgoingChatInput(surface);
    Object.defineProperty(frame, 'contentDocument', { configurable: true, value: after });
    frame.dispatchEvent(new window.Event('load'));
    oldButton.click(); newButton.click(); expect([oldClicks, newClicks]).toEqual([1, 0]);
    stop(); newButton.click(); expect(newClicks).toBe(1);
  } finally { window.close(); }
});

test('the outgoing bounds retain a hit target even when the replacement is narrower', () => {
  const window = new Window();
  try {
    const doc = window.document as unknown as Document, surface = doc.createElement('div'), outgoing = doc.createElement('section');
    outgoing.className = 'native-conversation-popover'; surface.append(outgoing); doc.body.append(surface);
    const rect = (x: number, y: number, width: number, height: number) => ({ x, y, left: x, top: y, width, height, right: x + width, bottom: y + height, toJSON() {} }) as DOMRect;
    surface.getBoundingClientRect = () => rect(0, 0, 1000, 700);
    outgoing.getBoundingClientRect = () => rect(100, 500, 800, 150);
    let underlying = 0, focused = 0;
    surface.addEventListener('click', () => underlying++);
    const stop = ignoreOutgoingChatInput(surface, () => focused++);
    const shield = surface.querySelector<HTMLElement>('[data-worka-outgoing-shield]')!;
    expect([shield.style.left, shield.style.top, shield.style.width, shield.style.height]).toEqual(['100px', '500px', '800px', '150px']);
    const click = new window.MouseEvent('click', { bubbles: true, cancelable: true });
    shield.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect([underlying, focused]).toEqual([0, 2]);
    stop();
    expect(surface.contains(shield)).toBe(false);
  } finally { window.close(); }
});
