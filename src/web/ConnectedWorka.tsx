import { Button } from '@realiz3r/worka-ui/components/ui/button';
import { initialDesktopTarget } from './source-bootstrap';
import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { useEscapeBack, escapeLayer } from './use-escape-back';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { App } from './App';
import { FirstConnectionWizard, ConnectionChoices, ConnectedDesktopManager, ConnectedDesktopPanel } from './connection-views';
import { ArrowLeft, X } from 'lucide-react';
import { ConnectionDirectory, connectedDesktopKey, connectionProfileKey, readDesktopVisibility, saveDesktopVisibility,
  type BackendConnection, type ConnectedDesktop, type ConnectedDesktopTarget, type BackendKind } from './connection-directory';
import { ConnectionExitContext, ConnectionExitCoordinator, WorkbenchConnectionContext } from './connection-context';
import { ConnectedShellContext, type ConnectedShell } from './connected-shell-context';
import { defaultWorkbenchClient, type WorkbenchClient } from './api';
import { retainRecordListIdentity } from './snapshot-identity';
import { LoadingShell } from './Shell';
import { currentContentIdentity, readSavedDesktopDirectory } from './resource-persistence';
import { getStartupState, isWorkbenchOnline, subscribeStartup } from './startup-state';

/** Stop waiting immediately on Cancel, even if a shell's authorization UI is still closing. */
function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    pending.then(value => { signal.removeEventListener('abort', abort); resolve(value); }, error => { signal.removeEventListener('abort', abort); reject(error); });
  });
}

function isCancelledConnection(cause: unknown): boolean {
  return (cause instanceof DOMException && cause.name === 'AbortError')
    || (typeof cause === 'object' && cause !== null && (cause as { code?: unknown }).code === 'cancelled');
}

/** Only one backend's full workspace is mounted. Switching removes its content
 * subscriptions after draft/save admission; server-owned work keeps running. */
