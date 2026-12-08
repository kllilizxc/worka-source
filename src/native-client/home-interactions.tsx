import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react';
import type { Context } from '@deepseek-ai/cordis';
import type { ISessions, SessionReference } from '@deepseek-ai/dsh-api-session-controller/client';
import type { SessionPendingInteraction } from '@deepseek-ai/dsh-client-ui-session/client';
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import { HomeInteractionTargets } from '../home-interactions-contract';
import { CreatedNotes, HomeSessionLink } from './created-notes';
import { workbenchPageUrl } from '../workbench-page-link';
import { homeSessionActivityTargets, homeThoughtRelay } from './home-session-links';
import { NativePresentation, type NativeComposerRenderer } from './presentation';
import { ScrollShadow } from '../shared/ScrollShadow';
import homeInteractionsStyles from './home-interactions.css' with { type: 'text' };

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap { workaHomeInteractions: unknown }
}
type SessionRetainer = Pick<ISessions, 'retain'>;
function isSessionRetainer(value: unknown): value is SessionRetainer {
  return value !== null && typeof value === 'object' && 'retain' in value && typeof value.retain === 'function';
}

type NativeInteractionProps = PropsRuntime<'conversation.input.dock'> & NativeComposerRenderer;

/** A view reference opens the worker's native UI scope, never its Agent or a second answer request. */
export function useInteractionReference(sessions: SessionRetainer, sessionId: string) {
  const [value, setValue] = useState<SessionReference>();
  useEffect(() => {
    const abort = new AbortController();
    let reference: SessionReference;
    try { reference = sessions.retain(sessionId as SessionId, { source: 'workaHomeInteractions', signal: abort.signal }); }
    catch { setValue(undefined); return () => abort.abort(); }
    let current = true;
    void reference.ready.then(() => { if (current) setValue(reference); }, () => { if (current) setValue(undefined); });
    return () => { current = false; abort.abort(); reference.release(); };
  }, [sessions, sessionId]);
  return value;
}

