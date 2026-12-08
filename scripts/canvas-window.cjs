/**
 * Opens a development Workbench in a dedicated Electron window:
 *
 *   apps/desktop/node_modules/.bin/electron scripts/canvas-window.cjs <workbench url>
 *
 * WORKA_CANVAS_WINDOW_DEBUG_PORT=<port> also opens a DevTools protocol port.
 */
const { app, BrowserWindow } = require('electron');
const { join } = require('node:path');
const { tmpdir } = require('node:os');

const url = process.argv.at(-1);
if (!/^https?:\/\//.test(url ?? '')) { console.error('usage: electron scripts/canvas-window.cjs <workbench url>'); process.exit(1); }
if (process.env.WORKA_CANVAS_WINDOW_DEBUG_PORT) app.commandLine.appendSwitch('remote-debugging-port', process.env.WORKA_CANVAS_WINDOW_DEBUG_PORT);
// One profile per host origin: each instance keeps its own sign-in and pictures.
app.setPath('userData', join(tmpdir(), 'worka-canvas-window', new URL(url).host.replace(/[^\w.-]/g, '_')));
app.whenReady().then(() => {
  const window = new BrowserWindow({ width: 1360, height: 900, title: 'Worka · Canvas', webPreferences: { sandbox: true, contextIsolation: true } });
  void window.loadURL(url);
});
app.on('window-all-closed', () => app.quit());
