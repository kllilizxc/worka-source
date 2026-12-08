import { currentSource } from './source-bootstrap';
import { browserLocale } from './locale-store';
import { ui } from './ui-copy';
import { watchPageResume } from './page-resume';
import { SessionLink, SESSION_REMOTE_CONNECT_MS, SESSION_REMOTE_WAIT_MS } from './session-link';
import { createSessionRefresh } from './session-refresh';
import { getStartupState, isWorkbenchOnline, subscribeStartup } from './startup-state';
import { readWorkbenchBootstrap } from './workbench-startup';
import { sameContentIdentity } from './startup-context';
import { parseContentIdentity, type ContentIdentity } from '../content-identity';
import { directCarrier, type OwnerPeerStatus } from './direct-link';
import { waitForInitialDesktopQuiet } from './note-runtime-broker';
/**
 * Browser client for the workbench service protocol.  The shared host ↔
 * browser contract lives in `src/protocol.ts` and is re-exported here so
 * browser code keeps a single import surface.
 */

import { WorkbenchApiError } from './api-error';
import { RpcInputError } from '../rpc/schema';
import { HttpError } from '../http/status-error';
import type { JsonValue, RpcInput, RpcMethod, RpcOutput } from "../protocol";
import { WORKA_PROTOCOL_VERSION } from '../protocol';
import { validateRpcCall } from '../rpc-methods';
import { JsonLimitError, readBoundedJson, utf8Bytes } from '../resources/bounded-json';
import { DISPLAY_RESOURCE_LIMITS, isDisplayResource } from '../resources/display-limits';

export type * from "../protocol";

export { WorkbenchApiError };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function toError(body: unknown, status?: number): WorkbenchApiError {
  if (isRecord(body) && isRecord(body.error) && typeof body.error.message === "string") {
    return WorkbenchApiError.fromServer(body.error.message, {
      code: typeof body.error.code === "string" ? body.error.code : undefined,
      details: body.error.details as JsonValue | undefined,
      status,
    });
  }
  if (isRecord(body) && typeof body.error === "string") return WorkbenchApiError.fromServer(body.error, { status });
  if (isRecord(body) && typeof body.message === "string") return WorkbenchApiError.fromServer(body.message, { status });
  return WorkbenchApiError.fromServer(undefined, { status });
}

function unwrap<T>(body: unknown, status?: number): T {
  if (!isRecord(body) || body.ok !== true || !("data" in body)) throw toError(body, status);
  return body.data as T;
}

declare global {
  interface Window {
    __WORKA_OWNER_CLIENT__?: { connectionId: string; desktopId?: string };
    __WORKA_REFRESH_BOOTSTRAP__?: () => Promise<void>;
    __WORKA_RELEASE_STARTUP_ROOT__?: () => void;
    __WORKBENCH__?: { token?: string; cwd?: string; profileKey?: string; canvasDesktop?: boolean; remoteOwner?: boolean; remotePeer?: import('./direct-link').DirectConfig; noteRuntimeVersion?: string; staticAssetOrigin?: string; session?: number };
  }
}


/**
 * Stable per-browser id, sent with every request so run events and writes
 * record which device caused them. It identifies, it does not authorize.
 */
export const deviceId: string = (() => {
  const fallback = () => (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `d${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`);
  try {
    if (typeof localStorage === 'undefined') return fallback();
    const stored = localStorage.getItem('worka:device');
    if (stored && /^[A-Za-z0-9_-]{1,64}$/.test(stored)) return stored;
    const created = fallback();
    localStorage.setItem('worka:device', created);
    return created;
  } catch {
    return fallback();
  }
})();
/** A fixed authenticated carrier. It is supplied by the local shell, a remote
 * service, or a cloud adapter; the UI never stores credentials or dials arbitrary
 * addresses. Paths are relative to this connection's Worka mount. Native pages
 * must be same-origin and must scope DSH RPC, streams, uploads and bundles too. */
