import type { ResourceChannels } from './resources/channel';
import type { TextSocket } from './websocket';

/** One live carrier per page. Each connection registers current resources and
 * answers calls only on that socket. Durable operation receipts belong to the
 * domain; the transport neither retains results nor resumes interrupted calls. */
export interface SessionHost {
  readonly channels: ResourceChannels;
  createChannel(id: string, device: string | undefined): void;
  call(body: unknown, device: string | undefined, signal: AbortSignal): Promise<{ status: number; body: unknown }>;
  /** Frames every new socket receives after the channel is attached, such as themes. */
  greeting(): string[];
  validDevice(value: unknown): string | undefined;
}

const CHANNEL = /^[a-zA-Z0-9-]{1,100}$/;
const CALL = /^[A-Za-z0-9_-]{1,64}$/;
const HELLO_MS = 10_000;
export const SESSION_PROTOCOL = 1;

export class WorkbenchSessions {
  private readonly sockets = new Set<TextSocket>();
  constructor(private readonly host: SessionHost) {}

  attach(socket: TextSocket, pairedDevice?: string) {
    this.sockets.add(socket);
    const abort = new AbortController();
    let detach: (() => void) | undefined;
    let ready = false;
    let device: string | undefined;
    const hello = setTimeout(() => socket.close(1008), HELLO_MS); hello.unref?.();
    socket.onClose(() => {
      clearTimeout(hello); this.sockets.delete(socket); abort.abort(); detach?.();
    });
    socket.onMessage(text => {
      if (socket.closed) return;
      let message: Record<string, unknown>;
      try { const parsed: unknown = JSON.parse(text); if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(); message = parsed as Record<string, unknown>; }
      catch { socket.close(1007); return; }
      if (message.t === 'hello' && !ready) {
        clearTimeout(hello);
        const channel = message.channel;
        if (message.v !== SESSION_PROTOCOL || typeof channel !== 'string' || !CHANNEL.test(channel)) { socket.close(1008); return; }
        device = pairedDevice ?? this.host.validDevice(message.device);
        // A replacement owns new subscriptions, even if the old carrier has not
        // reported its close yet. Its later detach cannot remove this channel.
        this.host.channels.drop(channel);
        this.host.createChannel(channel, device);
        ready = true;
        socket.send(JSON.stringify({ t: 'open', v: SESSION_PROTOCOL, probe: true }));
        if (socket.closed) { this.host.channels.drop(channel); return; }
        socket.send('event: resources-ready\ndata: {"resumed":false}\n\n');
        detach = this.host.channels.attach(channel, {
          write: frame => socket.send(frame),
          close: () => socket.close(4000),
          onDrain: listener => socket.onDrain(listener),
        });
        if (socket.closed) { detach(); return; }
        for (const frame of this.host.greeting()) socket.send(frame);
        return;
      }
      if (message.t === 'call' && ready && typeof message.id === 'string' && CALL.test(message.id)) {
        const id = message.id;
        // Like HTTP, disconnect cancels this request's interest. A domain write
        // may already have committed; no subsequent socket receives its result.
        void (async () => {
          const result = await this.host.call(message.body, device, abort.signal);
          if (!socket.closed) socket.send(JSON.stringify({ t: 'result', id, status: result.status, body: result.body }));
        })().catch(() => { if (!socket.closed) socket.close(1011); });
        return;
      }
      if (message.t === 'ping' && ready) { socket.send('{"t":"pong"}'); return; }
      socket.close(1008);
    });
  }
  /** Frames for every live session, such as heartbeats and theme changes. */
  broadcast(frame: string) { for (const socket of this.sockets) socket.send(frame); }
  close() { for (const socket of [...this.sockets]) socket.close(1001); }
}