export function ConnectedWorka() {
  useHostLocale();
  const [directory] = useState(() => new ConnectionDirectory(window.workaConnections));
  const gateway = directory.gateway;
  const initialId = gateway?.hasCurrentBackend === false ? undefined : gateway?.currentConnectionId ?? defaultWorkbenchClient.transport.connectionId;
  const [active, setActive] = useState<{ client: WorkbenchClient; desktopId?: string; revision?: number } | undefined>(() => initialId === defaultWorkbenchClient.transport.connectionId ? { client: defaultWorkbenchClient, desktopId: gateway?.initialDesktopId ?? window.__WORKA_OWNER_CLIENT__?.desktopId ?? initialDesktopTarget() } : undefined);
  const [connections, setConnections] = useState<BackendConnection[]>([]);
  const [desktops, setDesktops] = useState<ConnectedDesktop[]>([]);
  const [savedDirectory, setSavedDirectory] = useState<ConnectedDesktop[]>([]);
  const startup = useSyncExternalStore(subscribeStartup, getStartupState, getStartupState);
  const currentStatus = connections.find(row => row.id === active?.client.transport.connectionId)?.status;
  useEffect(() => {
    let current = true;
    const identity = currentContentIdentity();
    if (active?.client !== defaultWorkbenchClient || !identity || currentStatus === 'auth-required' || startup.phase === 'blocked'
      || startup.phase === 'online' && currentStatus !== 'offline' && currentStatus !== 'connecting') {
      setSavedDirectory(previous => previous.length ? [] : previous); return;
    }
    const connectionId = active.client.transport.connectionId;
    void readSavedDesktopDirectory(identity).then(rows => {
      if (current) setSavedDirectory(previous => retainRecordListIdentity(previous, rows.map(row => ({ ...row, connectionId }))));
    }).catch(() => { if (current) setSavedDirectory(previous => previous.length ? [] : previous); });
    return () => { current = false; };
  }, [active?.client, currentStatus, startup.phase]);
  const savedDesktops = useMemo(() => savedDirectory.map(row => ({ connectionId: row.connectionId, desktopId: row.id })), [savedDirectory]);
  const displayDesktops = useMemo(() => {
    const rows = new Map(desktops.map(row => [connectedDesktopKey({ connectionId: row.connectionId, desktopId: row.id }), row]));
    for (const row of savedDirectory) {
      const status = connections.find(connection => connection.id === row.connectionId)?.status;
      if (row.connectionId !== active?.client.transport.connectionId || status === 'auth-required' || (startup.phase === 'online' && status === 'online')) continue;
      const key = connectedDesktopKey({ connectionId: row.connectionId, desktopId: row.id });
      if (!rows.has(key)) rows.set(key, row);
    }
    return [...rows.values()];
  }, [desktops, savedDirectory, active?.client, connections, startup.phase]);
  const [visible, setVisible] = useState(() => gateway?.mode === 'owner-navigation' ? undefined : readDesktopVisibility(localStorage));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [choosing, setChoosing] = useState(false);
  const [recovery, setRecovery] = useState<'list' | 'manage' | 'connect' | undefined>();
  useEscapeBack(!!recovery, escapeLayer.confirmation, () => { cancelConnection(); setRecovery(value => value === 'connect' ? 'manage' : value === 'manage' ? 'list' : undefined); }, undefined,
    () => { cancelConnection(); setRecovery(undefined); });
  const [activity, setActivity] = useState<{ kind: BackendKind; message: string }>();
  const [exit] = useState(() => new ConnectionExitCoordinator());
  const workspaceElement = useRef<HTMLDivElement>(null);
  const ownerHandoff = useRef<AbortController | undefined>(undefined);
  const [openingOwner, setOpeningOwner] = useState(false);
  const resumeOwner = useCallback(() => {
    ownerHandoff.current?.abort(); ownerHandoff.current = undefined;
    if (workspaceElement.current) workspaceElement.current.inert = false;
    exit.resume(); setOpeningOwner(false);
  }, [exit]);
  const openOwner = useCallback(async (target: ConnectedDesktopTarget) => {
    if (!gateway?.openDesktop) throw new Error(ui("当前客户端尚未提供打开所属电脑的入口"));
    const controller = ownerHandoff.current = new AbortController();
    if (workspaceElement.current) workspaceElement.current.inert = true;
    setOpeningOwner(true);
    try { await abortable(gateway.openDesktop(target, controller.signal), controller.signal); }
    catch (cause) { resumeOwner(); throw cause; }
  }, [gateway, resumeOwner]);
  const navigation = useRef<Parameters<ConnectedShell['registerNavigation']>[0] | undefined>(undefined);
  const generation = useRef(0);
  const probingRef = useRef(0);
  const latestRefresh = useRef<Promise<{ rows: BackendConnection[]; desktops: ConnectedDesktop[] } | undefined> | undefined>(undefined);
  const operation = useRef<AbortController | undefined>(undefined);
  const activeRef = useRef(active); activeRef.current = active;
  const sourcePages = useRef(new Map<string, string>());
  const restoreSourcePage = useCallback((client: WorkbenchClient, desktopId: string) => {
    const current = activeRef.current;
    if (current) sourcePages.current.set(connectionProfileKey(current.client), window.location.hash);
    const url = new URL(window.location.href);
    url.hash = sourcePages.current.get(connectionProfileKey(client)) ?? '';
    url.searchParams.set('desktop', desktopId);
    // Keep prior position metadata; the new App creates a source-scoped owner.
    window.history.replaceState(window.history.state, '', url);
  }, []);
  const refresh = useCallback((probeOffline = true) => {
    const serial = ++generation.current;
    if (probeOffline) probingRef.current++;
    const run: Promise<{ rows: BackendConnection[]; desktops: ConnectedDesktop[] } | undefined> = (async () => {
      setLoading(true); setError(undefined);
      try {
        const rows = await directory.list();
        const state = rows.map(row => ({ row, desks: directory.rememberedDesktops(row.id) }));
        const publish = () => {
          if (generation.current !== serial) return;
          setConnections(previous => retainRecordListIdentity(previous, state.map(result => result.row)));
          setDesktops(previous => retainRecordListIdentity(previous, state.flatMap(result => result.desks)));
        };
        publish();
        await Promise.all(rows.map(async (row, index) => {
          const shouldRead = row.status === 'online'
            || (probeOffline && gateway?.mode === 'owner-navigation' && row.status !== 'auth-required');
          if (!shouldRead) return;
          try {
            const desks = await directory.desktops(row.id);
            state[index] = { row: row.status === 'online' && !row.error ? row : { ...row, status: 'online' as const, error: undefined }, desks };
          }
          catch (cause) {
            state[index] = { row: { ...row, status: (cause as { status?: number })?.status === 401 ? 'auth-required' as const : 'offline' as const, error: cause instanceof Error ? cause.message : ui("暂时无法读取桌面") }, desks: directory.rememberedDesktops(row.id) };
          }
          publish();
        }));
        if (generation.current !== serial) return latestRefresh.current;
        return { rows: state.map(result => result.row), desktops: state.flatMap(result => result.desks) };
      } catch (cause) {
        if (generation.current !== serial) return latestRefresh.current;
        setError(cause instanceof Error ? cause.message : ui("连接列表没有读到，请重试"));
      }
      finally {
        if (probeOffline) probingRef.current--;
        if (generation.current === serial) setLoading(false);
      }
    })();
    latestRefresh.current = run;
    return run;
  }, [directory, gateway]);
  useEffect(() => { void refresh(true); return gateway?.subscribe?.(() => { if (!probingRef.current) void refresh(false); }); }, [gateway, refresh]);
  useEffect(() => {
    if (!initialId || initialId === defaultWorkbenchClient.transport.connectionId) return;
    let current = true;
    void directory.client(initialId).then(client => { if (current) setActive({ client }); }, cause => { if (current) setError(cause instanceof Error ? cause.message : ui("连接没有打开")); });
    return () => { current = false; };
  }, [directory, initialId]);
  const visibilityGeneration = useRef(0);
  useEffect(() => {
    if (gateway?.mode !== 'owner-navigation' || !gateway.readVisibility) return;
    const controller = new AbortController(), generation = visibilityGeneration.current;
    void gateway.readVisibility(controller.signal).then(targets => {
      if (!controller.signal.aborted && visibilityGeneration.current === generation) setVisible(targets);
    }, cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : ui("桌面显示设置没有读到")); });
    return () => controller.abort();
  }, [gateway]);
  const saveVisible = useCallback(async (targets: ConnectedDesktopTarget[]) => {
    visibilityGeneration.current++;
    if (gateway?.mode === 'owner-navigation') {
      if (!gateway.saveVisibility) throw new Error(ui("当前客户端需要更新才能保存统一的桌面显示设置"));
      await gateway.saveVisibility(targets);
    } else saveDesktopVisibility(localStorage, targets);
    setVisible(targets);
  }, [gateway]);
  const mountRevision = useRef(0);
  const transition = useRef<Promise<void> | undefined>(undefined);
  const selection = useRef<AbortController | undefined>(undefined);
  const interactionGeneration = useRef(0);
  const select = useCallback((target: ConnectedDesktopTarget): Promise<void> => {
    if (transition.current) return transition.current;
    interactionGeneration.current++;
    const controller = selection.current = new AbortController();
    const signal = controller.signal;
    const next = (async () => {
      if (visible && !visible.some(row => connectedDesktopKey(row) === connectedDesktopKey(target))) {
        await saveVisible([...visible, target]); signal.throwIfAborted();
      }
      const current = activeRef.current;
      if (target.connectionId === current?.client.transport.connectionId) {
        const status = connections.find(row => row.id === target.connectionId)?.status;
        if (status === 'auth-required') throw new Error(ui('连接授权已失效，请重新连接这台电脑。'));
        if (current.client === defaultWorkbenchClient && (!isWorkbenchOnline() || status === 'offline' || status === 'connecting')) {
          const identity = currentContentIdentity();
          if (!identity || !(await readSavedDesktopDirectory(identity)).some(row => row.id === target.desktopId)) throw new Error(ui('这个桌面尚未保存在此设备，连接后可打开'));
          signal.throwIfAborted();
        }
        await navigation.current?.switchDesktop(target.desktopId); signal.throwIfAborted(); setChoosing(false); return;
      }
      // Resolve and verify the target before freezing any existing draft. These
      // reads use the destination's immutable carrier, not a global desktop.
      const client = gateway?.mode === 'owner-navigation' ? undefined : await directory.client(target.connectionId, signal);
      if (!(await directory.desktops(target.connectionId, signal)).some(row => row.id === target.desktopId && !row.archived)) throw new Error(ui("这个桌面已不可用，请重新选择"));
      signal.throwIfAborted();
      const previousNavigation = navigation.current;
      try {
        await previousNavigation?.beforeLeave();
        signal.throwIfAborted();
        if (gateway?.mode === 'owner-navigation') {
          await openOwner(target);
          // The shell navigates the owner WebView; it does not install another
          // backend into this document. A rejected/expired handoff resumes it.
        } else if (client) {
          restoreSourcePage(client, target.desktopId);
          setActive({ client, desktopId: target.desktopId, revision: ++mountRevision.current });
        }
        setChoosing(false);
      } catch (cause) { if (selection.current === controller) previousNavigation?.resume(); throw cause; }
    })();
    transition.current = next;
    void next.finally(() => { if (transition.current === next) transition.current = undefined; if (selection.current === controller) selection.current = undefined; }).catch(() => {});
    return next;
  }, [directory, visible, gateway, openOwner, saveVisible, restoreSourcePage, connections]);
  const cancelConnection = useCallback(() => {
    interactionGeneration.current++;
    operation.current?.abort(); operation.current = undefined;
    selection.current?.abort(); selection.current = undefined; transition.current = undefined;
    navigation.current?.cancel(); resumeOwner();
    setActivity(undefined); setChoosing(false); setError(undefined);
  }, [resumeOwner]);
  useEscapeBack(!recovery && (choosing || !!activity), escapeLayer.confirmation, cancelConnection);
  useEscapeBack(openingOwner, escapeLayer.confirmation, cancelConnection);
  const repair = useCallback(async (id: string, authorize: boolean) => {
    if (!gateway) { await refresh(); return; }
    if (operation.current) return;
    const controller = operation.current = new AbortController(), signal = controller.signal;
    try {
    const restored = await abortable(authorize ? gateway.authorize(id, signal) : gateway.reconnect(id, signal), signal);
    signal.throwIfAborted();
    if (restored === 'retained') { await refresh(); return; }
    // Reauthorization can replace a carrier, but cannot retarget an in-flight
    // operation. The current frontend is reopened through ordinary save guards.
    if (gateway.mode === 'owner-navigation') {
      await abortable(refresh(), signal); signal.throwIfAborted();
      const previousActive = activeRef.current, previous = navigation.current;
      if (id === previousActive?.client.transport.connectionId && previous && gateway.openDesktop) {
        const desktopId = previous.currentDesktop();
        if (desktopId && !transition.current) {
          try {
            await previous.beforeLeave(); signal.throwIfAborted();
            if (activeRef.current !== previousActive || navigation.current !== previous || transition.current) { previous.resume(); return; }
            await openOwner({ connectionId: id, desktopId });
          } catch (cause) { previous.resume(); throw cause; }
        }
      }
      return;
    }
    directory.forgetCarrier(id);
    const previousActive = activeRef.current, previous = navigation.current;
    if (id === previousActive?.client.transport.connectionId) {
      const next = await directory.client(id, signal); signal.throwIfAborted();
      if (activeRef.current !== previousActive || navigation.current !== previous || transition.current) { await refresh(); return; }
      try {
        await previous?.beforeLeave(); signal.throwIfAborted();
        if (activeRef.current !== previousActive || navigation.current !== previous || transition.current) { previous?.resume(); return; }
        setActive({ client: next, desktopId: previous?.currentDesktop(), revision: ++mountRevision.current });
      } catch (cause) { previous?.resume(); throw cause; }
    }
    await refresh();
    } catch (cause) { if (!controller.signal.aborted && !isCancelledConnection(cause)) throw cause; }
    finally { if (operation.current === controller) operation.current = undefined; }
  }, [directory, gateway, refresh, openOwner]);
  const createDesktop = useCallback(async (connectionId: string, name = ui("我的桌面")) => {
    const generation = interactionGeneration.current;
    const row = gateway?.mode === 'owner-navigation' && gateway.createDesktop
      ? await gateway.createDesktop(connectionId, { name }, AbortSignal.timeout(30_000))
      : await (await directory.client(connectionId)).rpc('desktop.create', { name });
    await refresh();
    if (interactionGeneration.current !== generation) return;
    await select({ connectionId, desktopId: row.id });
  }, [directory, refresh, select, gateway]);
  const connect = useCallback(async (kind: BackendKind) => {
    if (!gateway) throw new Error(ui("当前客户端尚未提供连接入口，请在支持电脑连接的 Worka 客户端中继续"));
    if (operation.current) return false;
    const controller = operation.current = new AbortController();
    setActivity({ kind, message: kind === 'local' ? ui("请在电脑上的 Worka 确认连接") : ui("请完成云端登录") }); setError(undefined);
    try {
      if (!window.workaOwner) await navigation.current?.beforeLeave();
      controller.signal.throwIfAborted();
      const connected = await abortable(gateway.connect(kind, controller.signal), controller.signal);
      const id = typeof connected === 'string' ? connected : connected.connectionId;
      const requestedDesktop = typeof connected === 'string' ? undefined : connected.desktopId;
      controller.signal.throwIfAborted();
      const read = await abortable(refresh(), controller.signal); controller.signal.throwIfAborted();
      if (operation.current !== controller) return false;
      // A fresh connection needs no desktop picker when the answer is obvious:
      // one desktop opens, none is created, and only a real choice is asked.
      const row = read?.rows.find(item => item.id === id);
      const mine = read?.desktops.filter(desktop => desktop.connectionId === id && !desktop.archived) ?? [];
      if (requestedDesktop) {
        if (!row || row.status !== 'online' || row.error || !mine.some(desktop => desktop.id === requestedDesktop)) throw new Error(ui("所选桌面已不可用，请从桌面列表重新选择"));
        await select({ connectionId: id, desktopId: requestedDesktop }); return true;
      }
      if (row?.status === 'online' && !row.error && mine.length <= 1) {
        if (mine[0]) await select({ connectionId: id, desktopId: mine[0].id });
        else await createDesktop(id);
        return true;
      }
      setChoosing(true); return true;
    } catch (cause) { if (!controller.signal.aborted && !isCancelledConnection(cause)) { setError(cause instanceof Error ? cause.message : ui("连接没有完成，请重试")); throw cause; } return false; }
    finally { navigation.current?.resume(); if (operation.current === controller) { operation.current = undefined; setActivity(undefined); } }
  }, [gateway, refresh, select, createDesktop]);
  const shell = useMemo<ConnectedShell>(() => ({ connections, desktops: displayDesktops, savedDesktops, visibleDesktops: visible, loading, error,
    currentConnectionId: active?.client.transport.connectionId ?? '', canConnect: !!gateway, ownerNavigation: gateway?.mode === 'owner-navigation', openConnections: () => { setRecovery('list'); void refresh(); }, connectionActivity: activity, cancelConnect: cancelConnection, createDesktop,
    select, refresh: async () => { await refresh(); }, client: id => directory.client(id), connect,
    reconnect: id => repair(id, false), authorize: id => repair(id, true), saveVisible,
    registerNavigation(value) { navigation.current = value; return () => { if (navigation.current === value) navigation.current = undefined; }; },
  }), [connections, displayDesktops, savedDesktops, visible, loading, error, active?.client, gateway, select, refresh, directory, connect, repair, saveVisible, activity, cancelConnection, createDesktop]);
  const recoveryClose = () => { cancelConnection(); setRecovery(undefined); };
  const recoveryTitle = recovery === 'connect' ? ui("添加连接") : recovery === 'manage' ? ui("管理连接") : ui("桌面与连接");
  const recoveryPanel = recovery && <div className="confirm-modal-backdrop" role="dialog" aria-modal="true" aria-label={ui("桌面连接")}>
    <div className="connected-entry">
      <header className="connected-desktop-header">
        {recovery !== 'list' && <button type="button" className="icon-button" aria-label={ui("返回")} onClick={() => { cancelConnection(); setRecovery(recovery === 'connect' ? 'manage' : 'list'); }}><ArrowLeft size={16} /></button>}
        <h2>{recoveryTitle}</h2>
        <button type="button" className="icon-button" aria-label={ui("返回当前桌面")} onClick={recoveryClose}><X size={16} /></button>
      </header>
      <Suspense fallback={<p role="status">{ui("正在打开 Worka…")}</p>}>{recovery === 'list' ? <ConnectedDesktopPanel connections={connections} desktops={displayDesktops.filter(row => !row.archived)} visibleDesktops={visible}
        selected={active ? { connectionId: active.client.transport.connectionId, desktopId: navigation.current?.currentDesktop() ?? active.desktopId ?? '' } : undefined} savedDesktops={savedDesktops}
        onSelect={async target => { await select(target); setRecovery(undefined); }} onManageConnections={() => setRecovery('manage')} onRetry={async () => { await refresh(); }} loading={loading} error={error} />
        : recovery === 'connect' ? <ConnectionChoices onCreateCloud={async () => { if (await connect('cloud')) setRecovery('manage'); }} onConnectLocal={async () => { if (await connect('local')) setRecovery('manage'); }} onCancel={cancelConnection} activity={activity} error={error} />
        : <ConnectedDesktopManager embedded connections={connections} desktops={displayDesktops.filter(row => !row.archived)} visibleDesktops={visible ?? displayDesktops.filter(row => !row.archived).map(row => ({ connectionId: row.connectionId, desktopId: row.id }))}
          onSaveVisibleDesktops={async targets => { await saveVisible(targets); setRecovery('list'); }} onReconnect={id => repair(id, false)} onAuthorize={id => repair(id, true)}
          onCreateDesktop={async id => { await createDesktop(id); setRecovery(undefined); }}
          onAddConnection={() => setRecovery('connect')} onBack={() => { cancelConnection(); setRecovery('list'); }} onCancel={recoveryClose} loading={loading} error={error} />}</Suspense>
    </div>
  </div>;
  if (active) return <><ConnectedShellContext.Provider value={shell}><WorkbenchConnectionContext.Provider value={active.client}>
    <ConnectionExitContext.Provider value={exit}><div ref={workspaceElement} style={{ display: 'contents' }} inert={openingOwner || undefined}><App key={`${active.client.transport.connectionId}:${active.revision ?? 0}`} initialDesktopId={active.desktopId} /></div></ConnectionExitContext.Provider>
  </WorkbenchConnectionContext.Provider></ConnectedShellContext.Provider>{recoveryPanel}{openingOwner && <div className="confirm-modal-backdrop" role="dialog" aria-modal="true" aria-label={ui("打开桌面")}>
    <div className="connected-entry"><p role="status">{ui.rich("正在打开所选电脑的桌面…")}</p><Button variant="secondary" onClick={resumeOwner}>{ui.rich("取消切换")}</Button></div>
  </div>}</>;
  if (initialId) return <><LoadingShell error={error ?? null} onConnections={() => { setRecovery('list'); void refresh(); }} onRetry={() => {
    setError(undefined); directory.forgetCarrier(initialId);
    void directory.client(initialId).then(client => setActive({ client, revision: ++mountRevision.current }), cause => setError(cause instanceof Error ? cause.message : ui("连接没有打开")));
  }} />{recoveryPanel}</>;
  return <div className="loading-shell"><div className="connected-entry">
    <Suspense fallback={<p role="status">{ui("正在打开 Worka…")}</p>}>{choosing ? <ConnectedDesktopManager allowUnchanged saveLabel={ui("显示并进入桌面")} connections={connections} desktops={desktops.map(({ id, name, connectionId }) => ({ id, name, connectionId }))}
      visibleDesktops={visible ?? desktops.map(({ connectionId, id }) => ({ connectionId, desktopId: id }))}
      onSaveVisibleDesktops={async targets => { const generation = interactionGeneration.current; const first = targets[0]; if (!first) throw new Error(ui("请选择至少一个桌面，再继续")); await saveVisible(targets); if (interactionGeneration.current === generation) await select(first); }}
      onCreateDesktop={createDesktop} onReconnect={id => repair(id, false)} onAuthorize={id => repair(id, true)} onAddConnection={cancelConnection}
      onBack={cancelConnection} onCancel={cancelConnection} loading={loading} error={error} />
      : <FirstConnectionWizard hasCurrentBackend={false} onUseThisComputer={window.workaDesktop ? async () => { await window.workaDesktop!.call('entry.local'); const url = new URL(location.href); url.searchParams.delete('choose'); location.replace(url.href); } : undefined} onCreateCloud={async () => { await connect('cloud'); }} onConnectLocal={async () => { await connect('local'); }}
        onCancel={cancelConnection} activity={activity} error={error} />}</Suspense>
    {!choosing && connections.length > 0 && <Button variant="ghost" onClick={() => setChoosing(true)}>{ui.rich("选择已连接的桌面")}</Button>}
  </div></div>;
}
