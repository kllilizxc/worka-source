import { Activity, Suspense, useContext, useEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';
import { useInRouterContext, useLocation, useNavigate } from 'react-router';
import { noteHref } from '@dsh-workbench/runtime/view';
import { NoteRoutes, type NoteRoutesProps } from './routing';
import { NoteDisplayContext, NotePausedContext, NoteViewContext, setNoteViewCapabilities } from './note-view-context';
import { WidgetLoading } from './widget-loading';
import { FrontendDisplayContext, NoteViewBranchBoundary, NoteViewModeCommit, NoteViewModuleError } from './frontend-lifecycle';
import { useNoteReadiness, useRuntime } from './internal';
import { NotePrerequisitesGate, type NotePrerequisitesOptions } from './note-prerequisites';

export { getNoteViewCapabilities } from './note-view-context';
export type { NoteViewCapabilities } from './note-view-context';

type ViewLoader = () => Promise<{ default: ComponentType }>;
function moduleLoader(loader: ViewLoader) {
  let value: { default: ComponentType } | undefined, error: NoteViewModuleError | undefined, pending: Promise<void> | undefined;
  return {
    get value() { return value; },
    get error() { return error; },
    load() {
      return pending ??= Promise.resolve().then(loader).then(result => {
        if (!result || !result.default) error = new NoteViewModuleError(new Error('View module has no default export'));
        else value = result;
      }, cause => { error = new NoteViewModuleError(cause); });
    },
  };
}
type ViewModule = ReturnType<typeof moduleLoader>;

/** Loading the initial branch is a normal pending state, rather than a React
 * suspension after the prerequisite fallback has already committed. React's
 * fallback throttle would otherwise delay every fast successful module load. */
function LoadedBranch({ module, mode, fallback }: { module: ViewModule; mode: 'compact' | 'expanded'; fallback: ReactNode }) {
  const [, update] = useState(0);
  const pending = !module.value && !module.error;
  useEffect(() => {
    let active = true;
    if (pending) void module.load().then(() => { if (active) update(value => value + 1); });
    return () => { active = false; };
  }, [module, pending]);
  if (module.error) throw module.error;
  if (!module.value) return fallback;
  const View = module.value.default;
  return <NoteViewModeCommit mode={mode}><View /></NoteViewModeCommit>;
}
export interface NoteViewDefinition {
  compact: ViewLoader;
  expanded: ViewLoader;
  fallback?: ReactNode;
  /**
   * Gate both branches behind host prerequisites (missing configuration or
   * backend capabilities show the setup guide instead of the view). On by
   * default; pass `{ configurationInView: true }` when the view itself renders
   * the configuration form, or `false` to opt out.
   */
  prerequisites?: boolean | NotePrerequisitesOptions;
  /**
   * Declarative compact surface, replacing a manual
   * `host.setCompactSurface('transparent')` effect. Applied while the compact
   * branch is displayed; the host restores the default card on view switches.
   */
  compactSurface?: 'card' | 'transparent';
  /** Standard expanded routes; the same business component renders index and record detail. */
  routes?: Omit<NoteRoutesProps, 'children'>;
  /** Host record jumps navigate to this expanded detail route, including repeated targets. */
  recordKind?: string;
}

function ManagedRecordFocus({ kind, children }: { kind?: string; children: ReactNode }) {
  const context = useContext(NoteViewContext)!;
  const location = useLocation();
  const navigate = useNavigate();
  const handled = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!kind || !context.focus) return;
    const token = JSON.stringify([context.focus, context.focusRequestId]);
    if (handled.current === token) return;
    handled.current = token;
    void navigate({ pathname: noteHref(context.metadata.id, `/${kind}/${encodeURIComponent(context.focus)}`), search: location.search }, { replace: true });
  }, [kind, context.focus, context.focusRequestId, context.metadata.id, location.search, navigate]);
  return children;
}

