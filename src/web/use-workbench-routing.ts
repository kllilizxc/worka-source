import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { parseWorkbenchHref, withSession, type NoteRouteNavigation } from '@dsh-workbench/runtime';
import type { NavigationOrigin } from './navigation-origin';
import { WorkbenchHistory } from './workbench-history';
import { registerWorkbenchHistory } from './use-escape-back';
import { createNoteRouteStore } from './note-route-store';
import { internalWorkbenchLink } from '../workbench-page-link';
import { SurfaceNavigationBlocked, type SurfaceNavigationCoordinator, type SurfaceNavigationIntent } from './surface-navigation';

type ParsedRoute = NonNullable<ReturnType<typeof parseWorkbenchHref>>;
type Mode = 'push' | 'replace' | 'restore';
export interface WorkbenchRoutingPorts {
  enabled: boolean;
  sourceKey: string;
  desktopId(): string;
  navigation: SurfaceNavigationCoordinator;
  resolveSessionNote?(id: string): string | undefined | Promise<string | undefined>;
  applyPage(route: ParsedRoute, intent: SurfaceNavigationIntent, userInitiated: boolean, sourceSessionId?: string): NavigationOrigin | void | Promise<NavigationOrigin | void>;
  openSession(id: string, intent: SurfaceNavigationIntent, anchor?: { x: number; y: number }): Promise<void>;
  closeSession(destination?: ParsedRoute): void;
  pageFailed?(intent: SurfaceNavigationIntent): void;
}

function isPromiseLike<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
  return Boolean(value && typeof (value as PromiseLike<T>).then === 'function');
}

/** A failed parent is still presented at its address; an unresolved session
 * leaves the current page in place and must reject browser history traversal. */
