import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { clientOffersPermessageDeflate, compressPayloadSync, decompressPayloadSync, encodeFrameHeader,
  PERMESSAGE_DEFLATE_HEADER, tryReadFrame, WebSocketFrameError } from './websocket-frames';

/** A minimal RFC 6455 server socket for text messages. It supports
 * permessage-deflate without context takeover, so every message compresses on
 * its own and a reconnect never depends on dictionary state. */
export interface TextSocket {
  send(text: string): boolean;
  close(code?: number): void;
  /** Bytes queued in the kernel-side writer, for backpressure decisions. */
  readonly buffered: number;
  readonly closed: boolean;
  onMessage(listener: (text: string) => void): void;
  onClose(listener: () => void): void;
  onDrain(listener: () => void): () => void;
}

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
// Small frames cost more to compress than they save.
const COMPRESS_FROM = 512;

export function isWebSocketUpgrade(request: IncomingMessage) {
  return request.headers.upgrade?.toLowerCase() === 'websocket' && typeof request.headers['sec-websocket-key'] === 'string';
}

/** Completes the handshake and returns the socket, or refuses it with a 400. */
export function acceptWebSocket(request: IncomingMessage, socket: Duplex, head: Buffer, options: { maxMessageBytes?: number } = {}): TextSocket | undefined {
  const key = request.headers['sec-websocket-key'];
  if (!isWebSocketUpgrade(request) || request.headers['sec-websocket-version'] !== '13' || typeof key !== 'string' || !/^[A-Za-z0-9+/]{22}==$/.test(key)) {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    return;
  }
  const deflate = clientOffersPermessageDeflate(request.headers['sec-websocket-extensions']);
  const accept = createHash('sha1').update(key + GUID).digest('base64');
  socket.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${accept}`,
    ...(deflate ? [`Sec-WebSocket-Extensions: ${PERMESSAGE_DEFLATE_HEADER}`] : []), '', ''].join('\r\n'));
  return new ServerTextSocket(socket, head, deflate, options.maxMessageBytes ?? 8 * 1024 * 1024);
}

class ServerTextSocket implements TextSocket {
  private input: Buffer = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  private fragmentBytes = 0;
  private compressed = false;
  private messageListeners: ((text: string) => void)[] = [];
  private closeListeners: (() => void)[] = [];
  closed = false;
  constructor(private readonly socket: Duplex, head: Buffer, private readonly deflate: boolean, private readonly maxBytes: number) {
    (socket as Duplex & { setNoDelay?: (value: boolean) => void }).setNoDelay?.(true);
    socket.on('data', chunk => this.receive(chunk as Buffer));
    socket.on('close', () => this.finish());
    socket.on('error', () => this.finish());
    socket.on('end', () => this.finish());
    if (head.length) queueMicrotask(() => this.receive(head));
  }
  get buffered() { return (this.socket as Duplex & { writableLength: number }).writableLength ?? 0; }
  onMessage(listener: (text: string) => void) { this.messageListeners.push(listener); }
  onClose(listener: () => void) { if (this.closed) queueMicrotask(listener); else this.closeListeners.push(listener); }
  onDrain(listener: () => void) { this.socket.on('drain', listener); return () => { this.socket.off('drain', listener); }; }
  send(text: string) {
    if (this.closed) return false;
    let payload: Buffer = Buffer.from(text, 'utf8');
    let rsv1 = false;
    if (this.deflate && payload.length >= COMPRESS_FROM) {
      const body = compressPayloadSync(payload);
      if (body.length < payload.length) { payload = body; rsv1 = true; }
    }
    return this.write(0x1, payload, rsv1);
  }
  close(code = 1000) {
    if (this.closed) return;
    const reason = Buffer.alloc(2); reason.writeUInt16BE(code);
    this.write(0x8, reason, false);
    // End rather than destroy, so the close frame still reaches the peer.
    this.socket.end();
    this.finish(false);
  }
  private write(opcode: number, payload: Buffer, rsv1: boolean) {
    const header = encodeFrameHeader({ opcode, rsv1, masked: false }, payload.length);
    try { this.socket.write(header); return this.socket.write(payload); }
    catch { this.finish(); return false; }
  }
  private fail(code: number) { this.close(code); }
  private receive(chunk: Buffer) {
    if (this.closed) return;
    this.input = this.input.length ? Buffer.concat([this.input, chunk]) : chunk;
    while (!this.closed) {
      let frame;
      try { frame = tryReadFrame(this.input, this.maxBytes, true, this.deflate); }
      catch (error) { if (error instanceof WebSocketFrameError) return this.fail(error.closeCode); throw error; }
      if (!frame) return;
      const { fin, rsv1, opcode, payload, totalLength } = frame;
      this.input = this.input.subarray(totalLength);
      if (opcode >= 0x8) {
        if (!fin || payload.length > 125) return this.fail(1002);
        if (opcode === 0x8) { this.close(1000); return; }
        if (opcode === 0x9) this.write(0xa, payload, false);
        continue;
      }
      if (opcode === 0x0) { if (!this.fragments.length) return this.fail(1002); }
      else if (opcode === 0x1) { if (this.fragments.length) return this.fail(1002); this.compressed = rsv1; }
      else return this.fail(1003);
      this.fragments.push(payload); this.fragmentBytes += payload.length;
      if (this.fragmentBytes > this.maxBytes) return this.fail(1009);
      if (!fin) continue;
      let message = Buffer.concat(this.fragments);
      this.fragments = []; this.fragmentBytes = 0;
      if (this.compressed) {
        try { message = decompressPayloadSync(message, this.maxBytes); }
        catch { return this.fail(1009); }
      }
      const text = message.toString('utf8');
      for (const listener of this.messageListeners) listener(text);
    }
  }
  private finish(destroy = true) {
    if (this.closed) return;
    this.closed = true;
    if (destroy) this.socket.destroy();
    for (const listener of this.closeListeners.splice(0)) listener();
  }
}
