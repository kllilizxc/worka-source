import { useWorkbenchClient } from './connection-context';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ResourceClient, type ResourceView } from './resource-client';
import type { StagedResource } from './staged-resource';
import { defaultWorkbenchClient, type RpcInput, type RpcOutput, type WorkbenchSnapshot } from './api';
import { isWorkbenchOnline, subscribeStartup } from './startup-state';
import { currentContentIdentity, resourcePersistence } from './resource-persistence';
import { ownerOpeningResource } from './owner-opening';
import { PAGE_RESUME_EVENT, watchPageResume } from './page-resume';

type QueryMethod = 'desktop.list' | 'desktop.background';
export function workbenchQuery<M extends QueryMethod>(queries: ResourceClient, method: M, input: RpcInput<M>): ResourceView<RpcOutput<M>> {
  return queries.get(method, input);
}
export const REQUIRED_WORKSPACE_SECTIONS = ['workspace', 'notes', 'layouts'] as const;
export const SECONDARY_WORKSPACE_SECTIONS = ['activity', 'groups', 'sessions', 'schedules', 'triggers', 'notifications', 'runs', 'skillConnections'] as const;
export type WorkspaceSection = typeof REQUIRED_WORKSPACE_SECTIONS[number] | typeof SECONDARY_WORKSPACE_SECTIONS[number];
/** Compose independently synchronized resources locally; no snapshot HTTP endpoint. */
export function workspaceResource(queries: ResourceClient, desktopId: string, currentSessionId?: string): StagedResource<WorkbenchSnapshot> {
  const sessionView = queries.get('desktop.sessions', { desktopId, ...(currentSessionId ? { currentSessionId } : {}) });
  const staged = queries.stage(`workspace:${desktopId}`, {
    workspace: queries.get('workspace.info', {}),
    ...Object.fromEntries(['notes', 'layouts', 'activity', 'groups', 'schedules', 'triggers', 'notifications', 'runs', 'skillConnections'].map(section => [section, queries.get(`desktop.${section}`, { desktopId })])),
    sessions: sessionView,
  }, REQUIRED_WORKSPACE_SECTIONS, values => {
    const sessions = values.sessions as { sessions: unknown; interactions: unknown } | undefined;
    const layouts = new Map((values.layouts as {id:string}[]).map(row=>[row.id,row]));
    const activity = new Map(((values.activity ?? []) as {id:string}[]).map(row=>[row.id,row]));
    const notes = (values.notes as {id:string}[]).map(note=>({...note,...layouts.get(note.id),...activity.get(note.id)}));
    const {layouts:_layouts,activity:_activity,...sections} = values;
    return { ...sections, notes, ...sessions, desktopId } as WorkbenchSnapshot;
  });
  staged.replacePart('sessions', sessionView);
  return staged;
}
const RECONNECTING_NOTICE_MS = 3_000;
export function useWorkbenchResources() {
  const client = useWorkbenchClient();
  const resumeVersion = useRef(0);
  const [persistence] = useState(() => {
    const identity = client === defaultWorkbenchClient ? currentContentIdentity() : undefined;
    return identity ? resourcePersistence(identity) : undefined;
  });
  const [queries] = useState(() => {
    const instance = new ResourceClient(client, undefined, {
      ...persistence?.options,
      onCreate(request, resource) {
        const value = client === defaultWorkbenchClient ? ownerOpeningResource(request) : undefined;
        if (value !== undefined) resource.restore(value);
        else persistence?.options.onCreate?.(request, resource);
      },
    });
    instance.online = client !== defaultWorkbenchClient || isWorkbenchOnline();
    return instance;
  });
  const persistenceFailed = useSyncExternalStore(persistence?.subscribe ?? noPersistenceSubscribe, persistence?.getStatus ?? noPersistenceFailure);
  const lifetime = useRef(0);
  const [eventState, setEventState] = useState<'connecting' | 'live' | 'reconnecting'>('connecting');
  useEffect(() => {
    const mounted = ++lifetime.current;
    persistence?.activate();
    const syncOnline = () => queries.setOnline(client !== defaultWorkbenchClient || isWorkbenchOnline());
    syncOnline();
    const startup = subscribeStartup(syncOnline);
    queries.start();
    const events = client.subscribeToConnection(() => setEventState('reconnecting'), reconnected => {
      setEventState('live');
      if (reconnected && !document.hidden) resumeVersion.current++;
    }, { defer: true });
    const retainMobileSubscriptions = () => window.__WORKBENCH__?.remoteOwner === true
      && window.matchMedia?.('(max-width: 768px), (pointer: coarse)')?.matches === true;
    const visibility = () => queries.setHidden(document.hidden, retainMobileSubscriptions());
    document.addEventListener('visibilitychange', visibility); visibility();
    const resume = watchPageResume(window, document, () => {
      resumeVersion.current++;
      if (retainMobileSubscriptions() && (client !== defaultWorkbenchClient || isWorkbenchOnline())) {
        queries.reconcile(true);
      }
      window.dispatchEvent(new Event(PAGE_RESUME_EVENT));
    });
    const revoked = (event: Event) => {
      if (persistence) (event as CustomEvent<{ waitUntil(work: Promise<unknown>): void }>).detail?.waitUntil(persistence.revoke());
    };
    window.addEventListener('worka-owner-revoked', revoked);
    return () => {
      startup(); window.removeEventListener('worka-owner-revoked', revoked); document.removeEventListener('visibilitychange', visibility); events(); resume();
      // StrictMode immediately replays effects on the same resource handles.
      // Dispose their lifetime only once the owning mount is really gone.
      queueMicrotask(() => { if (lifetime.current === mounted) { persistence?.deactivate(); queries.clear(); } });
    };
  }, [queries, client]);
  // A short drop never shows; only a link that stays down earns a quiet notice.
  const [reconnecting, setReconnecting] = useState(false);
  useEffect(() => {
    if (eventState !== 'reconnecting') { setReconnecting(false); return; }
    const timer = setTimeout(() => setReconnecting(true), RECONNECTING_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [eventState]);
  return { queries, eventState, reconnecting, resumeVersion, persistence, persistenceFailed };
}
const noPersistenceSubscribe = () => () => {};
const noPersistenceFailure = () => false;
export type WorkbenchResources = ReturnType<typeof useWorkbenchResources>;
