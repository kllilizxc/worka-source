import { NoteRouter } from './note-router';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useInsertionEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  createIframeRuntime,
  noteConfigRef,
  resourceKey,
  type IframeRuntimeBridge,
  type Runtime,
  type ActionOptions,
  type StoreRef,
  type StoreSnapshot,
  type Unsubscribe,
  type NoteRuntimeIdentity,
  type JsonValue,
} from "@dsh-workbench/runtime/view";
import { BridgeRuntime as BridgeRuntimeValue } from "@dsh-workbench/runtime/view";
import { getStoreCache, SelectionMemo, storeRefKey, type StoreEntry } from "./store-cache";
import { registerWorkaAnchor } from "./fiber-anchor";
import { ResourceSource, resourceDraftSource, resourceSource } from "./resource-source";
import type { DraftRevision } from "./note-draft-controller";
import { NoteConfigContext, NoteDisplayContext, NoteReadinessContext, NoteViewContext, RecordLinksContext, type WidgetMode, type WidgetLayout } from "./note-view-context";
import { getNoteViewCapabilities } from "./note-view-context";
export { NoteViewContext, type NoteViewContextValue, type WidgetMode, type WidgetLayout } from "./note-view-context";
export { getNoteViewCapabilities } from "./note-view-context";

import { FrontendBridgeContext, FrontendLifecycle, NoteViewCommit, NoteViewModeCommit } from "./frontend-lifecycle";
import { NoteSurfaceProvider } from "./note-surface";
export { NoteDialog } from "./note-surface";
export type { DraftRevision, DraftSourceCursor, NoteDraftSourceSnapshot, NoteDraftSource, NoteDraftOptions, NoteDraftContext, NoteDraftReceipt, NoteDialogProps } from "./note-surface";

export { NoteIcon } from "./note-icon";
export { useLocale, useMessages, useLocaleFormatters } from './locale';
export type { NoteMetadata, NoteIcon as NoteIconDefinition, ActionOptions } from "@dsh-workbench/runtime/view";

export type WidgetProps<Data extends object = Record<string, JsonValue>> = {
  metadata: import("@dsh-workbench/runtime/view").NoteMetadata;
  data: Readonly<Data>;
  updateData: (patch: Partial<Data>) => Promise<{ revision: string }>;
  /** Live presentation mode; switching it does not remount the note root. */
  mode: WidgetMode;
  /** Host-requested item target. Updates in place; undefined means no target. */
  focus?: string;
  /** Changes for each explicit item jump, including a repeated target. */
  focusRequestId?: number;
  layout: Readonly<WidgetLayout>;
  runtime: Runtime;
};

export type WidgetView<Data extends object = Record<string, JsonValue>> = ComponentType<WidgetProps<Data>>;

const RuntimeContext = createContext<Runtime | undefined>(undefined);


export function RuntimeProvider(props: { runtime: Runtime; bridge?: IframeRuntimeBridge; children: ReactNode }): ReactNode {
  const noteId = props.runtime.note.id;
  const configSource = useMemo(() => new ResourceSource<StoreSnapshot<Record<string, JsonValue>>>(props.runtime.resources, {
    name: 'state', input: { ref: noteConfigRef(noteId) }, displayContract: 1 as const,
  }), [props.runtime, noteId]);
  useInsertionEffect(() => { configSource.retain(); return () => configSource.dispose(); }, [configSource]);
  const readinessSource = useMemo(() => new ResourceSource<import("@dsh-workbench/runtime/view").NoteReadiness>(props.runtime.resources, {
    name: 'readiness', input: {}, displayContract: 1 as const,
  }), [props.runtime]);
  useInsertionEffect(() => { readinessSource.retain(); return () => readinessSource.dispose(); }, [readinessSource]);
  const linksSource = useMemo(() => new ResourceSource<JsonValue>(props.runtime.resources, {
    name: 'record.links', input: {}, displayContract: 1 as const,
  }), [props.runtime]);
  useInsertionEffect(() => { linksSource.retain(); return () => linksSource.dispose(); }, [linksSource]);
  return <RuntimeContext.Provider value={props.runtime}><NoteConfigContext.Provider value={configSource}><NoteReadinessContext.Provider value={readinessSource}><RecordLinksContext.Provider value={linksSource}><FrontendBridgeContext.Provider value={props.bridge}><NoteSurfaceProvider bridge={props.bridge} owner={props.runtime}><NoteRouter runtime={props.runtime} bridge={props.bridge}>{props.children}</NoteRouter></NoteSurfaceProvider></FrontendBridgeContext.Provider></RecordLinksContext.Provider></NoteReadinessContext.Provider></NoteConfigContext.Provider></RuntimeContext.Provider>;
}

