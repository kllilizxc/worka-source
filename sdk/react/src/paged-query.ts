import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { resourceKey, type JsonValue, type ResourcesClient } from '@dsh-workbench/runtime/view';
import { resourceSource, type ResourceOwner } from './resource-source';
import { useResource } from './internal';
import { usePreparedQuery, type PreparedQueryOptions } from './prepared-query';

/**
 * One page of a cursor-paginated note query: the query receives
 * `{ ...input, cursor }` and answers `{ items, next?, revision }`,
 * where `next` is the opaque cursor for the following page and `revision`
 * identifies the snapshot the page was read from.
 */
export interface NotePage<Item = JsonValue> {
  items: Item[];
  /** Opaque cursor for the next page; absent on the last page. */
  next?: string;
  /** Snapshot identity; a change invalidates every outstanding cursor. */
  revision: string;
}

export interface PagedQueryOptions<Page = NotePage<JsonValue>> extends Pick<PreparedQueryOptions<Page>, 'prepare' | 'hasContent' | 'revision' | 'pollIntervalMs'> {
  enabled?: boolean;
  /** Test seam matching useResource; defaults to the mounted runtime. */
  client?: ResourcesClient;
  /** Keep the current cursor in the note URL so detail navigation and reopening restore the page. */
  url?: boolean;
}

export interface PagedQueryResult<Item, Page = NotePage<Item>> extends ResourceOwner<Page> {
  /** Items of the current page; empty while the first page loads. */
  items: Item[];
  /** The raw page snapshot, for <QueryState query={...}> composition. */
  data: Page | undefined;
  pageIndex: number;
  hasNext: boolean;
  hasPrevious: boolean;
  next(): void;
  previous(): void;
  /** Back to the first page, keeping the current input. */
  reset(): void;
  refresh(): Promise<void>;
  loading: boolean;
  stale: boolean;
  error: Error | undefined;
  errorCode: string | undefined;
}

// Cursor metadata is bounded as well as page data. Reset always reaches page 0.
const cursorHistoryLimit = 64;
interface Pagination { key: string; revision?: string; base: number; cursors: Array<string | undefined> }

function appendCursor(pagination: Pagination, token: string): Pagination {
  if (pagination.cursors.includes(token)) return pagination;
  const next = [...pagination.cursors, token];
  const drop = Math.max(0, next.length - cursorHistoryLimit);
  return { ...pagination, base: pagination.base + drop, cursors: next.slice(drop) };
}

