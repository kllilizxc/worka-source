import type { JsonValue, StoreRef, Unsubscribe } from "./types";

export const IFRAME_BRIDGE_SOURCE = "dsh-workbench-iframe";
export const PARENT_BRIDGE_SOURCE = "dsh-workbench-parent";
import { IFRAME_BRIDGE_VERSION, DEFAULT_LOCALE, defineMessages, selectMessages } from '@dsh-workbench/runtime/internal';
export { IFRAME_BRIDGE_VERSION } from '@dsh-workbench/runtime/internal';

const bridgeMessages = defineMessages('en', {
  protocolMismatch: 'Worka has been updated. Refresh the desktop and rebuild this note view.',
}, {
  zh: { protocolMismatch: 'Worka 协议已升级，请刷新工作台并重建旧便笺视图。' },
});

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

interface BridgeBase {
  bridge: typeof IFRAME_BRIDGE_SOURCE | typeof PARENT_BRIDGE_SOURCE;
  version: typeof IFRAME_BRIDGE_VERSION;
  token: string;
}

export interface BridgeRequest extends BridgeBase {
  bridge: typeof IFRAME_BRIDGE_SOURCE;
  kind: "request";
  id: string;
  method: string;
  params?: JsonValue;
}

export interface BridgeNotification extends BridgeBase {
  bridge: typeof PARENT_BRIDGE_SOURCE;
  kind: "notification";
  method: "resource.event" | "runtime.ready" | "activity.changed";
  params?: JsonValue;
}

export interface BridgeResponse extends BridgeBase {
  bridge: typeof PARENT_BRIDGE_SOURCE;
  kind: "response";
  id: string;
  result?: JsonValue;
  error?: { message: string; code?: string };
}

export interface BridgeInit extends BridgeBase {
  bridge: typeof PARENT_BRIDGE_SOURCE;
  kind: "init";
  locale?: string;
  metadata?: import("@dsh-workbench/runtime/internal").NoteMetadata;
  noteId: string;
  mode: "compact" | "expanded";
  focus?: string | null;
  route?: import("@dsh-workbench/runtime/internal").NoteRouteLocation;
  data?: JsonValue;
  stateRef?: StoreRef;
}

export type BridgeInboundMessage = BridgeResponse | BridgeNotification | BridgeInit;
export type BridgeOutboundMessage = BridgeRequest;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isBridgeBase(value: unknown): value is Record<string, unknown> & BridgeBase {
  return isRecord(value) && value.version === IFRAME_BRIDGE_VERSION && typeof value.token === "string";
}

function isIframeRequest(value: unknown): value is BridgeRequest {
  return (
    isBridgeBase(value) &&
    value.bridge === IFRAME_BRIDGE_SOURCE &&
    value.kind === "request" &&
    typeof value.id === "string" &&
    typeof value.method === "string"
  );
}

function attachMessageListener(endpoint: MessageEndpoint, listener: (event: BridgeMessageEvent) => void): Unsubscribe {
  if (endpoint.addEventListener) {
    endpoint.addEventListener("message", listener);
    return () => endpoint.removeEventListener?.("message", listener);
  }
  if (endpoint.on) {
    endpoint.on("message", listener);
    return () => endpoint.off?.("message", listener);
  }
  throw new TypeError("Message endpoint does not support message listeners");
}

function post(endpoint: MessageEndpoint, message: unknown, targetOrigin: string): void {
  endpoint.postMessage(message, targetOrigin);
}

// The host and authored views use the same client protocol implementation.
export { createIframeRuntimeBridge } from '@dsh-workbench/runtime/internal';
export type { IframeRuntimeBridge, IframeRuntimeBridgeOptions, IframeRuntimeRequestOptions } from '@dsh-workbench/runtime/internal';

export interface ParentBridgeRequestContext {
  source: unknown;
  origin: string;
}

export interface ParentRuntimeBridge {
  publishResource(subscriptionId: string, snapshot: import('@dsh-workbench/runtime/internal').ResourceSnapshot): void;
  publishActivity(snapshot: JsonValue): void;
  init(input: { locale?: string; metadata?: import("@dsh-workbench/runtime/internal").NoteMetadata; noteId: string; mode: "compact" | "expanded"; focus?: string | null; route?: import("@dsh-workbench/runtime/internal").NoteRouteLocation; data?: JsonValue; stateRef?: StoreRef }): void;
  close(reason?: string): void;
}