/** Subscribes to the host snapshot; no note-owned flags or polling actions. */
export function useNoteActivity() {
  const runtime = useRuntime();
  const [snapshot, setSnapshot] = useState<import('@dsh-workbench/runtime/view').NoteActivitySnapshot>();
  const [error, setError] = useState<Error>();
  useEffect(() => {
    let closed = false, received = false;
    const off = runtime.activity.subscribe(value => { received = true; setSnapshot(value); setError(undefined); });
    void runtime.activity.get().then(value => { if (!closed && !received) setSnapshot(value); }, cause => {
      if (!closed && !received) setError(cause instanceof Error ? cause : new Error(String(cause)));
    });
    return () => { closed = true; off(); };
  }, [runtime]);
  return { ...snapshot, loading: snapshot === undefined && error === undefined, error };
}

export function useRuntime(): Runtime {
  const runtime = useContext(RuntimeContext);
  if (!runtime) throw new Error("A note view must be rendered inside RuntimeProvider");
  return runtime;
}

type CallableKey<T> = {
  [K in keyof T]: T[K] extends (...args: any[]) => any ? K : never;
}[keyof T];

type BackgroundHandlerKey<T> = T extends { background: { reconcile: infer K extends string } } ? (string extends K ? never : K) : never;
type PublicActionKey<T> = Exclude<CallableKey<T>, "default" | "setup" | BackgroundHandlerKey<T>>;

type FirstArgument<T> = T extends (input: infer Input, ...rest: any[]) => any ? Input : never;
type ActionResult<T> = T extends (...args: any[]) => infer Result ? Awaited<Result> : never;

/**
 * Derives the public action proxy from `typeof import("./actions")`.  The
 * import is type-only: no generated action module is bundled into the iframe.
 * Pass a draft's save context as the second argument to preserve retry identity.
 */
export type ActionProxy<Actions extends Record<string, unknown>> = {
  [K in PublicActionKey<Actions>]: undefined extends FirstArgument<Actions[K]>
    ? (input?: FirstArgument<Actions[K]>, options?: ActionOptions) => Promise<ActionResult<Actions[K]>>
    : (input: FirstArgument<Actions[K]>, options?: ActionOptions) => Promise<ActionResult<Actions[K]>>;
};

export function useActions<Actions extends Record<string, unknown>>(): ActionProxy<Actions> {
  const runtime = useRuntime();
  return useMemo(
    () =>
      new Proxy(
        {},
        {
          get: (_target, name: string | symbol) => {
            if (typeof name !== "string") return undefined;
            return (input: JsonValue, options?: ActionOptions) => runtime.invokeAction(name, input, options);
          },
        },
      ) as ActionProxy<Actions>,
    [runtime],
  );
}

/** Navigate to an existing native conversation without creating a new turn. */
export function useWorkbench() {
  const runtime = useRuntime();
  return useMemo(() => ({ openLinkedNote: (key:string,direction:"source"|"target") => runtime.openLinkedNote(key,direction), openSetup: () => runtime.openSetup(), requestFromNote: (query:string,input:JsonValue,requestId:string) => runtime.requestFromNote(query,input,requestId), setCompactSurface: (surface: "card" | "transparent") => runtime.setCompactSurface(surface), openSession: (sessionId: string) => runtime.openSession(sessionId), openNote: (noteId:string,itemId?:string) => runtime.openNote(noteId,itemId), copyText:(text:string)=>runtime.copyText(text), openExternal:(url:string)=>runtime.openExternal(url), holdBackground:(spec:Parameters<Runtime["background"]["hold"]>[0])=>runtime.background.hold(spec), releaseBackground:(key:string)=>runtime.background.release(key), listBackground:()=>runtime.background.list() }), [runtime]);
}

