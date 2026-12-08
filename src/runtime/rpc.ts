import { NOTE_FILE_MAX_WIRE_BYTES } from '../../sdk/runtime/src/note-file-reference';
import {isOperationRejectedError} from '@dsh-workbench/runtime/internal';
import type { ProcessReadable, ProcessWritable, Unsubscribe } from "./types";

export interface RpcRequest {
  type: "request";
  id: string;
  method: string;
  params?: unknown;
}

export interface RpcNotification {
  type: "notification";
  method: string;
  params?: unknown;
}

export interface RpcResponse {
  type: "response";
  id: string;
  result?: unknown;
  error?: { message: string; code?: string; data?: unknown };
}

export type RpcMessage = RpcRequest | RpcNotification | RpcResponse;

export class RpcError extends Error {
  readonly code?: string;
  readonly data?: unknown;

  constructor(message: string, code?: string, data?: unknown) {
    super(message);
    this.name = "RpcError";
    this.code = code;
    this.data = data;
  }
}

/** Maximum UTF-8 payload bytes allowed in one line-delimited RPC frame. */
export const DEFAULT_RPC_MAX_FRAME_BYTES = NOTE_FILE_MAX_WIRE_BYTES;
/**
 * Maximum size of one message carried across several frames. A message larger
 * than a frame is split into fragments and reassembled by the receiver, so a
 * large value never breaks the connection; only a message beyond this bound
 * fails, and only its own request fails.
 */
export const DEFAULT_RPC_MAX_MESSAGE_BYTES = 512 * 1024 * 1024;
const MAX_REUSABLE_FRAME_BUFFER_BYTES = 64 * 1024;
/** Frames smaller than this cannot carry a useful fragment; such transports keep rejecting oversized messages. */
const MIN_FRAGMENT_FRAME_BYTES = 4096;
/** Room for the fragment envelope around its data. */
const FRAGMENT_ENVELOPE_BYTES = 512;
/** A fragment's text can at most double when escaped as a JSON string, and a UTF-16 unit is at most 3 UTF-8 bytes. */
const FRAGMENT_WORST_BYTES_PER_UNIT = 6;
const MAX_PENDING_MESSAGES = 64;

/** One piece of a message too large for a single frame; pieces of one message arrive in order. */
interface RpcFragment {
  type: "fragment";
  id: string;
  index: number;
  total: number;
  data: string;
}

export interface RpcTransport {
  send(message: RpcMessage): void | Promise<void>;
  onMessage(listener: (message: RpcMessage) => void): Unsubscribe;
  close?(reason?: unknown): void | Promise<void>;
}

type RpcRequestHandler = (method: string, params: unknown) => unknown | Promise<unknown>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

function isRpcMessage(value: unknown): value is RpcMessage {
  if (!isRecord(value) || typeof value.type !== "string") return false;
  if (value.type === "request") {
    return typeof value.id === "string" && typeof value.method === "string";
  }
  if (value.type === "notification") return typeof value.method === "string";
  if (value.type === "response") return typeof value.id === "string";
  return false;
}

/**
 * A line-delimited transport works with Node streams, Bun pipes and the tiny
 * stream adapter used by tests.  It intentionally has no Node imports so the
 * same ESM module can be bundled for the Harness and for the worker.
 */
