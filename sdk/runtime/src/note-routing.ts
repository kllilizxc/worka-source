/** Host-owned page location. Session suffixes are removed before delivery. */
export interface NoteRouteLocation {
  pathname: string;
  search: string;
  /** Identity of the parent page; opening a session keeps it unchanged. */
  key: string;
  /** Public workbench entry, without bridge credentials or asset tickets. */
  baseHref: string;
}
export interface NoteRouteNavigation { href?: string; replace?: boolean; delta?: number }
export interface WorkbenchHref {
  /** Application address, never an iframe/static asset URL. */
  href: string;
  pageHref: string;
  pathname: string;
  search: string;
  noteId?: string;
  notePath?: string;
  sessionId?: string;
}
const invalid = /[\u0000-\u0020\u007f\\]/;
function segment(value: string): string {
  if (typeof value !== 'string' || !value || /[\u0000-\u001f\u007f]/.test(value)) throw new TypeError('Route identity must be nonempty');
  try { return encodeURIComponent(value).replace(/~/g, '%7E'); }
  catch { throw new TypeError('Route identity must contain valid Unicode'); }
}
function decoded(value: string): string { return decodeURIComponent(value); }
/** Builds a page address. Dynamic IDs in path must be encoded individually. */
export function noteHref(noteId: string, path = '/'): string {
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('#') || /[\u0000-\u001f\u007f\\]/.test(path)) throw new TypeError('Note path must be an absolute note-relative path');
  const href = `/notes/${segment(noteId)}${path}`;
  const parsed = parseWorkbenchHref(href);
  if (!parsed) throw new TypeError('Invalid note path');
  return parsed.href;
}
/** Parse app addresses or a formal http(s) workbench URL. Caller verifies source. */
export function parseWorkbenchHref(input: string, base?: string): WorkbenchHref | null {
  if (typeof input !== 'string' || !input || /[\u0000-\u001f\u007f\\]/.test(input)) return null;
  let href = input;
  try {
    if (/^https?:\/\//i.test(input)) {
      const url = new URL(input);
      if (url.username || url.password || !/\/workbench\/?$/.test(url.pathname) || (url.hash && !url.hash.startsWith('#/'))) return null;
      if (base) {
        const source = new URL(base);
        if (url.origin !== source.origin || url.pathname.replace(/\/$/, '') !== source.pathname.replace(/\/$/, '')) return null;
        for (const key of ['source', 'connection']) if (url.searchParams.get(key) !== source.searchParams.get(key)) return null;
      }
      href = url.hash.slice(1) || '/';
    } else if (input.startsWith('#/')) href = input.slice(1);
    if (!href.startsWith('/') || href.startsWith('//') || href.includes('#')) return null;
    if (invalid.test(href.split('?')[0]!)) return null;
    encodeURI(href); // Reject unpaired Unicode rather than silently replacing it.
    const transport = new URL('https://worka.invalid/');
    transport.hash = href;
    href = transport.hash.slice(1); // Same encoding as the host's real address bar.
    const query = href.indexOf('?');
    const pathname = query < 0 ? href : href.slice(0, query);
    const search = query < 0 ? '' : href.slice(query);
    if (invalid.test(pathname) || /%(?![\da-f]{2})/i.test(href)) return null;
    // Validate Unicode/encoding once. Encoded slashes remain within their segment.
    if (pathname.split('/').some(part => /[\u0000-\u001f\u007f]/.test(decoded(part)) || part === '.' || part === '..')) return null;
    const suffix = /\/~\/session\/([^/]+)\/?$/.exec(pathname);
    let pagePath = suffix ? pathname.slice(0, suffix.index) || '/' : pathname;
    if (/^\/notes\/[^/]+$/.test(pagePath)) pagePath += '/';
    if (pagePath.includes('/~/') || (!suffix && pathname.includes('/~/'))) return null;
    const note = /^\/notes\/([^/]+)(\/.*)?$/.exec(pagePath);
    if (!(pagePath === '/' || note || /^\/(?:connections|executions)\/[^/]+\/?$/.test(pagePath))) return null;
    const noteId = note ? decoded(note[1]!) : undefined;
    const sessionId = suffix ? decoded(suffix[1]!) : undefined;
    if (noteId === '' || sessionId === '' || (noteId && /[\u0000-\u001f\u007f]/.test(noteId)) || (sessionId && /[\u0000-\u001f\u007f]/.test(sessionId))) return null;
    return { href: (suffix ? pathname : pagePath) + search, pageHref: pagePath + search, pathname: pagePath, search,
      ...(noteId === undefined ? {} : { noteId, notePath: (note?.[2] || '/') + search }),
      ...(sessionId === undefined ? {} : { sessionId }) };
  } catch { return null; }
}
/** Return the source-local parent address, even when input was a formal URL. */
export function withoutSession(href: string): string {
  const parsed = parseWorkbenchHref(href);
  if (!parsed) throw new TypeError('Invalid workbench address');
  return parsed.pageHref;
}
export function withSession(href: string, sessionId: string): string {
  const parsed = parseWorkbenchHref(href);
  if (!parsed) throw new TypeError('Invalid workbench address');
  const pathname = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/$/, '');
  const result = `${pathname}/~/session/${segment(sessionId)}${parsed.search}`;
  if (/^https?:\/\//i.test(href)) { const url = new URL(href); url.hash = result; return url.href; }
  return result;
}
/** Rewrite address fields during import; unmigrated sessions have no destination. */
export function remapWorkbenchHref(href: string, maps: { noteIds?: ReadonlyMap<string, string> | Record<string, string>; sessionIds?: ReadonlyMap<string, string> | Record<string, string> }): string {
  if (/^https?:\/\//i.test(href)) return href;
  const parsed = parseWorkbenchHref(href);
  if (!parsed) return href;
  const lookup = (map: ReadonlyMap<string, string> | Record<string, string> | undefined, id: string) => map instanceof Map ? map.get(id) : map && Object.hasOwn(map, id) ? (map as Record<string, string>)[id] : undefined;
  let page = parsed.pageHref;
  if (parsed.noteId) { const id = lookup(maps.noteIds, parsed.noteId); if (id) page = noteHref(id, parsed.notePath); }
  if (!parsed.sessionId) return page;
  const sessionId = lookup(maps.sessionIds, parsed.sessionId);
  if (!sessionId) throw new RangeError('Session was not imported; no destination identity is available');
  return withSession(page, sessionId);
}
