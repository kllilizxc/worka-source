import { useCallback, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Router, Routes, Route, createPath, useInRouterContext, type Navigator, type To } from 'react-router';
import { noteHref, parseWorkbenchHref, type IframeRuntimeBridge, type NoteRouteLocation, type Runtime } from '@dsh-workbench/runtime/view';

type RouteContext = { route?: NoteRouteLocation };
const subscribe = (listener: () => void) => {
  globalThis.addEventListener?.('dsh-note-route', listener);
  return () => globalThis.removeEventListener?.('dsh-note-route', listener);
};
function publicHref(baseHref: string, path: string) {
  if (!baseHref) return path;
  const url = new URL(baseHref);
  for (const key of [...url.searchParams.keys()]) if (/token|ticket|authorization/i.test(key)) url.searchParams.delete(key);
  url.hash = path;
  return url.href;
}
function navigationHref(baseHref: string, path: string) {
  // React Router turns same-origin absolute Links into pathname/search/hash
  // before calling this navigator. Restore the host entry before parsing its
  // hash route; the source query and official entry must still match.
  if (!baseHref || !path.startsWith('/') || path.startsWith('//') || !path.includes('#')) return path;
  // A connected note can be served from a different origin than the public
  // workbench. Router stripped its iframe origin, so restore that exact origin.
  try { return parseWorkbenchHref(new URL(path, globalThis.location?.href ?? baseHref).href, baseHref)?.href ?? path; }
  catch { return path; }
}
/** Connects standard React Router to the host; the iframe owns no browser history. */
export function NoteRouter({ runtime, bridge, children }: { runtime: Runtime; bridge?: IframeRuntimeBridge; children: ReactNode }) {
  const inherited = useInRouterContext();
  const [local, setLocal] = useState<NoteRouteLocation>(() => ({ pathname: noteHref(runtime.note.id), search: '', key: 'root', baseHref: '' }));
  const read = useCallback(() => (globalThis as { __DSH_WORKBENCH_CONTEXT__?: RouteContext }).__DSH_WORKBENCH_CONTEXT__?.route ?? local, [local]);
  const route = useSyncExternalStore(subscribe, read, read);
  const navigator = useMemo<Navigator>(() => {
    const navigate = (to: To, replace: boolean) => {
      const href = navigationHref(route.baseHref, typeof to === 'string' ? to : createPath(to));
      if (bridge) { void bridge.request('ui.navigate', { href, replace }).catch(error => console.error('Note navigation failed', error)); return; }
      // Isolated previews/tests use a controlled location, never iframe history.
      const parsed = parseWorkbenchHref(href);
      if (parsed) setLocal(current => ({ ...current, pathname: parsed.pathname, search: parsed.search, key: String(Number(current.key) + 1 || 1) }));
    };
    return {
      createHref: to => publicHref(route.baseHref, navigationHref(route.baseHref, typeof to === 'string' ? to : createPath(to))),
      go: delta => { if (bridge) void bridge.request('ui.navigate', { delta }).catch(error => console.error('Note navigation failed', error)); },
      push: to => navigate(to, false),
      replace: to => navigate(to, true),
    };
  }, [bridge, route.baseHref]);
  if (inherited) return children;
  return <Router location={{ pathname: route.pathname, search: route.search, hash: '', state: null, key: route.key }} navigator={navigator}>
    <Routes><Route path="/notes/:noteId/*" element={children} /></Routes>
  </Router>;
}
