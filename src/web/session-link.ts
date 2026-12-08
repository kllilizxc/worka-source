import type { WorkbenchEventSource } from './api';
import { createSessionRefresh } from './session-refresh';
import { isRepeatableRpcRead } from '../rpc-methods';

/** API calls and resource events share a page connection. Reconnecting asks
 * for current resource values, never an event replay. A transmitted write
 * fails as soon as its carrier is lost; only repeatable reads can be sent
 * again. Hosts opt into sessions through their bootstrap capability, not
 * through the outcome of one handshake. The direct path uses the same rules. */
export interface SessionSocket {
  send(text: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  readonly readyState: number;
}
export interface DirectCarrier {
  /** Resolves with an open socket on the direct path, or rejects. */
  open(signal: AbortSignal): Promise<SessionSocket>;
}
export interface SessionLinkOptions {
  /** Absolute ws(s) URL of `/workbench/session`. */
  url: string;
  fetch(path: string, init?: RequestInit): Promise<Response>;
  refreshSession?(): Promise<void>;
  direct?: DirectCarrier;
  /** Pre-upgrade TCP/TLS/WebSocket connect budget; defaults to SESSION_HANDSHAKE_MS. */
  connectTimeoutMs?: number;
  /** Application hello -> open reply budget once the transport opens. */
  handshakeTimeoutMs?: number;
  /** Carrier wait budget for queued calls before connection_unavailable. */
  waitTimeoutMs?: number;
  /** Injected for tests. */
  WebSocket?: typeof WebSocket;
  now?: () => number;
}

type Pending = { body: unknown; resolve: (response: Response) => void; reject: (error: unknown) => void; sent: boolean; cleanup: () => void; waiting?: ReturnType<typeof setTimeout> };
type Listener = { type: string; listener: EventListener; signal?: AbortSignal };

const SESSION_PROTOCOL = 1;
/** Delay connection-level errors; interrupted writes fail immediately. */
export const SESSION_GRACE_MS = 5_000;
export const SESSION_HANDSHAKE_MS = 8_000;
export const SESSION_REMOTE_CONNECT_MS = 20_000;
/** Bound waiting for a carrier, not execution of a call already sent to the host. */
export const SESSION_WAIT_MS = 15_000;
export const SESSION_REMOTE_WAIT_MS = 25_000;
const PROBE_MS = 2_000;
/** Heartbeats arrive every 25s. Probe after a missed heartbeat window. */
const SILENCE_MS = 45_000;
/** After a direct link fails or drops, the WebSocket carries the session this long before another try. */
const DIRECT_RETRY_MS = 30_000;

export class SessionLink {
  private socket?: SessionSocket;
  private candidate?: SessionSocket;
  private handshakes = new Map<SessionSocket, ReturnType<typeof setTimeout>>();
  private probeTimer?: ReturnType<typeof setTimeout>;
  private canProbe = false;
  private carrierKind: 'socket' | 'direct' = 'socket';
  private directAttempt?: AbortController;
  private directRetry?: ReturnType<typeof setTimeout>;
  private directFailures = 0;
  private state: 'idle' | 'connecting' | 'open' = 'idle';
  private channel?: string;
  private device?: string;
  private failures = 0;
  private pending = new Map<string, Pending>();
  private sources = new Set<SessionEvents>();
  private retry?: ReturnType<typeof setTimeout>;
  private grace?: ReturnType<typeof setTimeout>;
  private silence?: ReturnType<typeof setTimeout>;
  private sequence = 0;
  private generation = 0;
  private readonly refreshSession: () => Promise<void>;
  constructor(private readonly options: SessionLinkOptions) {
    this.refreshSession = createSessionRefresh(() => this.options.refreshSession?.() ?? Promise.resolve());
  }

  static isConnecting(source: WorkbenchEventSource): boolean {
    return source instanceof SessionEvents && source.link.state === 'connecting';
  }

  get carrier() { return this.carrierKind === 'direct' && this.socket ? 'direct' : 'session'; }
  private readonly watchers = new Set<() => void>();
  private shown: 'https' | 'connecting' | 'direct' = 'https';
  /** For the connection panel: direct, trying direct, or through the relay. */
  getSnapshot = () => this.shown;
  subscribe = (listener: () => void) => { this.watchers.add(listener); return () => { this.watchers.delete(listener); }; };
  private publish() {
    const next = this.carrier === 'direct' && this.state === 'open' ? 'direct' : this.directAttempt || this.candidate ? 'connecting' : 'https';
    if (next === this.shown) return;
    this.shown = next;
    for (const listener of this.watchers) listener();
  }

