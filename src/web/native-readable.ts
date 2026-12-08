import { installNativeHandoffBarrier } from './native-handoff';

/** A read-only lifecycle signal. Native validates the document nonce, origin,
 * connection and target desktop before retiring its previous page. */
interface NativeReadableWindow {
  __WORKA_RECOVERY__?: { desktopId?: string };
  __WORKA_NATIVE_SHELL__?: { generation?: string };
  __WORKA_OWNER_CLIENT__?: { connectionId: string; desktopId?: string };
  webkit?: { messageHandlers?: { workaLifecycle?: { postMessage(value: unknown): unknown }; workaRecovery?: { postMessage(value: unknown): unknown } } };
  addEventListener(type: string, listener: EventListener): void;
  removeEventListener(type: string, listener: EventListener): void;
}
/** Called after the content's React commit, never onload. A hidden preparation
 * WKWebView may not receive animation frames, so its handoff cannot await one. */
export function observeNativeReadable(target: NativeReadableWindow, desktopId: string, connectionId: string): () => void {
  if (typeof window !== 'undefined' && target === window) installNativeHandoffBarrier(window);
  let stopped = false;
  const send = () => {
    if (stopped) return;
    if (target.__WORKA_RECOVERY__) {
      try { void Promise.resolve(target.webkit?.messageHandlers?.workaRecovery?.postMessage({ version: 1, method: 'readable', desktopId })).catch(() => {}); } catch {}
      return;
    }
    const generation = target.__WORKA_NATIVE_SHELL__?.generation;
    const owner = target.__WORKA_OWNER_CLIENT__;
    if (!generation || owner && (owner.connectionId !== connectionId || owner.desktopId && owner.desktopId !== desktopId)) return;
    try {
      // A document can be retired while the native reply is in flight.
      void Promise.resolve(target.webkit?.messageHandlers?.workaLifecycle?.postMessage({ version: 1, method: 'workbench.readable', generation, ...(owner ? { connectionId, desktopId } : {}) })).catch(() => {});
    } catch { /* The replacement document answers its own ready request. */ }
  };
  target.addEventListener('worka-native-ready-request', send);
  send();
  return () => { stopped = true; target.removeEventListener('worka-native-ready-request', send); };
}
