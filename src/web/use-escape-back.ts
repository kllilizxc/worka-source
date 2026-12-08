import { useLayoutEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { parseWorkbenchHref } from '@dsh-workbench/runtime';
import { DESKTOP_RETURN_EVENT, dispatchDesktop, dispatchEscape, escapeLayer, LayerBackGuard, topEscapeEntry, type EscapeEntry } from './escape-navigation';
import { installEscapePress } from '../escape-press';
import type { WorkbenchHistory } from './workbench-history';
export { escapeLayer } from './escape-navigation';

declare global { interface Window { workaWindow?: { readonly titleBarStyle?: 'hiddenInset' | 'overlay' | 'default'; setTitlebarTheme?(scheme: 'light' | 'dark'): void; exitFullScreen(): void } } }

const entries: EscapeEntry[] = [];
const layerObservers = new Set<() => void>();
export function subscribeEscapeLayers(listener: () => void) {
  layerObservers.add(listener);
  return () => { layerObservers.delete(listener); };
}
function layersChanged() { for (const listener of layerObservers) listener(); }
export function hasEscapeLayerAbove(priority: number) {
  return entries.some(entry => entry.priority > priority);
}
// Several native dialogs can be open; focus belongs to the top-layer owner.
const topModal = () => document.activeElement?.closest('dialog:modal') ?? document.querySelector('dialog:modal');
const handleEscape = (event: KeyboardEvent) => {
  const modal = topModal();
  dispatchEscape(event, entries, modal);
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (entries.length || modal || !window.workaWindow) return;
  event.preventDefault();
  if (!event.repeat) window.workaWindow.exitFullScreen();
};

/** Iframe bridges have already resolved a tap; do not start a second physical press. */
export function dispatchEscapeBack() { handleEscape(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })); }
let desktopReturn: (() => unknown) | undefined;
export function registerDesktopReturn(callback: () => unknown) {
  desktopReturn = callback;
  return () => { if (desktopReturn === callback) desktopReturn = undefined; };
}
export function returnToDesktop() {
  window.dispatchEvent(new Event(DESKTOP_RETURN_EVENT));
  return dispatchDesktop(entries, () => desktopReturn?.());
}

/* Touch screens and narrow windows have no Escape key: their Back steps out of the same layers. Wide desktop windows keep
   Back for the browser. */
const BACK_QUERY = '(pointer: coarse), (max-width: 768px)';
let backGuard: LayerBackGuard | undefined;
let backMedia: MediaQueryList | undefined;
let routeHistory: WorkbenchHistory | undefined;
let stopRouteHistory: (() => void) | undefined;
let guardScheduled = false;
const backWanted = () => entries.length > 0 && (backMedia?.matches ?? false);
const routeLayerWanted = () => {
  if (!backWanted()) return false;
  const top = topEscapeEntry(entries, topModal());
  if (!top) return false;
  // An in-place subpage needs a guard even when its enclosing route was visited.
  if (top.localBack || !routeHistory?.hasPreviousPage()) return true;
  if (top.priority === escapeLayer.detail) {
    // A detail on the desktop is an overlay. Routed details already have a Back entry.
    const route = parseWorkbenchHref(routeHistory.getSnapshot().pageHref);
    return !route || route.pathname === '/';
  }
  return !(top.priority === escapeLayer.conversation && routeHistory.hasPreviousSessionParent());
};
/** App installs the sole document history owner; standalone previews keep the layer fallback. */
export function registerWorkbenchHistory(owner: WorkbenchHistory) {
  routeHistory = owner;
  stopRouteHistory?.();
  stopRouteHistory = owner.subscribe(scheduleBackGuard);
  scheduleBackGuard();
  return () => {
    if (routeHistory !== owner) return;
    stopRouteHistory?.(); stopRouteHistory = undefined;
    owner.setLayer(false);
    routeHistory = undefined;
  };
}
/** Coalesce a layer handoff, but arm before the next browser Back event. */
function scheduleBackGuard() {
  if ((!backGuard && !routeHistory) || guardScheduled) return;
  guardScheduled = true;
  queueMicrotask(() => {
    guardScheduled = false;
    syncBackGuard();
  });
}
function syncBackGuard() {
  // Private or sandboxed history must not break the layers themselves.
  try {
    if (routeHistory) routeHistory.setLayer(routeLayerWanted(), () => {
      // Apply the close and re-arm for any remaining layer before the next Back.
      flushSync(stepBack);
      syncBackGuard();
    });
    else backGuard?.sync(backWanted());
  } catch { /* Back keeps its browser meaning. */ }
}
/** One step out of the top layer, for gestures that mean what Escape means (Back, a swipe down on a sheet). */
export function stepBack() { topEscapeEntry(entries, topModal())?.back(); }
const handleBack = () => {
  if (routeHistory) return; // WorkbenchHistory handles page traversal and temporary layers together.
  let close = false;
  try { close = backGuard?.popped(backWanted()) ?? false; } catch { /* Same as above. */ }
  if (close) stepBack();
  // A refused close (unsaved edits) leaves its layer open, so it needs a fresh guard.
  scheduleBackGuard();
};

