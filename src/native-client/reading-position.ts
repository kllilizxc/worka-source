import type { NativePresentation } from './presentation';

export const HOME_EXIT_BOTTOM_THRESHOLD = 180;

const SCROLL_INTENT_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);

function findSessionSurface(
  document: Document | undefined,
  sessionId: string | undefined,
  allowFallback = false,
): { surface: HTMLElement; scroller: HTMLElement } | undefined {
  if (!document || !sessionId) return undefined;
  let matched: { surface: HTMLElement; scroller: HTMLElement } | undefined;
  for (const surface of document.querySelectorAll<HTMLElement>('[data-conversation-session]')) {
    if (surface.dataset.conversationSession !== sessionId) continue;
    const scroller = surface.querySelector<HTMLElement>(':scope > [data-conversation-scroll]');
    if (!scroller) continue;
    if (!surface.closest('[data-worka-history-owner]:not([data-worka-history-current])')
      && !surface.closest('[data-worka-history-readonly]')) {
      return { surface, scroller };
    }
    matched = { surface, scroller };
  }
  if (matched) return matched;
  if (allowFallback && !document.querySelector('[data-worka-history-deck], [data-conversation-session]')) {
    const scroller = document.querySelector<HTMLElement>('[data-worka-embedded] [data-conversation-scroll]');
    if (scroller) return { surface: scroller.parentElement ?? scroller, scroller };
  }
  return undefined;
}

export function isNearNativeReadingBottom(
  scroller: Pick<HTMLElement, 'scrollTop' | 'scrollHeight' | 'clientHeight'>,
  threshold = HOME_EXIT_BOTTOM_THRESHOLD,
): boolean {
  const floor = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  return floor - scroller.scrollTop <= threshold;
}

/** Finish the native scroll sample before a Worka navigation or geometry change.
 * DSH owns semantic anchors and per-session memory; this only delivers the standard
 * scrollend event to its public scrollport, before its listeners are detached.
 */
export function settleNativeReading(document: Document | undefined, sessionId: string | undefined): void {
  if (!document || !sessionId) return;
  const EventClass = document.defaultView?.Event;
  if (!EventClass) return;
  for (const surface of document.querySelectorAll<HTMLElement>('[data-conversation-session]')) {
    if (surface.closest('[data-worka-history-readonly]')) continue;
    if (surface.dataset.conversationSession !== sessionId) continue;
    const scroller = surface.querySelector<HTMLElement>(':scope > [data-conversation-scroll]');
    scroller?.dispatchEvent(new EventClass('scrollend'));
  }
}

export function snapNativeReadingToBottom(
  document: Document | undefined,
  sessionId: string | undefined,
  allowFallback = false,
): boolean {
  const target = findSessionSurface(document, sessionId, allowFallback);
  if (!target) return false;
  const { surface, scroller } = target;
  const button = surface.querySelector<HTMLButtonElement>('[class*="_toBottomSlot"] > button[class*="_toBottom"]');
  if (!button && scroller.clientHeight <= 0 && scroller.scrollHeight <= 0) return false;
  if (button) button.click();
  const floor = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  const EventClass = document?.defaultView?.Event;
  if (Math.abs(floor - scroller.scrollTop) > 0.5) {
    scroller.scrollTop = floor;
    if (EventClass) scroller.dispatchEvent(new EventClass('scroll'));
  }
  if (!button && EventClass) scroller.dispatchEvent(new EventClass('scrollend'));
  return true;
}

/** When Home exits within HOME_EXIT_BOTTOM_THRESHOLD of the bottom, restore native
 * tail-follow once hidden and upon re-entry so returning to Home lands at the latest. */
