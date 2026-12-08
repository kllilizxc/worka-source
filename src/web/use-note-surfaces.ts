import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  backgroundList,
  planOpen,
  planRelease,
  planSurfaces,
  surfaceHeld,
  surfaceKey,
  type NoteSurface,
  type SurfaceHold,
} from "./surface-pool";
import { notifyListeners } from '@dsh-workbench/runtime/internal';
import { SurfaceNavigationCoordinator, type SurfaceNavigationIntent } from './surface-navigation';
import { useCompactPool } from "./use-compact-pool";
import type { NoteId, NoteSummary } from "./api";

export function useNoteSurfaces(onUserOpen?: (noteId: NoteId) => void) {
  const didOpen = useRef(onUserOpen);
  didOpen.current = onUserOpen;
  const exiting = useRef(new Set<string>());
  const [surfaces, setSurfaces] = useState<NoteSurface[]>([]);
  const holdsRef = useRef(new Map<string, Map<string, SurfaceHold>>());
  // Bumped on every hold change so view consumers re-read held() and budgets
  // reactively instead of sampling a stale ref at their next unrelated render.
  const [holdsVersion, setHoldsVersion] = useState(0);
  const heldListeners = useRef(new Map<string, Set<() => void>>());
  const subscribeHeld = useCallback((noteId: string, mode: "compact" | "expanded", listener: () => void) => {
    const key = surfaceKey(noteId, mode);
    const listeners = heldListeners.current.get(key) ?? new Set();
    listeners.add(listener);
    heldListeners.current.set(key, listeners);
    return () => { listeners.delete(listener); if (!listeners.size) heldListeners.current.delete(key); };
  }, []);
  useLayoutEffect(() => {
    for (const listeners of heldListeners.current.values()) notifyListeners(listeners);
  }, [holdsVersion]);
  const surfacesRef = useRef<NoteSurface[]>([]);
  // Navigation history stores identities, never extends the iframe retention budget.
  const sources = useRef<string[]>([]);
  surfacesRef.current = surfaces;
  const [navigation] = useState(() => new SurfaceNavigationCoordinator(() => surfacesRef.current.filter(surface => surface.open).map(surface => surface.noteId)));
  const planProtected = useCallback((current: NoteSurface[]) => {
    const planned = planSurfaces(current, holdsRef.current);
    const retained = new Set(planned.map(surface => surface.noteId));
    return [...planned, ...current.filter(surface => !retained.has(surface.noteId) && (navigation.protected(surface.noteId) || exiting.current.has(surface.noteId)))];
  }, [navigation]);
  const updateSurfaces = useCallback((update: (current: NoteSurface[]) => NoteSurface[], animateClose = true) => {
    const current = surfacesRef.current;
    let next = update(current);
    const from = current.find(surface => surface.open)?.noteId;
    const to = next.find(surface => surface.open)?.noteId;
    if (animateClose && from && from !== to && !to) exiting.current.add(from);
    if (to) exiting.current.delete(to);
    // Ordinary close releases controller ownership only after its live content has left.
    const ids = new Set(next.map(surface => surface.noteId));
    next = [...next, ...current.filter(surface => exiting.current.has(surface.noteId) && !ids.has(surface.noteId)).map(surface => ({ ...surface, open: false }))];
    const priorById = new Map(current.map(surface => [surface.noteId, surface]));
    next = next.map(surface => {
      const prior = priorById.get(surface.noteId);
      return prior && prior.open === surface.open && prior.showState === surface.showState ? prior : surface;
    });
    if (next.length === current.length && next.every((surface, index) => surface === current[index])) return;
    surfacesRef.current = next;
    setSurfaces(next);
  }, []);
  const finishDetailExit = useCallback((noteId: string) => {
    if (!exiting.current.delete(noteId)) return;
    updateSurfaces(planProtected);
  }, [updateSurfaces, planProtected]);
  const protectedKeyRef = useRef('');
  useLayoutEffect(() => navigation.subscribe(() => {
    const protectedKey = [...heldListeners.current.keys()]
      .filter(key => key.endsWith(':expanded') && navigation.protected(key.slice(0, -':expanded'.length)))
      .sort()
      .join('\u0000');
    if (protectedKeyRef.current !== protectedKey) {
      protectedKeyRef.current = protectedKey;
      setHoldsVersion(version => version + 1);
    }
    updateSurfaces(planProtected);
  }), [navigation, updateSurfaces, planProtected]);
  const openDetail = useCallback((noteId: NoteId, showState = false, intent?: SurfaceNavigationIntent, userInitiated = true) => {
    const ticket = intent ?? navigation.begin({ kind: 'note', id: noteId });
    const previous = surfacesRef.current.find(surface => surface.open)?.noteId;
    const committed = navigation.commit(ticket, () => updateSurfaces(current => {
      if (!userInitiated && sources.current.at(-1) === noteId) sources.current.pop();
      else if (userInitiated && previous && previous !== noteId) sources.current.push(previous);
      const opened = planOpen(current, noteId, showState, holdsRef.current);
      const ids = new Set(opened.map(surface => surface.noteId));
      return [...opened, ...current.filter(surface => !ids.has(surface.noteId) && navigation.protected(surface.noteId)).map(surface => ({ ...surface, open: false }))];
    }), surfacesRef.current.filter(surface => surface.open && surface.noteId !== noteId).map(surface => surface.noteId));
    if (committed && userInitiated && previous !== noteId) didOpen.current?.(noteId);
    return committed;
  }, [navigation, updateSurfaces]);
  const applyCloseDetail = useCallback(() => {
    sources.current = [];
    updateSurfaces(current => planProtected(current.map(surface => ({ ...surface, open: false }))));
  }, [updateSurfaces, planProtected]);
  const closeDetail = useCallback((intent?: SurfaceNavigationIntent) => {
    const ticket = intent ?? navigation.begin({ kind: 'close' });
    return navigation.commit(ticket, applyCloseDetail);
  }, [navigation, applyCloseDetail]);
  const exitDetail = useCallback(() => {
    const ticket = navigation.begin({ kind: 'close' });
    if (!navigation.current(ticket)) return false;
    applyCloseDetail();
    return true;
  }, [navigation, applyCloseDetail]);
  const returnToSource = useCallback((available: (noteId: string) => boolean) => {
    const ticket = navigation.begin({ kind: 'close' });
    if (!navigation.admit(ticket)) return { accepted: false, missing: false };
    const source = sources.current.at(-1);
    if (!source) return { accepted: closeDetail(ticket), missing: false };
    if (!available(source)) return { accepted: closeDetail(ticket), missing: true };
    sources.current.pop();
    updateSurfaces(current => planProtected(planOpen(current, source, false, holdsRef.current)));
    return { accepted: true, missing: false, noteId: source };
  }, [navigation, closeDetail, updateSurfaces, planProtected]);
  /** Only after an explicitly confirmed destructive operation has already succeeded. */
  const forceReleaseDetail = useCallback((noteId: NoteId) => {
    navigation.cancel();
    if (holdsRef.current.delete(surfaceKey(noteId, 'expanded'))) setHoldsVersion(version => version + 1);
    exiting.current.delete(noteId);
    updateSurfaces(current => planRelease(current, noteId), false);
  }, [navigation, updateSurfaces]);
  const releaseDetail = useCallback((noteId: NoteId) => {
    if (!surfacesRef.current.some(surface => surface.noteId === noteId)) return true;
    const ticket = navigation.begin({ kind: 'release', id: noteId });
    return navigation.commit(ticket, () => forceReleaseDetail(noteId), [noteId]);
  }, [navigation, forceReleaseDetail]);
  const setDetailNoteId = useCallback((noteId: NoteId | null, intent?: SurfaceNavigationIntent) => {
    if (noteId) return openDetail(noteId, false, intent);
    const ticket = intent ?? navigation.begin({ kind: 'clear' });
    return navigation.commit(ticket, () => {
      sources.current = [];
      holdsRef.current.clear(); setHoldsVersion(version => version + 1);
      exiting.current.clear();
      updateSurfaces(() => [], false);
    }, surfacesRef.current.map(surface => surface.noteId));
  }, [navigation, openDetail, updateSurfaces]);
  const heldCompactCache = useRef<Set<string>>(new Set());
  const heldCompact = useMemo(() => {
    const ids = new Set<string>();
    for (const key of holdsRef.current.keys())
      ids.add(key.slice(0, key.lastIndexOf(":")));
    const prior = heldCompactCache.current;
    if (prior.size === ids.size && [...ids].every(id => prior.has(id))) return prior;
    heldCompactCache.current = ids;
    return ids;
    // holdsVersion is the reactive proxy for holdsRef mutations.
  }, [holdsVersion]);
  const { compactAwakeAllowed, subscribeCompact, reportCompact, compactPolicy } = useCompactPool(heldCompact);
  const backgroundHost = useMemo(
    () => ({
      hold: (
        noteId: string,
        mode: "compact" | "expanded",
        key: string,
        reason?: string,
      ) => {
        const surface = surfaceKey(noteId, mode);
        const forSurface =
          holdsRef.current.get(surface) ?? new Map<string, SurfaceHold>();
        const previous = forSurface.get(key);
        // A hold owns a reason until it is released; repeated dirty-state
        // reports do not acquire it again or invalidate the whole workspace.
        if (previous && previous.reason === (reason || undefined)) return;
        forSurface.set(key, {
          ...(reason ? { reason } : {}),
          since: previous?.since ?? Date.now(),
        });
        holdsRef.current.set(surface, forSurface);
        setHoldsVersion((version) => version + 1);
        updateSurfaces(planProtected);
      },
      release: (noteId: string, mode: "compact" | "expanded", key: string) => {
        const surface = surfaceKey(noteId, mode);
        const forSurface = holdsRef.current.get(surface);
        if (!forSurface?.delete(key)) return;
        if (!forSurface.size) holdsRef.current.delete(surface);
        setHoldsVersion((version) => version + 1);
        updateSurfaces(planProtected);
      },
      clearSurface: (noteId: string, mode: "compact" | "expanded") => {
        if (!holdsRef.current.delete(surfaceKey(noteId, mode))) return;
        setHoldsVersion((version) => version + 1);
        updateSurfaces(planProtected);
      },
      held: (noteId: string, mode: "compact" | "expanded") =>
        surfaceHeld(noteId, mode, holdsRef.current) || mode === "expanded" && navigation.protected(noteId),
      list: () => backgroundList(surfacesRef.current, holdsRef.current),
      reportCompact,
      compactPolicy,
      compactAwakeAllowed,
      subscribeCompact,
      subscribeHeld,
    }),
    [compactPolicy, compactAwakeAllowed, subscribeCompact, subscribeHeld, reportCompact, updateSurfaces, planProtected, navigation],
  );

  const heldNotes = useRef(new Map<string, NoteSummary>());
  const switchDesktop = useCallback(
    (notes: NoteSummary[], intent?: SurfaceNavigationIntent) => {
      const ticket = intent ?? navigation.begin({ kind: 'desktop' });
      // Changing desktops destroys current compact slots too, including notes
      // that have never opened a detail controller. Check those same note guards.
      if (!navigation.admit(ticket, [...new Set([...notes.map(note => note.id), ...surfacesRef.current.filter(surface => surface.open).map(surface => surface.noteId)])])) return false;
      const retained = new Set(
        surfacesRef.current
          .filter((surface) =>
            surfaceHeld(surface.noteId, "expanded", holdsRef.current) || navigation.protected(surface.noteId),
          )
          .map((surface) => surface.noteId),
      );
      for (const note of notes)
        if (retained.has(note.id)) heldNotes.current.set(note.id, note);
      for (const key of heldNotes.current.keys())
        if (!retained.has(key)) heldNotes.current.delete(key);
      for (const key of holdsRef.current.keys())
        if (key.endsWith(":compact")) holdsRef.current.delete(key);
      reportCompact({ type: "reset" });
      setHoldsVersion((version) => version + 1);
      return closeDetail(ticket);
    },
    [closeDetail, reportCompact, navigation],
  );
  return {
    surfaces,
    finishDetailExit,
    backgroundHost,
    navigation,
    forceReleaseDetail,
    openDetail,
    closeDetail,
    exitDetail,
    returnToSource,
    releaseDetail,
    setDetailNoteId,
    heldNotes,
    switchDesktop,
  };
}
