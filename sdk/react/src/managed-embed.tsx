import { useContext, useEffect, useInsertionEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type CSSProperties } from 'react';
import { notifyListeners, type IframeRuntimeBridge } from '@dsh-workbench/runtime/view';
import { useMessages } from './locale';
import { sdkMessages } from './messages';
import { useFrontendBridge } from './frontend-lifecycle';
import { NoteDisplayContext, NoteViewContext } from './note-view-context';

export interface ManagedEmbedProps {
  /** Stable within this note; changing the target retires the prior lease. */
  embedKey: string;
  /** A target accepted by the host's existing preview URL authorization. */
  target: string;
  title: string;
  className?: string;
  style?: CSSProperties;
  /** Release the embed lease and unload its document immediately when hidden. */
  releaseWhenHidden?: boolean;
  onClose?(): void;
}
type Lease = { leaseId: string; url: string };
type EmbedState = { phase: 'idle' | 'loading' | 'waiting' | 'open' | 'closed' | 'error'; lease?: Lease; error?: Error };
const EMBED_INIT_LIMIT_MS = 15_000;
/** Ownership outlives display Effects. A late grant for a deleted view is released. */
export class ManagedEmbedController {
  private state: EmbedState = { phase: 'idle' };
  private listeners = new Set<() => void>();
  private generation = 0;
  private disposed = false;
  private readyTimer?: ReturnType<typeof setTimeout>;
  constructor(private bridge: IframeRuntimeBridge, private key: string, private target: string) {}
  get = () => this.state;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private publish(state: EmbedState) { this.state = state; notifyListeners(this.listeners); }
  private clearReadyTimer() { if (this.readyTimer !== undefined) { clearTimeout(this.readyTimer); this.readyTimer = undefined; } }
  private release(lease?: Lease) { this.clearReadyTimer(); if (lease) void this.bridge.request('ui.embedRelease', { leaseId: lease.leaseId }).catch(() => undefined); }
  open = async () => {
    if (this.disposed || this.state.phase === 'loading' || this.state.lease) return;
    const generation = ++this.generation;
    this.publish({ phase: 'loading' });
    try {
      const result = await this.bridge.request<Lease | { waiting: true }>('ui.embedAcquire', { key: this.key, target: this.target });
      if (this.disposed || generation !== this.generation) { if ('leaseId' in result) this.release(result); return; }
      if ('waiting' in result) { this.publish({ phase: 'waiting' }); return; }
      if (!result.leaseId || typeof result.url !== 'string') throw new Error('Invalid managed embed admission');
      this.clearReadyTimer();
      this.readyTimer = setTimeout(this.observedLoad, EMBED_INIT_LIMIT_MS);
      this.publish({ phase: 'open', lease: result });
    } catch (cause) {
      if (!this.disposed && generation === this.generation) this.publish({ phase: 'error', error: cause instanceof Error ? cause : new Error(String(cause)) });
    }
  };
  observedLoad = () => { this.clearReadyTimer(); const lease = this.state.lease; if (lease) void this.bridge.request('ui.embedReady', { leaseId: lease.leaseId }).catch(() => undefined); };
  close = () => { this.generation++; this.release(this.state.lease); this.publish({ phase: 'closed' }); };
  dispose() { this.disposed = true; this.generation++; this.release(this.state.lease); this.state = { phase: 'closed' }; }
}

/** External load is observed, never presented as a third-party health guarantee. */
export function ManagedEmbed({ embedKey, target, title, className, style, releaseWhenHidden, onClose }: ManagedEmbedProps) {
  const bridge = useFrontendBridge();
  const m = useMessages(sdkMessages);
  const displayed = useContext(NoteDisplayContext);
  const view = useContext(NoteViewContext);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const controller = useMemo(() => new ManagedEmbedController(bridge, embedKey, target), [bridge, embedKey, target]);
  useInsertionEffect(() => () => controller.dispose(), [controller]);
  const state = useSyncExternalStore(controller.subscribe, controller.get, controller.get);
  const active = displayed && view?.mode === 'expanded';
  useLayoutEffect(() => {
    if (!releaseWhenHidden || !active) return;
    return () => {
      if (frameRef.current) frameRef.current.src = 'about:blank';
      controller.close();
      onCloseRef.current?.();
    };
  }, [releaseWhenHidden, active, controller]);
  useEffect(() => { if (active && controller.get().phase === 'idle') void controller.open(); }, [active, controller]);
  useEffect(() => {
    if (!active || state.phase !== 'waiting') return;
    const timer = setTimeout(() => void controller.open(), 1000);
    return () => clearTimeout(timer);
  }, [active, state.phase, controller]);
  return <section className={className} style={style} aria-label={title}>
    {state.lease && <iframe ref={frameRef} title={title} src={state.lease.url} allow="clipboard-write" onLoad={controller.observedLoad} />}
    {state.phase === 'loading' && <p role="status">{m.previewLoading}</p>}
    {state.phase === 'waiting' && <p role="status">{m.previewWaiting}</p>}
    {state.error && <p role="alert">{state.error.message}</p>}
    {active && (state.phase === 'loading' || state.phase === 'waiting' || state.lease) &&
      <button type="button" onClick={() => { controller.close(); onClose?.(); }}>{m.previewClose}</button>}
    {active && (state.phase === 'idle' || state.phase === 'closed' || state.phase === 'error') &&
      <button type="button" onClick={() => void controller.open()}>{state.phase === 'error' ? m.previewRetry : m.previewOpen}</button>}

  </section>;
}
