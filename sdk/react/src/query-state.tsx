import { CompactQueryEvidence } from './compact-usage';
import React, { useContext, useState, type ReactNode } from 'react';
import { Button } from '@realiz3r/worka-ui/components/ui/button';
import { WidgetLoading } from './widget-loading';
import { useMessages } from './locale';
import { sdkMessages } from './messages';
import { NoteViewContext } from './note-view-context';
import { errorCodeOf, isCapacityCode } from './query-error';

/** Size refusals are permanent until the query/source changes, not background work. */
const JSON_LIMIT_CODES = new Set(['json-limit', 'resource_json_limit']);

export interface QueryIssue {
  /** The key supplied to composeQueries, retained for diagnosis and presentation. */
  source?: string;
  error: Error;
  errorCode?: string;
  refresh?: () => Promise<unknown>;
}

/** Minimal query shape QueryState consumes; QueryResult and PagedQueryResult both satisfy it. */
export interface QueryStateSource<T> {
  data?: T;
  /** All contributing failures, without collapsing capacity and business errors. */
  issues?: readonly QueryIssue[];
  /** useResource exposes the same read-only retry capability as revalidate. */
  revalidate?: () => Promise<unknown>;
  loading: boolean;
  stale: boolean;
  error?: Error;
  errorCode?: string;
  refresh?: () => Promise<unknown>;
}

export interface QueryStateProps<T> {
  query: QueryStateSource<T>;
  /** Empty-state copy (or node) shown when the query settled without a value. */
  empty?: ReactNode | (() => ReactNode);
  children: (value: T) => ReactNode;
}

type QuerySources = Record<string, QueryStateSource<unknown>>;
type QueryValues<S extends QuerySources> = { [K in keyof S]: S[K] extends QueryStateSource<infer T> ? T : never };
const valueOf = <T,>(query: QueryStateSource<T>): T | undefined => query.data;
const refreshOf = (query: QueryStateSource<unknown>) => query.refresh ?? query.revalidate;

/**
 * Combine already-subscribed queries. Every input is required by default; only
 * supplemental reads belong in the optional second argument. This creates no
 * subscriptions, cache, dependency graph or mutation/replay behavior.
 */
export function composeQueries<Required extends QuerySources, Optional extends QuerySources = Record<never, never>>(
  required: Required,
  optional?: Optional,
): QueryStateSource<QueryValues<Required> & Partial<QueryValues<Optional>>> {
  const requiredEntries = Object.entries(required);
  const optionalEntries = Object.entries(optional ?? {});
  if (optionalEntries.some(([source]) => Object.hasOwn(required, source))) throw new Error('Composed query sources must have unique names');
  const entries = [...requiredEntries, ...optionalEntries];
  const issues = entries.flatMap(([source, query]): QueryIssue[] => query.issues?.length
    ? query.issues.map(issue => ({ ...issue, source: issue.source ? `${source}.${issue.source}` : source }))
    : query.error ? [{ source, error: query.error, errorCode: errorCodeOf(query), refresh: refreshOf(query) }] : []);
  const ready = requiredEntries.every(([, query]) => valueOf(query) !== undefined);
  const first = issues[0];
  const refreshers = entries.map(([, query]) => refreshOf(query)).filter((refresh): refresh is () => Promise<unknown> => Boolean(refresh));
  return {
    data: ready ? Object.fromEntries(entries.map(([source, query]) => [source, valueOf(query)])) as QueryValues<Required> & Partial<QueryValues<Optional>> : undefined,
    loading: requiredEntries.some(([, query]) => query.loading),
    stale: entries.some(([, query]) => (valueOf(query) !== undefined || query.error) && query.stale),
    error: first?.error,
    errorCode: first?.errorCode,
    issues,
    refresh: refreshers.length ? async () => {
      // All reads finish even if one fails; no successful refresh is discarded.
      const results = await Promise.allSettled(refreshers.map(refresh => Promise.resolve().then(refresh)));
      const failed = results.find(result => result.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
    } : undefined,
  };
}

/** Shared first-load and source-preserving error presentation; background refresh stays quiet. */
export function QueryState<T>({ query, empty, children }: QueryStateProps<T>): ReactNode {
  const m = useMessages(sdkMessages);
  const compactOverlay = useContext(NoteViewContext)?.mode === 'compact';
  const [retrying, setRetrying] = useState(false);
  const value = valueOf(query);
  const issues = query.issues?.length ? query.issues : query.error ? [{ error: query.error, errorCode: errorCodeOf(query), refresh: refreshOf(query) }] : [];
  const retry = async (refresh: () => Promise<unknown>) => {
    setRetrying(true);
    try { await refresh(); } catch { /* The query state carries the failure. */ }
    finally { setRetrying(false); }
  };
  const floatIssues = compactOverlay && value !== undefined && issues.length > 0;
  const issueNodes = issues.map((issue, index) => {
    const code = errorCodeOf(issue);
    const notice = JSON_LIMIT_CODES.has(code ?? '') ? m.resultTooLarge : isCapacityCode(code) ? m.displayCapacity : undefined;
    const refresh = refreshOf(query) ?? issue.refresh;
    if (floatIssues) {
      return <div key={issue.source ?? index} role={notice ? "status" : "alert"} data-query-source={issue.source} data-worka-query-compact-issue="" style={{ display: 'flex', alignItems: 'center', gap: 6, maxWidth: '100%', padding: '3px 7px', borderRadius: 'var(--radius-sm, 8px)', background: 'var(--card, var(--background, white))', boxShadow: 'var(--shadow-sm)', fontSize: 11, lineHeight: 1.5, color: 'var(--foreground, currentColor)' }}>
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{!notice && issue.source && `${issue.source}: `}{notice ?? (issue.error.message || m.loadFailed)}</span>
        {refresh && <Button size="xs" variant="secondary" disabled={retrying} onClick={() => void retry(refresh)}>{retrying ? m.processing : m.retry}</Button>}
      </div>;
    }
    return <div key={issue.source ?? index} role={notice ? "status" : "alert"} data-query-source={issue.source} {...(!notice ? { 'data-worka-query-error': '' } : {})} style={{ display: 'grid', gap: 8, justifyItems: 'start', padding: 12, fontSize: 12, color: 'var(--foreground, currentColor)' }}>
      <strong style={{ fontSize: 13 }}>{!notice && issue.source && `${issue.source}: `}{notice ?? m.loadFailed}</strong>
      {!notice && issue.error.message && <p style={{ margin: 0, color: 'var(--muted-foreground, currentColor)', overflowWrap: 'anywhere' }}>{issue.error.message}</p>}
      {refresh && <Button size="sm" variant="secondary" disabled={retrying} onClick={() => void retry(refresh)}>{retrying ? m.processing : m.retry}</Button>}
    </div>;
  });
  const notices = issues.length ? (floatIssues ? <div style={{ position: 'fixed', top: 8, right: 8, zIndex: 10, display: 'grid', gap: 4, maxWidth: 'calc(100% - 16px)' }}>{issueNodes}</div> : issueNodes)
    : value === undefined && query.loading ? <WidgetLoading inline /> : null;
  return <>{notices}<CompactQueryEvidence pending={value === undefined && (issues.length > 0 || query.loading)}>{value !== undefined ? children(value) : !issues.length && !query.loading ? typeof empty === 'function' ? empty() : empty ?? <p style={{ margin: 0, padding: 12, fontSize: 12, color: 'var(--muted-foreground, var(--foreground, currentColor))' }}>{m.empty}</p> : null}</CompactQueryEvidence></>;
}
