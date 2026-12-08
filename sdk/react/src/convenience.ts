import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { noteHref } from '@dsh-workbench/runtime/view';
import { NoteViewContext, useRuntime, useWorkbench } from './internal';
import { NotePausedContext } from './note-view-context';

/** True when the note view is mounted inside a read-only visual inspection harness (`CompactCheck`). */
export function isReadOnlyPreviewEnv(): boolean {
  return Boolean((globalThis as { __WORKA_READONLY_CHECK__?: boolean }).__WORKA_READONLY_CHECK__);
}

export interface AutoSyncOptions {
  /** Set false to pause automatic mount/staleness refreshes. Defaults to true. */
  enabled?: boolean;
  /** Epoch ms or ISO timestamp of the last successful sync; when fresh within `staleAfterMs`, auto-sync is skipped. */
  lastSyncedAt?: number | string | null;
  /** Freshness window in milliseconds before background re-sync runs. Defaults to 5 minutes (300_000). */
  staleAfterMs?: number;
  /** Optional dependency key (e.g. selected doc ID or env) that should re-evaluate staleness when changed. */
  key?: string;
}

export interface AutoSyncState {
  syncing: boolean;
  syncError: Error | undefined;
  triggerSync(): Promise<void>;
  clearSyncError(): void;
}

/**
 * Stale-While-Revalidate background sync hook for external-source notes.
 * - Automatically skips inside read-only `CompactCheck` captures and shared guest views,
 *   eliminating mount-time `界面检查只读` error banners.
 * - Deduplicates concurrent sync calls and preserves cached `useQuery` snapshots if background refresh fails.
 */
export function useAutoSync(syncFn: () => Promise<unknown>, options: AutoSyncOptions = {}): AutoSyncState {
  const view = useContext(NoteViewContext);
  const paused = useContext(NotePausedContext);
  const shared = view?.metadata.access?.kind === 'shared';
  const enabled = options.enabled !== false && !shared && !paused && !isReadOnlyPreviewEnv();
  const staleAfterMs = options.staleAfterMs ?? 300_000;
  const key = options.key ?? 'default';

  const fnRef = useRef(syncFn);
  fnRef.current = syncFn;
  const inflight = useRef<Promise<void> | null>(null);
  const attemptedKey = useRef<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState<Error | undefined>(undefined);

  const triggerSync = useCallback(async () => {
    if (isReadOnlyPreviewEnv() || shared) return;
    if (inflight.current) return inflight.current;
    const run = (async () => {
      setSyncing(true);
      setSyncError(undefined);
      try {
        await fnRef.current();
      } catch (cause) {
        const err = cause instanceof Error ? cause : new Error(String(cause));
        if (!err.message.includes('界面检查只读')) setSyncError(err);
      } finally {
        inflight.current = null;
        setSyncing(false);
      }
    })();
    inflight.current = run;
    return run;
  }, [shared]);

  useEffect(() => {
    if (!enabled) return;
    if (attemptedKey.current === key) return;
    const rawTs = options.lastSyncedAt;
    const parsedTs = typeof rawTs === 'number' ? rawTs : typeof rawTs === 'string' ? Date.parse(rawTs) : NaN;
    const isFresh = Number.isFinite(parsedTs) && Date.now() - parsedTs >= 0 && Date.now() - parsedTs < staleAfterMs;
    attemptedKey.current = key;
    if (!isFresh) {
      void triggerSync();
    }
  }, [enabled, key, options.lastSyncedAt, staleAfterMs, triggerSync]);

  const clearSyncError = useCallback(() => setSyncError(undefined), []);
  return { syncing, syncError, triggerSync, clearSyncError };
}

export interface CopyTextState {
  copy(text: string, key?: string): Promise<boolean>;
  copied: boolean;
  copiedKey: string | null;
  error: Error | undefined;
}

