import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

// Exercise the production activation handler while replacing only native
// windows, including Electron's failure when a window is created before ready.
const source = await readFile(resolve(import.meta.dir, '../src/main.ts'), 'utf8');
const start = source.indexOf('function show()'), end = source.indexOf('\nfunction updateMenus()', start);
if (start < 0 || end <= start) throw new Error('Window activation source boundary changed');
const executable = new Bun.Transpiler({ loader: 'ts', target: 'bun' }).transformSync(source.slice(start, end));

function fixture() {
  const app = new EventEmitter(), state = { ready: false, creates: 0, shows: 0, focuses: 0 };
  const NativeWindow = () => {
    if (!state.ready) throw new Error('Cannot create BrowserWindow before app is ready');
    state.creates++;
    return { destroyed: false, isDestroyed() { return this.destroyed; }, show() { state.shows++; }, focus() { state.focuses++; } };
  };
  const lifecycle = new Function('nativeWindow', `
    let window, windowInitialized = false, quitting = false;
    function createWindow() { window = nativeWindow(); }
    ${executable}
    return {
      show,
      initialize() { createWindow(); windowInitialized = true; },
      destroy() { window.destroyed = true; },
      quit() { quitting = true; }
    };
  `)(NativeWindow) as { show(): void; initialize(): void; destroy(): void; quit(): void };
  app.on('second-instance', lifecycle.show);
  app.on('activate', lifecycle.show);
  return { app, state, lifecycle };
}

test('early launch and activation wait for the initial window, including async startup after Electron ready', () => {
  const { app, state, lifecycle } = fixture();
  expect(() => { app.emit('second-instance'); app.emit('activate'); }).not.toThrow();
  expect(state.creates).toBe(0);
  state.ready = true;
  app.emit('second-instance'); app.emit('activate');
  expect(state.creates).toBe(0);
  lifecycle.initialize();
  app.emit('second-instance'); app.emit('activate');
  expect(state).toEqual({ ready: true, creates: 1, shows: 2, focuses: 2 });
});

test('activation recreates a destroyed initialized window once, but cannot reopen while quitting', () => {
  const { app, state, lifecycle } = fixture();
  state.ready = true;
  lifecycle.initialize(); lifecycle.destroy();
  app.emit('activate'); app.emit('second-instance');
  expect(state).toEqual({ ready: true, creates: 2, shows: 2, focuses: 2 });
  lifecycle.destroy(); lifecycle.quit();
  app.emit('activate'); app.emit('second-instance');
  expect(state).toEqual({ ready: true, creates: 2, shows: 2, focuses: 2 });
});