export interface ParentRuntimeBridgeOptions {
  /** Parent window event endpoint. */
  parent: MessageEndpoint;
  /** The iframe contentWindow to which responses are sent. */
  frame: MessageEndpoint;
  /** Exact iframe window expected in MessageEvent.source. */
  frameSource: unknown;
  token: string;
  frameOrigin?: string;
  /** Current presentation locale; the caller remains its single owner. */
  getLocale?: () => string;
  handleRequest: (method: string, params: JsonValue | undefined, context: ParentBridgeRequestContext) => Promise<JsonValue> | JsonValue;
}

/** Privileged parent half. Every request is checked against frame source, origin and token. */
export function createParentRuntimeBridge(options: ParentRuntimeBridgeOptions): ParentRuntimeBridge {
  if (!options.token) throw new Error("parent bridge token is required");
  const targetOrigin = options.frameOrigin ?? "*";
  let closed = false;

  const respond = (request: BridgeRequest, result?: JsonValue, error?: Error) => {
    if (closed) return;
    const response: BridgeResponse = {
      bridge: PARENT_BRIDGE_SOURCE,
      version: IFRAME_BRIDGE_VERSION,
      token: options.token,
      kind: "response",
      id: request.id,
      ...(error ? { error: { message: error.message, code: "code" in error && typeof error.code === "string" ? error.code : "bridge-request-failed" } } : { result }),
    };
    try {
      post(options.frame, response, targetOrigin);
    } catch {
      // The iframe may have navigated away while the request was running.
    }
  };

  const listener = (event: BridgeMessageEvent) => {
    if (closed || event.source !== options.frameSource) return;
    if (options.frameOrigin && event.origin !== options.frameOrigin) return;
    const request = event.data;
    if (isRecord(request) && request.bridge === IFRAME_BRIDGE_SOURCE && request.kind === 'request' && request.token === options.token && typeof request.id === 'string' && request.version !== IFRAME_BRIDGE_VERSION) {
      // Reply using the caller's envelope so its pending request fails explicitly.
      post(options.frame, {bridge:PARENT_BRIDGE_SOURCE, version:request.version, token:options.token, kind:'response', id:request.id,
        error:{code:'protocol-version-mismatch',message:selectMessages(bridgeMessages, options.getLocale?.() ?? DEFAULT_LOCALE).protocolMismatch}}, targetOrigin);
      return;
    }
    if (!isIframeRequest(request) || request.token !== options.token) return;
    const reject = (error: unknown) => respond(request, undefined, error instanceof Error ? error : new Error(String(error)));
    try {
      // Preserve immediate dispatch while handling both synchronous throws and rejected promises.
      Promise.resolve(options.handleRequest(request.method, request.params, { source: event.source, origin: event.origin })).then(
        (result) => respond(request, result),
        reject,
      );
    } catch (error) {
      reject(error);
    }
  };
  const unsubscribe = attachMessageListener(options.parent, listener);

  return {
    publishActivity(snapshot) {
      if (closed) return;
      post(options.frame, { bridge: PARENT_BRIDGE_SOURCE, version: IFRAME_BRIDGE_VERSION, token: options.token, kind: "notification", method: "activity.changed", params: snapshot } satisfies BridgeNotification, targetOrigin);
    },
    init(input) {
      if (closed) return;
      const message: BridgeInit = {
        bridge: PARENT_BRIDGE_SOURCE,
        version: IFRAME_BRIDGE_VERSION,
        token: options.token,
        kind: "init",
        ...input,
      };
      post(options.frame, message, targetOrigin);
    },
    publishResource(subscriptionId, snapshot) {
      if (closed) return;
      post(options.frame, { bridge: PARENT_BRIDGE_SOURCE, version: IFRAME_BRIDGE_VERSION, token: options.token, kind: 'notification', method: 'resource.event', params: { subscriptionId, snapshot } }, targetOrigin);
    },
    close() {
      if (closed) return;
      closed = true;
      unsubscribe();
    },
  };
}
