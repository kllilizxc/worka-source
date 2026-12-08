import type { DirectCarrier, SessionSocket } from './session-link';

/** The owner's direct WebRTC path to its own computer. The computer's edge
 * answers the offer after the host admits this device, and joins the one data
 * channel to the page session. Nothing but that session crosses it: pages,
 * code and note files keep their cached HTTPS requests. */
export const DIRECT_SESSION_PROTOCOL = 'worka-session-v1';
const CHUNK = 16 * 1024;
const MAX_MESSAGE = 16 * 1024 * 1024;

export type DirectConfig = { iceServers: { urls: string }[] };
/** What the connection panel shows for the owner's link. */
export type OwnerPeerStatus = 'https' | 'connecting' | 'direct';

export function directCarrier(config: DirectConfig, ports: {
  fetch?: typeof fetch; createPeer?: (config: RTCConfiguration) => RTCPeerConnection;
} = {}): DirectCarrier | undefined {
  if (!ports.createPeer && typeof RTCPeerConnection === 'undefined') return undefined;
  return { open: signal => openDirect(config, ports, signal) };
}

async function openDirect(config: DirectConfig, ports: { fetch?: typeof fetch; createPeer?: (config: RTCConfiguration) => RTCPeerConnection }, signal: AbortSignal): Promise<SessionSocket> {
  const peer = ports.createPeer?.({ iceServers: config.iceServers }) ?? new RTCPeerConnection({ iceServers: config.iceServers });
  const channel = peer.createDataChannel(DIRECT_SESSION_PROTOCOL, { ordered: true, protocol: DIRECT_SESSION_PROTOCOL });
  channel.binaryType = 'arraybuffer';
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  try {
    await peer.setLocalDescription(await peer.createOffer());
    await gather(peer, deadline);
    const response = await (ports.fetch ?? fetch)('/remote/v1/owner/peer', { method: 'POST', credentials: 'same-origin',
      headers: { 'content-type': 'application/json', 'x-worka-remote-protocol': '1' }, body: JSON.stringify(peer.localDescription), signal: deadline });
    if (!response.ok) throw new Error('Direct link unavailable');
    const answer = await response.json() as { type?: string; sdp?: string; session?: number };
    if (answer?.type !== 'answer' || typeof answer.sdp !== 'string' || answer.sdp.length > 64 * 1024 || answer.session !== 1) throw new Error('Invalid direct answer');
    await peer.setRemoteDescription({ type: 'answer', sdp: answer.sdp });
    await new Promise<void>((resolve, reject) => {
      const done = (error?: Error) => { channel.removeEventListener('open', opened); channel.removeEventListener('close', closed); deadline.removeEventListener('abort', closed); error ? reject(error) : resolve(); };
      const opened = () => done();
      const closed = () => done(new Error('Direct channel unavailable'));
      channel.addEventListener('open', opened); channel.addEventListener('close', closed); deadline.addEventListener('abort', closed);
      if (channel.readyState === 'open') opened(); else if (deadline.aborted || channel.readyState === 'closed') closed();
    });
    return new DataChannelSocket(peer, channel);
  } catch (error) { channel.close(); peer.close(); throw error; }
}

function gather(peer: RTCPeerConnection, signal: AbortSignal): Promise<void> {
  if (peer.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve, reject) => {
    const finish = () => { cleanup(); resolve(); };
    const changed = () => { if (peer.iceGatheringState === 'complete') finish(); };
    const abort = () => { cleanup(); reject(signal.reason); };
    // Send what was gathered by then; the host needs no trickle.
    const timer = setTimeout(finish, 2500);
    const cleanup = () => { clearTimeout(timer); peer.removeEventListener('icegatheringstatechange', changed); signal.removeEventListener('abort', abort); };
    peer.addEventListener('icegatheringstatechange', changed); signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
}

/** One session message per data-channel message train: each chunk starts
 * with 0 (more follows) or 1 (last). */
export class DataChannelSocket implements SessionSocket {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private parts: Uint8Array[] = [];
  private size = 0;
  private closed = false;
  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder();
  constructor(private readonly peer: RTCPeerConnection, private readonly channel: RTCDataChannel) {
    channel.addEventListener('message', event => this.receive(event.data));
    channel.addEventListener('close', () => this.finish());
    channel.addEventListener('error', () => this.finish());
    peer.addEventListener('connectionstatechange', () => { if (['failed', 'closed'].includes(peer.connectionState)) this.finish(); });
  }
  get readyState() { return this.closed ? 3 : this.channel.readyState === 'open' ? 1 : 0; }
  send(text: string) {
    if (this.closed) return;
    const data = this.encoder.encode(text);
    try {
      for (let offset = 0; ; offset += CHUNK) {
        const end = Math.min(offset + CHUNK, data.length);
        const frame = new Uint8Array(1 + end - offset);
        frame[0] = end === data.length ? 1 : 0;
        frame.set(data.subarray(offset, end), 1);
        this.channel.send(frame);
        if (end === data.length) break;
      }
    } catch { this.close(); }
  }
  close() { this.channel.close(); this.peer.close(); this.finish(); }
  private receive(raw: unknown) {
    if (!(raw instanceof ArrayBuffer) || raw.byteLength < 1) { this.close(); return; }
    const frame = new Uint8Array(raw);
    if (frame[0]! > 1 || this.size + frame.length > MAX_MESSAGE) { this.close(); return; }
    this.parts.push(frame.subarray(1)); this.size += frame.length - 1;
    if (frame[0] === 0) return;
    const message = new Uint8Array(this.size);
    let offset = 0;
    for (const part of this.parts) { message.set(part, offset); offset += part.length; }
    this.parts = []; this.size = 0;
    this.onmessage?.({ data: this.decoder.decode(message) });
  }
  private finish() {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.();
  }
}
