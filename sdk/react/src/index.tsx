import { useContext, useMemo, useCallback, useRef, useState } from 'react';
import type { NoteConfig, NoteBindingsValues, NoteOperation, InputOf, OutputOf } from '@dsh-workbench/runtime';
import type { ActionOptions, JsonValue } from '@dsh-workbench/runtime/view';
import { NOTE_FILE_MAX_BYTES } from '@dsh-workbench/runtime/view';
import { NoteViewContext, useRuntime, useNoteConfig, useNoteReadiness, useResource, useWorkbench } from './internal';
import { usePagedQuery, type PagedQueryResult } from './paged-query';
import { usePreparedQuery, type PreparedQueryOptions, type PreparedQueryResult } from './prepared-query';
import type { ResourceOptions } from './internal';
import { resourceSource, type ResourceOwner } from './resource-source';
import { noteActionBinding } from './action-binding';
import type { NoteLink, LinkInterface } from '@dsh-workbench/runtime';

export { NoteDialog } from './note-surface';
export type { DraftRevision, DraftSourceCursor, NoteDraftSourceSnapshot, NoteDraftSource, NoteDraftOptions, NoteDraftCommand, NoteDraftContext, NoteDraftReceipt, NoteDialogProps } from './note-surface';
export { ManagedEmbed } from './managed-embed';
export type { ManagedEmbedProps } from './managed-embed';
export { defineNoteView } from './note-view';
export type { NoteViewDefinition, NoteViewCapabilities } from './note-view';
export { NoteIcon } from './note-icon';
export { RelatedRecords } from './related-records';
export type { RelatedRecordsProps } from './related-records';
import { useRecordLinksResource } from './related-records';
export { NoteSurface, NoteHeader, Section, StatusBadge, List, ListRow, EmptyState, FilterToolbar, SyncStatusBadge } from './kit';
export type { Tone, FilterTabItem } from './kit';
/** @deprecated Retained for ABI 4 compatibility; use `useNote().useQuery(..., { prepare, pollIntervalMs })` instead. */
export { isReadOnlyPreviewEnv, useAutoSync, useCopyText, useNoteNavigate, useRecordFocus, useCompactRowBudget } from './convenience';
export type { AutoSyncOptions, AutoSyncState, CopyTextState, CompactRowBudgetOptions } from './convenience';
/** @deprecated Retained for ABI 4 compatibility; use `useNote().useQuery(..., { prepare, pollIntervalMs })` instead. */
export { usePreparedQuery } from './prepared-query';
export type { PreparedQueryOptions, PreparedQueryResult } from './prepared-query';
export { NoteRoutes, usePageState, useRouteSearch } from './routing';
export type { NoteRoutesProps, RouteParamChange } from './routing';
export { useUi } from './locale';
export type { UiFormatters, UiLocaleContext } from './locale';
export { NoteGuidance, useResource } from './internal';
/** @deprecated `defineNoteView` mounts prerequisite gating automatically. */
export { NotePrerequisitesGate } from './note-prerequisites';
export type { NotePrerequisitesOptions } from './note-prerequisites';
export { usePagedQuery } from './paged-query';
export type { NotePage, PagedQueryOptions, PagedQueryResult } from './paged-query';
/** @deprecated Retained for ABI 4 compatibility. */
export { useViewState } from './view-state';
export { useMutation, mutationStatus } from './use-mutation';
export type { Mutation, MutationOptions, MutationStatus, MutationDraftOptions, MutationLocalDraftOptions, DraftMutation } from './use-mutation';
export type { ActionRunner, ActionOutcome, ReceiptActionOptions, BoundActionOptions, BoundActionRunner } from './mutation-runner';
export { QueryState, composeQueries } from './query-state';
export type { QueryStateProps, QueryStateSource, QueryIssue } from './query-state';
export type { ResourceOptions } from './internal';
export type { NoteMetadata, NoteIcon as NoteIconDefinition, ActionOptions } from '@dsh-workbench/runtime/view';

