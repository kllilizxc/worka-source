interface PwaPage {
  __WORKA_NATIVE_SHELL__?: unknown;
  __WORKA_RECOVERY__?: unknown;
  workaDesktop?: unknown;
}

let activeRegistration: ServiceWorkerRegistration | undefined;

export function getWorkbenchPwaRegistration() {
  return activeRegistration;
}

/** Check for a newer Service Worker and, when safe (idle page with no active
 * editing), retire a superseded registration without worker-side skipWaiting so
 * iOS Home Screen WebClips load the fresh shell cleanly on reload. */
export async function syncWorkbenchPwaUpdate(
  canActivateNow: () => boolean,
  browser: Pick<Navigator, 'serviceWorker'> | undefined = typeof navigator === 'undefined' ? undefined : navigator,
): Promise<boolean> {
  const reg = activeRegistration ?? (await browser?.serviceWorker?.getRegistration?.('/workbench/').catch(() => undefined));
  if (!reg) return false;
  activeRegistration = reg;
  try { await reg.update?.(); } catch {}
  const retireIfWaiting = async (worker: ServiceWorker | null | undefined) => {
    if (!worker || !canActivateNow()) return false;
    try {
      const removed = await reg.unregister?.();
      if (removed && activeRegistration === reg) activeRegistration = undefined;
      return Boolean(removed);
    } catch { return false; }
  };
  if (await retireIfWaiting(reg.waiting)) return true;
  const installing = reg.installing;
  if (installing) {
    installing.addEventListener?.('statechange', () => {
      if (installing.state === 'installed') void retireIfWaiting(reg.waiting ?? installing);
    });
  }
  return false;
}

/** Retire an active/waiting /workbench/ Service Worker before swapping to a newer
 * online shell so subsequent normal navigations do not keep hitting stale cache. */
export async function retireStaleWorkbenchPwa(
  browser: Pick<Navigator, 'serviceWorker'> | undefined = typeof navigator === 'undefined' ? undefined : navigator,
): Promise<boolean> {
  const reg = activeRegistration ?? (await browser?.serviceWorker?.getRegistration?.('/workbench/').catch(() => undefined));
  if (!reg) return false;
  try {
    const removed = await Promise.race([
      Promise.resolve(reg.unregister?.()),
      new Promise<boolean>(resolve => setTimeout(() => resolve(false), 400)),
    ]);
    if (removed && activeRegistration === reg) activeRegistration = undefined;
    return Boolean(removed);
  } catch {
    return false;
  }
}

/** Native containers ship the same startup files themselves. Registration is
 * opportunistic and must never delay mounting content or online bootstrap. */
export async function registerWorkbenchPwa(
  page: PwaPage = window as PwaPage,
  browser: Pick<Navigator, 'serviceWorker' | 'storage'> = navigator,
  location: Pick<Location, 'protocol' | 'hostname' | 'pathname'> = window.location,
): Promise<ServiceWorkerRegistration | undefined> {
  if (page.__WORKA_NATIVE_SHELL__ || page.__WORKA_RECOVERY__ || page.workaDesktop || !browser.serviceWorker
    || !/^\/workbench(?:\/|$)/.test(location.pathname)
    || !(location.protocol === 'https:' || location.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname))) return;
  try {
    const registration = await browser.serviceWorker.register('/workbench/service-worker.js', {
      scope: '/workbench/', updateViaCache: 'none',
    });
    activeRegistration = registration;
    // Safari may grant persistence for a Home Screen app. A refusal changes no
    // startup behavior; individual durable writes still report their outcome.
    void browser.storage?.persist?.().catch(() => false);
    return registration;
  } catch {
    // An interrupted first download leaves online use available; the next
    // opening retries installation. Never claim offline readiness here.
    return;
  }
}
