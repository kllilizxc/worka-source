import { CompactUsageScope } from './compact-usage';
import { Button } from '@realiz3r/worka-ui/components/ui/button';
import { Component, createContext, useContext, useEffect, useInsertionEffect, useLayoutEffect, useMemo, useState, type ErrorInfo, type ReactNode } from 'react';
import { IFRAME_BRIDGE_VERSION, type IframeRuntimeBridge } from '@dsh-workbench/runtime/view';
import { NoteGuidance } from './note-guidance';
import { NoteHeader } from './kit';
import { useMessages } from './locale';
import { sdkMessages } from './messages';

const IGNORED_STACK_FRAMES = new Set([
  'div', 'span', 'section', 'article', 'main', 'header', 'footer', 'button',
  'Activity', 'Suspense', 'FrontendErrorBoundary', 'NoteViewBranchBoundary',
  'RouterExpandedBranchBoundary', 'ExpandedBranchBoundary', 'LoadedBranch',
  'NoteView', 'WidgetHost', 'FrontendLifecycle', 'RuntimeProvider', 'NoteRouter',
  'NoteSurfaceProvider', 'NoteViewCommit', 'NoteViewModeCommit',
  'CompactUsageScope', 'NotePrerequisitesGate', 'RenderedRoute', 'Routes', 'Router',
]);

function summarizeComponentStack(componentStack?: string | null): string {
  if (!componentStack) return '';
  const names: string[] = [];
  for (const raw of componentStack.split('\n')) {
    const match = /^\s*at\s+([A-Za-z0-9_$]+(?:\.[A-Za-z0-9_$]+)?)/.exec(raw);
    const name = match?.[1];
    if (!name || IGNORED_STACK_FRAMES.has(name) || names.at(-1) === name) continue;
    names.push(name);
    if (names.length >= 6) break;
  }
  return names.length ? ` [components: ${names.join(' < ')}]` : '';
}

function formatReactErrorMessage(error: Error, componentStack?: string | null): string {
  const base = error.message || 'Render failed';
  const stack = /^Minified React error #\d+;/i.test(base) ? summarizeComponentStack(componentStack) : '';
  return `${base}${stack}`.slice(0, 2048);
}

export const FrontendBridgeContext = createContext<IframeRuntimeBridge | undefined>(undefined);
export function useFrontendBridge() {
  const bridge = useContext(FrontendBridgeContext);
  if (!bridge) throw new Error('ManagedEmbed requires the mounted note iframe bridge');
  return bridge;
}
function endpoint() {
  const context = (globalThis as { __DSH_WORKBENCH_CONTEXT__?: { token: string; parentOrigin?: string } }).__DSH_WORKBENCH_CONTEXT__;
  if (!context || typeof window === 'undefined') return undefined;
  const generation = new URL(window.location.href).searchParams.get('frontendGeneration');
  if (!generation) return undefined;
  return { ...context, generation };
}
function notify(method: string, params: Record<string, unknown>) {
  const target = endpoint();
  if (target) window.parent.postMessage({ bridge: 'dsh-workbench-iframe', version: IFRAME_BRIDGE_VERSION, token: target.token, kind: 'notification', method, params: { generation: target.generation, ...params } }, target.parentOrigin ?? '*');
}
/** Loader rejection is distinct from a committed view's render failure. */
export class NoteViewModuleError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'NoteViewModuleError';
  }
}
function BranchFailure({ mode, error, retry, onReturnHome }: { mode: 'compact' | 'expanded'; error: Error; retry(): void; onReturnHome?: () => void }) {
  const m = useMessages(sdkMessages);
  useCompactInteractivity(mode);
  const message = formatReactErrorMessage(error);
  // Activity disconnects layout effects and class commit callbacks while hidden.
  // This fallback can commit a new error while hidden; record it once.
  useInsertionEffect(() => {
    notify('ui.frontendBranchError', { mode, message });
  }, [mode, message]);
  useLayoutEffect(() => {
    // A retained Activity must present its retry control again when it is shown.
    notify('ui.frontendBranchRecoveryReady', { mode });
  }, [mode]);
  const requestRepair = mode === 'expanded'
    ? () => notify('ui.requestBranchRepair', { mode, message })
    : undefined;
  return <section role="alert" style={{ boxSizing: 'border-box', padding: 16, minWidth: 0, background: 'var(--background)', color: 'var(--foreground)' }}>
    {mode === 'compact' && <NoteHeader />}
    <NoteGuidance
      title={m.viewFailed}
      description={m.viewFailedHelp}
      action={{ label: m.retryView, onPress: retry }}
      secondary={onReturnHome
        ? { label: m.returnNoteHome, onPress: onReturnHome }
        : requestRepair ? { label: m.repairView, onPress: requestRepair } : undefined}
    >
      {onReturnHome && requestRepair && (
        <div style={{ marginTop: 8 }}>
          <Button type="button" size="sm" variant="ghost" onClick={requestRepair}>{m.repairView}</Button>
        </div>
      )}
    </NoteGuidance>
  </section>;
}
/** Keep the Runtime and the other Activity alive when one view fails. */
export class NoteViewBranchBoundary extends Component<
  { mode: 'compact' | 'expanded'; resetKey?: unknown; onReturnHome?: () => void; children: ReactNode },
  { error?: Error; prevResetKey?: unknown }