  fetch(path: string, init?: RequestInit): Promise<Response> {
    // A leaving document cannot wait for a session socket or reconnect. Let
    // the browser finish this small authenticated request after pagehide.
    if (init?.keepalive) return this.options.fetch(path, init);
    // Non-RPC requests and calls before a subscription keep their HTTP path.
    if (path !== 'api' || this.state === 'idle' || typeof init?.body !== 'string') return this.options.fetch(path, init);
    let body: unknown;
    try { body = JSON.parse(init.body); } catch { return this.options.fetch(path, init); }
    const signal = init.signal ?? undefined;
    if (signal?.aborted) return Promise.reject(signal.reason);
    const id = `c${(++this.sequence).toString(36)}${Math.random().toString(36).slice(2, 10)}`;
    return new Promise<Response>((resolve, reject) => {
      const abort = () => { if (this.pending.delete(id)) { entry.cleanup(); reject(signal?.reason); this.park(); } };
      const entry: Pending = { body, resolve, reject, sent: false, cleanup: () => {
        signal?.removeEventListener('abort', abort); clearTimeout(entry.waiting); entry.waiting = undefined;
      } };
      this.pending.set(id, entry);
      signal?.addEventListener('abort', abort, { once: true });
      this.waitForCarrier(id, entry);
      this.send(id, entry);
    });
  }

  openEvents(path: string): WorkbenchEventSource {
    const query = new URLSearchParams(path.split('?')[1] ?? '');
    this.channel = query.get('channel') ?? this.channel;
    this.device = query.get('device') ?? this.device;
    const source = new SessionEvents(this, path);
    this.sources.add(source);
    // A new event source asks for current values through a fresh connection.
    if (this.state === 'open' || this.state === 'connecting') this.reconnect(0);
    else if (this.state === 'idle') this.connect();
    return source;
  }

  /** @internal */ release(source: SessionEvents) { this.sources.delete(source); this.park(); }

  /** No listeners or calls own this carrier any longer. A later subscription
   * opens a fresh connection, never inheriting a dead socket. */
  private park() {
    if (this.sources.size || this.pending.size) return false;
    this.closeCarriers(); this.state = 'idle'; this.publish();
    return true;
  }

  /** Foreground recovery proves the current carrier before another direct try. */
  probe(): boolean {
    if (!this.canProbe || this.state !== 'open' || !this.socket) return false;
    if (this.probeTimer !== undefined) return true;
    this.probeTimer = setTimeout(() => { this.probeTimer = undefined; this.reconnect(0); }, PROBE_MS);
    try { this.socket.send('{"t":"ping"}'); } catch { this.reconnect(0); }
    return true;
  }

  private retire(socket?: SessionSocket) {
    if (!socket) return;
    clearTimeout(this.handshakes.get(socket)); this.handshakes.delete(socket);
    socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
    try { socket.close(); } catch { /* Already gone. */ }
  }

  private closeCarriers() {
    this.generation++;
    clearTimeout(this.retry); clearTimeout(this.grace); clearTimeout(this.silence); clearTimeout(this.directRetry); clearTimeout(this.probeTimer);
    this.retry = this.grace = this.silence = this.directRetry = this.probeTimer = undefined;
    this.directAttempt?.abort(); this.directAttempt = undefined;
    const socket = this.socket, candidate = this.candidate;
    this.socket = this.candidate = undefined;
    this.retire(socket); this.retire(candidate);
  }

