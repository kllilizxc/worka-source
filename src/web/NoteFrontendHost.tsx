import { Button } from '@realiz3r/worka-ui/components/ui/button';
import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { createContext, lazy, memo, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { NoteNavigation, SurfaceNavigationContext } from './runtime-contexts';
import type { SurfaceLeaveCapability } from './surface-navigation';
import { RenderBoundary } from './RenderBoundary';
import { NoteInitializationGate } from './NoteInitializationGate';
import { createFrontendStore, type FrontendFrameProps as FrameProps, type FrontendStore, type CanvasFrontendEvents } from './note-frontend-store';
import { createFrontendGeometry, type FrontendGeometry } from './note-frontend-geometry';
import { releaseNoteExpandFrontend } from './note-expand-motion';
import { NoteIcon } from '../../sdk/react/src/note-icon';
import { noteIdentityStyle } from './note-palette';
import { useWorkbenchOnline } from './use-workbench-availability';
import { getStartupState, retryStartup, subscribeStartup } from './startup-state';
import { SavedNoteContent } from './SavedNoteContent';
import { ownerOpeningCompactItems } from './owner-opening';
import { NoteLoadingCard, NoteSyncBadge } from './NoteLoadingCard';
import { useDesktopRenderer } from './desktop/context';
import type { CardPicture } from '../card-picture-contract';
import { peekNoteSnapshot, saveNoteSnapshot, subscribeNoteSnapshot, useHasNoteSnapshot, useNoteSnapshotAddress, useNoteSnapshot } from './note-snapshots';
export type { CanvasFrontendEvents } from './note-frontend-store';

const RuntimeNoteFrame = lazy(() => import('./RuntimeNoteFrame').then(module => ({ default: module.RuntimeNoteFrame })));

type Frontend = FrontendStore & { geometry: FrontendGeometry };
const FrontendContext = createContext<Frontend | null>(null);
const CompactOverviewContext = createContext(false);
export function useCompactOverview() { return useContext(CompactOverviewContext); }

/** Imperative feed rearrangements invalidate the same geometry owner as React. */
export function useNoteFrontendGeometry() { return useContext(FrontendContext)?.geometry ?? null; }

/** Read the current document colour even when its report preceded this surface. */
export function useNoteSurfaceBackground(noteId?: string) {
  const store = useContext(FrontendContext);
  const subscribe = useCallback((cb: () => void) => noteId ? store?.subscribeNote(noteId, cb) ?? (() => {}) : () => {}, [store, noteId]);
  const read = useCallback(() => noteId ? store?.entries.get(noteId)?.surfaceBackground : undefined, [store, noteId]);
  return useSyncExternalStore(subscribe, read, read);
}

export function NoteFrontendProvider({ children }: { children: ReactNode }) {
  const [compactOverview, setCompactOverview] = useState(() => typeof window !== 'undefined' && window.innerWidth <= 768);
  useEffect(() => {
    const resize = () => setCompactOverview(window.innerWidth <= 768);
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  const [store] = useState(() => {
    const value = createFrontendStore();
    return { ...value, geometry: createFrontendGeometry(value) };
  });
  // The layer owns membership, independently of the application children. Its
  // element identity survives parent renders; note updates use per-note signals.
  const [layer] = useState(() => <NoteFrontendLayer store={store} />);
  return <FrontendContext.Provider value={store}><CompactOverviewContext.Provider value={compactOverview}><div className="note-frontend-viewport">{children}{layer}</div></CompactOverviewContext.Provider></FrontendContext.Provider>;
}

function NoteFrontendLayer({ store }: { store: Frontend }) {
  const ids = useSyncExternalStore(store.subscribe, store.ids, store.ids);
  // A renderer may own the hosts' parent; the canvas desktop draws each one.
  const container = useDesktopRenderer()?.frontendLayer;
  useLayoutEffect(() => {
    if (!container) return;
    store.geometry.attach(container);
    return () => store.geometry.attach(null);
  }, [store, container]);
  const hosts = ids.map(id => <NoteFrontendHost key={id} noteId={id} store={store} />);
  return container ? createPortal(hosts, container) : <div ref={store.geometry.attach} className="note-frontend-layer">{hosts}</div>;
}

/** Portals preserve canvas React event ancestry; the DOM parent never changes. */
export function NoteCardHost({ noteId, order, x, y, width, height, events, children }: { noteId: string; order: number; x: number; y: number; width: number; height: number; events?: CanvasFrontendEvents; children: ReactNode }) {
  const store = useContext(FrontendContext);
  const anchor = useRef<HTMLDivElement>(null);
  const subscribe = useCallback((cb: () => void) => store?.subscribeNote(noteId, cb) ?? (() => {}), [store, noteId]);
  const read = useCallback(() => store?.entries.get(noteId)?.target, [store, noteId]);
  const target = useSyncExternalStore(subscribe, read, read);
  useLayoutEffect(() => { if (store && anchor.current) store.compact(noteId, { element: anchor.current, order, events }); }, [store, noteId, order, events]);
  useLayoutEffect(() => { const node = anchor.current; return () => { if (node) store?.removeCompact(noteId, node); }; }, [store, noteId]);
  useLayoutEffect(() => { store?.geometry.committed(noteId); }, [store, noteId, x, y, width, height]);
  if (!store) return children;
  return <><div ref={anchor} className="note-card-anchor" data-note-id={noteId} style={{ position: 'absolute', left: x, top: y, width, height }} />{target && createPortal(children, target)}</>;
}

export const NoteFrontendSlot = memo(function NoteFrontendSlot(props: FrameProps) {
  const store = useContext(FrontendContext);
  const subscribe = useCallback((cb: () => void) => store?.subscribeNote(props.noteId, cb) ?? (() => {}), [store, props.noteId]);
  const readStarted = useCallback(() => Boolean(store?.entries.get(props.noteId)?.started || store?.entries.get(props.noteId)?.slots.expanded?.props.active), [store, props.noteId]);
  useSyncExternalStore(subscribe, readStarted, readStarted);
  const element = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (store && element.current) store.slot(props.noteId, props.mode, { element: element.current, props }); });
  useLayoutEffect(() => { const node = element.current; return () => { if (node) store?.removeSlot(props.noteId, props.mode, node); }; }, [store, props.noteId, props.mode]);
  if (!store) return <InitializedNoteFrame {...props} />;
  return <div ref={element} className={`note-frontend-slot note-frontend-slot-${props.mode}`} style={{ height: props.mode === 'compact' ? props.height : '100%' }} />;
});

const noSubscription = () => () => {};
const PICTURE_SNAPSHOT_READY = <span hidden />;

function InitializedNoteFrame(props:FrameProps) {
  const online = useWorkbenchOnline();
  const started = useRef(false);
  if (online) started.current = true;
  const navigation = useContext(NoteNavigation);
  const subscribe = useCallback((listener: () => void) => navigation?.routes?.subscribe(props.noteId, listener) ?? (() => {}), [navigation?.routes, props.noteId]);
  const read = useCallback(() => navigation?.routes?.get(props.noteId), [navigation?.routes, props.noteId]);
  const route = useSyncExternalStore(subscribe, read, read);
  const { compactSummary: _summary, compactPurpose: _purpose, ...runtime } = props;
  const overview = useMemo(
    () => <SavedNoteContent noteId={props.noteId} source={props.source} route={route} fallback={<NoteSavedOverview {...props} />} />,
    [props.noteId, props.source, route, props.paletteId, props.color, props.icon, props.name, props.compactSummary, props.compactPurpose],
  );
  const projection = useDesktopRenderer()?.cardPictures;
  const hasProjection = Boolean(projection);
  const compactOverview = useCompactOverview();
  const compactMode = props.mode === 'compact';
  const mobileSnapshot = compactMode && compactOverview && !hasProjection;
  const address = useNoteSnapshotAddress(props.noteId, mobileSnapshot);
  const snapshot = useNoteSnapshot(props.noteId, compactMode && !hasProjection, mobileSnapshot);
  const hasPictureSnapshot = useHasNoteSnapshot(props.noteId, compactMode && hasProjection, false);
  const subscribePictures = projection?.subscribe ?? noSubscription;
  const scale = useSyncExternalStore(subscribePictures, () => projection?.scale());
  useLayoutEffect(() => projection?.mount(props.noteId), [projection, props.noteId]);
  useLayoutEffect(() => { projection?.setAddress(props.noteId, address?.key); }, [projection, props.noteId, address?.key]);
  useLayoutEffect(() => {
    if (!projection || !compactMode || !address) return;
    const syncCached = () => {
      const cached = peekNoteSnapshot(address)?.snapshot;
      if (cached) projection.cached(props.noteId, cached);
    };
    syncCached();
    return subscribeNoteSnapshot(address, syncCached);
  }, [projection, compactMode, props.noteId, address]);
  const onPicture = useCallback(async (value: CardPicture | null, cacheable = true) => {
    if (!projection) return;
    const capturedAt = Date.now();
    const published = await projection.receive(props.noteId, value);
    if (published && value && cacheable && address) {
      void saveNoteSnapshot(address, { image: value.picture, width: value.width, height: value.height, hot: [], bare: value.bare === true }, capturedAt);
    }
  }, [projection, props.noteId, address]);
  const onDomSnapshot = useCallback((value: { image: Blob; width: number; height: number; bare: boolean }, capturedAt: number) => {
    if (!address) return;
    void saveNoteSnapshot(address, { image: value.image, width: value.width, height: value.height, hot: [], bare: value.bare }, capturedAt);
  }, [address]);
  const snapshotUrl = !hasProjection ? snapshot?.url : undefined;
  const snapshotBare = !hasProjection ? snapshot?.snapshot?.bare : undefined;
  const snapshotContain = Boolean(!hasProjection && mobileSnapshot && snapshot?.snapshot && snapshot.snapshot.width <= 312);
  const picture = useMemo(
    () => hasProjection
      ? (hasPictureSnapshot ? PICTURE_SNAPSHOT_READY : undefined)
      : snapshotUrl ? <img src={snapshotUrl} alt="" draggable={false} data-bare={snapshotBare || undefined} data-fit={snapshotContain ? 'contain' : undefined} /> : undefined,
    [hasProjection, hasPictureSnapshot, snapshotUrl, snapshotBare, snapshotContain],
  );
  const surface = (initializedView: ReactNode) => started.current ? initializedView : overview;
  const { noteId, name, icon, color, paletteId, onExpand } = props;
  const items = compactMode && online ? ownerOpeningCompactItems(noteId) : undefined;
  const fallbackCard = useMemo(() => {
    if (!compactMode || !online) return overview;
    if (items?.length) return <NoteCompactOverview noteId={noteId} name={name} icon={icon} color={color} paletteId={paletteId} onExpand={onExpand} />;
    return <NoteLoadingCard name={name} icon={icon} still={hasProjection} />;
  }, [compactMode, online, overview, items, noteId, name, icon, color, paletteId, onExpand, hasProjection]);
  const preMountSnapshotFits = Boolean(!hasProjection && picture && snapshot?.snapshot
    && (!props.height || Math.abs(props.height - snapshot.snapshot.height) <= 16)
    && (typeof window !== 'undefined' && window.__WORKBENCH__?.remoteOwner === true || !compactOverview || snapshot.snapshot.width > 312));
  const preMountLoading = useMemo(
    () => compactMode && online && preMountSnapshotFits
      ? <><Button variant="ghost" className="runtime-note-snapshot" aria-label={ui("打开{p0}", { p0: props.name })} onClick={() => props.onExpand?.(props.noteId)}>{picture}</Button><NoteSyncBadge delayed /></>
      : fallbackCard,
    [compactMode, online, preMountSnapshotFits, props.name, props.noteId, props.onExpand, picture, fallbackCard],
  );
  return surface(<NoteInitializationGate {...runtime} pendingFallback={preMountLoading}><RenderBoundary resetKey={props.source} fallback={overview}><Suspense fallback={preMountLoading}><RuntimeNoteFrame {...runtime} cardPictureScale={scale} cardPictureAddress={address?.key} onCardPicture={projection ? onPicture : undefined} onDomSnapshot={!hasProjection && compactMode ? onDomSnapshot : undefined} route={route} onNavigate={navigation?.navigate} loadingFallback={fallbackCard} compactSnapshot={picture} compactSnapshotSize={snapshot?.snapshot}/></Suspense></RenderBoundary></NoteInitializationGate>);
}

function NoteSavedOverview(props: FrameProps) {
  const online = useWorkbenchOnline();
  const summary = props.compactSummary || props.compactPurpose;
  return <div className="note-body note-compact-overview" data-note-host-presentation="saved" style={noteIdentityStyle({ id: props.noteId, paletteId: props.paletteId, color: props.color })}>
    <h2><NoteIcon icon={props.icon} className="note-compact-overview-icon" /><span>{props.name}</span></h2>
    {summary && <p>{summary}</p>}
    <p role="status">{online ? ui('正在打开便笺…') : ui('详情尚未保存在此设备，连接后可打开')}</p>
    {!online && <Button size="sm" variant="secondary" onClick={() => { void retryStartup(); }}>{ui('重新连接')}</Button>}
  </div>;
}

function NoteCompactOverview({ name, icon, paletteId, color, compactSummary, compactPurpose, noteId, onExpand }:
  Pick<FrameProps, 'name' | 'icon' | 'paletteId' | 'color' | 'compactSummary' | 'compactPurpose' | 'noteId' | 'onExpand'>) {
  const items = ownerOpeningCompactItems(noteId);
  const summaryText = compactSummary || compactPurpose;
  return <div className="note-body note-compact-overview" data-note-host-presentation="compact" data-mobile-compact-ready="true" role="button" tabIndex={0} aria-label={ui('打开便笺：{p0}', { p0: name })}
    style={noteIdentityStyle({ id: noteId, paletteId, color })}
    onClick={event => { event.stopPropagation(); onExpand?.(noteId); }}
    onKeyDown={event => { if (event.key !== 'Enter' && event.key !== ' ') return; event.preventDefault(); event.stopPropagation(); onExpand?.(noteId); }}>
    <h2><NoteIcon icon={icon} className="note-compact-overview-icon" /><span>{name}</span></h2>
    {items && items.length > 0 ? (
      <ul className="note-compact-overview-items">
        {items.map((item, index) => (
          <li key={index} className="note-compact-overview-item" data-done={item.done || undefined}>
            <span className="note-compact-overview-bullet" aria-hidden="true" />
            <span className="note-compact-overview-item-title">{item.title}</span>
            {item.badge && <span className="note-compact-overview-badge">{item.badge}</span>}
          </li>
        ))}
      </ul>
    ) : <p>{summaryText || ui('打开便笺')}</p>}
  </div>;
}

function CachedCompactSnapshotOverview({ noteId, compact }: { noteId: string; compact: { props: FrameProps } }) {
  const compactOverview = useCompactOverview();
  const startup = useSyncExternalStore(subscribeStartup, getStartupState, getStartupState);
  const snapshot = useNoteSnapshot(noteId, true, compactOverview);
  const meta = snapshot?.snapshot;
  const connecting = startup.phase === 'cached' || startup.phase === 'starting';
  const fits = Boolean(snapshot?.url && meta
    && (!compact.props.height || Math.abs(compact.props.height - meta.height) <= 16)
    && (typeof window !== 'undefined' && window.__WORKBENCH__?.remoteOwner === true || !compactOverview || meta.width > 312));
  if (fits && snapshot?.url && meta) {
    return <div className="runtime-note-frame runtime-note-frame-compact" data-mobile-compact-ready="true" style={{ '--runtime-note-height': `${compact.props.height ?? meta.height}px` } as React.CSSProperties}>
      <Button variant="ghost" className="runtime-note-snapshot" aria-label={ui("打开{p0}", { p0: compact.props.name })} onClick={() => compact.props.onExpand?.(noteId)}>
        <img src={snapshot.url} alt="" draggable={false} data-bare={meta.bare || undefined} data-fit={compactOverview && meta.width <= 312 ? 'contain' : undefined} />
      </Button>
      {connecting && <NoteSyncBadge delayed />}
    </div>;
  }
  if (connecting && typeof window !== 'undefined' && window.__WORKBENCH__?.remoteOwner === true && !ownerOpeningCompactItems(noteId)?.length) {
    return <div className="runtime-note-frame runtime-note-frame-compact" data-mobile-compact-ready="true" role="button" tabIndex={0} aria-label={ui("打开{p0}", { p0: compact.props.name })}
      style={{ '--runtime-note-height': `${compact.props.height ?? 210}px` } as React.CSSProperties}
      onClick={event => { event.stopPropagation(); compact.props.onExpand?.(noteId); }}
      onKeyDown={event => { if (event.key !== 'Enter' && event.key !== ' ') return; event.preventDefault(); event.stopPropagation(); compact.props.onExpand?.(noteId); }}>
      <NoteLoadingCard name={compact.props.name} icon={compact.props.icon} />
    </div>;
  }
  return <SavedNoteContent noteId={noteId} source={compact.props.source} onActivate={compact.props.onExpand ? () => compact.props.onExpand!(noteId) : undefined} fallback={<NoteCompactOverview {...compact.props} />} />;
}
/** The frontend owns one navigation registration; detail contributes its guards. */
export function useNoteFrontendLeaveCapability(noteId: string, capability: RefObject<SurfaceLeaveCapability>) {
  const store = useContext(FrontendContext);
  useLayoutEffect(() => store?.detail(noteId, capability), [store, noteId, capability]);
  return Boolean(store);
}

export function useNoteFrontendFrame(noteId: string) {
  const store = useContext(FrontendContext);
  return useCallback(() => store?.entries.get(noteId)?.target?.parentElement?.querySelector<HTMLIFrameElement>('.note-frontend-content iframe') ?? undefined, [store, noteId]);
}

function NoteFrontendHost({ noteId, store }: { noteId: string; store: Frontend }) {
  useHostLocale();
  const online = useWorkbenchOnline();
  const subscribe = useCallback((cb: () => void) => store.subscribeNote(noteId, cb), [store, noteId]);
  const read = useCallback(() => store.revision(noteId), [store, noteId]);
  useSyncExternalStore(subscribe, read, read);
  const entry = store.entries.get(noteId)!;
  const navigation = useContext(SurfaceNavigationContext);
  const [blocked, setBlocked] = useState(false);
  useLayoutEffect(() => navigation?.register(noteId, {
    interactionBlocked: () => { const current = store.entries.get(noteId); return Boolean(current?.status.inner || current?.detail?.current.interactionBlocked?.()); },
    readEditing: () => {
      const current = store.entries.get(noteId);
      const detail = current?.detail?.current.readEditing?.();
      return { dirty: Boolean(current?.status.dirty || detail?.dirty), saving: Boolean(current?.status.saving || detail?.saving) };
    },
    protected: () => { const current = store.entries.get(noteId); return Boolean(current && (current.status.dirty || current.status.saving || current.detail?.current.protected())); },
    requestLeave: () => {
      const current = store.entries.get(noteId);
      if (current?.detail?.current.requestLeave() === false) return false;
      if (current?.status.dirty || current?.status.saving) { setBlocked(true); return false; }
      return true;
    },
  }), [navigation, noteId, store]);
  const expanded = entry.slots.expanded;
  const compact = entry.slots.compact;
  // A retained/management view keeps its last mode even while hidden; the compact
  // presentation resumes only after the expanded owner actually closes.
  const open = expanded?.props.active === true;
  const selected = open ? expanded : compact ?? expanded;
  // Phones use the same live compact view as desktop. RuntimeNoteFrame owns
  // viewport/startup admission; offline cold recovery falls back to saved content.
  const [started, setStarted] = useState(false);
  const mountFrame = Boolean(selected && (online || started));
  const showOverview = !online && !started && !open && Boolean(compact);
  useLayoutEffect(() => { if (mountFrame) { setStarted(true); store.started(noteId); } }, [mountFrame, store, noteId]);
  const root = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const renderer = useDesktopRenderer();
  useLayoutEffect(() => {
    if (open || window.matchMedia('(prefers-reduced-motion: reduce)').matches) root.current?.removeAttribute('data-note-returned');
  }, [open]);
  const target = useCallback((element: HTMLDivElement | null) => store.target(noteId, element), [store, noteId]);
  useLayoutEffect(() => {
    const shell = root.current, surface = content.current;
    if (!shell || !surface) return;
    // The close controller may already be disposed. The resident surface owns
    // the painted compact arrival, including cancellation on a quick reopen.
    const arrived = (event: AnimationEvent) => {
      if (event.target === surface && event.animationName === 'note-compact-arrive' && shell.dataset.mode === 'compact') shell.removeAttribute('data-note-returned');
    };
    surface.addEventListener('animationend', arrived);
    const unregister = store.geometry.register(noteId, shell, surface);
    const unregisterRenderer = renderer?.registerFrontend?.(noteId, shell);
    return () => { surface.removeEventListener('animationend', arrived); releaseNoteExpandFrontend(noteId, shell); unregister(); unregisterRenderer?.(); };
  }, [store, noteId, renderer]);
  const dirty = useCallback((value: boolean) => store.status(noteId, 'dirty', value), [store, noteId]);
  const saving = useCallback((value: boolean) => store.status(noteId, 'saving', value), [store, noteId]);
  // Dirty and saving arrive in one bridge message but use separate callbacks.
  // Reconcile after the committed render, never in the intermediate half-state.
  useLayoutEffect(() => {
    navigation?.changed();
    if (!entry.status.dirty && !entry.status.saving) setBlocked(false);
  }, [navigation, entry.status.dirty, entry.status.saving]);
  const inner = useCallback((value: boolean) => store.status(noteId, 'inner', value), [store, noteId]);
  const surfaceBackground = useCallback((color?: string) => store.surfaceBackground(noteId, color), [store, noteId]);
  const contentNode = <div ref={content} className="note-frontend-content" {...(open ? {} : entry.compact?.events)} onFocusCapture={() => { if (!open) compact?.props.onActivate?.(noteId); }} onPointerDown={() => { if (!open) compact?.props.onActivate?.(noteId); }}>
      <div className="note-frontend-live" inert={showOverview} aria-hidden={showOverview || undefined}>{mountFrame && selected && <InitializedNoteFrame {...selected.props} compactSummary={compact?.props.compactSummary ?? selected.props.compactSummary} compactPurpose={compact?.props.compactPurpose ?? selected.props.compactPurpose} mode={open ? 'expanded' : compact ? 'compact' : 'expanded'} active={open || Boolean(compact)} visible={!showOverview && selected.props.visible !== false} source={compact?.props.source ?? selected.props.source} onUnsavedChange={dirty} onSavingChange={saving} onInnerDialogChange={inner} onSurfaceBackground={surfaceBackground} viewportTarget={entry.compact?.element} onExpand={compact?.props.onExpand} onActivate={compact?.props.onActivate} />}</div>
      {showOverview && compact && (renderer?.cardPictures
        ? <SavedNoteContent noteId={noteId} source={compact.props.source} onActivate={compact.props.onExpand ? () => compact.props.onExpand!(noteId) : undefined} fallback={<NoteCompactOverview {...compact.props} />} />
        : <CachedCompactSnapshotOverview noteId={noteId} compact={compact} />)}
      {open && !online && !started && selected && <SavedNoteContent noteId={noteId} source={selected.props.source} fallback={<NoteSavedOverview {...compact?.props} {...selected.props} compactSummary={compact?.props.compactSummary} compactPurpose={compact?.props.compactPurpose} />} />}
      {blocked && (entry.status.dirty || entry.status.saving) && <div className="runtime-note-error" role="alert">{entry.status.saving ? ui("正在保存，请等待完成后切换桌面。") : ui("有未保存的修改，请保存或还原后切换桌面。")}</div>}
    </div>;
  return <div ref={root} className="note-frontend-host" data-frontend-note-id={noteId} data-mode={open ? 'expanded' : 'compact'} data-compact-overview={showOverview || undefined} style={{ order: entry.compact?.order ?? 0 }}>
    <div ref={target} className="note-frontend-compact" style={{ visibility: open ? 'hidden' : undefined }} />
    {renderer?.frontendLayer ? <>
      <div className="note-picture-shadow" aria-hidden="true" />
      <div className="note-picture-aperture" data-corner="tl"><div className="note-picture-aperture" data-corner="br"><div className="note-picture-aperture" data-corner="tr"><div className="note-picture-aperture" data-corner="bl">{contentNode}</div></div></div></div>
    </> : contentNode}
  </div>;
}
