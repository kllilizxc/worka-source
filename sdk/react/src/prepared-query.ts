import { useCallback, useContext, useEffect, useInsertionEffect, useMemo, useState } from 'react';
import { isReadOnlyPreviewEnv } from './convenience';
import { NotePausedContext } from './note-view-context';
import { resourceSource } from './resource-source';
import type { QueryResult } from './index';

export interface PreparedQueryOptions<T> {
  /** Read-only action that warms or revalidates the underlying extension/resource snapshot. */
  prepare?: (context: { refresh: boolean; data?: T }) => Promise<unknown>;
  enabled?: boolean;
  /** Optional explicit cache key; defaults to the query's canonical resource key. */
  key?: string;
  /** Predicate telling whether `data` already holds usable content (vs an idle placeholder). */
  hasContent?: (data: T) => boolean;
  /** Optional background polling interval in ms (automatically disabled in read-only/shared previews). */
  pollIntervalMs?: number;
  /** Optional external revision that triggers a fresh prepare pass when changed. */
  revision?: string | number;
}

export type PreparedQueryResult<T, Raw = T> = QueryResult<T, Raw> & {
  reload(): Promise<void>;
};

const defaultHasContent = <T,>(data: T): boolean => data !== undefined && data !== null;

interface Preparation<T> {
  preparedInitial: boolean;
  preparedUnfilled: boolean;
  autoFailures: number;
  inFlight?: { refresh: boolean; promise: Promise<void> };
  inputs?: {
    prepare: PreparedQueryOptions<T>['prepare'];
    refreshQuery: () => Promise<void>;
    data: T | undefined;
    hasContent: (data: T) => boolean;
    unfilled: boolean;
  };
}

/**
 * Coordinates an allowlisted snapshot-preparation action with a pure `useQuery`:
 * - Subscribes to cached/local query state immediately (0ms initial paint);
 * - Automatically skips action calls inside `CompactCheck` and shared read-only views;
 * - Deduplicates concurrent prepare passes and fences stale request generations;
 * - Preserves existing valid content if a background refresh fails.
 */
export function usePreparedQuery<T, Raw = T>(
  query: QueryResult<T, Raw>,
  options: PreparedQueryOptions<T>,
): PreparedQueryResult<T, Raw> {
  const enabled = options.enabled !== false;
  const { prepare } = options;
  const hasPrepare = prepare !== undefined;
  const readOnly = isReadOnlyPreviewEnv();
  const paused = useContext(NotePausedContext);
  const source = query[resourceSource];
  const sourceIdentity = source.identity;
  const clientIdentity = source.clientIdentity;
  const requestKey = options.key ?? sourceIdentity;

  // A caller can reuse a cache key across queries. Preparation still belongs
  // to the concrete request and client that initiated it.
  const generation = useMemo<Preparation<T>>(() => ({
    preparedInitial: false, preparedUnfilled: false, autoFailures: 0,
  }), [clientIdentity, sourceIdentity, requestKey, options.revision, enabled, hasPrepare, readOnly]);
  const [state, setState] = useState<{ generation: Preparation<T>; pending: boolean; error?: Error }>();
  const current = state?.generation === generation ? state : undefined;

  const cache = useMemo<{ entry?: { key: string; data: T } }>(() => ({}), [clientIdentity]);
  const data = query.data !== undefined ? query.data : (cache.entry?.key === requestKey ? cache.entry.data : undefined);
  const checkContent = options.hasContent ?? defaultHasContent;
  const hasContent = data !== undefined && checkContent(data);
  const unfilled = query.data !== undefined && !hasContent;
  // Publish callbacks at commit so a retired request cannot use a new render's inputs.
  useInsertionEffect(() => {
    if (query.data !== undefined && !query.error) cache.entry = { key: requestKey, data: query.data };
    generation.inputs = { prepare, refreshQuery: query.refresh, data, hasContent: checkContent, unfilled };
    if (!unfilled && query.data !== undefined) generation.preparedUnfilled = false;
    return () => { generation.inputs = undefined; };
  });
  // Activity also detaches passive effects while the committed query is retained.
  useEffect(() => () => {
    generation.inFlight = undefined;
    generation.preparedInitial = false;
    generation.preparedUnfilled = false;
  }, [generation]);

  const run = useCallback((refresh = false): Promise<void> => {
    if (!enabled || readOnly || !generation.inputs?.prepare) return Promise.resolve();
    if (refresh) generation.autoFailures = 0;
    const existing = generation.inFlight;
    if (existing && (!refresh || existing.refresh)) {
      return existing.promise;
    }
    const currentInputs = () => generation.inFlight?.promise === promise ? generation.inputs : undefined;
    setState({ generation, pending: true });
    const promise = Promise.resolve().then(async () => {
      const inputs = currentInputs();
      if (!inputs?.prepare) return;
      try {
        generation.preparedInitial = true;
        if (inputs.data !== undefined && !inputs.hasContent(inputs.data)) {
          generation.preparedUnfilled = true;
        }
        await inputs.prepare({ refresh, ...(inputs.data !== undefined ? { data: inputs.data } : {}) });
        const latest = currentInputs();
        if (!latest) return;
        generation.autoFailures = 0;
        await latest.refreshQuery();
        if (currentInputs()) setState({ generation, pending: false });
      } catch (cause) {
        if (!currentInputs()) return;
        const message = cause instanceof Error ? cause.message : String(cause);
        if (message.includes('界面检查只读')) {
          setState({ generation, pending: false });
          return;
        }
        if (!refresh) generation.autoFailures++;
        const error = cause instanceof Error ? cause : new Error(message);
        setState({ generation, pending: false, error });
        throw error;
      } finally {
        const latest = currentInputs();
        if (latest) {
          generation.inFlight = undefined;
          if (!refresh && latest.unfilled && !generation.preparedUnfilled) {
            void run(false).catch(() => undefined);
          }
        }
      }
    });
    generation.inFlight = { refresh, promise };
    return promise;
  }, [enabled, readOnly, generation]);

  useEffect(() => {
    if (!enabled || !hasPrepare || readOnly || (paused && hasContent)) return;
    if (!generation.preparedInitial || (unfilled && !generation.preparedUnfilled)) {
      void run(false).catch(() => undefined);
    }
  }, [enabled, hasPrepare, readOnly, paused, hasContent, run, generation, unfilled]);

  useEffect(() => {
    const interval = options.pollIntervalMs;
    const failThreshold = hasContent ? 2 : 1;
    const autoSuspended = Boolean(current?.error) && generation.autoFailures >= failThreshold;
    if (!enabled || !hasPrepare || readOnly || paused || autoSuspended || !interval || interval <= 0) return;
    const timer = setInterval(() => {
      void run(false).catch(() => undefined);
    }, interval);
    return () => clearInterval(timer);
  }, [enabled, hasPrepare, readOnly, paused, current, generation, hasContent, options.pollIntervalMs, run]);

  const willPrepare = enabled && hasPrepare && !readOnly && !(paused && hasContent) && !generation.preparedInitial && current === undefined;
  const preparing = enabled && hasPrepare && !readOnly && (current?.pending === true || willPrepare);

  return {
    ...query,
    data,
    loading: enabled && (query.loading || (preparing && !hasContent)),
    error: preparing && !hasContent ? undefined : (hasContent ? query.error : (current?.error ?? query.error)),
    refresh: hasPrepare ? () => run(true) : query.refresh,
    reload: hasPrepare ? () => run(true) : query.refresh,
  };
}