/**
 * Keeps this note's surface mounted while `active`, so closing the detail drawer
 * or opening another note does not reload the view (and anything it embeds).
 * The interface drops the hold when the frame goes away, the note is stowed, or
 * the background budget evicts it — `hold` is a request, not a guarantee.
 */
export function useBackgroundHold(
  spec: { key: string; reason?: string; until?: readonly string[]; maxIdleMs?: number },
  active = true,
): void {
  const runtime = useRuntime();
  const key = spec.key;
  const reason = spec.reason;
  const maxIdleMs = spec.maxIdleMs;
  const until = spec.until?.join("|");
  useEffect(() => {
    if (!active || !key) return;
    let held = true;
    void runtime.background.hold({
      key,
      ...(reason ? { reason } : {}),
      ...(until ? { until: until.split("|") } : {}),
      ...(maxIdleMs ? { maxIdleMs } : {}),
    }).catch(() => { held = false; });
    return () => { if (held) void runtime.background.release(key).catch(() => undefined); };
  }, [active, key, reason, until, maxIdleMs, runtime]);
}

// Object-form refs are often created inline. Their logical identity, not the
// caller's object allocation, owns the bridge subscription.
function useStableStoreRef(ref: StoreRef | undefined) {
  const key = ref ? storeRefKey(ref) : undefined;
  return useMemo(() => ref, [key]);
}

/**
 * Reads a store ref through the iframe's shared cache and re-renders only when
 * the selected value changes. `selector` runs on the cached snapshot; while its
 * result compares equal (`isEqual`, default `Object.is`), the previous
 * selection keeps its reference and React skips the update. A failed initial
 * load throws to the nearest error boundary, as before.
 */
export function useStore<Value = JsonValue, Selected = Value>(
  ref: StoreRef | undefined,
  selector?: (value: Value) => Selected,
  isEqual?: (a: Selected, b: Selected) => boolean,
): Selected | undefined {
  ref = useStableStoreRef(ref);
  const runtime = useRuntime();
  const cache = getStoreCache(runtime);
  const selectorRef = useRef(selector);
  selectorRef.current = selector;
  const isEqualRef = useRef(isEqual);
  isEqualRef.current = isEqual;
  const memo = useRef(new SelectionMemo());
  // Selections cached for another ref are meaningless after the ref changes.
  const key = ref ? storeRefKey(ref) : undefined;
  const lastKey = useRef(key);
  if (lastKey.current !== key) {
    memo.current.reset();
    lastKey.current = key;
  }
  const subscribe = useCallback((onStoreChange: () => void) => ref ? cache.subscribe(ref, onStoreChange) : () => undefined, [cache, ref]);
  const getSelection = useCallback((): Selected | undefined => {
    if (!ref) return undefined;
    const entry = cache.getEntry(ref) as StoreEntry<Value> | undefined;
    if (!entry?.snapshot) {
      if (entry?.error) throw entry.error;
      return undefined;
    }
    return memo.current.select(entry.snapshot, selectorRef.current, isEqualRef.current);
  }, [cache, ref]);
  return useSyncExternalStore(subscribe, getSelection, getSelection);
}

export interface WidgetMountOptions<Data extends object> {
  runtime?: Runtime;
  bridge?: IframeRuntimeBridge;
  note?: NoteRuntimeIdentity;
  /** Initial mode; an authenticated host init can update it in the same iframe. */
  mode?: WidgetMode;
  /** Initial item target; later host init messages can replace or clear it. */
  focus?: string;
  mountNode?: HTMLElement;
}

interface GlobalNoteContext<Data extends object> {
  token: string;
  parentOrigin?: string;
  note: NoteRuntimeIdentity;
  mode?: WidgetMode;
  focus?: string;
  focusRequestId?: number;
}

