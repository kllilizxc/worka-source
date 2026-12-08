import { ui } from './ui-copy';
import { retainSnapshotIdentity } from './snapshot-identity';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { WorkbenchSnapshot, NoteSummary, CanvasGroup, SessionSummary, NoteId } from "./api";
type RefreshReason = "initial" | "mutation" | "event";
import { normalizeSnapshot, errorMessage } from "./view-model";
import type { ResourceState } from './resource-client';
import { workspaceResource, type WorkbenchResources, type WorkspaceSection } from './use-workbench-resources';

type SectionMap = Readonly<Partial<Record<WorkspaceSection, ResourceState<unknown>>>>;
function retainSectionStates(previous: SectionMap, next: SectionMap): SectionMap {
  const prevKeys = Object.keys(previous) as WorkspaceSection[];
  const nextKeys = Object.keys(next) as WorkspaceSection[];
  let changed = prevKeys.length !== nextKeys.length;
  const retained: Partial<Record<WorkspaceSection, ResourceState<unknown>>> = {};
  for (const key of nextKeys) {
    const candidate = next[key];
    const prior = previous[key];
    if (prior && candidate
      && (prior.value !== undefined) === (candidate.value !== undefined)
      && Object.is(prior.error, candidate.error)
      && prior.errorCode === candidate.errorCode
      && prior.loading === candidate.loading
      && prior.stale === candidate.stale) {
      retained[key] = prior;
    } else {
      retained[key] = candidate;
      if (prior !== candidate) changed = true;
    }
  }
  return changed ? retained : previous;
}