let listeners = 0;
let stopEscapePress: (() => void) | undefined;
/** Keep the home-page fallback alive even after the last visible layer closes. */
export function installEscapeNavigation() {
  if (listeners++ === 0) {
    stopEscapePress = installEscapePress(window, returnToDesktop);
    window.addEventListener('keydown', handleEscape);
    backGuard ??= new LayerBackGuard(window.history, window.location);
    window.addEventListener('popstate', handleBack);
    backMedia = window.matchMedia?.(BACK_QUERY);
    backMedia?.addEventListener?.('change', scheduleBackGuard);
    // A reload can start on a guard left by the previous page: take it off.
    scheduleBackGuard();
  }
  return () => {
    if (--listeners === 0) {
      stopEscapePress?.(); stopEscapePress = undefined;
      backMedia?.removeEventListener?.('change', scheduleBackGuard);
      backMedia = undefined;
      window.removeEventListener('keydown', handleEscape); window.removeEventListener('popstate', handleBack);
    }
  };
}

/** SearchField consumes Escape to clear/blur. Host searches follow the same
 * visible-layer navigation as the rest of the shell instead. */
export function searchEscapeCapture(event: ReactKeyboardEvent<HTMLInputElement>) {
  if (event.defaultPrevented) return;
  handleEscape(event.nativeEvent);
  if (event.nativeEvent.defaultPrevented) {
    event.preventDefault();
    event.stopPropagation();
  }
}

/** Register only visible surfaces. Callback changes must not reorder the layers. */
export function useEscapeBack(active: boolean, priority: number, back: () => unknown, element?: RefObject<HTMLElement | null>, desktop?: () => unknown, localBack = false) {
  const handlers = useRef({ back, desktop, localBack });
  useLayoutEffect(() => {
    const changed = handlers.current.localBack !== localBack;
    handlers.current = { back, desktop, localBack };
    if (active && changed) scheduleBackGuard();
  });
  useLayoutEffect(() => {
    if (!active) return;
    const entry: EscapeEntry = {
      priority, back: () => handlers.current.back(), desktop: () => (handlers.current.desktop ?? handlers.current.back)(),
      element: () => element?.current ?? null,
      get localBack() { return handlers.current.localBack; },
    };
    const opener = document.activeElement;
    entries.push(entry); layersChanged();
    const stop = installEscapeNavigation();
    scheduleBackGuard();
    return () => {
      entries.splice(entries.indexOf(entry), 1); layersChanged();
      scheduleBackGuard();
      stop();
      queueMicrotask(() => {
        if (document.activeElement === document.body && opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
      });
    };
  }, [active, priority, element]);
}