function globalContext<Data extends object>(): GlobalNoteContext<Data> | undefined {
  return (globalThis as { __DSH_WORKBENCH_CONTEXT__?: GlobalNoteContext<Data> }).__DSH_WORKBENCH_CONTEXT__;
}

function subscribeWidgetMode(listener: () => void): Unsubscribe {
  globalThis.addEventListener("dsh-widget-mode", listener);
  return () => globalThis.removeEventListener("dsh-widget-mode", listener);
}

function subscribeNoteFocus(listener: () => void): Unsubscribe {
  globalThis.addEventListener("dsh-note-focus", listener);
  return () => globalThis.removeEventListener("dsh-note-focus", listener);
}

function defaultMountNode(): HTMLElement {
  const documentValue = (globalThis as { document?: Document }).document;
  if (!documentValue?.body) throw new Error("No document body is available for note view");
  return documentValue.body;
}

function WidgetHost<Data extends object>(props: {
  View: WidgetView<Data>;
  runtime: Runtime;
  mode: WidgetMode;
  focus?: string;
}): ReactNode {
  const { View, runtime } = props;
  const capabilities = getNoteViewCapabilities(View);
  const [noteId, setNoteId] = useState(runtime.note.id);
  // One configuration snapshot belongs to the mounted note, not each row that
  // asks useNote() for actions or queries. Subscription remains demand-driven.
  const providerConfig = useContext(NoteConfigContext);
  const configRefKey = resourceKey('state', { ref: noteConfigRef(noteId) });
  const ownConfigSource = useMemo(() => providerConfig?.identity === configRefKey && providerConfig.clientIdentity === runtime.resources
    ? undefined
    : new ResourceSource<StoreSnapshot<Record<string, JsonValue>>>(runtime.resources, {
        name: 'state', input: { ref: noteConfigRef(noteId) }, displayContract: 1 as const,
      }), [providerConfig, configRefKey, runtime, noteId]);
  useInsertionEffect(() => { if (!ownConfigSource) return; ownConfigSource.retain(); return () => ownConfigSource.dispose(); }, [ownConfigSource]);
  const configSource = ownConfigSource ?? providerConfig!;
  const providerLinks = useContext(RecordLinksContext);
  const ownLinksSource = useMemo(() => providerLinks?.clientIdentity === runtime.resources
    ? undefined
    : new ResourceSource<JsonValue>(runtime.resources, {
        name: 'record.links', input: {}, displayContract: 1 as const,
      }), [providerLinks, runtime, noteId]);
  useInsertionEffect(() => { if (!ownLinksSource) return; ownLinksSource.retain(); return () => ownLinksSource.dispose(); }, [ownLinksSource]);
  const linksSource = ownLinksSource ?? providerLinks!;
  // Read the bootstrap's current value as well as future events: another init
  // can arrive between createRoot.render() and this component subscribing.
  const readMode = useCallback(() => globalContext<Data>()?.mode ?? props.mode, [props.mode]);
  const mode = useSyncExternalStore(subscribeWidgetMode, readMode, readMode);
  const readFocus = useCallback(() => {
    const context = globalContext<Data>();
    return context && "focus" in context ? context.focus : props.focus;
  }, [props.focus]);
  const focus = useSyncExternalStore(subscribeNoteFocus, readFocus, readFocus);
  const readFocusRequestId = useCallback(() => globalContext<Data>()?.focusRequestId ?? 0, []);
  const focusRequestId = useSyncExternalStore(subscribeNoteFocus, readFocusRequestId, readFocusRequestId);
  const readMetadata = () => ({ name: runtime.note.name ?? "未命名便笺", icon: runtime.note.icon, access: runtime.note.access });
  const [metadata, setMetadata] = useState(readMetadata);
  useEffect(() => {
    const update = () => {
      const note = globalContext<Data>()?.note;
      if (note) Object.assign(runtime.note, { name: note.name, icon: note.icon, access: note.access });
      setNoteId(runtime.note.id);
      const next = readMetadata();
      setMetadata(current => current.name === next.name && JSON.stringify(current.icon) === JSON.stringify(next.icon) && current.access === next.access ? current : next);
    };
    globalThis.addEventListener("dsh-note-metadata", update);
    update();
    return () => globalThis.removeEventListener("dsh-note-metadata", update);
  }, [runtime]);
  const readLayout = () => (globalThis as { __DSH_WIDGET_LAYOUT__?: WidgetLayout }).__DSH_WIDGET_LAYOUT__ ?? { width: globalThis.innerWidth, maxHeight: globalThis.innerHeight };
  const [layout, setLayout] = useState<WidgetLayout>(readLayout);
  useEffect(() => {
    const update = () => {
      setNoteId(runtime.note.id);
      const next = readLayout();
      setLayout(current => current.width === next.width && current.maxHeight === next.maxHeight ? current : next);
    };
    globalThis.addEventListener("dsh-widget-layout", update);
    update();
    return () => globalThis.removeEventListener("dsh-widget-layout", update);
  }, [runtime]);

  const view = <View {...{} as WidgetProps<Data>} />;
  const fullMetadata = useMemo(() => ({ ...metadata, id: noteId }), [metadata, noteId]);
  const contextValue = useMemo(() => ({ metadata: fullMetadata, mode, focus, focusRequestId, layout, configSource }), [fullMetadata, mode, focus, focusRequestId, layout, configSource]);
  // Split views acknowledge inside each resolved Suspense branch.
  return <RecordLinksContext.Provider value={linksSource}><NoteViewContext.Provider value={contextValue}><NoteViewCommit>{capabilities ? view : <NoteViewModeCommit mode={mode}>{view}</NoteViewModeCommit>}</NoteViewCommit></NoteViewContext.Provider></RecordLinksContext.Provider>;
}

