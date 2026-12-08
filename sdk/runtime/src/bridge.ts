import type { ResourceRequest, ResourceSnapshot } from './resources';
import type { JsonValue, Unsubscribe } from "./types";

export const IFRAME_BRIDGE_SOURCE = "dsh-workbench-iframe";
export const PARENT_BRIDGE_SOURCE = "dsh-workbench-parent";
export const IFRAME_BRIDGE_VERSION = 3 as const;
/** Generated view/SDK capability, separate from the message envelope protocol. */
export const IFRAME_PRESENTATION_VERSION = 1 as const;

export interface BridgeMessageEvent {
  data: unknown;
  source: unknown;
  origin: string;
}

export interface MessageEndpoint {
  postMessage(message: unknown, targetOrigin?: string): void;
  addEventListener?(event: "message", listener: (event: BridgeMessageEvent) => void): void;
  removeEventListener?(event: "message", listener: (event: BridgeMessageEvent) => void): void;
  on?(event: "message", listener: (event: BridgeMessageEvent) => void): void;
  off?(event: "message", listener: (event: BridgeMessageEvent) => void): void;
}

interface ParentResponse {
  bridge: typeof PARENT_BRIDGE_SOURCE;
  version: typeof IFRAME_BRIDGE_VERSION;
  token: string;
  kind: "response";
  id: string;
  result?: JsonValue;
  error?: { message: string; code?: string };
}

interface ParentNotification {
  bridge: typeof PARENT_BRIDGE_SOURCE;
  version: typeof IFRAME_BRIDGE_VERSION;
  token: string;
  kind: "notification";
  method: string;
  params?: JsonValue;
}

function isParentMessage(value: unknown): value is ParentResponse | ParentNotification {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return record.bridge === PARENT_BRIDGE_SOURCE && record.version === IFRAME_BRIDGE_VERSION && typeof record.token === "string" && (record.kind === "response" || record.kind === "notification");
}

function attach(endpoint: MessageEndpoint, listener: (event: BridgeMessageEvent) => void): Unsubscribe {
  if (endpoint.addEventListener) {
    endpoint.addEventListener("message", listener);
    return () => endpoint.removeEventListener?.("message", listener);
  }
  if (endpoint.on) {
    endpoint.on("message", listener);
    return () => endpoint.off?.("message", listener);
  }
  throw new TypeError("Message endpoint does not support message events");
}

export interface IframeRuntimeBridge {
  /** Timeouts and aborts stop waiting locally. Parent work may still finish, so retrying is not necessarily safe. */
  request<T = JsonValue>(method: string, params?: JsonValue, options?: IframeRuntimeRequestOptions): Promise<T>;
  subscribeResource<T = JsonValue>(resource: ResourceRequest, listener: (snapshot: ResourceSnapshot<T>) => void): Promise<Unsubscribe>;
  onActivity(listener: (snapshot: JsonValue) => void): Unsubscribe;
  dispose(reason?: string): void;
}

export interface IframeRuntimeRequestOptions {
  /** Overrides the bridge deadline. Must be finite and between 0 and 2^31 - 1 milliseconds. */
  timeoutMs?: number;
  /** Stops waiting locally; it does not cancel work already running in the parent. */
  signal?: AbortSignal;
}

export interface IframeRuntimeBridgeOptions {
  parent: MessageEndpoint;
  /** The local iframe window that receives parent responses. */
  self?: MessageEndpoint;
  /** Exact object expected in MessageEvent.source. */
  parentSource: unknown;
  token: string;
  parentOrigin?: string;
  /** Request deadline in milliseconds. Defaults to five minutes, including long-running resource queries. */
  requestTimeoutMs?: number;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 5 * 60_000;

function validTimeout(timeoutMs: number): boolean {
  return Number.isFinite(timeoutMs) && timeoutMs >= 0 && timeoutMs <= 2 ** 31 - 1;
}

function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error(signal.reason === undefined ? "iframe runtime bridge request aborted" : String(signal.reason));
  error.name = "AbortError";
  return error;
}