export interface WorkbenchTransport {
  readonly connectionId: string;
  readonly profileKey: string;
  readonly nativeUrl: string;
  /** Verified display-storage partition. An unverified connection has none. */
  readonly contentIdentity?: ContentIdentity;
  /** The owner's link status, shown with the connection. */
  readonly carrier?: { getSnapshot(): OwnerPeerStatus; subscribe(listener: () => void): () => void; probe?(): boolean };
  readonly cwd?: string;
  fetch(path: string, init?: RequestInit): Promise<Response>;
  url(path: string): string;
  token?(): string | undefined;
  refreshSession?(): Promise<void>;
  openEvents?(path: string): WorkbenchEventSource;
  onThemes?(catalog: unknown): void;
}
export interface WorkbenchEventSource {
  addEventListener(type: string, listener: EventListener, options?: AddEventListenerOptions): void;
  close(): void;
  /** EventSource.CLOSED (2) after a refused response: the browser will not retry it. */
  readonly readyState?: number;
}
export type ResourceTransportError = { subscriptionId?: string; error: string };
export type RpcOptions = { signal?: AbortSignal };
/** Literal read views retain the existing raw-client type; a dynamic view returns the discriminated union. */
type RpcCallOutput<M extends RpcMethod, I extends RpcInput<M>> = RpcOutput<M> & (M extends 'session.get'
  ? I extends { view: 'conversation' } ? import('../protocol').SessionConversation
    : 'view' extends keyof I ? I extends { view?: 'raw' } ? import('../protocol').SessionDetail : unknown
      : import('../protocol').SessionDetail
  : unknown);
export type WorkbenchRpc = <M extends RpcMethod, I extends RpcInput<M> = RpcInput<M>>(method: M, input: I, options?: RpcOptions) => Promise<RpcCallOutput<M, I>>;

/** No mutable current-connection singleton: every callback, pending request,
 * request and event stream closes over the carrier that created it. */