export function observeHomeReadingPosition(document: Document, state: NativePresentation): () => void {
  const win = document.defaultView;
  const html = document.documentElement;
  const followOnReenter = new Set<string>();
  let hiddenSnap: { sessionId: string; cancel: () => void } | undefined;
  let enterVerify: { sessionId: string; cancel: () => void } | undefined;
  let disposed = false;

  const cancelHiddenSnap = (sessionId?: string) => {
    if (!hiddenSnap || (sessionId !== undefined && hiddenSnap.sessionId !== sessionId)) return;
    hiddenSnap.cancel();
    hiddenSnap = undefined;
  };

  const cancelEnterVerify = (sessionId?: string) => {
    if (!enterVerify || (sessionId !== undefined && enterVerify.sessionId !== sessionId)) return;
    enterVerify.cancel();
    enterVerify = undefined;
  };

  const scheduleHiddenSnap = (sessionId: string) => {
    cancelHiddenSnap();
    if (!win) {
      snapNativeReadingToBottom(document, sessionId, state.getSelectedSessionId() === sessionId);
      return;
    }
    let observer: MutationObserver | undefined;
    let raf = 0;
    const cleanup = () => {
      if (raf) win.cancelAnimationFrame(raf);
      raf = 0;
      observer?.disconnect();
      observer = undefined;
    };
    const commit = () => {
      if (disposed || !followOnReenter.has(sessionId) || state.getExpandedSessionId() === sessionId) {
        cleanup();
        if (hiddenSnap?.sessionId === sessionId) hiddenSnap = undefined;
        return;
      }
      if (html.hasAttribute('data-worka-reading-moving') || html.hasAttribute('data-worka-reveal-moving')) return;
      cleanup();
      if (hiddenSnap?.sessionId === sessionId) hiddenSnap = undefined;
      snapNativeReadingToBottom(document, sessionId, state.getSelectedSessionId() === sessionId);
    };
    hiddenSnap = { sessionId, cancel: cleanup };
    raf = win.requestAnimationFrame(() => {
      raf = 0;
      if (disposed || hiddenSnap?.sessionId !== sessionId) return;
      if (!html.hasAttribute('data-worka-reading-moving') && !html.hasAttribute('data-worka-reveal-moving')) {
        commit();
        return;
      }
      if (typeof win.MutationObserver !== 'function') {
        commit();
        return;
      }
      observer = new win.MutationObserver(commit);
      observer.observe(html, { attributes: true, attributeFilter: ['data-worka-reading-moving', 'data-worka-reveal-moving'] });
    });
  };

  const scheduleEnterVerify = (sessionId: string) => {
    cancelEnterVerify();
    if (!win) return;
    let raf1 = 0;
    let raf2 = 0;
    const abortOnIntent = (event: Event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('[data-conversation-region="composer"]')) return;
      if (event.type === 'keydown' && (!(event instanceof win.KeyboardEvent) || !SCROLL_INTENT_KEYS.has(event.key))) return;
      cancelEnterVerify(sessionId);
    };
    const cleanup = () => {
      if (raf1) win.cancelAnimationFrame(raf1);
      if (raf2) win.cancelAnimationFrame(raf2);
      raf1 = 0;
      raf2 = 0;
      document.removeEventListener('wheel', abortOnIntent, true);
      document.removeEventListener('touchmove', abortOnIntent, true);
      document.removeEventListener('pointerdown', abortOnIntent, true);
      document.removeEventListener('keydown', abortOnIntent, true);
    };
    document.addEventListener('wheel', abortOnIntent, { capture: true, passive: true });
    document.addEventListener('touchmove', abortOnIntent, { capture: true, passive: true });
    document.addEventListener('pointerdown', abortOnIntent, { capture: true, passive: true });
    document.addEventListener('keydown', abortOnIntent, { capture: true, passive: true });
    enterVerify = { sessionId, cancel: cleanup };
    const verify = () => {
      if (disposed || enterVerify?.sessionId !== sessionId || state.getExpandedSessionId() !== sessionId) return;
      snapNativeReadingToBottom(document, sessionId, state.getSelectedSessionId() === sessionId);
    };
    raf1 = win.requestAnimationFrame(() => {
      raf1 = 0;
      verify();
      if (disposed || enterVerify?.sessionId !== sessionId) return;
      raf2 = win.requestAnimationFrame(() => {
        raf2 = 0;
        verify();
        cancelEnterVerify(sessionId);
      });
    });
  };

  const unsubscribe = state.observeSessionLifecycle({
    onExit(sessionId, reason) {
      cancelEnterVerify(sessionId);
      if (!state.isHomeSession(sessionId)) {
        followOnReenter.delete(sessionId);
        cancelHiddenSnap(sessionId);
        return;
      }
      const allowFallback = state.getSelectedSessionId() === sessionId;
      const target = findSessionSurface(document, sessionId, allowFallback);
      if (target && (target.scroller.clientHeight > 0 || target.scroller.scrollHeight > 0)) {
        if (isNearNativeReadingBottom(target.scroller)) followOnReenter.add(sessionId);
        else followOnReenter.delete(sessionId);
      }
      if (followOnReenter.has(sessionId)) {
        if (reason === 'binding') {
          cancelHiddenSnap(sessionId);
          snapNativeReadingToBottom(document, sessionId, allowFallback);
        } else {
          scheduleHiddenSnap(sessionId);
        }
      } else {
        cancelHiddenSnap(sessionId);
        settleNativeReading(document, sessionId);
      }
    },
    onDepart(sessionId) {
      cancelHiddenSnap(sessionId);
      if (state.isHomeSession(sessionId) && followOnReenter.has(sessionId)) {
        snapNativeReadingToBottom(document, sessionId, state.getSelectedSessionId() === sessionId);
      }
    },
    onEnter(sessionId) {
      cancelHiddenSnap(sessionId);
      if (!state.isHomeSession(sessionId) || !followOnReenter.has(sessionId)) return;
      const allowFallback = state.getSelectedSessionId() === sessionId;
      const snapped = snapNativeReadingToBottom(document, sessionId, allowFallback);
      const hasDeck = Boolean(document.querySelector('[data-worka-history-deck]'));
      const presented = !hasDeck || state.getSnapshot().historySessionId === sessionId;
      if (snapped && presented) {
        followOnReenter.delete(sessionId);
        scheduleEnterVerify(sessionId);
      }
    },
  });

  return () => {
    disposed = true;
    unsubscribe();
    cancelHiddenSnap();
    cancelEnterVerify();
    followOnReenter.clear();
  };
}