class WorkbenchNavigationError extends Error {
  constructor(cause: unknown, readonly failedPageHref?: string) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

/** Connect authenticated host surfaces to a single browser history and the iframe routers. */
export function useWorkbenchRouting(ports: WorkbenchRoutingPorts) {
  const current = useRef(ports); current.current = ports;
  const [history] = useState(() => new WorkbenchHistory(window.history, window.location, ports.sourceKey));
  const baseHref = useCallback(() => {
    const url = new URL(window.location.href);
    // Only the official entry and its source/desktop hints belong in a copied link.
    for (const key of [...url.searchParams.keys()]) if (/token|ticket|authorization/i.test(key)) url.searchParams.delete(key);
    url.hash = '';
    return url.href;
  }, []);
  const [routes] = useState(() => createNoteRouteStore(baseHref));
  const [error, setError] = useState<{ href: string; message: string; kind: 'page' | 'session' }>();
  const [sessionLoading, setSessionLoading] = useState(false);
  const [pageReady, setPageReady] = useState(false);
  const pending = useRef(0);
  const presentedPage = useRef<string | undefined>(history.getSnapshot().pageHref === '/' ? '/' : undefined);
  const applyRef = useRef<(href: string, mode?: Mode) => Promise<string>>(async href => href);
  const applying = useRef(false);
  const frameNavigations = useRef(new Set<Promise<void>>());
  const publish = useCallback(() => {
    const snapshot = history.getSnapshot();
    const route = parseWorkbenchHref(snapshot.href);
    if (route?.noteId) routes.set(route.noteId, {
      pathname: route.pathname, search: route.search, key: snapshot.pageKey, baseHref: baseHref(),
    });
  }, [history, routes, baseHref]);
  useEffect(() => history.subscribe(publish), [history, publish]);

  const internal = useCallback((href: string): ParsedRoute | null => internalWorkbenchLink(href, window.location.href), []);
  const navigate = useCallback(async (href: string, mode: Mode = 'push', userInitiated = mode !== 'restore', sourceSessionId?: string, anchor?: { x: number; y: number }) => {
    let route = internal(href);
    if (!route) {
      const cause = new Error('无法在当前来源打开这个页面地址');
      if (mode === 'restore') {
        const p = current.current;
        const intent = p.navigation.begin({ kind: 'programmatic', id: href });
        if (!p.navigation.admit(intent)) throw new SurfaceNavigationBlocked();
        p.pageFailed?.(intent); presentedPage.current = undefined;
        setError({ href, message: cause.message, kind: 'page' });
        setPageReady(true);
      }
      throw cause;
    }
    const p = current.current;
    const serial = ++pending.current;
    let samePage = route.pageHref === presentedPage.current;
    const resolveSessionNote = route.sessionId && route.pathname === '/' ? p.resolveSessionNote : undefined;
    const committed = history.getSnapshot();
    // Closing just the session reveals its parent's still-mounted dialog.
    const returningToParent = committed.href !== committed.pageHref && route.href === committed.pageHref;
    const intent = p.navigation.begin({
      kind: samePage ? 'conversation' : 'programmatic', id: route.href,
      sourceNoteId: returningToParent ? route.noteId : undefined,
    });
    const admitted = () => samePage ? p.navigation.admitConversation(intent) : p.navigation.admit(intent);
    let parentResolved = !resolveSessionNote;
    try {
      // A bare session may belong to the current editor. Resolve its parent before
      // asking to leave that page, while still respecting modal and newer intents.
      if (!(resolveSessionNote ? p.navigation.admitConversation(intent) : admitted())) throw new SurfaceNavigationBlocked();
      applying.current = true;
      if (resolveSessionNote) {
        const sessionId = route.sessionId!;
        const resolved = resolveSessionNote(sessionId);
        const noteId = isPromiseLike(resolved) ? await resolved : resolved;
        if (serial !== pending.current || !p.navigation.current(intent)) throw new SurfaceNavigationBlocked();
        if (noteId) {
          const parent = routes.get(noteId);
          route = parseWorkbenchHref(withSession(parent.pathname + (route.search || parent.search), sessionId))!;
          // A reply linking back to its visible conversation reveals the owning note.
          if (sourceSessionId === sessionId && route.href === history.getSnapshot().href) route = parseWorkbenchHref(route.pageHref)!;
        }
        samePage = route.pageHref === presentedPage.current;
        if (!admitted()) throw new SurfaceNavigationBlocked();
        parentResolved = true;
      }
      let origin: NavigationOrigin | undefined;
      if (!samePage || !initialized.current) {
        const applied = p.applyPage(route, intent, userInitiated, sourceSessionId);
        if (isPromiseLike(applied)) {
          setPageReady(false);
          origin = (await applied) ?? undefined;
        } else {
          origin = applied ?? undefined;
        }
        if (serial === pending.current && p.navigation.current(intent)) presentedPage.current = route.pageHref;
      }
      if (serial !== pending.current || !admitted()) throw new SurfaceNavigationBlocked();
      const previousSession = parseWorkbenchHref(history.getSnapshot().href)?.sessionId;
      if (previousSession && previousSession !== route.sessionId) p.closeSession(route);
      if (mode !== 'restore') history.commit(route.href, { replace: mode === 'replace', desktopId: p.desktopId(), origin });
      initialized.current = true;
      setError(undefined);
      // Session I/O cannot hold back the parent page. Its real owner is checked by openSession.
      setSessionLoading(Boolean(route.sessionId));
      const target = route;
      if (target.sessionId) void p.openSession(target.sessionId, intent, anchor).catch(cause => {
        if (serial !== pending.current || !p.navigation.current(intent) || cause instanceof SurfaceNavigationBlocked) return;
        p.closeSession();
        setError({ href: target.href, message: cause instanceof Error ? cause.message : String(cause), kind: 'session' });
      }).finally(() => { if (serial === pending.current) setSessionLoading(false); });
      return route.href;
    } catch (cause) {
      if (serial !== pending.current || !p.navigation.current(intent)) throw new SurfaceNavigationBlocked();
      if (!(cause instanceof SurfaceNavigationBlocked)) {
        if (parentResolved) {
          p.pageFailed?.(intent); presentedPage.current = undefined;
          // Unavailable pages retain their address and expose a retry instead of substituting a home page.
          if (mode !== 'restore') history.commit(route.href, { replace: mode === 'replace', desktopId: p.desktopId() });
        }
        setError({ href: route.href, message: cause instanceof Error ? cause.message : String(cause), kind: parentResolved ? 'page' : 'session' });
        throw new WorkbenchNavigationError(cause, parentResolved ? route.href : undefined);
      }
      throw cause;
    } finally {
      // An immediately blocked return can still supersede an in-flight page read.
      if (serial === pending.current && applying.current) {
        applying.current = false;
        setPageReady(true);
      }
    }
  }, [history, internal, routes]);
  applyRef.current = navigate;
  const initialized = useRef(false);
  const restore = useCallback(async (href: string) => {
    try { return await applyRef.current(href, 'restore'); }
    catch (cause) {
      if (cause instanceof WorkbenchNavigationError) return cause.failedPageHref ?? false;
      return !(cause instanceof SurfaceNavigationBlocked);
    }
  }, []);
  // The loading shell can open connection dialogs before it can restore pages.
  useEffect(() => history.listenWindow(ports.enabled ? restore : undefined), [history, ports.enabled, restore]);
  useEffect(() => registerWorkbenchHistory(history), [history]);
  useEffect(() => {
    if (!ports.enabled || initialized.current) return;
    initialized.current = true;
    const href = history.getSnapshot().href;
    if (href !== '/') {
      initialized.current = false;
      void history.handlePop(restore, true);
    } else setPageReady(true);
  }, [ports.enabled, history, restore]);
  const request = useCallback((request: NoteRouteNavigation) => {
    const operation = (async () => {
      const currentNoteId = parseWorkbenchHref(history.getSnapshot().href)?.noteId;
      if (request.delta !== undefined) {
        if (!currentNoteId || !history.goWithinNote(request.delta, currentNoteId)) throw new RangeError('没有可用的便笺页面历史');
        return;
      }
      if (!request.href) throw new TypeError('导航需要 href');
      const target = internal(request.href);
      // A closed or closing note's internal redirect updates its remembered sub-route without reopening the modal.
      if (target?.noteId && target.noteId !== currentNoteId && request.replace === true) {
        routes.set(target.noteId, { pathname: target.pathname, search: target.search, key: `replace:${Date.now()}`, baseHref: baseHref() });
        return;
      }
      await navigate(request.href, request.replace ? 'replace' : 'push');
    })();
    frameNavigations.current.add(operation);
    const completed = () => { frameNavigations.current.delete(operation); };
    void operation.then(completed, completed);
    return operation;
  }, [history, navigate]);
  const waitForNavigation = useCallback(async () => {
    // Leaving the iframe search can submit its buffered query in a bridge
    // message. Let that one task arrive before reading the committed URL.
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    while (frameNavigations.current.size) await Promise.allSettled([...frameNavigations.current]);
  }, []);
  const sessionOpened = useCallback((id: string) => {
    if (applying.current) return;
    const snapshot = history.getSnapshot();
    const route = parseWorkbenchHref(snapshot.href);
    if (route?.sessionId === id) return;
    history.commit(withSession(snapshot.pageHref, id), { replace: Boolean(route?.sessionId), desktopId: current.current.desktopId() });
  }, [history]);
  const closeSession = useCallback(() => {
    if (!parseWorkbenchHref(history.getSnapshot().href)?.sessionId) return false;
    void history.closeSession(async href => {
      try { await navigate(href, 'restore'); return true; } catch { return false; }
    });
    return true;
  }, [history, navigate]);
  const rememberDesktop = useCallback((desktopId: string) => {
    if (!applying.current) history.updateDesktop(desktopId);
  }, [history]);
  const desktopSwitched = useCallback((desktopId: string) => {
    if (!applying.current) { presentedPage.current = '/'; history.commit('/', { desktopId }); }
  }, [history]);
  /** Thin adapters call this only after their existing surface admission and UI commit. */
  const commitPresented = useCallback((href: string, options: { replace?: boolean; origin?: NavigationOrigin } = {}) => {
    const route = internal(href);
    if (!route) throw new TypeError('无效的 Worka 页面地址');
    pending.current++; applying.current = false; setSessionLoading(false);
    if (parseWorkbenchHref(history.getSnapshot().href)?.sessionId && !route.sessionId) current.current.closeSession(route);
    presentedPage.current = route.pageHref; initialized.current = true;
    history.commit(route.href, { ...options, desktopId: current.current.desktopId() });
    setError(undefined);
    setPageReady(true);
  }, [history, internal]);
  const showNote = useCallback((noteId: string, options?: { replace?: boolean; origin?: NavigationOrigin }) => {
    const route = routes.get(noteId);
    commitPresented(route.pathname + route.search, options);
  }, [routes, commitPresented]);
  const errorRef = useRef(error); errorRef.current = error;
  const clearError = useCallback(() => setError(undefined), []);
  const retry = useCallback(() => { if (errorRef.current) void navigate(errorRef.current.href, 'replace').catch(() => {}); }, [navigate]);
  const resolvedPageReady = ports.enabled && pageReady;
  return useMemo(() => ({
    history, routes, navigate, request, waitForNavigation, internal, sessionOpened, closeSession,
    rememberDesktop, desktopSwitched, commitPresented, showNote, error, sessionLoading,
    pageReady: resolvedPageReady, clearError, retry,
  }), [history, routes, navigate, request, waitForNavigation, internal, sessionOpened, closeSession, rememberDesktop, desktopSwitched, commitPresented, showNote, error, sessionLoading, resolvedPageReady, clearError, retry]);
}