/**
 * Mount a generated view inside its isolated iframe.  Hosts can provide the
 * bridge directly; the default path reads the short-lived bootstrap context
 * injected by the parent document and never receives credentials.
 */
export function mountWidget<Data extends object>(View: WidgetView<Data>, options: WidgetMountOptions<Data> = {}): () => void {
  registerWorkaAnchor();
  const context = globalContext<Data>();
  const note = options.note ?? context?.note;
  const runtime = options.runtime ?? (options.bridge && note ? createRuntimeFromBridge(options.bridge, note) : undefined);
  let bridge = options.bridge;
  if (!runtime && context && note) {
    const parent = (globalThis as { parent?: Parameters<typeof createIframeRuntime>[0]["parent"] }).parent;
    if (!parent) throw new Error("Note view has no parent window bridge");
    const created = createIframeRuntime({ parent, self: globalThis as unknown as Parameters<typeof createIframeRuntime>[0]["self"], parentSource: parent, token: context.token, parentOrigin: context.parentOrigin, note });
    bridge = created.bridge;
    return mountRuntimeWidget(View, created.runtime, { ...options, ...context, bridge });
  }
  if (!runtime) throw new Error("mountWidget requires runtime or bridge plus note context");
  return mountRuntimeWidget(View, runtime, { ...options, ...context, bridge });
}

function createRuntimeFromBridge(bridge: IframeRuntimeBridge, note: NoteRuntimeIdentity): Runtime {
  return new BridgeRuntimeValue(bridge, { note });
}

function mountRuntimeWidget<Data extends object>(
  View: WidgetView<Data>,
  runtime: Runtime,
  options: WidgetMountOptions<Data> & Partial<GlobalNoteContext<Data>>,
): () => void {
  const node = options.mountNode ?? defaultMountNode();
  const root: Root = createRoot(node);
  root.render(
    <RuntimeProvider runtime={runtime} bridge={options.bridge}>
      <FrontendLifecycle><WidgetHost
        View={View}
        runtime={runtime}
        mode={options.mode ?? "expanded"}
        focus={options.focus}
      /></FrontendLifecycle>
    </RuntimeProvider>,
  );
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    window.removeEventListener('pagehide', leave);
    root.unmount();
    options.bridge?.dispose();
  };
  const leave = (event: PageTransitionEvent) => { if (!event.persisted) dispose(); };
  window.addEventListener('pagehide', leave);
  return dispose;
}