export function createLineRpcTransport(
  readable: ProcessReadable,
  writable: ProcessWritable,
  onProtocolError?: (error: Error, line?: string) => void,
  options: { maxFrameBytes?: number; maxMessageBytes?: number } = {},
): RpcTransport {
  const listeners = new Set<(message: RpcMessage) => void>();
  const maxFrameBytes = options.maxFrameBytes ?? DEFAULT_RPC_MAX_FRAME_BYTES;
  if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes <= 0) {
    throw new RangeError("RPC maxFrameBytes must be a positive safe integer");
  }
  const maxMessageBytes = Math.max(maxFrameBytes, options.maxMessageBytes ?? DEFAULT_RPC_MAX_MESSAGE_BYTES);
  const fragmentUnits = maxFrameBytes >= MIN_FRAGMENT_FRAME_BYTES ? Math.floor((maxFrameBytes - FRAGMENT_ENVELOPE_BYTES) / FRAGMENT_WORST_BYTES_PER_UNIT) : 0;
  const encoder = new TextEncoder();
  let frameBuffer = new Uint8Array(0);
  let frameBytes = 0;
  let closed = false;
  let fragmentCounter = 0;
  const assembling = new Map<string, { total: number; next: number; units: number; parts: string[] }>();

  const deliver = (parsed: unknown, line: string) => {
    if (!isRpcMessage(parsed)) {
      onProtocolError?.(new Error("Invalid RPC message"), line);
      return;
    }
    for (const listener of [...listeners]) listener(parsed);
  };

  /** Collect one fragment; the last one completes its message. */
  const assemble = (fragment: Record<string, unknown>, line: string) => {
    const { id, index, total, data } = fragment;
    if (typeof id !== "string" || !Number.isSafeInteger(index) || !Number.isSafeInteger(total) || typeof data !== "string" || (total as number) < 1) {
      onProtocolError?.(new Error("Invalid RPC fragment"), line);
      return;
    }
    let entry = assembling.get(id);
    if (!entry) {
      if (index !== 0 || assembling.size >= MAX_PENDING_MESSAGES) {
        onProtocolError?.(new Error("RPC fragment arrived without its message"), line);
        return;
      }
      entry = { total: total as number, next: 0, units: 0, parts: [] };
      assembling.set(id, entry);
    }
    if (index !== entry.next || total !== entry.total) {
      assembling.delete(id);
      onProtocolError?.(new Error("RPC fragments arrived out of order"), line);
      return;
    }
    entry.units += data.length * 3 <= maxMessageBytes - entry.units ? data.length : encoder.encode(data).length;
    if (entry.units > maxMessageBytes) {
      assembling.delete(id);
      const error = new RpcError(`RPC message exceeds ${maxMessageBytes} bytes`, "message-too-large");
      void closeTransport(error).catch(() => undefined);
      onProtocolError?.(error);
      return;
    }
    entry.parts.push(data);
    entry.next += 1;
    if (entry.next < entry.total) return;
    assembling.delete(id);
    const text = entry.parts.join("");
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      onProtocolError?.(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    deliver(parsed, text.length > 256 ? `${text.slice(0, 256)}…` : text);
  };

  const emitLine = (lineBytes: Uint8Array) => {
    const payload = lineBytes[lineBytes.length - 1] === 13 ? lineBytes.subarray(0, lineBytes.length - 1) : lineBytes;
    const line = new TextDecoder().decode(payload);
    if (!line.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      onProtocolError?.(error instanceof Error ? error : new Error(String(error)), line);
      return;
    }
    if (isRecord(parsed) && parsed.type === "fragment") {
      assemble(parsed, line.length > 256 ? `${line.slice(0, 256)}…` : line);
      return;
    }
    deliver(parsed, line);
  };

  let detach: Unsubscribe | undefined;
  const closeTransport = async (reason?: unknown): Promise<void> => {
    if (closed) return;
    closed = true;
    detach?.();
    frameBuffer = new Uint8Array(0);
    frameBytes = 0;
    assembling.clear();
    listeners.clear();
    await writable.end?.();
    void reason;
  };

  const failFrame = () => {
    const error = new RpcError(`RPC frame exceeds ${maxFrameBytes} bytes`, "frame-too-large");
    void closeTransport(error).catch(() => undefined);
    onProtocolError?.(error);
    return error;
  };

  const appendFrameBytes = (part: Uint8Array): boolean => {
    if (frameBytes + part.length > maxFrameBytes) return false;
    if (part.length === 0) return true;
    const required = frameBytes + part.length;
    if (frameBuffer.length < required) {
      const capacity = Math.min(maxFrameBytes, Math.max(required, frameBuffer.length > 0 ? frameBuffer.length * 2 : 1024));
      const grown = new Uint8Array(capacity);
      grown.set(frameBuffer.subarray(0, frameBytes));
      frameBuffer = grown;
    }
    frameBuffer.set(part, frameBytes);
    frameBytes = required;
    return true;
  };

  const emitFrame = () => {
    emitLine(frameBuffer.subarray(0, frameBytes));
    frameBytes = 0;
    if (frameBuffer.length > MAX_REUSABLE_FRAME_BUFFER_BYTES) frameBuffer = new Uint8Array(0);
  };

  const onChunk = (chunk: string | Uint8Array) => {
    if (closed) return;
    const bytes = typeof chunk === "string" ? encoder.encode(chunk) : chunk;
    let offset = 0;
    while (offset < bytes.length) {
      const newline = bytes.indexOf(10, offset);
      const end = newline >= 0 ? newline : bytes.length;
      const part = bytes.subarray(offset, end);
      if (!appendFrameBytes(part)) {
        failFrame();
        return;
      }
      if (newline < 0) return;
      emitFrame();
      if (closed) return;
      offset = newline + 1;
    }
  };

  detach = attachDataListener(readable, onChunk);

  return {
    send(message) {
      if (closed) throw new RpcError("RPC transport is closed", "transport-closed");
      const text = JSON.stringify(message);
      // Cheap bound first: a UTF-16 unit is at most 3 UTF-8 bytes.
      if (text.length * 3 <= maxFrameBytes || encoder.encode(text).length <= maxFrameBytes) return writable.write(`${text}\n`);
      if (!fragmentUnits) throw failFrame();
      const utf8Bytes = text.length * 3 <= maxMessageBytes ? text.length : encoder.encode(text).length;
      if (utf8Bytes > maxMessageBytes) throw new RpcError(`RPC message exceeds ${maxMessageBytes} bytes`, "message-too-large");
      // Too large for one frame: send it in order as fragments the receiver reassembles.
      const id = `fragment-${++fragmentCounter}`;
      const total = Math.ceil(text.length / fragmentUnits);
      const writes: Array<void | Promise<void>> = [];
      for (let index = 0; index < total; index++) {
        const fragment: RpcFragment = { type: "fragment", id, index, total, data: text.slice(index * fragmentUnits, (index + 1) * fragmentUnits) };
        writes.push(writable.write(`${JSON.stringify(fragment)}\n`));
      }
      return writes.some(write => write instanceof Promise) ? Promise.all(writes).then(() => undefined) : undefined;
    },
    onMessage(listener) {
      if (closed) return () => undefined;
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close: closeTransport,
  };
}

function attachDataListener(readable: ProcessReadable, listener: (chunk: string | Uint8Array) => void): Unsubscribe {
  if (readable.onData) {
    const cleanup = readable.onData(listener);
    return typeof cleanup === "function" ? cleanup : () => undefined;
  }

  if (readable.on) {
    readable.on("data", listener);
    return () => {
      if (readable.off) readable.off("data", listener);
      else readable.removeListener?.("data", listener);
    };
  }

  throw new TypeError("RPC readable stream does not expose onData or on(data)");
}

/** Stop awaiting one read; its owner separately controls remote cancellation. */
export function waitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const finish = (settle: () => void) => { signal.removeEventListener('abort', abort); settle(); };
    const abort = () => finish(() => reject(signal.reason ?? new DOMException('Aborted', 'AbortError')));
    signal.addEventListener('abort', abort, { once: true });
    void promise.then(value => finish(() => resolve(value)), error => finish(() => reject(error)));
    if (signal.aborted) abort();
  });
}

