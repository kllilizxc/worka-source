import { WORKBENCH_ONLINE_NAVIGATION } from '../workbench-bootstrap';

export type StartupPhase = 'starting' | 'cached' | 'online' | 'offline' | 'blocked';
export interface StartupState { phase: StartupPhase; message?: string; pairingRequired?: boolean; failure?: 'network' | 'authorization' | 'identity' | 'version' }

// Existing embedded hosts can still supply their bootstrap before importing the
// application. The static entry explicitly enters starting before any API loads.
let state: StartupState = { phase: 'online' };
let retry: () => Promise<void> = async () => {};
const listeners = new Set<() => void>();
export const getStartupState = () => state;
export const subscribeStartup = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const isWorkbenchOnline = () => state.phase === 'online';
export function setStartupState(next: StartupState) {
  if (state.phase === next.phase && state.message === next.message && state.pairingRequired === next.pairingRequired && state.failure === next.failure) return;
  state = next;
  for (const listener of listeners) listener();
}
export function setStartupRetry(value: () => Promise<void>) { retry = value; }
export function retryStartup() { return retry(); }

/** Ask the active worker for current HTML even if another tab holds its
 * generation open. Keep the desktop and note route in the new page. */
export function reloadOnlineWorkbench() {
  if (!navigator.serviceWorker?.controller) {
    location.reload();
    return;
  }
  const url = new URL(location.href);
  url.searchParams.set(WORKBENCH_ONLINE_NAVIGATION, '1');
  location.replace(url.href);
}
