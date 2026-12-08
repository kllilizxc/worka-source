import { normalizeLocale } from '@dsh-workbench/runtime/internal';
import { resolveWorkaLocale } from '../worka-locale';

export const LOCALE_STORAGE_KEY = 'worka:locale';

/** Client-local presentation preference; not persisted in note/business state. */
export function createHostLocaleStore(host: Pick<Window, 'navigator' | 'localStorage' | 'addEventListener' | 'removeEventListener'>) {
  let preference = 'system';
  let hostFallback: string | undefined;
  const readPreference = () => {
    try { preference = host.localStorage.getItem(LOCALE_STORAGE_KEY) || 'system'; } catch { /* Session-only when storage is unavailable. */ }
  };
  readPreference();
  const resolve = () => resolveWorkaLocale(
    preference,
    hostFallback ? [hostFallback] : (host.navigator.languages?.length ? host.navigator.languages : [host.navigator.language]),
  );
  let locale = resolve();
  let snapshot = { locale, preference };
  const listeners = new Set<() => void>();
  const refresh = () => {
    const next = resolve();
    if (next === locale && snapshot.preference === preference) return;
    locale = next;
    snapshot = { locale, preference };
    for (const listener of listeners) listener();
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== LOCALE_STORAGE_KEY) return;
    readPreference();
    refresh();
  };
  const onResume = () => { readPreference(); refresh(); };
  return {
    getSnapshot: () => locale,
    getSelection: () => snapshot,
    getPreference: () => preference,
    setPreference(value: string) {
      const next = value === 'system' ? value : normalizeLocale(value);
      if (!next) throw new Error('Invalid host locale');
      preference = next;
      try { host.localStorage.setItem(LOCALE_STORAGE_KEY, next); } catch { /* Keep the active session usable. */ }
      refresh();
    },
    setHostFallback(value?: string) {
      const normalized = value ? normalizeLocale(value) : undefined;
      if (hostFallback === normalized) return;
      hostFallback = normalized;
      refresh();
    },
    subscribe(listener: () => void) {
      if (!listeners.size) {
        host.addEventListener('storage', onStorage);
        host.addEventListener('languagechange', refresh);
        host.addEventListener('pageshow', onResume);
        onResume();
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          host.removeEventListener('storage', onStorage);
          host.removeEventListener('languagechange', refresh);
          host.removeEventListener('pageshow', onResume);
        }
      };
    },
  };
}

export const browserLocale = typeof window === 'undefined' ? undefined : createHostLocaleStore(window);
