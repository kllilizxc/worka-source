import {
  useLayoutEffect,
  useRef,
  useState,
  type CompositionEvent,
  type Dispatch,
  type FocusEvent,
  type ReactNode,
  type SetStateAction,
} from 'react';
import { useLocation, useMatch, useNavigate, useRoutes } from 'react-router';
import { noteHref } from '@dsh-workbench/runtime/view';
import { useNote } from './index';
import { useRuntime } from './internal';
import { useMessages } from './locale';
import { sdkMessages } from './messages';
import { NoteGuidance } from './note-guidance';

export interface NoteRoutesProps {
  children: ReactNode;
  /** Optional primary record collection segment, e.g. `"messages"` -> `messages/:recordId`. */
  recordKind?: string;
  /** Optional additional route patterns rendered by the same view tree, e.g. `["add"]`. */
  paths?: readonly string[];
  /** Custom fallback when no route matches. */
  notFound?: ReactNode;
}

function NoteNotFound() {
  const m = useMessages(sdkMessages);
  const runtime = useRuntime();
  const navigate = useNavigate();
  const homeHref = noteHref(runtime.note.id, '/');
  return (
    <section role="alert" style={{ boxSizing: 'border-box', padding: 16, minWidth: 0 }}>
      <NoteGuidance
        title={m.pageNotFound}
        description=""
        action={{ label: m.returnNoteHome, onPress: () => { void navigate(homeHref, { replace: true }); } }}
      />
    </section>
  );
}

/**
 * Standard note router shell. Matches index `/`, optional explicit `recordKind`
 * and `paths`, any `:collection/:recordId` detail route, and a safe 404 alert.
 */
export function NoteRoutes({ children, recordKind, paths, notFound }: NoteRoutesProps) {
  return useRoutes([
    { index: true, element: children },
    ...(recordKind ? [{ path: `${recordKind}/:recordId`, element: children }] : []),
    ...(paths ?? []).map(path => ({ path, element: children })),
    { path: ':collection/:recordId', element: children },
    {
      path: '*',
      element: notFound ?? <NoteNotFound />,
    },
  ]);
}

export type RouteParamChange = string | number | boolean | null | undefined;

const applyUpdater = <T,>(value: SetStateAction<T>, current: T): T =>
  typeof value === 'function' ? (value as (current: T) => T)(current) : value;

/**
 * Synchronizes tabs, filters, flags, pagination, and record detail paths with
 * the note's URL location while keeping form drafts in `useMutation`.
 */
export function usePageState(recordKind?: string) {
  const location = useLocation();
  const navigate = useNavigate();
  const { metadata } = useNote();
  const explicitMatch = useMatch(recordKind ? `/notes/:noteId/${recordKind}/:recordId` : '/__no_note_record__');
  const genericMatch = useMatch('/notes/:noteId/:collection/:recordId');
  const match = recordKind ? explicitMatch : genericMatch;

  const rendered = useRef(location);
  const current = useRef(location);
  if (rendered.current !== location) {
    rendered.current = location;
    current.current = location;
  }

  const params = () => new URLSearchParams(current.current.search);
  const read = (key: string, fallback = '') => new URLSearchParams(location.search).get(key) ?? fallback;
  const segment = recordKind || genericMatch?.params.collection || '';
  const href = (id = '') => noteHref(metadata.id, id && segment ? `/${segment}/${encodeURIComponent(id)}` : '/');

  const change = (values: Record<string, RouteParamChange>, pathname = current.current.pathname, replace = true) => {
    const next = params();
    for (const [key, value] of Object.entries(values)) {
      if (value === null || value === undefined) next.delete(key);
      else next.set(key, String(value));
    }
    const search = next.size ? `?${next.toString()}` : '';
    current.current = { ...current.current, pathname, search };
    navigate({ pathname, search }, { replace });
  };

  const text = (key: string, fallback = ''): [string, Dispatch<SetStateAction<string>>] => [
    read(key, fallback),
    value => {
      const next = applyUpdater(value, params().get(key) ?? fallback);
      change({ [key]: next === fallback ? null : next });
    },
  ];

  const choice = <T extends string>(key: string, allowed: readonly T[], fallback: T): [T, Dispatch<SetStateAction<T>>] => {
    const raw = read(key, fallback);
    const selected = allowed.includes(raw as T) ? (raw as T) : fallback;
    return [
      selected,
      next => {
        const at = params().get(key);
        const resolved = applyUpdater(next, allowed.includes(at as T) ? (at as T) : fallback);
        change({ [key]: resolved === fallback ? null : resolved });
      },
    ];
  };

  const flag = (key: string, fallback = false): [boolean, Dispatch<SetStateAction<boolean>>] => {
    const decode = (value: string | null) => (value === null ? fallback : value === '1');
    return [
      decode(new URLSearchParams(location.search).get(key)),
      value => {
        const next = applyUpdater(value, decode(params().get(key)));
        change({ [key]: next === fallback ? null : next ? '1' : '0' });
      },
    ];
  };

  const integer = (key: string, fallback = 1): [number, Dispatch<SetStateAction<number>>] => {
    const decode = (value: string | null) => (value && /^\d+$/.test(value) && Number(value) > 0 ? Number(value) : fallback);
    return [
      decode(new URLSearchParams(location.search).get(key)),
      value => {
        const next = applyUpdater(value, decode(params().get(key)));
        change({ [key]: next === fallback ? null : next });
      },
    ];
  };

  const fields = <T extends Record<string, string | null>>(defaults: T): [T, Dispatch<SetStateAction<T>>] => {
    const decode = (source: URLSearchParams) =>
      Object.fromEntries(Object.entries(defaults).map(([key, fallback]) => [key, source.get(key) ?? fallback])) as T;
    return [decode(new URLSearchParams(location.search)), value => change(applyUpdater(value, decode(params())))];
  };

  return {
    read,
    text,
    choice,
    flag,
    integer,
    fields,
    change,
    href,
    recordId: match?.params.recordId ?? '',
    open: (id = '', values: Record<string, RouteParamChange> = {}, replace = false) => change(values, href(id), replace),
    location,
  };
}