export function useWorkspaceSnapshot(
  desktopId: string,
  desktopReady: boolean,
  showError: (cause: unknown) => void,
  resources: WorkbenchResources,
  currentSessionId?: string,
) {
  const [notificationBaseline, setNotificationBaseline] = useState(0);
  const baselinePending = useRef(true);
  const sceneBaselinePending = useRef(true);
  const [sceneBaseline, setSceneBaseline] = useState(0);
  const [notificationsReady, setNotificationsReady] = useState(false);
  const [sections, setSections] = useState<Readonly<Partial<Record<WorkspaceSection, ResourceState<unknown>>>>>({});
  const [stale, setStale] = useState(false);
  const requestScope = useRef(new AbortController());
  const resumeVersion = useRef(resources.resumeVersion.current);
  const [snapshot, setSnapshot] = useState<WorkbenchSnapshot | null>(null);
  const snapshotRef = useRef<WorkbenchSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const noteLayouts = useRef(new Map<string, Partial<NoteSummary>>());
  const groupLayouts = useRef(new Map<string, Partial<CanvasGroup>>());
  const sessionLayouts = useRef(new Map<string, Partial<SessionSummary>>());
  const desktopIdRef = useRef(desktopId);
  useLayoutEffect(() => { desktopIdRef.current = desktopId; }, [desktopId]);
  const resource = workspaceResource(resources.queries, desktopId, currentSessionId);
  const normalized = useRef<{ source: WorkbenchSnapshot; value: WorkbenchSnapshot } | undefined>(undefined);
  const publishSnapshot = useCallback((next: WorkbenchSnapshot | null) => {
    // Canvas actions can read the latest projection before React commits it.
    snapshotRef.current = next;
    setSnapshot(next);
  }, []);
  const applySnapshot = useCallback((value: WorkbenchSnapshot) => {
    if (normalized.current?.source !== value) normalized.current = { source: value, value: normalizeSnapshot(value) };
    // Keep the authoritative projection separate from temporary layout edits,
    // so settling an edit can reuse unchanged data without retaining its overlay.
    const next = retainSnapshotIdentity(
      snapshotRef.current, { ...normalized.current.value }, noteLayouts.current, groupLayouts.current, sessionLayouts.current,
    );
    publishSnapshot(next);
  }, [publishSnapshot]);
  const settleLayouts = useRef<() => void>(() => {});
  const refresh = useCallback(async (reason: RefreshReason = "event") => {
    if (!desktopId || desktopIdRef.current !== desktopId) return;
    const scope = requestScope.current;
    if (reason === 'initial') { baselinePending.current = true; sceneBaselinePending.current = true; setNotificationsReady(false); }
    try {
      await resource.read(true, scope.signal);
    } catch (cause) {
      if (!scope.signal.aborted && desktopIdRef.current === desktopId && reason === 'mutation') showError(cause);
    }
  }, [resource, desktopId, showError]);
  const retrySection = useCallback(async (section: WorkspaceSection) => {
    if (!desktopId || desktopIdRef.current !== desktopId) return;
    try { await resource.readSection(section, true, requestScope.current.signal); }
    catch { /* Section failures are displayed in place with retry. */ }
  }, [resource, desktopId]);

  useEffect(() => {
    if (!desktopReady || !desktopId) { setLoading(false); return; }
    if (requestScope.current.signal.aborted) requestScope.current = new AbortController();
    const scope = requestScope.current;
    const requestedDesktop = desktopId;
    const reconcile = () => {
      if (scope.signal.aborted || desktopIdRef.current !== requestedDesktop) return;
      const value = resource.get().value;
      if (value) applySnapshot(value);
    };
    settleLayouts.current = reconcile;
    const stop = resource.subscribe(() => {
      if (scope.signal.aborted || desktopIdRef.current !== requestedDesktop) return;
      const state = resource.get();
      setSections(previous => retainSectionStates(previous, state.sections));
      setStale(state.stale);
      const message = state.error ? errorMessage(state.error, ui("读不到桌面内容，请重试")) : null;
      setSyncError(message);
      if (resumeVersion.current !== resources.resumeVersion.current) {
        resumeVersion.current = resources.resumeVersion.current;
        baselinePending.current = true;
        sceneBaselinePending.current = true;
        setNotificationsReady(false);
      }
      // A warning and a usable value are independent. A failed secondary read
      // must never freeze healthy note/layout/activity updates.
      if (state.value) {
        const previousNotes = snapshotRef.current?.notes;
        applySnapshot(state.value);
        setLoadError(null);
        // Canvas entrance/reply-link animations must treat core replay as a
        // baseline even when the notification section is still unavailable.
        if (sceneBaselinePending.current) {
          const freshCore = !state.stale && !state.error;
          if (freshCore || snapshotRef.current?.notes !== previousNotes) {
            setSceneBaseline(value => value + 1);
          }
          if (freshCore) sceneBaselinePending.current = false;
        }
      } else setLoadError(message);
      const notifications = state.sections.notifications;
      // Unavailable (or cached before resume) notifications are not an empty
      // inbox. Only an actual fresh result establishes the historical baseline.
      if (baselinePending.current && notifications?.value !== undefined && !notifications.stale && !notifications.error) {
        baselinePending.current = false;
        setNotificationBaseline(value => value + 1);
        setNotificationsReady(true);
      }
      setLoading(!state.value && state.loading);
    });
    return () => { scope.abort(); stop(); };
  }, [resource, desktopReady, desktopId, applySnapshot]);

  const secondaryRetryAttempts = useRef(0);
  const failedLiveSections = useMemo(
    () => (['sessions', 'activity', 'notifications'] as const).filter(key => Boolean(sections[key]?.error)),
    [sections.sessions?.error, sections.activity?.error, sections.notifications?.error],
  );
  useEffect(() => {
    if (!failedLiveSections.length) secondaryRetryAttempts.current = 0;
  }, [failedLiveSections.length]);
  useEffect(() => {
    if (!desktopReady || !desktopId || !snapshot || !failedLiveSections.length) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const trigger = () => {
      if (cancelled) return;
      clearTimeout(timer);
      for (const section of failedLiveSections) void retrySection(section);
    };
    if (document.visibilityState !== 'hidden' && navigator.onLine !== false) {
      const delays = [2_000, 5_000, 12_000, 25_000];
      const delay = delays[Math.min(secondaryRetryAttempts.current++, delays.length - 1)]!;
      timer = setTimeout(() => {
        if (document.visibilityState !== 'hidden' && navigator.onLine !== false) trigger();
      }, delay);
    }
    const wake = () => { if (document.visibilityState !== 'hidden' && navigator.onLine !== false) trigger(); };
    window.addEventListener('online', wake);
    document.addEventListener('visibilitychange', wake);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      window.removeEventListener('online', wake);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [desktopReady, desktopId, Boolean(snapshot), failedLiveSections.join(','), retrySection]);
  const loadRetryAttempts = useRef(0);
  useEffect(() => { if (snapshot) loadRetryAttempts.current = 0; }, [snapshot]);
  useEffect(() => {
    if (!desktopReady || !desktopId || snapshot || !loadError) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const trigger = () => {
      if (cancelled) return;
      clearTimeout(timer);
      void refresh('initial');
    };
    if (document.visibilityState !== 'hidden' && navigator.onLine !== false) {
      const delays = [3_000, 6_000, 12_000, 25_000];
      const delay = delays[Math.min(loadRetryAttempts.current++, delays.length - 1)]!;
      timer = setTimeout(() => {
        if (document.visibilityState !== 'hidden' && navigator.onLine !== false) trigger();
      }, delay);
    }
    const wake = () => { if (document.visibilityState !== 'hidden' && navigator.onLine !== false) trigger(); };
    window.addEventListener('online', wake);
    document.addEventListener('visibilitychange', wake);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      window.removeEventListener('online', wake);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [desktopReady, desktopId, snapshot, loadError, refresh]);

  const patchSessionsLocal = useCallback((patches: ReadonlyMap<string, Pick<SessionSummary, 'canvasPosition'>>) => {
    if (!patches.size) return;
    for (const [id, patch] of patches) sessionLayouts.current.set(id, patch);
    const current = snapshotRef.current;
    if (!current?.sessions) return;
    const sessions = current.sessions.map(session => {
      const patch = patches.get(session.id);
      return patch ? { ...session, ...patch } : session;
    });
    publishSnapshot({ ...current, sessions });
  }, [publishSnapshot]);

  const patchNoteLocal = useCallback((noteId: NoteId, patch: Partial<NoteSummary>) => {
    const current = snapshotRef.current;
    if (!current) return;
    const notes = (current.notes ?? []).map(note => note.id === noteId ? { ...note, ...patch } : note);
    publishSnapshot({ ...current, notes });
  }, [publishSnapshot]);

  const patchGroupLocal = useCallback((groupId: string, patch: Partial<CanvasGroup>) => {
    const current = snapshotRef.current;
    if (!current) return;
    const groups = (current.groups ?? []).map(group => group.id === groupId ? { ...group, ...patch } : group);
    publishSnapshot({ ...current, groups });
  }, [publishSnapshot]);

  const reset = useCallback((id: string) => {
    desktopIdRef.current = id;
    requestScope.current.abort();
    requestScope.current = new AbortController();
    baselinePending.current = true;
    sceneBaselinePending.current = true;
    setNotificationsReady(false);
    setSections({}); setStale(false);
    normalized.current = undefined;
    noteLayouts.current.clear();
    groupLayouts.current.clear();
    sessionLayouts.current.clear();
    publishSnapshot(null);
    setLoadError(null);
    setSyncError(null);
    setLoading(Boolean(id));
  }, [publishSnapshot]);
  const current = useCallback(() => snapshotRef.current, []);
  return useMemo(() => ({
    snapshot,
    notificationBaseline,
    sceneBaseline,
    notificationsReady,
    sections,
    stale,
    retrySection,
    current,
    reset,
    refresh,
    loading,
    loadError,
    setLoadError,
    eventState: resources.eventState,
    queries: resources.queries,
    syncError,
    patchSessionsLocal,
    settleLayouts,
    sessionLayouts,
    patchNoteLocal,
    patchGroupLocal,
    noteLayouts,
    groupLayouts,
  }), [snapshot, notificationBaseline, sceneBaseline, notificationsReady, sections, stale, retrySection, current, reset, refresh, loading, loadError, resources.eventState, resources.queries, syncError, patchSessionsLocal, patchNoteLocal, patchGroupLocal]);
}