  private connect(prepared?: SessionSocket) {
    clearTimeout(this.retry); this.retry = undefined;
    if (!this.channel) return;
    this.generation++;
    if (!prepared) this.state = 'connecting';
    let socket: SessionSocket;
    try {
      const Socket = this.options.WebSocket ?? WebSocket;
      socket = prepared ?? new Socket(this.options.url) as unknown as SessionSocket;
    } catch { this.retryConnection(); return; }
    if (prepared) this.candidate = socket;
    else { this.socket = socket; this.carrierKind = 'socket'; }
    let opened = false;
    const armHandshake = (ms: number) => {
      clearTimeout(this.handshakes.get(socket));
      this.handshakes.set(socket, setTimeout(lost, ms));
    };
    const hello = () => {
      if (this.socket !== socket && this.candidate !== socket) return;
      if (!opened) armHandshake(this.options.handshakeTimeoutMs ?? SESSION_HANDSHAKE_MS);
      try { socket.send(JSON.stringify({ t: 'hello', v: SESSION_PROTOCOL, channel: this.channel, device: this.device })); }
      catch { lost(); }
    };
    socket.onopen = hello;
    if (prepared && prepared.readyState === 1) queueMicrotask(hello);
    socket.onmessage = event => {
      if ((this.socket !== socket && this.candidate !== socket) || typeof event.data !== 'string') return;
      const text = event.data;
      if (text.startsWith('{')) {
        let message: { t?: string; id?: string; status?: number; body?: unknown; probe?: boolean };
        try { message = JSON.parse(text); } catch { return; }
        if (!message || typeof message !== 'object') return;
        if (message.t === 'open') {
          if (opened) return;
          clearTimeout(this.handshakes.get(socket)); this.handshakes.delete(socket);
          if (this.candidate === socket) {
            this.interruptCalls();
            const previous = this.socket;
            this.socket = socket; this.candidate = undefined; this.carrierKind = 'direct';
            this.directFailures = 0;
            this.retire(previous);
          }
          opened = true; this.failures = 0; this.state = 'open';
          this.canProbe = message.probe === true;
          this.alive();
          clearTimeout(this.grace); this.grace = undefined;
          for (const [id, entry] of this.pending) this.send(id, entry);
          if (this.socket !== socket || this.state !== 'open') return;
          // Every replacement is a fresh connection, even after a short drop.
          for (const source of this.sources) source.emit('open', new Event('open'));
          if (!prepared) this.tryDirect();
          this.publish();
        } else if (message.t === 'result' && typeof message.id === 'string') {
          if (!opened) return;
          this.alive();
          const entry = this.pending.get(message.id);
          if (!entry) return;
          this.pending.delete(message.id); entry.cleanup();
          entry.resolve(new Response(JSON.stringify(message.body ?? null), { status: message.status ?? 200, headers: { 'content-type': 'application/json' } }));
          this.park();
        } else if (message.t === 'pong' && opened) {
          this.alive();
          for (const source of this.sources) source.emit('heartbeat', new MessageEvent('heartbeat', { data: '{}' }));
        }
        return;
      }
      if (!opened) return;
      this.alive();
      const frame = parseFrame(text);
      if (!frame) return;
      if (frame.event === 'heartbeat') { try { socket.send('{"t":"ping"}'); } catch { lost(); } }
      const message = new MessageEvent(frame.event, { data: frame.data, lastEventId: frame.id ?? '' });
      for (const source of this.sources) source.emit(frame.event, message);
    };
    const lost = () => {
      if (this.candidate === socket) {
        this.candidate = undefined; this.retire(socket);
        this.directFailures++; this.scheduleDirect(); this.publish();
        if (!this.socket) this.connect();
        else for (const [id, entry] of this.pending) this.send(id, entry);
        return;
      }
      if (this.socket !== socket) return;
      this.interruptCalls();
      if (this.park()) return;
      this.socket = undefined;
      this.retire(socket);
      clearTimeout(this.silence); clearTimeout(this.probeTimer); this.probeTimer = undefined;
      this.publish();
      if (this.candidate) { this.state = 'connecting'; return; }
      if (prepared) {
        // The direct path dropped: reconnect on the WebSocket at once.
        this.directFailures++; this.scheduleDirect();
        this.connect(); return;
      }
      this.retryConnection();
    };
    socket.onclose = lost;
    socket.onerror = lost;
    // Neither TCP open nor arbitrary bytes prove a usable session. Separate
    // slow relay TLS/upgrade establishment from post-open hello black holes.
    armHandshake(prepared
      ? (this.options.handshakeTimeoutMs ?? SESSION_HANDSHAKE_MS)
      : (this.options.connectTimeoutMs ?? SESSION_HANDSHAKE_MS));
  }

  private retryConnection() {
    this.state = 'connecting';
    this.grace ??= setTimeout(() => { this.grace = undefined; this.report(); }, SESSION_GRACE_MS);
    this.failures++;
    const delay = Math.min(10_000, 250 * 2 ** Math.min(this.failures - 1, 6));
    const generation = this.generation;
    this.retry = setTimeout(async () => {
      this.retry = undefined;
      // A host restart rotates the page credential the socket presents.
      if (this.failures % 3 === 0) await this.refreshSession().catch(() => {});
      if (generation === this.generation && this.state === 'connecting' && !this.socket) this.connect();
    }, delay);
  }