/** Shared clipboard helper with automatic feedback reset and unmount cleanup. */
export function useCopyText(resetMs = 2200): CopyTextState {
  const workbench = useWorkbench();
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [error, setError] = useState<Error | undefined>(undefined);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  const copy = useCallback(async (text: string, key = '__copied__'): Promise<boolean> => {
    try {
      await workbench.copyText(text);
      setError(undefined);
      setCopiedKey(key);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopiedKey(current => (current === key ? null : current)), resetMs);
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause : new Error(String(cause)));
      return false;
    }
  }, [workbench, resetMs]);

  return { copy, copied: copiedKey !== null, copiedKey, error };
}

/**
 * Mode-aware note-relative navigation:
 * - In `expanded` mode, navigates within the note router (`noteHref(noteId, path)`).
 * - In `compact` mode, opens the expanded note directly at `path`.
 */
export function useNoteNavigate() {
  const runtime = useRuntime();
  const view = useContext(NoteViewContext);
  if (!view) throw new Error('useNoteNavigate must be rendered inside a mounted note view');
  const navigate = useNavigate();

  return useCallback((noteRelativePath = '/', options?: { search?: string; replace?: boolean }) => {
    const cleanPath = noteRelativePath.startsWith('/') ? noteRelativePath : '/' + noteRelativePath;
    const pathname = noteHref(view.metadata.id, cleanPath);
    const search = options?.search ? (options.search.startsWith('?') ? options.search : '?' + options.search) : '';
    if (view.mode === 'compact') {
      void runtime.navigation.open({ href: pathname + search });
    } else {
      void navigate({ pathname, search }, { replace: options?.replace });
    }
  }, [runtime.navigation, view.metadata.id, view.mode, navigate]);
}

/**
 * Declarative cross-note record focus handler: resolves incoming `{ recordId, requestId }`
 * deep-links once per navigation request without manual `useRef` boilerplate.
 */
export function useRecordFocus(resolvePath: (recordId: string) => string | null | undefined): { recordId?: string; requestId: number } {
  const view = useContext(NoteViewContext);
  if (!view) throw new Error('useRecordFocus must be rendered inside a mounted note view');
  const noteNavigate = useNoteNavigate();
  const recordId = view.focus || undefined;
  const requestId = view.focusRequestId ?? 0;
  const handledRef = useRef<string | undefined>(undefined);
  const resolverRef = useRef(resolvePath);
  resolverRef.current = resolvePath;

  useEffect(() => {
    if (!recordId) return;
    const token = JSON.stringify([recordId, requestId]);
    if (handledRef.current === token) return;
    const target = resolverRef.current(recordId);
    if (!target) return;
    handledRef.current = token;
    noteNavigate(target, { replace: true });
  }, [recordId, requestId, noteNavigate]);

  return { recordId, requestId };
}

export interface CompactRowBudgetOptions {
  /** Header + footer + vertical padding height in CSS px (default 72). */
  chromeHeight?: number;
  /** Desktop row height including row gap in CSS px (default 42). */
  rowHeight?: number;
  /** Narrow/phone row height including row gap in CSS px (default 46). */
  phoneRowHeight?: number;
  min?: number;
  max?: number;
}

/** Computes how many whole list rows fit cleanly inside a fixed-height compact note card. */
export function useCompactRowBudget(options: CompactRowBudgetOptions = {}): number {
  const view = useContext(NoteViewContext);
  const width = view?.layout?.width ?? (typeof innerWidth === 'number' ? innerWidth : 340);
  const height = view?.layout?.maxHeight ?? (typeof innerHeight === 'number' ? innerHeight : 240);
  const chrome = options.chromeHeight ?? 72;
  const step = width <= 400 ? (options.phoneRowHeight ?? 46) : (options.rowHeight ?? 42);
  const min = options.min ?? 1;
  const max = options.max ?? 6;
  return Math.max(min, Math.min(max, Math.floor(Math.max(0, height - chrome) / step)));
}
