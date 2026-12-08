import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { runInNewContext } from 'node:vm';
import type { BrowserWindow, Input } from 'electron';
import { installDesktopEscape } from '../src/escape-navigation';

class FrameKeyboardEvent extends Event {
  constructor(type: string, init: KeyboardEventInit) {
    super(type, init);
    const { bubbles, cancelable, composed, ...keyboard } = init;
    Object.assign(this, keyboard);
  }
}
type Delivered = { frame: string; type: string; repeat: boolean; shiftKey: boolean };
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

function fixture() {
  const delivered: Delivered[] = [];
  const errors: unknown[] = [];
  let fullscreen = true, url = 'http://localhost/workbench/';
  const makeFrame = (name: string, claimed: boolean) => {
    const window = new EventTarget();
    const frame = { claimed, detached: false, executeJavaScript: async (source: string) => runInNewContext(source, {
      window, document: { activeElement: window, body: window }, KeyboardEvent: FrameKeyboardEvent,
    }) as boolean };
    const receive = (event: Event) => {
      const key = event as KeyboardEvent;
      delivered.push({ frame: name, type: key.type, repeat: key.repeat, shiftKey: key.shiftKey });
      if (frame.claimed) event.preventDefault();
    };
    window.addEventListener('keydown', receive); window.addEventListener('keyup', receive);
    return frame;
  };
  const mainFrame = makeFrame('main', true), frame = makeFrame('child', false);
  const contents = Object.assign(new EventEmitter(), { mainFrame, focusedFrame: mainFrame, getURL: () => url });
  const window = { webContents: contents, isFullScreen: () => fullscreen } as unknown as BrowserWindow;
  const stop = installDesktopEscape(window, value => value === 'http://localhost/workbench/', error => errors.push(error));
  const input = (extra: Partial<Input> = {}) => {
    let prevented = false;
    contents.emit('before-input-event', { preventDefault() { prevented = true; } }, { type: 'keyDown', key: 'Escape', alt: false, control: false, meta: false, shift: false, isAutoRepeat: false, isComposing: false, ...extra });
    return prevented;
  };
  return { delivered, errors, contents, frame, input, stop, setFullscreen: (value: boolean) => { fullscreen = value; }, setUrl: (value: string) => { url = value; } };
}

test('fullscreen forwards down, repeats and release without starting extra gestures', async () => {
  const state = fixture();
  expect(state.input()).toBe(true);
  expect(state.input({ isAutoRepeat: true })).toBe(true);
  expect(state.input({ type: 'keyUp' })).toBe(true);
  await settle();
  expect(state.delivered).toEqual([
    { frame: 'main', type: 'keydown', repeat: false, shiftKey: false },
    { frame: 'main', type: 'keydown', repeat: true, shiftKey: false },
    { frame: 'main', type: 'keyup', repeat: false, shiftKey: false },
  ]);
  expect(state.input({ isAutoRepeat: true })).toBe(true);
  expect(state.input({ type: 'keyUp' })).toBe(true);
  await settle();
  expect(state.delivered).toHaveLength(3);
  expect(state.errors).toEqual([]);
  state.stop();
  expect(state.input()).toBe(false);
});

test('only an unclaimed embedded press falls back, and its host receives the release', async () => {
  const state = fixture();
  state.contents.focusedFrame = state.frame;
  state.input();
  state.input({ isAutoRepeat: true });
  state.input({ type: 'keyUp' });
  await settle();
  expect(state.delivered.map(value => `${value.frame}:${value.type}:${value.repeat}`)).toEqual([
    'child:keydown:false', 'main:keydown:false', 'main:keydown:true', 'main:keyup:false',
  ]);
  state.delivered.length = 0;
  state.frame.claimed = true;
  state.input(); state.input({ type: 'keyUp' });
  await settle();
  expect(state.delivered.map(value => `${value.frame}:${value.type}`)).toEqual(['child:keydown', 'child:keyup']);
  state.stop();
});

test('a held press keeps its original frame through focus and fullscreen changes', async () => {
  const state = fixture();
  state.frame.claimed = true; state.contents.focusedFrame = state.frame;
  state.input();
  await settle();
  state.contents.focusedFrame = state.contents.mainFrame;
  state.setFullscreen(false);
  expect(state.input({ isAutoRepeat: true })).toBe(true);
  expect(state.input({ type: 'keyUp', shift: true })).toBe(true);
  await settle();
  expect(state.delivered.map(value => `${value.frame}:${value.type}`)).toEqual(['child:keydown', 'child:keydown', 'child:keyup']);
  expect(state.delivered.at(-1)?.shiftKey).toBe(true);
  expect(state.input()).toBe(false);
  expect(state.errors).toEqual([]);
  state.stop();
});

test('windowed, unadmitted, composing and modified starts keep their native input path', async () => {
  const state = fixture();
  for (const extra of [{ key: 'Enter' }, { alt: true }, { control: true }, { meta: true }, { shift: true }, { isComposing: true }]) expect(state.input(extra)).toBe(false);
  state.setFullscreen(false);
  expect(state.input()).toBe(false);
  state.setFullscreen(true); state.setUrl('https://example.com/');
  expect(state.input()).toBe(false);
  await settle();
  expect(state.delivered).toEqual([]);
  state.stop();
});

test('navigation during a frame response cannot deliver into a replacement document', async () => {
  const state = fixture();
  let resolve!: (value: boolean) => void;
  state.frame.executeJavaScript = () => new Promise<boolean>(done => { resolve = done; });
  state.contents.focusedFrame = state.frame;
  state.input(); state.input({ type: 'keyUp' });
  await settle();
  state.contents.mainFrame = { ...state.contents.mainFrame };
  resolve(true);
  await settle();
  expect(state.delivered).toEqual([]);
  expect(state.errors).toEqual([]);
  state.stop();
});

test('closing the original iframe during a hold consumes release without navigating the host', async () => {
  const state = fixture();
  state.frame.claimed = true; state.contents.focusedFrame = state.frame;
  state.input();
  await settle();
  state.frame.detached = true; state.contents.focusedFrame = state.contents.mainFrame;
  expect(state.input({ type: 'keyUp' })).toBe(true);
  await settle();
  expect(state.delivered.map(value => `${value.frame}:${value.type}`)).toEqual(['child:keydown']);
  expect(state.errors).toEqual([]);
  state.stop();
});

test('admission loss or teardown prevents a pending frame response from reaching the host', async () => {
  for (const invalidate of ['admission', 'stop'] as const) {
    const state = fixture();
    let resolve!: (value: boolean) => void;
    state.frame.executeJavaScript = () => new Promise<boolean>(done => { resolve = done; });
    state.contents.focusedFrame = state.frame;
    state.input(); state.input({ type: 'keyUp' });
    await settle();
    if (invalidate === 'stop') state.stop(); else state.setUrl('https://example.com/');
    resolve(true);
    await settle();
    expect(state.delivered).toEqual([]);
    expect(state.errors).toEqual([]);
    state.stop();
  }
});