type WorkbenchContext = import('@dsh-workbench/runtime/view').WorkbenchContext;

function sameWorkbenchContext(a: WorkbenchContext | undefined, b: WorkbenchContext) {
  if (!a) return false;
  if (a.desktopId !== b.desktopId || a.visible !== b.visible || a.busy !== b.busy || a.lastActivity !== b.lastActivity || a.clientId !== b.clientId || a.animatedMovement !== b.animatedMovement) return false;
  const first = a.scene;
  const second = b.scene;
  if (!first || !second) return first === second;
  if (first.desktopId !== second.desktopId || first.scale !== second.scale) return false;
  for (const key of ["x", "y", "width", "height"] as const) {
    if (first.self[key] !== second.self[key] || first.viewport[key] !== second.viewport[key]) return false;
  }
  if (first.notes.length !== second.notes.length) return false;
  return first.notes.every((note, index) => {
    const other = second.notes[index];
    return note.id === other?.id && note.title === other.title && note.x === other.x && note.y === other.y && note.width === other.width && note.height === other.height;
  });
}

/** Context is window-local; component state and identity remain workbench-global. */
export function useWorkbenchContext(client: import('@dsh-workbench/runtime/view').WorkbenchComponentClient) {
  const [context, setContext] = useState<WorkbenchContext>();
  useEffect(() => {
    let active = true;
    let stop: (() => void) | undefined;
    void client.subscribeContext(value => {
      if (active) setContext(current => sameWorkbenchContext(current, value) ? current : value);
    }).then(release => { if (active) stop = release; else release(); });
    return () => { active = false; stop?.(); };
  }, [client]);
  return context;
}

/** Read the current instance configuration independently from business data. */
export function useNoteConfig<T = Record<string, JsonValue>>(): T | undefined {
  const runtime = useRuntime();
  // Keep the accepted configuration while Activity suspends its subscription.
  // Dropping it on hide can replace editor shapes before the resumed read.
  const viewConfig = useContext(NoteViewContext)?.configSource;
  const providerConfig = useContext(NoteConfigContext);
  const candidate = (viewConfig ?? providerConfig) as ResourceSource<StoreSnapshot<T>> | undefined;
  const configRefKey = resourceKey('state', { ref: noteConfigRef(runtime.note.id) });
  const source = candidate?.identity === configRefKey && candidate.clientIdentity === runtime.resources ? candidate : undefined;
  const resource = useResourceValue<StoreSnapshot<T>>('state', { ref: noteConfigRef(runtime.note.id) }, {}, source);
  if (resource.error && !resource.data) throw resource.error;
  return resource.data?.value;
}

/**
 * Subscribes to a host-projected resource (a note query, readiness, or an
 * extension resource such as `extension.<plugin>.<name>`) and re-renders when
 * selected data or loading/stale/error status changes. Epoch/version fencing is handled here: a late or
 * restarted stream can never roll back newer data, and explicit `revalidate`
 * reads are causal. Views never own refresh timers or recovery loops; hidden
 * presentation branches pause their subscriptions automatically.
 *
 * Returns `{ data, loading, stale, error, revalidate, draftSource }`.
 * `draftSource(select)` adapts the resource into a versioned draft source for
 * `useMutation` with draft options. Prefer `useNote().useQuery` for typed note queries; use this
 * directly for host projections that are not note queries.
 */
export interface ResourceOptions<T, Selected = T> {
  enabled?: boolean;
  client?: import("@dsh-workbench/runtime/view").ResourcesClient;
  /** Selects display data only; host reads, permissions and draft sources stay raw. */
  select?: (data: T) => Selected;
  isEqual?: (a: Selected, b: Selected) => boolean;
}

export function useResource<T = JsonValue, Selected = T>(name: string, input: JsonValue = {}, options: ResourceOptions<T, Selected> = {}) {
  return useResourceValue(name, input, options);
}

