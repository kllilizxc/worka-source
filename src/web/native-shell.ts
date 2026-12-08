import { ui } from './ui-copy';
import type { MascotState } from '../owner-desktop-contract';
/** Presentation marker only. Native validates frame, origin and path separately. */
declare global {
  interface Window {
    __WORKA_NATIVE_SHELL__?: {
      readonly version: 1; readonly personalMenu: 'web'; readonly generation?: string;
      readonly notificationTextReply?: true; readonly mascotMiniWindow?: true;
    };
    webkit?: { messageHandlers?: { workaMobile?: { postMessage(body: NativeDeviceRequest): Promise<unknown> }; workaLifecycle?: { postMessage(body: unknown): Promise<unknown> } } };
  }
}

export interface NativeNotificationPayload {
  id: string;
  occurrenceId: string;
  desktopId?: string;
  title: string;
  body: string;
  href?: string;
  replySessionId?: string;
}

export interface NativeNotificationSeed {
  id: string;
  occurrenceId: string;
}

export type NativeMiniWindowMode = 'smart' | 'always' | 'off';
export type NativeMiniWindowActivityState = 'needs-attention' | 'working' | 'unread' | 'idle';

export interface NativeMiniWindowSnapshot {
  mascot?: MascotState;
  desktopId?: string;
  desktopName?: string;
  state: NativeMiniWindowActivityState;
  headline: string;
  detail: string;
  runningCount: number;
  todoCount: number;
  online: boolean;
  targetHref?: string;
  notificationId?: string;
}

export interface NativeMiniWindowState {
  readonly supported: boolean;
  readonly active: boolean;
  readonly armed: boolean;
  readonly pinned: boolean;
  readonly mode: NativeMiniWindowMode;
}

export type NativeDeviceCommand = 'openAccount' | 'openSettings' | 'openTasks';
type NativeDeviceRequest =
  | { method: 'getClientInfo' }
  | { method: NativeDeviceCommand }
  | { method: 'toggleMiniWindow' }
  | { method: 'setMiniWindowMode'; mode: NativeMiniWindowMode }
  | { method: 'syncMiniWindow'; snapshot: NativeMiniWindowSnapshot }
  | { method: 'setAppearance'; appearance: 'system' | 'light' | 'dark' }
  | { method: 'deliverNotification'; notification: NativeNotificationPayload }
  | { method: 'seedNotifications'; notifications: NativeNotificationSeed[] }
  | { method: 'clearNotifications'; ids: string[] };

export const nativeDeviceMenu = typeof window !== 'undefined'
  && window.__WORKA_NATIVE_SHELL__?.version === 1
  && window.__WORKA_NATIVE_SHELL__.personalMenu === 'web'
  && !!window.webkit?.messageHandlers?.workaMobile;

if (nativeDeviceMenu && typeof document !== 'undefined') document.documentElement.dataset.workaShell = 'ios';

let currentMiniWindowState: NativeMiniWindowState = {
  supported: false,
  active: false,
  armed: false,
  pinned: false,
  mode: 'smart',
};
const miniWindowListeners = new Set<() => void>();
let clientInfoLoaded = false;

function applyMiniWindowRecord(raw: unknown): void {
  if (!raw || typeof raw !== 'object') return;
  const record = raw as Record<string, unknown>;
  if (typeof record.miniWindowSupported !== 'boolean') return;
  const mode: NativeMiniWindowMode = record.miniWindowMode === 'always' || record.miniWindowMode === 'off'
    ? record.miniWindowMode
    : 'smart';
  const next: NativeMiniWindowState = {
    supported: record.miniWindowSupported,
    active: record.miniWindowActive === true,
    armed: record.miniWindowArmed === true,
    pinned: record.miniWindowPinned === true,
    mode,
  };
  if (
    currentMiniWindowState.supported === next.supported
    && currentMiniWindowState.active === next.active
    && currentMiniWindowState.armed === next.armed
    && currentMiniWindowState.pinned === next.pinned
    && currentMiniWindowState.mode === next.mode
  ) {
    return;
  }
  currentMiniWindowState = next;
  for (const listener of miniWindowListeners) listener();
}

function ensureMiniWindowObserver(): void {
  if (!nativeDeviceMenu || clientInfoLoaded || typeof window === 'undefined') return;
  clientInfoLoaded = true;
  window.addEventListener('worka-mini-window-state', event => {
    applyMiniWindowRecord((event as CustomEvent).detail);
  });
  void window.webkit?.messageHandlers?.workaMobile?.postMessage({ method: 'getClientInfo' })
    .then(applyMiniWindowRecord)
    .catch(() => {});
}

export function getNativeMiniWindowState(): NativeMiniWindowState {
  ensureMiniWindowObserver();
  return currentMiniWindowState;
}

export function subscribeNativeMiniWindowState(listener: () => void): () => void {
  ensureMiniWindowObserver();
  miniWindowListeners.add(listener);
  return () => { miniWindowListeners.delete(listener); };
}

export async function toggleNativeMiniWindow(): Promise<NativeMiniWindowState> {
  if (!nativeDeviceMenu) throw new Error(ui('当前客户端没有设备设置入口'));
  const reply = await window.webkit!.messageHandlers!.workaMobile!.postMessage({ method: 'toggleMiniWindow' });
  applyMiniWindowRecord(reply);
  if (!reply || typeof reply !== 'object' || !('miniWindowSupported' in reply)) {
    throw new Error(ui('小窗没有打开，请重试'));
  }
  return currentMiniWindowState;
}

export function postNativeMiniWindowSync(snapshot: NativeMiniWindowSnapshot): void {
  if (!nativeDeviceMenu) return;
  const bridge = window.webkit?.messageHandlers?.workaMobile;
  if (!bridge) return;
  void bridge.postMessage({ method: 'syncMiniWindow', snapshot }).catch(() => {});
}

/** Keep status-bar contrast aligned with Web themes; system releases the native override. */
export function syncNativeAppearance(appearance: 'system' | 'light' | 'dark'): void {
  if (!nativeDeviceMenu) return;
  // Older native shells may not support this presentation-only method.
  void window.webkit!.messageHandlers!.workaMobile!.postMessage({ method: 'setAppearance', appearance }).catch(() => {});
}

export async function openNativeDeviceSurface(method: NativeDeviceCommand): Promise<void> {
  if (!nativeDeviceMenu) throw new Error(ui('当前客户端没有设备设置入口'));
  const reply = await window.webkit!.messageHandlers!.workaMobile!.postMessage({ method });
  if (!reply || typeof reply !== 'object' || !('opened' in reply) || reply.opened !== true) throw new Error(ui('设备设置没有打开，请重试'));
}

export function postNativeNotificationSync(batch: {
  seed: NativeNotificationSeed[];
  deliver: NativeNotificationPayload[];
  clear: string[];
}): void {
  if (!nativeDeviceMenu) return;
  const bridge = window.webkit?.messageHandlers?.workaMobile;
  if (!bridge) return;
  if (batch.seed.length > 0) {
    void bridge.postMessage({ method: 'seedNotifications', notifications: batch.seed.slice(0, 128) }).catch(() => {});
  }
  for (const notification of batch.deliver) {
    void bridge.postMessage({ method: 'deliverNotification', notification }).catch(() => {});
  }
  if (batch.clear.length > 0) {
    void bridge.postMessage({ method: 'clearNotifications', ids: batch.clear.slice(0, 128) }).catch(() => {});
  }
}