export function createWorkbenchClient(transport: WorkbenchTransport) {
  const refreshSession = transport.refreshSession ? createSessionRefresh(() => transport.refreshSession!()) : undefined;
  let currentDesktop: string | undefined;
  function selectRpcDesktop(id?: string) { currentDesktop = id; }
  const getDesktopId = () => currentDesktop;
  const getContentIdentity = () => parseContentIdentity(transport.contentIdentity);

  async function rpc<M extends RpcMethod, I extends RpcInput<M> = RpcInput<M>>(method: M, input: I, options: RpcOptions = {}): Promise<RpcCallOutput<M, I>> {
    return (await requestRpc<M, I>(method, input, options)).data;
  }
  async function requestRpc<M extends RpcMethod, I extends RpcInput<M>>(
    method: M,
    input: I,
    options: RpcOptions = {},
  ): Promise<{data: RpcCallOutput<M, I>}> {
    const scopedInput = ["note.create", "canvas.group.create", "session.prepare", "session.send"].includes(method)
      ? { desktopId: currentDesktop, ...input } : input;
    let parsed: RpcInput<M>;
    try {
      parsed = validateRpcCall(method, ['session.prepare', 'session.send', 'schedule.upsert', 'inference.run'].includes(method) ? { locale: browserLocale?.getSnapshot(), ...scopedInput } : scopedInput, 'user');
    } catch (error) {
      if (error instanceof HttpError) {
        throw WorkbenchApiError.fromServer(error.message, { code: error.code ?? `http-${error.status}`, status: error.status },
          ui('当前客户端无权调用 {p0}。', { p0: method }));
      }
      if (!(error instanceof RpcInputError)) throw error;
      const reason = ui.known(error.expected);
      const fallback = reason !== error.expected ? `${error.path}: ${reason}` : ui('请检查 {p0} 的输入。', { p0: error.path });
      throw WorkbenchApiError.fromServer(error.message, { code: 'invalid-request', status: 400 }, fallback);
    }
    let response: Response;
    try {
      const send = () => {
        const token = transport.token?.();
        return transport.fetch("api", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            ...(token ? { "x-workbench-token": token } : {}),
            "x-worka-device": deviceId,
          },
          body: JSON.stringify({ protocolVersion: WORKA_PROTOCOL_VERSION, locale: browserLocale?.getSnapshot(), method, input: parsed }),
          signal: options.signal,
        });
      };
      response = await send();
      if (response.status === 401 && refreshSession) {
        await refreshSession();
        options.signal?.throwIfAborted();
        response = await send();
      }
    } catch (cause) {
      options.signal?.throwIfAborted();
      if (cause instanceof DOMException && cause.name === "AbortError") throw cause;
      throw new WorkbenchApiError(ui("连不上 Worka，请确认它还在运行"), { code: 'connection_unavailable' });
    }

    let body: unknown = undefined;
    try {
      body = (method === 'resources.read' || method === 'resources.revalidate') && (parsed as RpcInput<'resources.read'>).resource.displayContract === 1
        && isDisplayResource((parsed as RpcInput<'resources.read'>).resource.name)
        ? await readBoundedJson(response, DISPLAY_RESOURCE_LIMITS.jsonBytes)
        : await response.json();
    } catch (error) {
      if (error instanceof JsonLimitError) throw new WorkbenchApiError(error.message, { code: error.code, status: response.status });
      if (options.signal?.aborted) throw options.signal.reason;
      // Keep the status error below.  A gateway may return an empty body.
    }
    if (!response.ok) {
      throw toError(body, response.status);
    }
    const data = unwrap<RpcCallOutput<M, I>>(body, response.status);
    return { data };
  }

  type ConnectionListener = {
    onError?: (error: Event) => void;
    onOpen?: (reconnected: boolean) => void;
  };
  const connectionListeners = new Set<ConnectionListener>();
  const resourceChannelId = crypto.randomUUID();
  function disconnectResourceChannel() {
    const token = transport.token?.();
    try {
      void transport.fetch('api', {
        method: 'POST', keepalive: true,
        headers: { 'content-type': 'application/json', accept: 'application/json',
          ...(token ? { 'x-workbench-token': token } : {}), 'x-worka-device': deviceId },
        body: JSON.stringify({ protocolVersion: WORKA_PROTOCOL_VERSION, method: 'resources.disconnect', input: { channel: resourceChannelId } }),
      }).catch(() => {});
    } catch { /* Closing the stream also releases its subscriptions. */ }
  }
  const resourceListeners = new Set<(event: { subscriptionId: string; snapshot: import('../resources/types').ResourceSnapshot; baseVersion?: number; patch?: import('../resources/delta').ResourcePatch | null }) => void>();
  const resourceSyncedListeners = new Set<() => void>();
  const resourceReadyListeners = new Set<(resumed: boolean) => void>();
  const resourceResetListeners = new Set<() => void>();
  const resourceErrorListeners = new Set<(event: ResourceTransportError) => void>();
  function subscribeToResources(listener: (event: { subscriptionId: string; snapshot: import('../resources/types').ResourceSnapshot; baseVersion?: number; patch?: import('../resources/delta').ResourcePatch | null }) => void, ready: (resumed: boolean) => void, offline?: () => void, synced?: () => void, failed?: (event: ResourceTransportError) => void, reset?: () => void) {
    resourceListeners.add(listener); resourceReadyListeners.add(ready);
    if (reset) resourceResetListeners.add(reset);
    if (synced) resourceSyncedListeners.add(synced);
    if (failed) resourceErrorListeners.add(failed);
    const stop = subscribeToConnection(offline, undefined, { defer: true });
    return () => { resourceListeners.delete(listener); resourceReadyListeners.delete(ready); if (reset) resourceResetListeners.delete(reset); if (synced) resourceSyncedListeners.delete(synced); if (failed) resourceErrorListeners.delete(failed); stop(); };
  }
  let connectionSource: WorkbenchEventSource | undefined;
  let connectionLive = false;
  let connectionGeneration = 0;
  let connectionController: AbortController | undefined;
  let connectionStartTimer: ReturnType<typeof setTimeout> | undefined;
  let connectionWatchdog: ReturnType<typeof setTimeout> | undefined;
  let watchConnection: ((timeout?: number) => void) | undefined;
  let stopConnectionResume: (() => void) | undefined;
  let refusedDelay = 0;
  let channelLost = false;
  function isResourceConnectionLive() { return connectionLive; }

  type ConnectionOptions = { defer?: boolean };

  function closeResourceConnection() {
    connectionGeneration++;
    clearTimeout(connectionWatchdog);
    connectionWatchdog = undefined;
    watchConnection = undefined;
    connectionController?.abort();
    connectionController = undefined;
    connectionSource?.close();
    connectionSource = undefined;
  }

  function openResourceConnection(reconnecting = false) {
    if (connectionStartTimer !== undefined) {
      clearTimeout(connectionStartTimer);
      connectionStartTimer = undefined;
    }
    if (connectionSource || (!transport.openEvents || transport === defaultWorkbenchClient.transport && typeof EventSource === "undefined") || !connectionListeners.size) return;
    const source = connectionSource = transport.openEvents!(`events?channel=${resourceChannelId}&device=${encodeURIComponent(deviceId)}`);
    connectionGeneration++;
    connectionController = new AbortController();
    const options = { signal: connectionController.signal };
    let openedOrFailed = reconnecting;
    // EventSource can keep reporting OPEN after a phone's network has gone away.
    // Named server heartbeats make an idle but healthy stream observable too.
    const watch = (timeout = 60_000) => {
      clearTimeout(connectionWatchdog);
      const armedAt = Date.now();
      connectionWatchdog = setTimeout(() => {
        // SessionLink owns upgrade, hello and retry deadlines while connecting.
        if (SessionLink.isConnecting(source)) return;
        if (typeof document !== 'undefined' && document.hidden) { watch(); return; }
        // A suspended browser can run the overdue watchdog before queued SSE
        // heartbeats. Give that existing stream one heartbeat to prove life.
        if (Date.now() - armedAt > timeout + 10_000) { watch(30_000); return; }
        if (!transport.carrier?.probe?.()) reconnectResourceConnection();
      }, timeout);
    };
    watchConnection = watch;
    const received = () => watch();
    watch(15_000);
    source.addEventListener("open", () => {
      received();
      connectionLive = true;
      refusedDelay = 0;
      const reconnected = openedOrFailed;
      openedOrFailed = true;
      for (const entry of connectionListeners) entry.onOpen?.(reconnected);
    }, options);
    source.addEventListener("error", error => {
      watch(15_000);
      connectionLive = false;
      openedOrFailed = true;
      for (const entry of connectionListeners) entry.onError?.(error);
      // A dropped stream is retried by the browser. A refused one (an HTTP error from a
      // gateway or tunnel while the host was away) is closed for good, so open another.
      if (source.readyState === 2 && connectionSource === source) {
        closeResourceConnection();
        const generation = connectionGeneration;
        refusedDelay = Math.min(30_000, refusedDelay ? refusedDelay * 2 : 1000);
        if (connectionListeners.size) connectionStartTimer = setTimeout(() => {
          connectionStartTimer = undefined;
          // A host restart rotates the local bootstrap token and SSE cookie.
          void Promise.resolve().then(() => refreshSession?.()).catch(() => {}).then(() => {
            if (generation === connectionGeneration && connectionListeners.size) openResourceConnection(true);
          });
        }, refusedDelay);
      }
    }, options);
    const parseResourceFrame = (message: Event): unknown => {
      const text = (message as MessageEvent<string>).data;
      // Native EventSource delivers an already buffered frame. This protects parsing;
      // the host producer supplies the actual receive bound for controlled streams.
      if (typeof text !== 'string') throw new Error('Invalid resource event');
      // Only negotiated note displays carry this budget. Host resources (for
      // example the conversation catalog) keep their own contract, just as on
      // the HTTP read path. Refusing one here would fail every managed note.
      if (message.type !== 'resource' && (text.length > DISPLAY_RESOURCE_LIMITS.jsonBytes || utf8Bytes(text) > DISPLAY_RESOURCE_LIMITS.jsonBytes)) throw new JsonLimitError(DISPLAY_RESOURCE_LIMITS.jsonBytes);
      return JSON.parse(text);
    };
    const rejectResourceFrame = (error: unknown) => {
      const event = { error: error instanceof JsonLimitError ? error.message : 'Invalid resource event' };
      for (const listener of resourceErrorListeners) listener(event);
    };
    const acceptResourceFrame = (message: Event) => {
      let event: unknown;
      try {
        event = parseResourceFrame(message);
        if (!isRecord(event) || typeof event.subscriptionId !== 'string' || !isRecord(event.snapshot)) throw new Error('Invalid resource event');
      } catch (error) { rejectResourceFrame(error); return; }
      received();
      for (const listener of resourceListeners) listener(event as Parameters<typeof listener>[0]);
    };
    source.addEventListener("heartbeat", received, options);
    source.addEventListener("resource", acceptResourceFrame, options);
    source.addEventListener("managed-resource", acceptResourceFrame, options);
    source.addEventListener("resource-error", message => {
      let event: unknown;
      try {
        event = parseResourceFrame(message);
        if (!isRecord(event) || typeof event.subscriptionId !== 'string' || typeof event.error !== 'string') throw new Error('Invalid resource event');
      } catch (error) { rejectResourceFrame(error); return; }
      for (const listener of resourceErrorListeners) listener(event as ResourceTransportError);
    }, options);
    source.addEventListener("resources-ready", message => {
      received();
      const event = JSON.parse((message as MessageEvent<string>).data);
      // A read may have recreated a lost channel before this stream arrived; it holds none of the old subscriptions.
      const resumed = event.resumed === true && !channelLost;
      channelLost = false;
      for (const listener of resourceReadyListeners) listener(resumed);
    }, options);
    source.addEventListener("resources-synced", () => {
      received();
      for (const listener of resourceSyncedListeners) listener();
    }, options);
    source.addEventListener("resources-reset", () => {
      received();
      for (const listener of resourceResetListeners) listener();
    }, options);
    source.addEventListener("themes", message => {
      received();
      const catalog = JSON.parse((message as MessageEvent<string>).data);
      transport.onThemes?.(catalog);
    }, options);
  }

  /** All surfaces share one connection; opening a detail never creates another SSE. */
  function subscribeToConnection(onError?: ConnectionListener['onError'], onOpen?: (reconnected: boolean) => void, connectionOptions: ConnectionOptions = {}) {
    if ((!transport.openEvents || transport === defaultWorkbenchClient.transport && typeof EventSource === "undefined")) return () => undefined;
    const listener = { onError, onOpen };
    connectionListeners.add(listener);
    if (!stopConnectionResume && typeof window !== 'undefined' && typeof document !== 'undefined') {
      const resume = () => {
        if (document.hidden) return;
        if (!connectionSource || connectionSource.readyState === 2) reconnectResourceConnection();
        else if (!transport.carrier?.probe?.()) watchConnection?.(30_000);
      };
      const show = (event: PageTransitionEvent) => { if (event.persisted) resume(); };
      const stop = watchPageResume(window, document, resume);
      window.addEventListener('online', resume);
      window.addEventListener('pageshow', show);
      stopConnectionResume = () => { stop(); window.removeEventListener('online', resume); window.removeEventListener('pageshow', show); };
    }
    if (!connectionSource) {
      if (connectionOptions.defer) connectionStartTimer ??= setTimeout(openResourceConnection, 0);
      else openResourceConnection();
    } else if (connectionLive && onOpen) {
      queueMicrotask(() => { if (connectionListeners.has(listener)) onOpen(false); });
    }
    return () => {
      connectionListeners.delete(listener);
      if (!connectionListeners.size) {
        stopConnectionResume?.();
        stopConnectionResume = undefined;
        if (connectionStartTimer !== undefined) {
          clearTimeout(connectionStartTimer);
          connectionStartTimer = undefined;
        }
        closeResourceConnection();
        connectionLive = false;
      }
    };
  }

  function reconnectResourceConnection() {
    if (!connectionListeners.size) return;
    closeResourceConnection();
    connectionLive = false;
    for (const entry of connectionListeners) entry.onError?.(new Event('error'));
    openResourceConnection(true);
  }

  /** The host has released this page's channel. Replace the stale stream rather
   * than retrying subscriptions against an owner that no longer exists.
   * The new stream recreates the channel and reports it unresumed, so every view registers
   * again. Later losses before that report join this replacement instead of starting another. */
  function restartResourceConnection() {
    if (channelLost) return;
    channelLost = true;
    if (!connectionSource) return;
    reconnectResourceConnection();
  }

  /** Wait for event reception before admitting live subscriptions. Initial HTTP
   * reads intentionally do not wait for this connection. */
  function waitForResourceConnection(signal: AbortSignal, connectionOptions: ConnectionOptions = {}): Promise<void> {
    signal.throwIfAborted();
    if (connectionLive || (!transport.openEvents || transport === defaultWorkbenchClient.transport && typeof EventSource === "undefined")) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let stop = () => {};
      const finish = () => { stop(); signal.removeEventListener("abort", abort); resolve(); };
      const abort = () => { stop(); reject(signal.reason); };
      signal.addEventListener("abort", abort, { once: true });
      // A paused/offline stream is not admission. Keep the cancellable waiter
      // through errors and replacement streams until one actually opens.
      stop = subscribeToConnection(undefined, finish, connectionOptions);
    });
  }

  return Object.freeze({ transport, rpc, selectRpcDesktop, getDesktopId, getContentIdentity,
    resourceChannelId, disconnectResourceChannel, subscribeToResources, isResourceConnectionLive,
    subscribeToConnection, waitForResourceConnection, restartResourceConnection, reconnectResourceConnection });
}
export type WorkbenchClient = ReturnType<typeof createWorkbenchClient>;

