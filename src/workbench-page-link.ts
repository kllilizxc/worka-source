import { parseWorkbenchHref } from '@dsh-workbench/runtime';

/** Full links are internal only in the same authenticated source document. */
export function internalWorkbenchLink(href: string, documentHref: string) {
  href = href.trim();
  // Models have historically emitted these informal addresses. Only the
  // reserved Worka pseudo-host is accepted as an alias for this document.
  if (/^https?:\/\/worka\.local(?::\d+)?\//i.test(href)) {
    try {
      const url = new URL(href);
      href = url.hash.startsWith('#/') ? url.hash : url.pathname;
    } catch { return null; }
  }
  if (href.startsWith('#/')) href = href.slice(1);
  href = href.replace(/^\/workbench(?=\/notes\/)/, '');
  href = href.replace(/^(\/notes\/[^/]+)\/view\/?$/, '$1/');
  href = href.replace(/^\/(?:sessions|session)\/([^/?]+)\/?$/, '/~/session/$1');
  if (/^https?:/i.test(href)) {
    let target: URL, current: URL;
    try { target = new URL(href); current = new URL(documentHref); } catch { return null; }
    if (target.origin !== current.origin || target.pathname.replace(/\/$/, '') !== current.pathname.replace(/\/$/, '')) return null;
    for (const key of ['connection', 'source']) if (target.searchParams.get(key) !== current.searchParams.get(key)) return null;
    return parseWorkbenchHref(target.hash.slice(1) || '/');
  }
  return parseWorkbenchHref(href);
}

export function workbenchPageUrl(href: string, documentHref: string) {
  const route = internalWorkbenchLink(href, documentHref);
  if (!route) return null;
  const url = new URL(documentHref);
  for (const key of [...url.searchParams.keys()]) if (/token|ticket|authorization/i.test(key)) url.searchParams.delete(key);
  url.hash = route.href === '/' ? '' : route.href;
  return url.href;
}

const WORKBENCH_ROUTE_SHAPE = /^(?:#\/|\/(?:workbench|notes|sessions?|~|connections|executions)(?:\/|$)|https?:\/\/(?:worka\.local(?::\d+)?(?:\/|$)|[^/]+\/(?:workbench(?:\/|$)|sessions?\/|notes\/)))/i;

/** Addresses that look like Worka routes but cannot be resolved in this source. */
export function unopenableWorkbenchLink(href: string, documentHref: string) {
  const trimmed = href.trim();
  return WORKBENCH_ROUTE_SHAPE.test(trimmed) && !internalWorkbenchLink(trimmed, documentHref);
}