/** Native forms may autofocus on mount. Arrival is passive; later user navigation keeps native focus behavior. */
export function PassiveInteractionMount({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  useLayoutEffect(() => { setReady(true); }, []);
  return <div inert={!ready} data-worka-home-interaction-form="">{children}</div>;
}

function WorkerInteraction({ workerId, homeSessionId, state, sessions, pending, showLink = true, ...props }: NativeInteractionProps & {
  workerId: string; homeSessionId: string; state: CreatedNotes; sessions: SessionRetainer; pending: SessionPendingInteraction | undefined;
  showLink?: boolean; onTime: (id: string, at: number | undefined) => void;
}) {
  const reference = useInteractionReference(sessions, workerId);
  if (!reference || reference.sessionId !== workerId || !pending || pending.sessionId !== workerId || !['approval', 'question', 'plan-review'].includes(pending.kind))
    return showLink ? <HomeSessionLink state={state} sessionId={homeSessionId} targetSessionId={workerId} activity /> : null;
  return <ReadyWorkerInteraction {...props} workerId={workerId} homeSessionId={homeSessionId} state={state} reference={reference} pending={pending} showLink={showLink} />;
}

/** Use the exact native call's time; missing time is ordered by stable interaction identity. */
export function interactionTime(entries: readonly { event: { type: string; time: number; data: unknown } }[], pending: SessionPendingInteraction): number | undefined {
  const identity = pending as SessionPendingInteraction & { callId?: string; toolName?: string; reason?: string };
  for (let i = entries.length - 1; i >= 0; i--) {
    const event = entries[i]!.event, data = event.data as { callId?: string; toolName?: string; reason?: string };
    if (identity.callId && event.type === 'tool/call' && data.callId === identity.callId
      || identity.kind === 'approval' && event.type === 'approval/asked' && (!identity.callId || data.callId === identity.callId) && data.toolName === identity.toolName && data.reason === identity.reason)
      return event.time;
  }
}

function ReadyWorkerInteraction({ workerId, homeSessionId, state, reference, pending, showLink = true, onTime, ...props }: NativeInteractionProps & {
  workerId: string; homeSessionId: string; state: CreatedNotes; reference: SessionReference; pending: SessionPendingInteraction;
  showLink?: boolean; onTime: (id: string, at: number | undefined) => void;
}) {
  const source = reference.binding.eventSource;
  const subscribe = useCallback((listener: () => void) => source.subscribe(listener), [source]);
  const getSnapshot = useCallback(() => source.getSnapshot(), [source]);
  const events = useSyncExternalStore(subscribe, getSnapshot);
  const at = interactionTime(events.entries, pending);
  useEffect(() => { onTime(`${workerId}:${pending.key}`, at); }, [workerId, pending.key, at, onTime]);
  return <section data-worka-home-interaction="" data-session-id={workerId}>
    {showLink && <header><HomeSessionLink state={state} sessionId={homeSessionId} targetSessionId={workerId} activity /></header>}
    <props.SessionProvider session={reference}>
      <PassiveInteractionMount key={pending.key}>{props.renderSlotChain('conversation.composer', {
        sessionId: reference.sessionId, session: reference.binding.session.getSnapshot(), pendingInteraction: pending,
      }, { fallback: null })}</PassiveInteractionMount>
    </props.SessionProvider>
  </section>;
}

export function registerHomeInteractions(ctx: Context, state: CreatedNotes, targets: HomeInteractionTargets, presentation: NativePresentation) {
  const HomeInteractions = memo(function HomeInteractions(props: PropsRuntime<'conversation.input.dock'>) {
    const rows = useSyncExternalStore(targets.subscribe, () => targets.snapshot(props.sessionId));
    const forms = useSyncExternalStore(targets.subscribe, () => targets.formSnapshot(props.sessionId));
    const home = useSyncExternalStore(state.subscribeHome, () => state.isHome(props.sessionId));
    const handoffs = useSyncExternalStore(state.subscribe, () => state.sessionSnapshot(props.sessionId));
    const renderer = useSyncExternalStore(presentation.subscribe, presentation.getComposerRenderer);
    const service: unknown = ctx.get('sessions');
    const clientSessions = isSessionRetainer(service) ? service : undefined;
    const canRenderWorker = Boolean(clientSessions && renderer);
    const formRows = canRenderWorker ? rows.filter(row => !row.linkOnly) : [];
    const activities = homeSessionActivityTargets(handoffs);
    const handoffById = new Map(handoffs.map(item => [item.id, item]));
    const status = props.useSessionStatus(snapshot => snapshot);
    const [times, setTimes] = useState<Record<string, number | undefined>>({});
    const onTime = useCallback((id: string, at: number | undefined) => setTimes(current => current[id] === at ? current : { ...current, [id]: at }), []);
    const activeIdentities = JSON.stringify(home ? rows.map(row => `${row.id}:${status.get(row.id as SessionId)?.pendingInteraction?.key ?? ''}`) : []);
    useEffect(() => {
      const active = new Set<string>(JSON.parse(activeIdentities));
      setTimes(previous => {
        const next = Object.fromEntries(Object.entries(previous).filter(([id]) => active.has(id)));
        return Object.keys(next).length === Object.keys(previous).length ? previous : next;
      });
    }, [props.sessionId, activeIdentities]);
    const coveredLinkIds = new Set(activities.map(item => item.id));
    const linkEntries: Array<{ id: string; at?: number }> = activities.map(item => ({ id: item.id, at: item.updatedAt }));
    for (const row of rows) {
      if (coveredLinkIds.has(row.id)) continue;
      coveredLinkIds.add(row.id);
      const pending = status.get(row.id as SessionId)?.pendingInteraction;
      const identity = `${row.id}:${pending?.key ?? ''}`;
      linkEntries.push({ id: row.id, at: times[identity] ?? row.createdAt ?? handoffById.get(row.id)?.updatedAt });
    }
    for (const form of forms) {
      if (coveredLinkIds.has(form.sessionId)) continue;
      coveredLinkIds.add(form.sessionId);
      linkEntries.push({ id: form.sessionId, at: form.createdAt ?? handoffById.get(form.sessionId)?.updatedAt });
    }
    linkEntries.sort((a, b) => {
      if (a.at !== b.at) {
        if (a.at === undefined) return 1;
        if (b.at === undefined) return -1;
        return a.at - b.at;
      }
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    const documentHref = state.documentHref();
    const linkSessionIds = linkEntries.map(entry => entry.id).filter(id => {
      const target = state.sessionTargetSnapshot(props.sessionId, id);
      return Boolean(target && documentHref && workbenchPageUrl(`/~/session/${encodeURIComponent(target.id)}`, documentHref));
    });
    const runningIds = linkSessionIds.filter(id => state.sessionTargetSnapshot(props.sessionId, id)?.status === 'running');
    const relay = homeThoughtRelay(runningIds);
    const relayKey = JSON.stringify(runningIds);
    const dock = useRef<HTMLDivElement>(null);
    // Only a membership/order change rephases the shared clock. Ordinary
    // streaming renders and compact/expanded reveals do not restart it.
    useLayoutEffect(() => {
      const rail = dock.current?.querySelector<HTMLElement>('[data-worka-home-links]');
      for (const animation of rail?.getAnimations?.({ subtree: true }) ?? []) {
        const name = (animation as CSSAnimation).animationName;
        if (name === 'home-thought-lift' || name === 'home-thought-glow') animation.currentTime = 0;
      }
    }, [home, relayKey]);
    if (!home || !linkSessionIds.length && !formRows.length && !forms.length) return null;
    const rawCards = [...formRows.map(row => {
      const pending = status.get(row.id as SessionId)?.pendingInteraction;
      const identity = `${row.id}:${pending?.key ?? ''}`;
      return {
        key: `native:${row.id}`,
        sessionId: row.id,
        at: times[identity] ?? row.createdAt,
        render: (showLink: boolean) => <WorkerInteraction {...props} {...renderer!} workerId={row.id} homeSessionId={props.sessionId} state={state} sessions={clientSessions!}
          pending={pending} showLink={showLink} onTime={onTime} />,
      };
    }),
      ...forms.map(form => ({
        key: form.key,
        sessionId: form.sessionId,
        at: form.createdAt,
        render: (showLink: boolean) => <section data-worka-home-interaction="" data-session-id={form.sessionId}>
          {showLink && <header><HomeSessionLink state={state} sessionId={props.sessionId} targetSessionId={form.sessionId} activity /></header>}
          <div data-worka-home-host-seat={form.key} data-worka-home-seat-owner={props.sessionId} />
        </section>,
      }))].sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity) || a.key.localeCompare(b.key));
    const linkedSessions = new Set<string>(linkSessionIds);
    const cards = rawCards.map(card => {
      const showLink = !linkedSessions.has(card.sessionId);
      linkedSessions.add(card.sessionId);
      return { key: card.key, body: card.render(showLink) };
    });
    return <div ref={dock} data-worka-home-interactions="" aria-live="polite"><style>{homeInteractionsStyles}</style>
      {linkSessionIds.length > 0 && <ScrollShadow orientation="horizontal" size={16} data-worka-home-links=""
        style={{ '--worka-thought-cycle': `${relay.cycleMs}ms`, '--worka-thought-ease': relay.easing } as CSSProperties}>
        {linkSessionIds.map(id => <HomeSessionLink key={`session:${id}`} state={state} sessionId={props.sessionId} targetSessionId={id} activity relayDelay={relay.delays.get(id)} />)}
      </ScrollShadow>}
      {cards.map(card => card.body && <Fragment key={card.key}>{card.body}</Fragment>)}
    </div>;
  }, (prev, next) => prev.sessionId === next.sessionId && prev.useSessionStatus === next.useSessionStatus);
  return ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock', id: 'worka-home-interactions', order: -50,
  }, HomeInteractions));
}