> {
  state: { error?: Error; prevResetKey?: unknown } = { prevResetKey: this.props.resetKey };
  static getDerivedStateFromProps(props: { resetKey?: unknown }, state: { error?: Error; prevResetKey?: unknown }) {
    if (!Object.is(props.resetKey, state.prevResetKey)) {
      return { error: undefined, prevResetKey: props.resetKey };
    }
    return null;
  }
  static getDerivedStateFromError(cause: unknown) { return { error: cause instanceof Error ? cause : new Error(String(cause)) }; }
  render() {
    // Failed module imports are cached by React/the browser. Retain the host's
    // full recovery flow rather than promising that a local remount can fix it.
    if (this.state.error instanceof NoteViewModuleError) throw this.state.error;
    return this.state.error ? <BranchFailure mode={this.props.mode} error={this.state.error} retry={() => this.setState({ error: undefined })} onReturnHome={this.props.onReturnHome} /> : this.props.children;
  }
}
type Health = { committed: boolean; failed: boolean };
export const FrontendDisplayContext = createContext(true);
const HealthContext = createContext<Health | undefined>(undefined);
const COMPACT_INTERACTIVE_ATTRIBUTE = 'data-worka-compact-interactive';
/** Private handshake with the injected card-click receiver, separate from pixels/data readiness. */
function useCompactInteractivity(mode: 'compact' | 'expanded', pending = false) {
  const health = useContext(HealthContext);
  useEffect(() => {
    if (mode !== 'compact' || pending || !health || health.failed) return;
    // Activity restores child effects before this parent effect. Retained DOM
    // alone does not prove that a note's imperative click listeners resumed.
    document.documentElement.setAttribute(COMPACT_INTERACTIVE_ATTRIBUTE, 'true');
    return () => document.documentElement.setAttribute(COMPACT_INTERACTIVE_ATTRIBUTE, 'false');
  }, [health, mode, pending]);
}
/** The host observes an actual successful React commit, never just iframe load. */
export function NoteViewCommit({ children }: { children: ReactNode }) {
  const health = useContext(HealthContext);
  useLayoutEffect(() => {
    if (health && !health.committed && !health.failed) {
      health.committed = true;
      queueMicrotask(() => { if (!health.failed) notify('ui.frontendReady', { capability: 1, contentReady: 1 }); });
    }
  }, [health]);
  return children;
}
/** How long a view's first busy state may hold back its reveal. */
const MODE_READY_BUSY_LIMIT_MS = 8000;
/** The resolved branch committed and its first data arrived. Suspense loading fallbacks never enter here. */
export function NoteViewModeCommit({ mode, children, pending = false, content = true }: { mode: 'compact' | 'expanded'; children: ReactNode; pending?: boolean; content?: boolean }) {
  const health = useContext(HealthContext);
  useCompactInteractivity(mode, pending);
  useLayoutEffect(() => {
    let attached = true, observer: MutationObserver | undefined, timer: ReturnType<typeof setTimeout> | undefined;
    const ready = () => {
      if (!attached) return;
      attached = false; observer?.disconnect(); clearTimeout(timer);
      if (health && !health.failed) notify('ui.frontendModeReady', { mode, ...(pending ? { pending: true } : {}) });
    };
    // A compact view whose first data is still loading shows the SDK's busy
    // states (QueryState, WidgetLoading). The host keeps its own loading card
    // up until they clear, so a card never shows a second loading screen.
    // Capped so a stuck query cannot hide the view forever. An opened note
    // shows at once: its open motion must not wait on data.
    const busy = () => Boolean(document.body?.querySelector('[aria-busy="true"]'));
    queueMicrotask(() => {
      if (!attached) return;
      if (mode !== 'compact' || !busy() || typeof MutationObserver !== 'function') { ready(); return; }
      observer = new MutationObserver(() => { if (!busy()) ready(); });
      observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-busy'] });
      // Tell the host to keep its readable overview while this view remains busy.
      // Continue observing so a late query can still replace the overview.
      timer = setTimeout(() => {
        if (attached && health && !health.failed) notify('ui.frontendModeReady', { mode, pending: true });
      }, MODE_READY_BUSY_LIMIT_MS);
    });
    return () => { attached = false; observer?.disconnect(); clearTimeout(timer); };
  }, [health, mode, pending]);
  return <CompactUsageScope enabled={mode === 'compact' && !pending && content && Boolean(health)} changed={compactContentChanged}>{children}</CompactUsageScope>;
}
function compactContentChanged(present: boolean) {
  document.documentElement.toggleAttribute('data-worka-compact-content', present);
  notify('ui.compactContent', { present });
}
class FrontendErrorBoundary extends Component<{ children: ReactNode; health: Health }, { error?: Error }> {
  state: { error?: Error } = {};
  static getDerivedStateFromError(cause: unknown) { return { error: cause instanceof Error ? cause : new Error(String(cause)) }; }
  componentDidCatch(error: Error, info: ErrorInfo) {
    this.props.health.failed = true;
    notify('ui.frontendFatal', {
      phase: error instanceof NoteViewModuleError ? 'module' : 'render',
      message: formatReactErrorMessage(error, info.componentStack),
    });
  }
  render() { return this.state.error ? <p role="alert">{this.state.error.message}</p> : this.props.children; }
}
/** This owner remains active above compact/expanded display Activities. */
export function FrontendLifecycle({ children }: { children: ReactNode }) {
  const [displayed, setDisplayed] = useState(true);
  const health = useMemo<Health>(() => ({ committed: false, failed: false }), []);
  useLayoutEffect(() => {
    // Install the managed-document marker before the compact branch's passive
    // effects. Keep it false after teardown so retained pixels cannot dispatch.
    document.documentElement.setAttribute(COMPACT_INTERACTIVE_ATTRIBUTE, 'false');
    return () => document.documentElement.setAttribute(COMPACT_INTERACTIVE_ATTRIBUTE, 'false');
  }, []);
  useEffect(() => {
    const target = endpoint();
    if (!target) return;
    const receive = (event: MessageEvent) => {
      const message = event.data;
      if (event.source !== window.parent || (target.parentOrigin && event.origin !== target.parentOrigin)
        || message?.bridge !== 'dsh-workbench-parent' || message.version !== IFRAME_BRIDGE_VERSION
        || message.token !== target.token || message.kind !== 'notification'
        || message.params?.generation !== target.generation) return;
      if (message.method === 'ui.displayActive' && typeof message.params.active === 'boolean') { setDisplayed(message.params.active); return; }
      if (message.method !== 'ui.frontendPing' || typeof message.params.probeId !== 'string') return;
      if (health.committed && !health.failed) notify('ui.frontendPong', { probeId: message.params.probeId });
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [health]);
  return <HealthContext.Provider value={health}><FrontendDisplayContext.Provider value={displayed}><FrontendErrorBoundary health={health}>{children}</FrontendErrorBoundary></FrontendDisplayContext.Provider></HealthContext.Provider>;
}