  /** Moves an open session onto the direct path once it is up. */
  private tryDirect() {
    if (!this.options.direct || this.directAttempt || this.directRetry || this.candidate || this.probeTimer !== undefined || this.state !== 'open' || !this.socket || this.carrierKind !== 'socket') return;
    if (typeof document !== 'undefined' && document.hidden) return;
    const attempt = this.directAttempt = new AbortController();
    this.publish();
    void this.options.direct.open(attempt.signal).then(socket => {
      if (this.directAttempt !== attempt) { socket.close(); return; }
      this.directAttempt = undefined;
      if (this.state !== 'open' || this.carrierKind === 'direct') { socket.close(); this.publish(); return; }
      if (typeof document !== 'undefined' && document.hidden) { socket.close(); this.scheduleDirect(); this.publish(); return; }
      // Do not turn a healthy in-flight write into an unknown outcome merely
      // to optimize its route. Try the direct path again after this work settles.
      if ([...this.pending.values()].some(entry => entry.sent && !isRepeatableRpcRead(entry.body))) {
        socket.close(); this.scheduleDirect(); this.publish(); return;
      }
      // Keep the relay alive until the direct socket has answered its hello.
      // New calls wait for this short handover; old results can still arrive.
      this.connect(socket);
    }, () => {
      if (this.directAttempt !== attempt) return;
      this.directAttempt = undefined; this.directFailures++; this.scheduleDirect(); this.publish();
    });
  }
  private scheduleDirect() {
    clearTimeout(this.directRetry);
    const delay = Math.min(5 * 60_000, DIRECT_RETRY_MS * 2 ** Math.min(Math.max(this.directFailures - 1, 0), 4));
    this.directRetry = setTimeout(() => { this.directRetry = undefined; if (this.state === 'open' && this.carrierKind === 'socket') this.tryDirect(); }, delay);
  }
  private reconnect(delay: number) {
    this.interruptCalls();
    if (this.park()) return;
    this.closeCarriers();
    this.state = 'connecting';
    this.retry = setTimeout(() => this.connect(), delay);
  }
  private alive() {
    const probed = this.probeTimer !== undefined;
    clearTimeout(this.probeTimer); this.probeTimer = undefined;
    clearTimeout(this.silence);
    this.silence = setTimeout(() => {
      if (typeof document !== 'undefined' && document.hidden) { this.alive(); return; }
      if (!this.probe()) this.reconnect(0);
    }, SILENCE_MS);
    // A pong or another received frame, not foregrounding itself, proves life.
    if (probed) this.tryDirect();
  }
  private report() {
    if (this.state === 'open') return;
    for (const source of this.sources) source.emit('error', new Event('error'));
  }
  private waitForCarrier(id: string, entry: Pending) {
    if (entry.waiting !== undefined) return;
    entry.waiting = setTimeout(() => {
      if (entry.sent || !this.pending.delete(id)) return;
      entry.cleanup();
      entry.resolve(Response.json({ ok: false, error: { code: 'connection_unavailable', message: '连接等待超时，请检查网络或代理设置后重试。' } }, { status: 503 }));
      this.park();
    }, this.options.waitTimeoutMs ?? SESSION_WAIT_MS);
  }
  private send(id: string, entry: Pending) {
    if (this.state !== 'open' || !this.socket || this.candidate || entry.sent) return;
    clearTimeout(entry.waiting); entry.waiting = undefined;
    // Mark before send: a throwing carrier may have accepted some bytes.
    entry.sent = true;
    try { this.socket.send(JSON.stringify({ t: 'call', id, body: entry.body })); }
    catch { this.reconnect(0); }
  }
  private interruptCalls() {
    for (const [id, entry] of this.pending) {
      if (!entry.sent) continue;
      if (isRepeatableRpcRead(entry.body)) { entry.sent = false; this.waitForCarrier(id, entry); continue; }
      this.pending.delete(id); entry.cleanup(); entry.resolve(unknownOutcome());
    }
  }
}

function unknownOutcome(): Response {
  return Response.json({ ok: false, error: { code: 'outcome_unknown', message: '连接已中断，操作结果尚未确认。请核对当前状态后重试。' } }, { status: 503 });
}

class SessionEvents implements WorkbenchEventSource {
  private listeners: Listener[] = [];
  private closed = false;
  constructor(readonly link: SessionLink, readonly path: string) {}
  get readyState() { return this.closed ? 2 : 1; }
  addEventListener(type: string, listener: EventListener, options?: AddEventListenerOptions) {
    const signal = options?.signal;
    if (signal?.aborted) return;
    const entry = { type, listener, signal };
    this.listeners.push(entry);
    signal?.addEventListener('abort', () => { this.listeners = this.listeners.filter(item => item !== entry); }, { once: true });
  }
  emit(type: string, event: Event) {
    if (this.closed) return;
    for (const entry of [...this.listeners]) if (entry.type === type) entry.listener(event);
  }
  close() { this.closed = true; this.listeners = []; this.link.release(this); }
}

/** One SSE-framed event: `id`, `event` and `data` lines. */
export function parseFrame(text: string): { id?: string; event: string; data: string } | undefined {
  let id: string | undefined, event = 'message';
  const data: string[] = [];
  for (const line of text.split('\n')) {
    if (!line || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'id') id = value;
    else if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
  }
  return data.length || event !== 'message' ? { id, event, data: data.join('\n') } : undefined;
}
