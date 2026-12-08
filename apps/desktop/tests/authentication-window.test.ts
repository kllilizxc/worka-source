import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

// Execute the actual main-process function. Only Electron's native window is
// substituted; the promise, event handlers and admission-map cleanup stay real.
const source = await readFile(resolve(import.meta.dir, '../src/main.ts'), 'utf8');
const start = source.indexOf('function authenticate('), end = source.indexOf('\nconst navigateOwner', start);
if (start < 0 || end <= start) throw new Error('Authentication function source boundary changed');
const executable = new Bun.Transpiler({ loader: 'ts', target: 'bun' }).transformSync(source.slice(start, end));

function fixture() {
  const windows: NativeWindow[] = [], registry = new Map<number, any>();
  const original = { document: 'original desktop' };
  class NativeWindow extends EventEmitter {
    destroyed = false;
    url = '';
    readonly contents = Object.assign(new EventEmitter(), { id: 73, setWindowOpenHandler() {}, getURL: () => this.url });
    constructor(readonly options: unknown) { super(); windows.push(this); }
    get webContents() {
      // The native object is unavailable by the time BrowserWindow emits closed.
      if (this.destroyed) throw new Error('Object has been destroyed');
      return this.contents;
    }
    isDestroyed() { return this.destroyed; }
    destroy() { if (this.destroyed) return; this.destroyed = true; this.emit('closed'); }
    close() { this.destroy(); }
    async loadURL(url: string) { this.url = url; }
  }
  const authenticate = new Function('BrowserWindow', 'window', 'resolve', 'app', 'authenticationWindows', `${executable}; return authenticate;`)(NativeWindow, original, resolve, { getAppPath: () => '/synthetic-app' }, registry) as (url: string, kind: string, signal: AbortSignal) => Promise<string>;
  return { windows, registry, original, authenticate };
}

const portal = 'https://cloud.wor-ka.top/enter';
test('closing a destroyed authentication window rejects and removes admission without touching the old desktop', async () => {
  const state = fixture(), controller = new AbortController();
  const outcome = state.authenticate(portal, 'cloud', controller.signal).then(value => ({ value }), error => ({ error: error.message }));
  expect(state.registry.size).toBe(1);
  expect(() => state.windows[0]!.close()).not.toThrow();
  expect(await outcome).toEqual({ error: '连接已取消' });
  expect(state.registry.size).toBe(0);
  expect(state.original.document).toBe('original desktop');
  expect(() => controller.abort()).not.toThrow();
  expect(() => state.windows[0]!.emit('closed')).not.toThrow();
});

test('aborting before closed destroys the authentication window and settles once', async () => {
  const state = fixture(), controller = new AbortController();
  const outcome = state.authenticate(portal, 'cloud', controller.signal).then(value => ({ value }), error => ({ error: error.message }));
  controller.abort();
  expect(await outcome).toEqual({ error: '连接已取消' });
  expect(state.windows[0]!.isDestroyed()).toBe(true);
  expect(state.registry.size).toBe(0);
  expect(() => state.windows[0]!.emit('closed')).not.toThrow();
});

test('authorized completion still resolves before recursive closed and ignores a later abort', async () => {
  const state = fixture(), controller = new AbortController();
  const outcome = state.authenticate(portal, 'cloud', controller.signal);
  const target = 'https://01234567-1234-5678-9abc-0123456789ab.workspaces.wor-ka.top/workbench/?desktop=target';
  state.registry.get(73).approvedOrigins.add(new URL(target).origin);
  const window = state.windows[0]!;
  window.url = target;
  expect(() => window.contents.emit('did-finish-load')).not.toThrow();
  expect(await outcome).toBe(target);
  expect(window.isDestroyed()).toBe(true);
  expect(state.registry.size).toBe(0);
  expect(() => controller.abort()).not.toThrow();
});