export class RpcPeer {
  private readonly pending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (reason?: unknown) => void }
  >();
  private readonly unsubscribe: Unsubscribe;
  private requestCounter = 0;
  private handler?: RpcRequestHandler;
  private closed = false;

  constructor(private readonly transport: RpcTransport) {
    this.unsubscribe = transport.onMessage((message) => void this.receive(message));
  }

  setRequestHandler(handler: RpcRequestHandler | undefined): void {
    this.handler = handler;
  }

  request<T = unknown>(method: string, params?: unknown, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<T> {
    if (this.closed) return Promise.reject(new RpcError("RPC peer is closed", "peer-closed"));
    const signal = options?.signal;
    if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    const id = `rpc-${++this.requestCounter}`;
    return new Promise<T>((resolve, reject) => {
      const abort = () => {
        const pending = this.pending.get(id);
        this.pending.delete(id);
        pending?.reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      const cleanup = () => { if (timer) clearTimeout(timer); signal?.removeEventListener('abort', abort); };
      const timeoutMs = options?.timeoutMs;
      const timer =
        typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs >= 0
          ? setTimeout(() => {
              if (!this.pending.has(id)) return;
              this.pending.delete(id);
              cleanup();
              reject(new RpcError(`RPC request "${method}" timed out after ${timeoutMs}ms`, "request-timeout"));
            }, timeoutMs)
          : undefined;
      timer?.unref?.();
      this.pending.set(id, {
        resolve: (value) => {
          cleanup();
          resolve(value as T);
        },
        reject: (reason) => {
          cleanup();
          reject(reason);
        },
      });
      signal?.addEventListener('abort', abort, { once: true });
      let sent: void | Promise<void>;
      try {
        sent = this.transport.send({ type: "request", id, method, params });
      } catch (error) {
        this.pending.delete(id);
        cleanup();
        reject(error);
        return;
      }
      Promise.resolve(sent).catch((error) => {
        this.pending.delete(id);
        cleanup();
        reject(error);
      });
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return;
    try {
      Promise.resolve(this.transport.send({ type: "notification", method, params })).catch(() => undefined);
    } catch {
      // A synchronous transport failure (for example, an oversized frame) is
      // already reported by the transport and has no caller to reject.
    }
  }

  async close(reason: unknown = new RpcError("RPC peer is closed", "peer-closed")): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe();
    for (const { reject } of this.pending.values()) reject(reason);
    this.pending.clear();
    await this.transport.close?.(reason);
  }

  private async receive(message: RpcMessage): Promise<void> {
    if (this.closed) return;
    if (message.type === "response") {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) {
        pending.reject(new RpcError(message.error.message, message.error.code, message.error.data));
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    if (message.type === "notification") {
      // Notifications are intentionally delivered through a request handler
      // too; handlers may choose to ignore them.  There is no response frame.
      try {
        await this.handler?.(message.method, message.params);
      } catch {
        // A notification has no caller waiting for an error.  The worker can
        // still report the failure through its own logging/diagnostic path.
      }
      return;
    }

    if (!this.handler) {
      await this.sendResponse(message.id, undefined, new RpcError(`No handler for ${message.method}`, "method-not-found"));
      return;
    }
    try {
      const result = await this.handler(message.method, message.params);
      await this.sendResponse(message.id, result);
    } catch (error) {
      const cause = error instanceof Error ? error : new Error(String(error));
      await this.sendResponse(message.id, undefined, cause);
    }
  }

  private async sendResponse(id: string, result?: unknown, error?: Error): Promise<void> {
    if (this.closed) return;
    const response: RpcResponse = {
      type: "response",
      id,
      ...(error
        ? { error: { message: error.message, code: error instanceof RpcError || isOperationRejectedError(error) ? error.code
          : 'code' in error && typeof error.code === 'string' && (error.code === 'collection-stale' || error.code === 'resource_json_limit' || error.code === 'step-outcome-unknown' || error.code === 'step-host-unsupported' || error.code === 'external-confirmation-required' || /^E[A-Z0-9]+$/.test(error.code)) ? error.code : undefined, data: error instanceof RpcError ? error.data : 'code' in error && error.code === 'external-confirmation-required' && 'data' in error ? error.data : undefined } }
        : { result }),
    };
    try {
      await this.transport.send(response);
    } catch (sendError) {
      // Any serialization or size failure still returns one error response so the caller never hangs.
      if (!error && !(sendError instanceof RpcError && sendError.code === "transport-closed")) {
        const cause = sendError instanceof Error ? sendError : new Error(String(sendError));
        await this.sendResponse(id, undefined, cause);
        return;
      }
      // Otherwise the other side has already gone away.  close() will reject callers.
    }
  }
}
