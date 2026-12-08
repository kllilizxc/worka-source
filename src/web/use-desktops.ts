import { ui } from './ui-copy';
import { connectionProfileKey } from './connection-directory';
import { useWorkbenchClient } from './connection-context';
import { useCallback, useEffect, useRef, useState } from "react";
import { SurfaceNavigationBlocked, type SurfaceNavigationCoordinator, type SurfaceNavigationIntent } from './surface-navigation';
import type { DesktopRecord } from "../core/types";
import type { DesktopAppearance } from '../shared/desktop-appearance';
import { cameraCheckpoint } from "./camera-checkpoint";
import { createCameraStore } from "./camera-store";
import { errorMessage, failureMessage } from "./view-model";
import { retainRecordListIdentity } from "./snapshot-identity";
import { workbenchQuery } from "./use-workbench-resources";
import { markNewWorkbench } from "./workbench-age";
import type { ResourceClient } from "./resource-client";
import { useWorkbenchOnline } from './use-workbench-availability';

export function useDesktops(options: {
  initialDesktopId?: string;
  flush: () => Promise<void>;
  save: (key: string, save: () => Promise<unknown>) => Promise<unknown>;
  navigation?: SurfaceNavigationCoordinator;
  /** The document router keeps outer desktop hints and inner page history together. */
  onRememberDesktop?: (id: string) => void;
  onSwitch: (id: string, intent?: SurfaceNavigationIntent) => void | boolean;
}, queries: ResourceClient) {
  const client = useWorkbenchClient();
  const online = useWorkbenchOnline();
  const { rpc, selectRpcDesktop } = client;
  const [desktops, setDesktops] = useState<DesktopRecord[]>([]);
  const [desktopId, setDesktopId] = useState<string>("");
  const desktopIdRef = useRef("");
  useEffect(() => {
    if (!desktopId || typeof document === 'undefined') return;
    const link = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
    if (link) link.href = `./manifest.webmanifest?desktop=${encodeURIComponent(desktopId)}`;
  }, [desktopId]);
  const localStorageScope = client.transport.connectionId === 'local' ? window.__WORKBENCH__?.cwd ?? location.pathname : connectionProfileKey(client);
  const desktopKey = `workbench:desktop:${localStorageScope}`;
  const rememberDesktop = useCallback((id: string) => {
    try { sessionStorage.setItem(desktopKey, id); localStorage.setItem(desktopKey, id); } catch { /* Browsing with storage disabled remains usable. */ }
    // The original incoming target must not undo a later successful choice on reload.
    try {
      if (callbacks.current.onRememberDesktop) callbacks.current.onRememberDesktop(id);
      else { const url = new URL(location.href); url.searchParams.set('desktop', id); url.searchParams.delete('choose'); window.history.replaceState(window.history.state, '', url); }
    } catch { /* Private browser history must not block a successful switch. */ }
    window.dispatchEvent(new CustomEvent('worka-desktop-remembered', { detail: { desktopId: id } }));
    if (window.workaOwner?.client === 'desktop') {
      void window.workaOwner.request({ version: 1, requestId: crypto.randomUUID(), method: 'desktops.remember', input: { connectionId: client.transport.connectionId, desktopId: id } }).catch(() => {});
    }
  }, [desktopKey, client]);
  const [desktopReady, setDesktopReady] = useState(false);
  const [desktopLoadAttempt, setDesktopLoadAttempt] = useState(0);
  const [backgroundRuns, setBackgroundRuns] = useState<
    { id: string; noteId?: string }[]
  >([]);
  const [backgroundNotes, setBackgroundNotes] = useState<
    { id: string; name: string; desktopId?: string }[]
  >([]);
  const [desktopError, setOperationError] = useState<string | null>(null);
  const [desktopListError, setDesktopListError] = useState<string | null>(null);
  const setDesktopError = useCallback((value: string | null) => {
    setOperationError(value);
    if (value === null) setDesktopListError(null);
  }, []);
  const listResource = workbenchQuery(queries, "desktop.list", {});
  const backgroundResource = workbenchQuery(queries, "desktop.background", {});
  const reloadDesktops = useCallback(() => listResource.read(true), [listResource]);
  const creatingDesktop = useRef<Promise<DesktopRecord> | null>(null);
  /** A desk always exists: a fresh install, or every desk archived, opens on a blank one instead of a separate welcome page. */
  const createFirstDesktop = useCallback((): Promise<DesktopRecord> => {
    if (!online) return Promise.reject(new Error(ui("连接后可新建桌面")));
    creatingDesktop.current ??= (async () => {
      try {
        if (!(await listResource.read(true)).length) markNewWorkbench(Date.now(), client.transport.connectionId === 'local' ? undefined : connectionProfileKey(client));
        const { id } = await rpc("desktop.create", { name: ui("我的桌面") });
        const created = (await reloadDesktops()).find((d) => d.id === id);
        if (!created) throw new Error(ui("桌面没有出现在列表里"));
        return created;
      } catch (cause) { throw new Error(failureMessage(ui("没能建好你的桌面"), cause)); }
    })().finally(() => { creatingDesktop.current = null; });
    return creatingDesktop.current;
  }, [listResource, online, reloadDesktops]);
  useEffect(() => listResource.subscribe(() => {
    const state = listResource.get();
    if (state.value) setDesktops(previous => retainRecordListIdentity(previous, state.value!));
    if (state.error) setDesktopListError(errorMessage(state.error));
    else if (!state.stale && state.value) setDesktopListError(null);
  }), [listResource]);
  const callbacks = useRef(options);
  callbacks.current = options;
  const saveDesktopAppearance = useCallback(async (id: string, appearance: Partial<DesktopAppearance>, appearanceSeed?: DesktopAppearance) => {
    if (!online) throw new Error(ui('连接后可保存修改'));
    await callbacks.current.save(`appearance:${id}`, async () => {
      const saved = await rpc('desktop.update', { desktopId: id, appearance, ...(appearanceSeed ? { appearanceSeed } : {}) });
      // Reuse the desktop directory for remote updates and cold-start caching.
      // The durable write is already accepted if the subsequent refresh fails.
      try {
        const rows = await reloadDesktops();
        setDesktops(previous => retainRecordListIdentity(previous, rows));
      } catch {
        setDesktops(previous => previous.map(row => row.id === id
          ? { ...row, appearance: saved.appearance ?? row.appearance } : row));
      }
    });
  }, [online, rpc, reloadDesktops]);
  const [cameraStore] = useState(() => createCameraStore({ x: 54, y: 76, scale: 1 }));
  const checkpoint = useCallback((id: string) => cameraCheckpoint({
    getItem: key => window.sessionStorage.getItem(key),
    setItem: (key, value) => window.sessionStorage.setItem(key, value),
    removeItem: key => window.sessionStorage.removeItem(key),
  }, `${desktopKey}:camera:${id}`), [desktopKey]);
  // Restoring a saved view uses cameraStore.set directly. Only user changes
  // through this setter need persistence.
  const setCamera = useCallback((next: Parameters<typeof cameraStore.set>[0]) => {
    const previous = cameraStore.getSnapshot();
    cameraStore.set(next);
    const camera = cameraStore.getSnapshot();
    if (camera === previous || !desktopIdRef.current) return;
    const id = desktopIdRef.current;
    const pending = checkpoint(id);
    pending.write(camera);
    // Local reading position is useful offline; it is never an offline write queue.
    if (!online) return;
    void callbacks.current.save(`camera:${id}`, async () => {
      await rpc("desktop.update", { desktopId: id, camera });
      pending.acknowledge(camera);
    }).catch(() => { /* The next gesture saves again; the checkpoint preserves this view. */ });
  }, [cameraStore, checkpoint, online]);
  const switchDesktop = useCallback(
    async (id: string, intent?: SurfaceNavigationIntent) => {
      const navigation = callbacks.current.navigation;
      const ticket = intent ?? navigation?.begin({ kind: 'desktop', id });
      if (id === desktopIdRef.current) return;
      if (ticket && !navigation?.admit(ticket)) throw new SurfaceNavigationBlocked();
      await callbacks.current.flush();
      if (ticket && !navigation?.current(ticket)) throw new SurfaceNavigationBlocked();
      // Finish host transitions while their elements are connected. React Aria tracks
      // transitionend globally; detaching mid-transition can retain the old canvas.
      for (const animation of document
        .querySelector("main")
        ?.getAnimations({ subtree: true }) ?? []) {
        if (animation instanceof CSSTransition) animation.finish();
      }
      await new Promise<void>((resolve) => {
        let frame: number | undefined;
        const done = () => { clearTimeout(timer); if (frame !== undefined) cancelAnimationFrame(frame); resolve(); };
        // Hidden iOS preparation views may never receive an animation frame.
        const timer = setTimeout(done, 100);
        frame = requestAnimationFrame(done);
      });
      const rows = online ? await listResource.read(true) : listResource.get().value;
      const target = id ? rows?.find(d => d.id === id && !d.archived) : undefined;
      if (id && !target) throw new Error(ui("桌面不可用"));
      if (ticket && !navigation?.admit(ticket)) throw new SurfaceNavigationBlocked();
      if (callbacks.current.onSwitch(id, ticket) === false) throw new SurfaceNavigationBlocked();
      const previous = desktopIdRef.current;
      desktopIdRef.current = id;
      selectRpcDesktop(id || undefined);
      setDesktopId(id);
      rememberDesktop(id);
      cameraStore.set(checkpoint(id).read() ?? target?.camera ?? { x: 54, y: 76, scale: 1 });
    },
    [desktopKey, listResource, cameraStore, checkpoint, rememberDesktop, online],
  );
  useEffect(() => {
    let cancelled = false;
    setOperationError(null);
    const remembered = () => {
      let saved: string | null = callbacks.current.initialDesktopId ?? null;
      try { saved ??= sessionStorage.getItem(desktopKey) ?? localStorage.getItem(desktopKey); } catch { /* Storage is optional. */ }
      return saved;
    };
    // A saved directory is display evidence, not authorization. It may open a
    // local working set while the authoritative directory is still in flight.
    const stopCached = listResource.subscribe(() => {
      if (cancelled || desktopIdRef.current) return;
      const state = listResource.get();
      if (!state.stale || !state.value) return;
      const saved = remembered();
      const first = state.value.find(d => d.id === saved && !d.archived)
        ?? (!callbacks.current.initialDesktopId ? state.value.find(d => !d.archived) : undefined);
      if (!first) return;
      desktopIdRef.current = first.id;
      selectRpcDesktop(first.id);
      setDesktopId(first.id);
      cameraStore.set(checkpoint(first.id).read() ?? first.camera ?? { x: 54, y: 76, scale: 1 });
      setDesktopReady(true);
    });
    void (async () => {
      if (!online) return;
      // Camera saves deliberately skip desktop.list invalidation, so a cached
      // list can hold an older starting view. Opening reads it fresh, like switching.
      const list = await listResource.read(true);
      const saved = remembered();
      if (cancelled) return;
      if (desktopIdRef.current && !list.some(d => d.id === desktopIdRef.current && !d.archived)) {
        const previous = desktopIdRef.current;
        callbacks.current.onSwitch(''); desktopIdRef.current = ''; selectRpcDesktop(undefined); setDesktopId(''); setDesktopReady(false);
        throw new Error(ui("所选桌面已不可用，请从桌面列表重新选择"));
      }
      if (desktopIdRef.current) { setOperationError(null); rememberDesktop(desktopIdRef.current); return; }
      if (callbacks.current.initialDesktopId && !list.some(d => d.id === callbacks.current.initialDesktopId && !d.archived)) throw new Error(ui("所选桌面已不可用，请从桌面列表重新选择"));
      let first =
        list.find((d) => d.id === saved && !d.archived) ??
        list.find((d) => !d.archived);
      if (!first && !cancelled) first = await createFirstDesktop();
      if (cancelled) return;
      desktopIdRef.current = first?.id ?? "";
      selectRpcDesktop(first?.id);
      setDesktopId(first?.id ?? "");
      if (first) rememberDesktop(first.id);
      cameraStore.set(first?.camera ?? { x: 54, y: 76, scale: 1 });
      if (first) {
        const saved = checkpoint(first.id);
        const pending = saved.read();
        if (pending) {
          const restored = cameraStore.getSnapshot();
          if (pending.x === restored.x && pending.y === restored.y && pending.scale === restored.scale) saved.acknowledge(pending);
          else cameraStore.set(pending);
        }
      }
      setDesktopReady(true);
    })().catch((e) => {
      if (!cancelled) setOperationError(errorMessage(e));
    });
    return () => {
      cancelled = true;
      stopCached();
    };
  }, [online, listResource, desktopKey, desktopLoadAttempt, cameraStore, checkpoint, setCamera, createFirstDesktop, rememberDesktop]);
  /** The last desk was archived: land on a fresh one rather than on an empty screen. */
  const ensureDesktop = useCallback(async () => { await switchDesktop((await createFirstDesktop()).id); }, [createFirstDesktop, switchDesktop]);
  useEffect(() => backgroundResource.subscribe(() => {
    const data = backgroundResource.get().value;
    if (!data) return;
    setBackgroundNotes(previous => retainRecordListIdentity(previous, data.notes));
    setBackgroundRuns(previous => retainRecordListIdentity(previous, data.runs));
  }), [backgroundResource]);

  const desktopRetryAttempts = useRef(0);
  useEffect(() => { if (desktopReady) desktopRetryAttempts.current = 0; }, [desktopReady]);
  const combinedDesktopError = desktopError ?? desktopListError;
  useEffect(() => {
    if (!online || desktopReady || !combinedDesktopError) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const trigger = () => {
      if (cancelled) return;
      clearTimeout(timer);
      setDesktopLoadAttempt(attempt => attempt + 1);
    };
    if (document.visibilityState !== 'hidden' && navigator.onLine !== false) {
      const delays = [2_500, 5_000, 10_000, 20_000, 30_000];
      const delay = delays[Math.min(desktopRetryAttempts.current++, delays.length - 1)]!;
      timer = setTimeout(() => {
        if (document.visibilityState !== 'hidden' && navigator.onLine !== false) trigger();
      }, delay);
    }
    const wake = () => { if (document.visibilityState !== 'hidden' && navigator.onLine !== false) trigger(); };
    const release = client.subscribeToConnection?.(undefined, reconnected => { if (reconnected) trigger(); });
    window.addEventListener('online', wake);
    document.addEventListener('visibilitychange', wake);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      release?.();
      window.removeEventListener('online', wake);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [online, desktopReady, combinedDesktopError, client]);

  return {
    desktops,
    desktopId,
    desktopReady,
    desktopError: combinedDesktopError,
    setDesktopError,
    backgroundRuns,
    backgroundNotes,
    cameraStore,
    setCamera,
    reloadDesktops,
    saveDesktopAppearance,
    switchDesktop,
    ensureDesktop,
    currentId: () => desktopIdRef.current,
    retry: () => setDesktopLoadAttempt((attempt) => attempt + 1),
  };
}