/**
 * IME-safe URL search input buffer (`?q=`). Preserves pagination cursors/offsets
 * across blur and detail navigation until the search text genuinely changes.
 */
export function useRouteSearch(paramKey = 'q') {
  const location = useLocation();
  const navigate = useNavigate();
  const [value, setValue] = useState(() => new URLSearchParams(location.search).get(paramKey) ?? '');
  const text = useRef(value);
  const at = useRef(location);
  at.current = location;
  const own = useRef(new Set<string>());
  const composing = useRef(false);
  const cancelledComposition = useRef(false);
  const ignoredCompositionValue = useRef<string | undefined>(undefined);

  const params = () => {
    const next = new URLSearchParams(at.current.search);
    const previousQuery = next.get(paramKey) ?? '';
    const changed = previousQuery !== text.current;
    if (text.current) next.set(paramKey, text.current);
    else next.delete(paramKey);
    if (changed) {
      next.delete('cursor');
      next.delete('offset');
      next.delete('page');
    }
    return next;
  };

  const submit = () => {
    const next = params();
    const search = next.size ? `?${next.toString()}` : '';
    const href = at.current.pathname + search;
    if (search !== at.current.search) {
      own.current.add(href);
      if (own.current.size > 64) own.current.delete(own.current.values().next().value!);
      navigate({ pathname: at.current.pathname, search }, { replace: true });
    }
    return next;
  };

  useLayoutEffect(() => {
    const href = location.pathname + location.search;
    if (own.current.delete(href)) {
      if ((new URLSearchParams(location.search).get(paramKey) ?? '') === text.current) own.current.clear();
      return;
    }
    own.current.clear();
    if (composing.current) cancelledComposition.current = true;
    composing.current = false;
    text.current = new URLSearchParams(location.search).get(paramKey) ?? '';
    setValue(text.current);
  }, [location.key, location.pathname, location.search, paramKey]);

  const change = (next: string) => {
    if (cancelledComposition.current) return;
    if (ignoredCompositionValue.current !== undefined) {
      const ignored = ignoredCompositionValue.current;
      ignoredCompositionValue.current = undefined;
      if (next === ignored) return;
    }
    text.current = next;
    setValue(next);
    if (!composing.current) submit();
  };

  const flush = () => {
    composing.current = false;
    return submit();
  };

  const inputProps = {
    onCompositionStart() {
      composing.current = true;
      cancelledComposition.current = false;
      ignoredCompositionValue.current = undefined;
    },
    onCompositionEnd(event: CompositionEvent<HTMLInputElement>) {
      composing.current = false;
      if (cancelledComposition.current) {
        cancelledComposition.current = false;
        ignoredCompositionValue.current = event.currentTarget.value;
        event.currentTarget.value = text.current;
        return;
      }
      change(event.currentTarget.value);
    },
    onBlur(_event: FocusEvent<HTMLInputElement>) {
      if (!cancelledComposition.current) flush();
    },
  };

  return { value, setValue: change, inputProps, params, flush };
}