const refreshLocalSession = createSessionRefresh(async signal => {
    if (window.__WORKA_REFRESH_BOOTSTRAP__) { await window.__WORKA_REFRESH_BOOTSTRAP__(); return; }
    const bootstrap = await readWorkbenchBootstrap(fetch, signal);
    signal.throwIfAborted();
    if (!sameContentIdentity(window.__WORKA_CONTENT_IDENTITY__, bootstrap.contentIdentity)) throw new Error('Worka source changed');
    window.__WORKBENCH__ = bootstrap.workbench;
});

/** Existing local installations enter their current backend without onboarding. */
const httpFetch = (path: string, init?: RequestInit) => fetch(path.startsWith('/') ? path : `/workbench/${path}`, init);
const httpEvents = (path: string): WorkbenchEventSource => new EventSource(`/workbench/${path}`);
// Hosts that route `/workbench/session` advertise it. Calls and events then
// share one live socket, which moves onto the owner's direct link when
// one opens.
const boot = typeof window !== 'undefined' ? window.__WORKBENCH__ : undefined;
const sessionLink = boot?.session === 1 && typeof WebSocket !== 'undefined'
  ? new SessionLink({ url: `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/workbench/session`, fetch: httpFetch,
    ...(boot.remoteOwner ? { connectTimeoutMs: SESSION_REMOTE_CONNECT_MS, waitTimeoutMs: SESSION_REMOTE_WAIT_MS } : {}),
    refreshSession: () => refreshLocalSession(), direct: boot.remoteOwner ? { async open(signal) {
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) { reject(signal.reason); return; }
        const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, 6_000);
        const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
        signal.addEventListener('abort', onAbort, { once: true });
      });
      await waitForInitialDesktopQuiet(12_000, signal);
      const config = window.__WORKBENCH__?.remotePeer;
      const carrier = config ? directCarrier(config) : undefined;
      return carrier ? carrier.open(signal) : Promise.reject(new Error('Direct connection unavailable'));
    } } : undefined })
  : undefined;