/** The browser side of the token and source checked postMessage bridge. */
export function createIframeRuntimeBridge(options: IframeRuntimeBridgeOptions): IframeRuntimeBridge {
  if (!options.token) throw new Error("iframe bridge token is required");
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  if (!validTimeout(requestTimeoutMs)) throw new RangeError("iframe bridge requestTimeoutMs must be between 0 and 2147483647 milliseconds");
  const pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>();
  const resourceSubscriptions = new Map<string, (snapshot: ResourceSnapshot) => void>();
  const targetOrigin = options.parentOrigin ?? "*";
  let counter = 0;
  let closed = false;
  const activityListeners = new Set<(snapshot: JsonValue) => void>();
  const detach = attach(options.self ?? options.parent, (event) => {
    if (closed || event.source !== options.parentSource) return;
    if (options.parentOrigin && event.origin !== options.parentOrigin) return;
    if (!isParentMessage(event.data) || event.data.token !== options.token) return;
    if (event.data.kind === "response") {
      const entry = pending.get(event.data.id);
      if (!entry) return;
      if (event.data.error) entry.reject(Object.assign(new Error(event.data.error.message), { code: event.data.error.code }));
      else entry.resolve(event.data.result);
      return;
    }
    if (event.data.method === 'resource.event' && event.data.params && typeof event.data.params === 'object') {
      const params = event.data.params as unknown as { subscriptionId: string; snapshot: ResourceSnapshot };
      resourceSubscriptions.get(params.subscriptionId)?.(params.snapshot); return;
    }
    if (event.data.method === "activity.changed") {
      for (const listener of activityListeners) listener(event.data.params ?? {});
      return;
    }


  });

  const request = <T = JsonValue>(method: string, params?: JsonValue, requestOptions: IframeRuntimeRequestOptions = {}): Promise<T> => {
    if (closed) return Promise.reject(new DOMException("iframe runtime bridge is closed", "AbortError"));
    const timeoutMs = requestOptions.timeoutMs ?? requestTimeoutMs;
    if (!validTimeout(timeoutMs)) return Promise.reject(new RangeError("iframe bridge timeoutMs must be between 0 and 2147483647 milliseconds"));
    const signal = requestOptions.signal;
    if (signal?.aborted) return Promise.reject(abortError(signal));
    const id = `iframe-${++counter}`;
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>;
      const finish = (settle: () => void) => {
        if (!pending.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        settle();
      };
      const entry = {
        resolve: (value: unknown) => finish(() => resolve(value as T)),
        reject: (error: Error) => finish(() => reject(error)),
      };
      const onAbort = () => entry.reject(abortError(signal!));
      pending.set(id, entry);
      timer = setTimeout(() => {
        const error = new Error(`iframe runtime bridge request "${method}" timed out after ${timeoutMs}ms`);
        error.name = "TimeoutError";
        entry.reject(error);
      }, timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      // Check again after registering so an abort cannot leave a request pending.
      if (signal?.aborted) {
        onAbort();
        return;
      }
      try {
        options.parent.postMessage({ bridge: IFRAME_BRIDGE_SOURCE, version: IFRAME_BRIDGE_VERSION, token: options.token, kind: "request", id, method, params }, targetOrigin);
      } catch (cause) {
        entry.reject(cause instanceof Error ? cause : new Error(String(cause)));
      }
    });
  };

  return {
    request,
    async subscribeResource<T = JsonValue>(resource: ResourceRequest, listener: (snapshot: ResourceSnapshot<T>) => void) {
      const subscriptionId = `resource-${++counter}`;
      resourceSubscriptions.set(subscriptionId, listener as (snapshot: ResourceSnapshot) => void);
      try { await request('resources.subscribe', { resource: { ...resource, displayContract: 1 }, subscriptionId, displayContract: 1 } as unknown as JsonValue); }
      catch (error) { resourceSubscriptions.delete(subscriptionId); if (!closed) void request('resources.unsubscribe', { subscriptionId }).catch(() => {}); throw error; }
      return async () => { if (resourceSubscriptions.delete(subscriptionId) && !closed) await request('resources.unsubscribe', { subscriptionId }); };
    },
    onActivity(listener) {
      if (closed) return () => {};
      activityListeners.add(listener);
      return () => { activityListeners.delete(listener); };
    },
    dispose(reason = "iframe runtime bridge is closed") {
      if (closed) return;
      closed = true;
      detach();
      for (const pendingRequest of pending.values()) pendingRequest.reject(new DOMException(reason, "AbortError"));
      const subscribers = [...resourceSubscriptions.values()];
      resourceSubscriptions.clear();
      activityListeners.clear();
      for (const listener of subscribers) {
        try { listener({ key: '', epoch: '', version: 0, stale: true, error: reason }); }
        catch { /* A subscriber must not prevent the remaining bridge cleanup. */ }
      }
    },
  };
}