/** Configuration may borrow its mounted note's source; ordinary queries own theirs. */
function useResourceValue<T, Selected = T>(name: string, input: JsonValue, options: ResourceOptions<T, Selected>, sharedSource?: ResourceSource<T>) {
  const runtime = useContext(RuntimeContext);
  const resources = options.client ?? runtime?.resources;
  if (!resources) throw new Error("useResource requires a RuntimeProvider or resource client");
  const key = resourceKey(name, input);
  const sharedLinksSource = useContext(RecordLinksContext) as ResourceSource<T> | undefined;
  const sharedReadinessSource = useContext(NoteReadinessContext) as ResourceSource<T> | undefined;
  const ownerSource = sharedSource
    ?? (key === '["record.links",{}]' && sharedLinksSource?.clientIdentity === resources ? sharedLinksSource : undefined)
    ?? (key === '["readiness",{}]' && sharedReadinessSource?.clientIdentity === resources ? sharedReadinessSource : undefined);
  const displayed = useContext(NoteDisplayContext);
  const enabled = displayed && options.enabled !== false;
  const source = useMemo(() => {
    const [name, input] = JSON.parse(key);
    return ownerSource ?? new ResourceSource<T>(resources, { name, input, displayContract: 1 as const });
  }, [resources, key, ownerSource]);
  // Insertion ownership ends only on deletion/key replacement. Activity pauses
  // layout/passive effects, but must not retire an accepted save's causal read.
  useInsertionEffect(() => { if (ownerSource) return; source.retain(); return () => source.dispose(); }, [source, ownerSource]);
  const subscribe = useCallback((listener: () => void) => enabled ? source.subscribe(listener) : () => undefined, [source, enabled]);
  const selectRef = useRef(options.select);
  selectRef.current = options.select;
  const isEqualRef = useRef(options.isEqual);
  isEqualRef.current = options.isEqual;
  const draftTracking = useMemo(() => ({ enabled: false }), [source]);
  const getSelection = useMemo(() => {
    const memo = new SelectionMemo();
    let draftSnapshot: unknown;
    let previous: { data: Selected | undefined; loading: boolean; stale: boolean; error: Error | undefined; errorCode: string | undefined } | undefined;
    return () => {
      const { snapshot, error } = source.get();
      const data = snapshot?.data === undefined ? undefined : memo.selectValue(snapshot, snapshot.data, selectRef.current, isEqualRef.current);
      // A stream can publish a pending status before its first payload. The
      // envelope alone must not dismiss loading or admit the business view.
      const loading = enabled && snapshot?.data === undefined && !error;
      const stale = !!error || (snapshot?.stale ?? true);
      const errorCode = (error as {code?:string}|undefined)?.code;
      if (previous && (!draftTracking.enabled || draftSnapshot === snapshot) && Object.is(previous.data, data) && previous.loading === loading && previous.stale === stale && previous.error === error && previous.errorCode === errorCode) return previous;
      draftSnapshot = snapshot;
      return previous = { data, loading, stale, error, errorCode };
    };
  }, [source, enabled, draftTracking]);
  const selected = useSyncExternalStore(subscribe, getSelection, getSelection);
  // Read through to the raw source at invocation time: a skipped display render
  // must never give an editor an old revision/cursor or selected business shape.
  const draftSource = useCallback(<Value,>(select: (data: T | undefined) => { value: Value; revision?: DraftRevision }) => {
    // Editors consume raw revisions even when their display selection is equal.
    draftTracking.enabled = true;
    const { snapshot, error } = source.get();
    return resourceDraftSource(snapshot, select, source.revalidateForDraft, error);
  }, [source, draftTracking]);
  return { ...selected, revalidate: source.revalidate, draftSource, [resourceSource]: source };
}

/** Local prerequisite facts, not proof of a successful external connection. */
export function useNoteReadiness(options?: {enabled?: boolean}) { return useResource<import("@dsh-workbench/runtime/view").NoteReadiness>("readiness", {}, options); }

export {NoteGuidance} from "./note-guidance";