function pausedEvents(): WorkbenchEventSource {
  const target = new EventTarget();
  let closed = false;
  queueMicrotask(() => { if (!closed) target.dispatchEvent(new Event('error')); });
  return { readyState: 0, addEventListener: (type, listener, options) => target.addEventListener(type, listener, options), close() { closed = true; } };
}
export const defaultWorkbenchClient = createWorkbenchClient({
  connectionId: typeof window !== 'undefined' ? window.__WORKA_OWNER_CLIENT__?.connectionId ?? currentSource()?.id ?? 'local' : 'local',
  get profileKey() { return typeof window !== 'undefined' ? window.__WORKBENCH__?.profileKey ?? location.origin : 'current'; },
  get nativeUrl() { return typeof window !== 'undefined' && window.__WORKBENCH__?.remoteOwner === true ? '/' : '/workbench/native'; },
  get contentIdentity() { return typeof window === 'undefined' ? undefined : parseContentIdentity(window.__WORKA_CONTENT_IDENTITY__); },
  carrier: sessionLink,
  fetch: async (path, init) => {
    if (!isWorkbenchOnline()) throw new WorkbenchApiError(ui('连接恢复后即可继续操作，已保存的内容仍可查看。'), { code: 'connection_unavailable' });
    return sessionLink ? sessionLink.fetch(path, init) : httpFetch(path, init);
  },
  url: path => `/workbench/${path}`,
  token: () => typeof window !== 'undefined' ? window.__WORKBENCH__?.token : undefined,
  refreshSession: refreshLocalSession,
  openEvents: path => !isWorkbenchOnline() ? pausedEvents() : sessionLink ? sessionLink.openEvents(path) : httpEvents(path),
  onThemes: catalog => { if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('worka-themes', { detail: catalog })); },
});
if (typeof window !== 'undefined') {
  let previousPhase = getStartupState().phase;
  const release = subscribeStartup(() => {
    const nextPhase = getStartupState().phase;
    const becameOnline = nextPhase === 'online' && previousPhase !== 'online';
    previousPhase = nextPhase;
    if (becameOnline && !defaultWorkbenchClient.isResourceConnectionLive()) {
      defaultWorkbenchClient.reconnectResourceConnection();
    }
  });
  window.addEventListener('pagehide', event => { if (!event.persisted) { release(); defaultWorkbenchClient.disconnectResourceChannel(); } });
}
export const { rpc, selectRpcDesktop, resourceChannelId,
  subscribeToResources, isResourceConnectionLive, subscribeToConnection,
  waitForResourceConnection } = defaultWorkbenchClient;