type NoteModule = { note: unknown };
type OperationInput<T> = InputOf<T>;
type OperationOutput<T> = OutputOf<T>;
type OperationKeys<M, K extends 'query' | 'mutation' | 'action'> = { [P in keyof M]: M[P] extends NoteOperation<any, any, K> ? P : never }[keyof M];
export type NoteActions<M, Kind extends 'action' | 'mutation' = 'action'> = { [K in OperationKeys<M, Kind>]: Record<string, never> extends OperationInput<M[K]>
  ? (input?: OperationInput<M[K]>, options?: ActionOptions) => Promise<OperationOutput<M[K]>>
  : (input: OperationInput<M[K]>, options?: ActionOptions) => Promise<OperationOutput<M[K]>> };
type Queries<M> = Pick<M, OperationKeys<M, 'query'>>;
export interface QueryResult<T, Raw = T> extends ResourceOwner<Raw> {
  data: T | undefined; loading: boolean; stale: boolean; error: Error | undefined; errorCode?: string;
  refresh(): Promise<void>;
  /** Draft projection always receives the original query output, before select. */
  draftSource<Value>(select: (data: Raw | undefined) => { value: Value; revision?: import('./note-draft-controller').DraftRevision }): import('./note-draft-controller').NoteDraftSource<Value>;
}
type QueryArgs<Input, Options> = Record<string, never> extends Input ? [input?: Input, options?: Options] : [input: Input, options?: Options];
export interface NoteQueryHook<M> {
  <K extends Extract<keyof Queries<M>, string>, Selected = OperationOutput<Queries<M>[K]>>(name: K,
    ...args: QueryArgs<OperationInput<Queries<M>[K]>, Omit<ResourceOptions<OperationOutput<Queries<M>[K]>, Selected>, 'client'> & Pick<PreparedQueryOptions<Selected>, 'prepare' | 'hasContent' | 'revision' | 'pollIntervalMs'>>): QueryResult<Selected, OperationOutput<Queries<M>[K]>>;
}
/** @deprecated Use `NoteQueryHook` via `useNote().useQuery(..., { prepare, pollIntervalMs })` instead. */
export interface NotePreparedQueryHook<M> {
  <K extends Extract<keyof Queries<M>, string>, Selected = OperationOutput<Queries<M>[K]>>(
    name: K,
    input: OperationInput<Queries<M>[K]>,
    options: PreparedQueryOptions<Selected> & Omit<ResourceOptions<OperationOutput<Queries<M>[K]>, Selected>, 'client'>,
  ): PreparedQueryResult<Selected, OperationOutput<Queries<M>[K]>>;
}
type PagedItem<T> = T extends { items: ReadonlyArray<infer I> } ? I : T extends { features: ReadonlyArray<infer F> } ? F : never;
type PagedKeys<M> = { [K in keyof Queries<M>]: OperationOutput<Queries<M>[K]> extends { revision: string; next?: string } ? K : never }[keyof Queries<M>];
type PagedInput<T> = Omit<T, 'cursor'> & { cursor?: never };
export interface NotePagedQueryHook<M> {
  /** The hook owns the cursor; the author supplies only business filters. */
  <K extends Extract<PagedKeys<M>, string>>(name: K,
    ...args: QueryArgs<PagedInput<OperationInput<Queries<M>[K]>>, Omit<import('./paged-query').PagedQueryOptions<OperationOutput<Queries<M>[K]>>, 'client'>>): PagedQueryResult<PagedItem<OperationOutput<Queries<M>[K]>>, OperationOutput<Queries<M>[K]>>;
}

/** Subscribe to external host bindings (`binding.path` / `binding.note` / `binding.secret` / `binding.service`) without gating the view. */
export interface NoteBindingsView<M extends NoteModule> {
  readonly values: Readonly<NoteBindingsValues<M['note']>>;
  readonly missing: readonly string[];
  readonly ready: boolean;
  openSetup(): Promise<void>;
}