function RouterExpandedBranchBoundary({ noteId, children }: { noteId: string; children: ReactNode }) {
  const location = useLocation();
  const navigate = useNavigate();
  const homeHref = noteHref(noteId, '/');
  const isSubPage = location.pathname !== homeHref || location.search !== '';
  return (
    <NoteViewBranchBoundary
      mode="expanded"
      resetKey={`${location.pathname}${location.search}`}
      onReturnHome={isSubPage ? () => { void navigate(homeHref, { replace: true }); } : undefined}
    >
      {children}
    </NoteViewBranchBoundary>
  );
}

function ExpandedBranchBoundary({ noteId, children }: { noteId: string; children: ReactNode }) {
  const inRouter = useInRouterContext();
  return inRouter
    ? <RouterExpandedBranchBoundary noteId={noteId}>{children}</RouterExpandedBranchBoundary>
    : <NoteViewBranchBoundary mode="expanded">{children}</NoteViewBranchBoundary>;
}

/** One existing root and iframe, with detail code first imported on opening. */
export function defineNoteView(definition: NoteViewDefinition): () => ReactNode {
  const compact = moduleLoader(definition.compact);
  const expanded = moduleLoader(definition.expanded);
  const prerequisites: NotePrerequisitesOptions | undefined = definition.prerequisites === false ? undefined
    : typeof definition.prerequisites === 'object' ? definition.prerequisites : {};
  function NoteView() {
    const context = useContext(NoteViewContext);
    if (!context) throw new Error('defineNoteView must be rendered inside a mounted note view');
    const mode = context.mode;
    const runtime = useRuntime();
    const shared = context.metadata.access?.kind === 'shared';
    const readiness = useNoteReadiness({ enabled: !shared });
    const paused = Boolean(readiness.data?.paused || readiness.data?.desktopPaused);
    const displayed = useContext(FrontendDisplayContext);
    const [visited, setVisited] = useState({ compact: mode === 'compact', expanded: mode === 'expanded' });
    if (!visited[mode]) setVisited({ ...visited, [mode]: true });
    const surface = definition.compactSurface;
    useEffect(() => {
      if (!surface || mode !== 'compact') return;
      void runtime.setCompactSurface(surface).catch(() => undefined);
    }, [runtime, surface, mode]);
    const fallback = definition.fallback === undefined ? <WidgetLoading /> : definition.fallback;
    const branch = (node: ReactNode) => prerequisites === undefined ? node : <NotePrerequisitesGate options={prerequisites}>{node}</NotePrerequisitesGate>;
    // Do not initially render an unopened hidden Activity: React may prerender
    // hidden children, which would start their imports and queries too early.
    return <NotePausedContext.Provider value={paused}>
      {(visited.compact || mode === 'compact') && <NoteDisplayContext.Provider value={displayed && mode === 'compact'}><Activity mode={displayed && mode === 'compact' ? 'visible' : 'hidden'}>{branch(<NoteViewBranchBoundary mode="compact"><Suspense fallback={fallback}><LoadedBranch module={compact} mode="compact" fallback={fallback} /></Suspense></NoteViewBranchBoundary>)}</Activity></NoteDisplayContext.Provider>}
      {(visited.expanded || mode === 'expanded') && <NoteDisplayContext.Provider value={displayed && mode === 'expanded'}><Activity mode={displayed && mode === 'expanded' ? 'visible' : 'hidden'}>{branch(<ExpandedBranchBoundary noteId={context.metadata.id}><Suspense fallback={fallback}><ManagedRecordFocus kind={definition.recordKind ?? definition.routes?.recordKind}>{definition.routes ? <NoteRoutes {...definition.routes}><LoadedBranch module={expanded} mode="expanded" fallback={fallback} /></NoteRoutes> : <LoadedBranch module={expanded} mode="expanded" fallback={fallback} />}</ManagedRecordFocus></Suspense></ExpandedBranchBoundary>)}</Activity></NoteDisplayContext.Provider>}
    </NotePausedContext.Provider>;
  }
  setNoteViewCapabilities(NoteView, { lifecycle: 1, state: 'query' });
  return NoteView;
}
