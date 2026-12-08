import { randomUUID } from 'node:crypto';
import type { CoreStore } from './core/store';
import { notificationHref } from './author-notifications';

export type NavigationRequest = { requestId: string; href: string; issuedAt: number; desktopId?: string };
type Channel = { latest: NavigationRequest | null; listeners: Set<() => void> };
const channels = new WeakMap<CoreStore, Channel>();
function channel(core: CoreStore): Channel {
  let value = channels.get(core);
  if (!value) { value = { latest: null, listeners: new Set() }; channels.set(core, value); }
  return value;
}
/** One ephemeral slot per source. Pages ignore requests issued before they mounted or for other desktops. */
export function requestNavigation(core: CoreStore, href: string, desktopId?: string): NavigationRequest {
  const request: NavigationRequest = { requestId: randomUUID(), href: notificationHref(href), issuedAt: Date.now(), ...(desktopId ? { desktopId } : {}) };
  const current = channel(core); current.latest = request;
  for (const listener of [...current.listeners]) listener();
  return request;
}
export function navigationRequestResource(core: CoreStore) {
  return {
    version: '1',
    load: async () => channel(core).latest,
    subscribe: (_input: unknown, invalidate: () => void) => { const current = channel(core); current.listeners.add(invalidate); return () => { current.listeners.delete(invalidate); }; },
  };
}
