interface NavigationWindow {
  isDestroyed(): boolean;
  loadURL(url: string): Promise<void>;
  webContents: { getURL(): string; stop(): void };
}
/** Cancellation owns the real window load, not just the surrounding JS promise. */
export function createOwnerNavigator(ports: { window(): NavigationWindow; isAdmittedDocument(url: string): boolean; chooserUrl(): string }) {
  let generation = 0;
  return async (url: string, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const window = ports.window(), previous = window.webContents.getURL(), serial = ++generation;
    let cancelled = false;
    const restore = () => {
      if (serial !== generation || window.isDestroyed()) return;
      window.webContents.stop();
      if (ports.isAdmittedDocument(previous)) void window.loadURL(previous).catch(() => {
        if (serial === generation) void window.loadURL(ports.chooserUrl()).catch(() => {});
      });
    };
    const abort = () => { cancelled = true; restore(); };
    signal?.addEventListener('abort', abort, { once: true });
    try { await window.loadURL(url); signal?.throwIfAborted(); }
    catch (error) { if (!cancelled) restore(); throw cancelled ? new Error('桌面切换已取消') : error; }
    finally { signal?.removeEventListener('abort', abort); }
  };
}
