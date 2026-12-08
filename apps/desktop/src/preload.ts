import { WORKA_CLOUD_PORTAL } from '../../../src/worka-source-contract';
import { contextBridge, ipcRenderer } from 'electron';
// Main authenticates the exact sender/frame/origin before returning any bridge.
const ipcErrorPrefix = /^Error invoking remote method '[^']+': (?:[A-Za-z0-9_$]*Error: )?/;
async function invoke(channel: string, ...args: unknown[]) {
  try { return await ipcRenderer.invoke(channel, ...args); }
  catch (error) {
    const message = typeof (error as { message?: unknown })?.message === 'string' ? (error as Error).message : '';
    if (message && ipcErrorPrefix.test(message)) throw new Error(message.replace(ipcErrorPrefix, ''));
    throw error;
  }
}
const bootstrap = window === window.top && (location.pathname === '/workbench/' || location.origin === WORKA_CLOUD_PORTAL) ? ipcRenderer.sendSync('worka:entry-bootstrap') : undefined;
if (bootstrap?.portal === true) contextBridge.exposeInMainWorld('workaCloudEntry', { prepare: (input: { origin: string; purpose?: 'checkout' }) => invoke('worka:cloud-prepare', input) });
if (bootstrap?.owner === true) {
  // Preload runs before the page has a documentElement. Only bridge native
  // state here; the page owns the DOM attribute and the toolbar hit regions.
  let fullScreen = bootstrap.fullScreen === true;
  const fullScreenListeners = new Set<(value: boolean) => void>();
  if (process.platform === 'darwin') ipcRenderer.on('worka:full-screen', (_event, value: boolean) => {
    fullScreen = value === true;
    for (const listener of fullScreenListeners) listener(fullScreen);
  });
  contextBridge.exposeInMainWorld('workaWindow', {
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : process.platform === 'win32' ? 'overlay' : 'default',
    isFullScreen: () => fullScreen,
    onFullScreenChange: (listener: (value: boolean) => void) => {
      fullScreenListeners.add(listener);
      return () => { fullScreenListeners.delete(listener); };
    },
    setTitlebarTheme: (scheme: 'light' | 'dark') => ipcRenderer.send('worka:titlebar-theme', scheme),
    exitFullScreen: () => ipcRenderer.send('worka:exit-full-screen'),
  });
  if (bootstrap.current?.connectionId) contextBridge.exposeInMainWorld('__WORKA_OWNER_CLIENT__', bootstrap.current);
  contextBridge.exposeInMainWorld('workaOwner', {
    client: 'desktop',
    cloudEnabled: bootstrap.cloudEnabled,
    remoteConnectionsEnabled: bootstrap.remoteConnectionsEnabled,
    request: (request: unknown) => invoke('worka:owner', request),
    cancel: (requestId: string) => ipcRenderer.send('worka:owner-cancel', requestId),
    onNotification: (callback: (event: { notificationId: string; href?: string; entryUrl: string; connectionId: string }) => void) => { const listener = (_event: unknown, payload: { notificationId: string; href?: string; entryUrl: string; connectionId: string }) => callback(payload); ipcRenderer.on('worka:notification-open', listener); return () => ipcRenderer.removeListener('worka:notification-open', listener); },
  });
}
// Full local maintenance privileges never reach a remote or cloud document.
if (bootstrap?.local === true && window === window.top && location.pathname === '/workbench/') {
  contextBridge.exposeInMainWorld('workaDesktop', {
    call: (method: string, input?: unknown) => invoke('worka:desktop', method, input),
    onNotification: (callback: (event: { notificationId: string; href?: string; entryUrl: string; connectionId: string }) => void) => { const listener = (_event: unknown, payload: { notificationId: string; href?: string; entryUrl: string; connectionId: string }) => callback(payload); ipcRenderer.on('worka:notification-open', listener); return () => ipcRenderer.removeListener('worka:notification-open', listener); },
    onHostUpdate: (callback: () => void) => { const listener = () => callback(); ipcRenderer.on('worka:host-update', listener); return () => ipcRenderer.removeListener('worka:host-update', listener); },
    onUpdates: (callback: () => void) => { const listener = () => callback(); ipcRenderer.on('worka:updates', listener); return () => ipcRenderer.removeListener('worka:updates', listener); },
    onSettings: (callback: () => void) => { const listener = () => callback(); ipcRenderer.on('worka:settings', listener); return () => ipcRenderer.removeListener('worka:settings', listener); },
    onAgentProgress: (callback: (event: { provider: string; percent: number }) => void) => { const listener = (_event: unknown, payload: { provider: string; percent: number }) => callback(payload); ipcRenderer.on('worka:agent-progress', listener); return () => ipcRenderer.removeListener('worka:agent-progress', listener); },
  });
}