function useBindingsView<M extends NoteModule>(
  config: Record<string, unknown> | undefined,
  enabled: boolean,
): NoteBindingsView<M> {
  const runtime = useRuntime();
  const view = useContext(NoteViewContext);
  if (!view) throw new Error('useBindings must be rendered inside a mounted note view');
  const shared = view.metadata.access?.kind === 'shared';
  const readiness = useNoteReadiness({ enabled: enabled && !shared });
  const missing = readiness.data?.missingBindings ?? [];
  const contracts = readiness.data?.bindings;
  const values = useMemo(() => {
    const out: Record<string, unknown> = { ...(config ?? {}) };
    if (contracts) {
      for (const [key, contract] of Object.entries(contracts)) {
        if (contract.kind === 'service') out[key] = contract.service;
        else if (contract.kind === 'secret') out[key] = contract.credentialRef;
      }
    }
    return Object.freeze(out) as Readonly<NoteBindingsValues<M['note']>>;
  }, [config, contracts]);
  const openSetup = useCallback(async () => { await runtime.openSetup(); }, [runtime]);
  return useMemo(() => ({
    values,
    missing,
    ready: missing.length === 0,
    openSetup,
  }), [values, missing, openSetup]);
}

export function useBindings<M extends NoteModule = { note: unknown }>(): NoteBindingsView<M> {
  const view = useContext(NoteViewContext);
  if (!view) throw new Error('useBindings must be rendered inside a mounted note view');
  const config = useNoteConfig<Record<string, unknown>>();
  return useBindingsView<M>(config, true);
}