function errorCodeOf(source: { error?: Error }): string | undefined {
  const direct = (source as { errorCode?: unknown }).errorCode;
  if (typeof direct === 'string') return direct;
  const code = (source.error as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Cursor pagination managed by the framework. The author passes the business
 * input only; the hook owns the cursor stack, resets to the first page when
 * the input identity changes (deep comparison), and discards outstanding
 * cursors when the page's `revision` moves to a new snapshot — two snapshots
 * are never stitched together. Only the current page holds a subscription.
 * Back navigation retains the last 64 cursor positions; reset always returns to page 0.
 */
export function usePagedQuery<Item = JsonValue, Page = NotePage<Item>>(
  name: string,
  input: JsonValue = {},
  options: PagedQueryOptions<Page> = {},
): PagedQueryResult<Item, Page> {
  const key = resourceKey(name, input);
  const [urlParams, setUrlParams] = useSearchParams();
  const urlCursor = options.url ? urlParams.get('cursor') ?? undefined : undefined;
  const [pagination, setPagination] = useState<Pagination>({ key, base: 0, cursors: [undefined, ...(urlCursor ? [urlCursor] : [])] });
  const invalidUrlCursor = useRef<string | undefined>(undefined);

  const setUrlCursor = useCallback((value: string | undefined, replace = false) => {
    invalidUrlCursor.current = undefined;
    setUrlParams(current => {
      const next = new URLSearchParams(current);
      if (value) next.set('cursor', value); else next.delete('cursor');
      return next;
    }, { replace });
  }, [setUrlParams]);

  const sameKey = pagination.key === key;
  const storedCursors = sameKey ? pagination.cursors : [undefined];
  const base = sameKey ? pagination.base : 0;
  const acceptsUrlCursor = Boolean(options.url && sameKey && invalidUrlCursor.current !== urlCursor);

  let cursors = storedCursors;
  let alignedBase = base;
  if (options.url) {
    if (!acceptsUrlCursor || urlCursor === undefined) {
      cursors = [undefined];
      alignedBase = 0;
    } else {
      const urlIndex = storedCursors.indexOf(urlCursor);
      if (urlIndex >= 0) {
        cursors = storedCursors.slice(0, urlIndex + 1);
      } else {
        const appended = appendCursor({ key, revision: pagination.revision, base, cursors: storedCursors }, urlCursor);
        cursors = appended.cursors;
        alignedBase = appended.base;
      }
    }
  }
  if (acceptsUrlCursor && (storedCursors.at(-1) !== urlCursor || alignedBase !== base)) {
    setPagination({ ...pagination, base: alignedBase, cursors });
  }

  const cursor = options.url ? (acceptsUrlCursor ? urlCursor : undefined) : cursors[cursors.length - 1];
  const pageInput = useMemo(
    () => (cursor === undefined ? input : { ...(input as Record<string, JsonValue>), cursor }) as JsonValue,
    // key captures the input identity; spreading the current render's input is intentional.
    [key, cursor], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const rawResource = useResource<Page>(name, pageInput, { enabled: options.enabled, client: options.client });
  const rawRefresh = useCallback(async () => { await rawResource.revalidate(); }, [rawResource.revalidate]);
  const baseQuery = {
    data: rawResource.data,
    loading: rawResource.loading,
    stale: rawResource.stale,
    error: rawResource.error,
    errorCode: rawResource.errorCode,
    draftSource: rawResource.draftSource,
    refresh: rawRefresh,
    [resourceSource]: rawResource[resourceSource],
  };
  const page = usePreparedQuery(baseQuery, {
    prepare: options.prepare,
    hasContent: options.hasContent,
    revision: options.revision,
    pollIntervalMs: options.pollIntervalMs,
    enabled: options.enabled,
  });

  const pageData = page.data as { revision?: string; next?: string; items?: readonly Item[] } | undefined;
  const revision = pageData?.revision;
  const pageErrorCode = errorCodeOf(page);
  const needsReset = !sameKey
    || (revision !== undefined && pagination.revision !== revision && alignedBase + cursors.length > 1)
    || (pageErrorCode === 'collection-stale' && alignedBase + cursors.length > 1);

  if (!sameKey || (revision !== undefined && pagination.revision !== revision) || (pageErrorCode === 'collection-stale' && alignedBase + cursors.length > 1)) {
    if (needsReset) invalidUrlCursor.current = urlCursor;
    setPagination({
      key,
      revision: pageErrorCode === 'collection-stale' ? undefined : revision,
      base: needsReset ? 0 : alignedBase,
      cursors: needsReset ? [undefined] : cursors,
    });
  }

  useEffect(() => {
    if (options.url && urlCursor !== undefined && invalidUrlCursor.current === urlCursor) {
      setUrlCursor(undefined, true);
    }
  });

  const tokenRef = useRef<{ key: string; token?: string }>({ key });
  tokenRef.current = { key, token: pageData?.next };
  const next = useCallback(() => {
    const { key: tokenKey, token } = tokenRef.current;
    if (!token) return;
    setPagination(current => current.key !== tokenKey ? current : appendCursor(current, token));
    if (options.url) setUrlCursor(token);
  }, [options.url, setUrlCursor]);
  const previous = useCallback(() => {
    const previousCursor = cursors.at(-2);
    if (cursors.length <= 1) return;
    setPagination(current => current.cursors.length > 1 ? { ...current, cursors: current.cursors.slice(0, -1) } : current);
    if (options.url) setUrlCursor(previousCursor, true);
  }, [cursors, options.url, setUrlCursor]);
  const reset = useCallback(() => {
    setPagination(current => ({ key: current.key, revision: current.revision, base: 0, cursors: [undefined] }));
    if (options.url) setUrlCursor(undefined, true);
  }, [options.url, setUrlCursor]);

  const items = Array.isArray(pageData?.items) ? (pageData.items as Item[]) : [];
  return {
    [resourceSource]: page[resourceSource],
    items,
    data: page.data,
    pageIndex: alignedBase + cursors.length - 1,
    hasNext: Boolean(pageData?.next && !cursors.includes(pageData.next)),
    hasPrevious: cursors.length > 1,
    next, previous, reset,
    refresh: page.refresh,
    loading: page.loading,
    stale: page.stale,
    error: page.error,
    errorCode: pageErrorCode,
  };
}
