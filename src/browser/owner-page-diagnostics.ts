export type OwnerPageStage = 'head' | 'module' | 'mount-requested' | 'dom' | 'load' | 'settled' | 'conversation-ready' | 'error' | 'rejection' | 'pagehide' | 'pageshow' | 'hidden' | 'visible' | 'offline' | 'online' | 'freeze' | 'resume' | 'authorization-lost';

declare global {
  interface Window { __WORKA_PAGE_DIAGNOSTIC__?: (stage: OwnerPageStage) => void }
}

/** Serialized into the authenticated document before module downloads. Keep this
 * function self-contained, and never inspect messages, URLs or error text. */
export function installOwnerPageDiagnostics() {
  try {
    if (window.__WORKA_PAGE_DIAGNOSTIC__) return;
    const page = Array.from(crypto.getRandomValues(new Uint8Array(8)), x => x.toString(16).padStart(2, '0')).join('');
    const started = performance.now(), sent = new Set<string>();
    const key = 'worka:page-lifecycle';
    let previous: { page: string; stage: string } | undefined;
    try {
      const stored = JSON.parse(sessionStorage.getItem(key) || 'null');
      if (stored && /^[a-f0-9]{16}$/.test(stored.page) && ['head', 'module', 'mount-requested', 'dom', 'load', 'settled', 'conversation-ready', 'error', 'rejection', 'pagehide', 'pageshow', 'hidden', 'visible', 'offline', 'online', 'freeze', 'resume', 'authorization-lost'].includes(stored.stage)) previous = stored;
    } catch { /* Restricted storage must not affect the page. */ }
    let count = 0, errors = 0, leavingForAuthorization = false;
    const send = (stage: OwnerPageStage, errorName?: string, persisted?: boolean) => {
      try {
        if (!leavingForAuthorization) {
          try { sessionStorage.setItem(key, JSON.stringify({ page, stage })); } catch {}
        }
        if (stage === 'authorization-lost') leavingForAuthorization = true;
        const lifecycle = ['pagehide', 'pageshow', 'hidden', 'visible', 'offline', 'online', 'freeze', 'resume'].includes(stage);
        if (count >= 16 || (stage === 'error' || stage === 'rejection' ? errors++ >= 4 : !lifecycle && sent.has(stage))) return;
        sent.add(stage); count++;
        const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
        const body = JSON.stringify({ page, stage, elapsedMs: Math.min(300_000, Math.max(0, Math.round(performance.now() - started))),
          frames: Math.min(256, document.querySelectorAll('iframe').length), nodes: Math.min(100_000, document.querySelectorAll('*').length),
          standalone: matchMedia('(display-mode: standalone)').matches || (navigator as Navigator & {standalone?: boolean}).standalone === true,
          visible: document.visibilityState === 'visible', navigation: ['navigate', 'reload', 'back_forward'].includes(navigation?.type ?? '') ? navigation!.type : 'other',
          ...(errorName === undefined ? {} : { errorName: ['Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'SecurityError', 'AbortError'].includes(errorName) ? errorName : 'other' }),
          ...(persisted === undefined ? {} : { persisted }),
          ...(stage === 'head' && previous ? { previousPage: previous.page, previousStage: previous.stage } : {}),
          ...(stage === 'head' && typeof (document as Document & { wasDiscarded?: boolean }).wasDiscarded === 'boolean' ? { discarded: (document as Document & { wasDiscarded?: boolean }).wasDiscarded } : {}),
        });
        const blob = new Blob([body], { type: 'application/json' });
        if (!navigator.sendBeacon?.('/remote/v1/owner/page-diagnostics', blob)) {
          void fetch('/remote/v1/owner/page-diagnostics', { method: 'POST', credentials: 'same-origin', body: blob, keepalive: true }).catch(() => {});
        }
      } catch { /* Diagnostics cannot break startup or lifecycle handling. */ }
    };
    window.__WORKA_PAGE_DIAGNOSTIC__ = stage => send(stage);
    document.addEventListener('DOMContentLoaded', () => send('dom'), { once: true });
    window.addEventListener('load', () => send('load'), { once: true });
    window.addEventListener('pageshow', event => send('pageshow', undefined, event.persisted));
    window.addEventListener('pagehide', event => send('pagehide', undefined, event.persisted));
    document.addEventListener('visibilitychange', () => send(document.hidden ? 'hidden' : 'visible'));
    document.addEventListener('freeze', () => send('freeze'));
    document.addEventListener('resume', () => send('resume'));
    window.addEventListener('offline', () => send('offline'));
    window.addEventListener('online', () => send('online'));
    window.addEventListener('error', event => send('error', event.error?.name ?? 'other'));
    window.addEventListener('unhandledrejection', event => send('rejection', event.reason?.name ?? 'other'));
    setTimeout(() => send('settled'), 5000);
    send('head');
  } catch { /* Unsupported browser facilities leave startup unchanged. */ }
}

export function markOwnerPage(stage: OwnerPageStage) {
  window.__WORKA_PAGE_DIAGNOSTIC__?.(stage);
}