/** A view receives one model-bound API. Backend imports must remain type-only. */
export function useNote<M extends NoteModule>() {
  const runtime = useRuntime();
  const view = useContext(NoteViewContext);
  if (!view) throw new Error('useNote must be rendered inside a mounted note view');
  const [bindingsEnabled, setBindingsEnabled] = useState(false);
  const bindingsRequested = useRef(false);
  const config = useNoteConfig<Partial<NoteConfig<M['note']>>>();
  const bindings = useBindingsView<M>(config as Record<string, unknown> | undefined, bindingsEnabled);
  const workbench = useWorkbench();
  const commands = useMemo(() => {
    const methods = new Map<string, (input: JsonValue, options?: ActionOptions) => Promise<unknown>>();
    return new Proxy({}, { get: (_target, name) => {
      if (typeof name !== 'string') return undefined;
      let method = methods.get(name);
      if (!method) {
        method = (input = {}, options) => runtime.invokeAction(name, input, options);
        Object.defineProperty(method, noteActionBinding, { value: { runtime, name } });
        methods.set(name, method);
      }
      return method;
    } });
  }, [runtime]);
  function useQuery<K extends Extract<keyof Queries<M>, string>, Selected = OperationOutput<Queries<M>[K]>>(name: K, input: OperationInput<Queries<M>[K]>, options?: Omit<ResourceOptions<OperationOutput<Queries<M>[K]>, Selected>, 'client'> & Pick<PreparedQueryOptions<Selected>, 'prepare' | 'hasContent' | 'revision' | 'pollIntervalMs'>): QueryResult<Selected, OperationOutput<Queries<M>[K]>> {
    const { prepare, hasContent, revision, pollIntervalMs, ...resourceOptions } = options ?? {};
    const result = useResource<OperationOutput<Queries<M>[K]>, Selected>(name, (input ?? {}) as JsonValue, { ...resourceOptions, client: runtime.resources });
    const refresh = useCallback(async () => { await result.revalidate(); }, [result.revalidate]);
    const query = { data:result.data, loading:result.loading, stale:result.stale, error:result.error, errorCode:result.errorCode, draftSource:result.draftSource, refresh, [resourceSource]:result[resourceSource] };
    const prepared = usePreparedQuery(query, { prepare, hasContent, revision, pollIntervalMs, enabled: options?.enabled });
    const { reload: _reload, ...output } = prepared;
    return output;
  }
  function usePrepared<K extends Extract<keyof Queries<M>, string>, Selected = OperationOutput<Queries<M>[K]>>(
    name: K,
    input: OperationInput<Queries<M>[K]>,
    options: PreparedQueryOptions<Selected> & Omit<ResourceOptions<OperationOutput<Queries<M>[K]>, Selected>, 'client'>,
  ): PreparedQueryResult<Selected, OperationOutput<Queries<M>[K]>> {
    const { prepare: _prepare, hasContent: _hasContent, revision: _revision, pollIntervalMs: _pollIntervalMs, ...resourceOptions } = options;
    const query = useQuery<K, Selected>(name, input, resourceOptions);
    return usePreparedQuery(query, options);
  }
  function usePaged<K extends Extract<PagedKeys<M>, string>>(name: K, input: OperationInput<Queries<M>[K]>, options?: Omit<import('./paged-query').PagedQueryOptions<OperationOutput<Queries<M>[K]>>, 'client'>): PagedQueryResult<PagedItem<OperationOutput<Queries<M>[K]>>, OperationOutput<Queries<M>[K]>> {
    return usePagedQuery<PagedItem<OperationOutput<Queries<M>[K]>>, OperationOutput<Queries<M>[K]>>(name, (input ?? {}) as JsonValue, { ...options, client: runtime.resources });
  }
  const files = useMemo(() => ({
    nativeAvailable: runtime.files?.nativeAvailable ?? false,
    openNative: runtime.files?.openNative,
    info: (ref: import('@dsh-workbench/runtime').NoteFileRef) => runtime.files.info(ref),
    read: (ref: import('@dsh-workbench/runtime').NoteFileRef) => runtime.files.read(ref),
    remove: (ref: import('@dsh-workbench/runtime').NoteFileRef) => runtime.files.remove(ref),
    put: async (file: File, options: {requestId:string}) => {
      if (file.size > NOTE_FILE_MAX_BYTES) throw new Error('Note files must be at most 20 MiB');
      return runtime.files.put(new Uint8Array(await file.arrayBuffer()), {name:file.name,mime:file.type || 'application/octet-stream',requestId:options.requestId});
    },
  }), [runtime]);
  const host = useMemo(() => ({ ...workbench, resources: runtime.resources,
    resolvePreviewUrl: (url: string) => runtime.resolvePreviewUrl(url),
  }), [workbench, runtime]);
  return { metadata: view.metadata, mode: view.mode, focus: view.focus, focusRequestId: view.focusRequestId, layout: view.layout,
    navigation: runtime.navigation,
    config: (config ?? {}) as Readonly<Partial<NoteConfig<M['note']>>>,
    get bindings() {
      if (!bindingsRequested.current) {
        bindingsRequested.current = true;
        queueMicrotask(() => setBindingsEnabled(true));
      }
      return bindings;
    },
    actions: commands as NoteActions<M, 'action'>, mutations: commands as NoteActions<M, 'mutation'>,
    commands: commands as NoteActions<M, 'action'> & NoteActions<M, 'mutation'>,
    useQuery: useQuery as NoteQueryHook<M>,
    /** @deprecated Use `useQuery(name, input, { prepare, pollIntervalMs })` instead. */
    usePreparedQuery: usePrepared as NotePreparedQueryHook<M>,
    usePagedQuery: usePaged as NotePagedQueryHook<M>,
    files, host };
}

/** Subscribe to framework-owned links for one record in the current note. */
export type LinkedRecord = NoteLink & { readonly interface: LinkInterface };
export function useLinks(recordId: string) {
  const runtime = useRuntime();
  const result = useRecordLinksResource(recordId);
  const refresh = useCallback(async () => { await result.revalidate(); }, [result.revalidate]);
  const data = useMemo(() => result.data?.map(link => ({ ...link, interface: runtime.linkInterface(recordId, link.id) })), [runtime, recordId, result.data]);
  return { links: data ?? [], data, loading: result.loading, stale: result.stale, error: result.error, errorCode: result.errorCode, refresh };
}

/** The host-delivered record location for this note; updates for each navigation request. */
export function useLocation() {
  const view = useContext(NoteViewContext);
  if (!view) throw new Error('useLocation must be rendered inside a mounted note view');
  return { recordId: view.focus || undefined, requestId: view.focusRequestId ?? 0 };
}

/** @deprecated Retained for ABI 4 compatibility; prefer semantic typography and `@/components/charts`. */
export { HeroStat, Ring, Sparkline, BarMini, DayGrid } from "./visuals";
