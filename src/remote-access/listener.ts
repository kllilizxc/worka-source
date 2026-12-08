import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable, type Duplex } from 'node:stream';
import type { RemoteApi } from './api';
import { NOTE_RUNTIME_ROOT } from '../note-runtime-contract';

/** Private upstream for a TLS tunnel. The public Host must survive the tunnel;
 * forwarded headers never establish identity or select an upstream. */
export interface RemoteIngress extends Pick<RemoteApi,'handle'|'close'> {
  /** The listener owns HTTP disconnect detection, including before node admission. */
  node?(request:IncomingMessage,response:ServerResponse,signal:AbortSignal):Promise<boolean>;
  upgrade?(request:IncomingMessage,socket:Duplex,head:Buffer):Promise<void>;
}
export async function listenRemoteApi(api: RemoteIngress, publicOrigin?: string) {
  let origin = publicOrigin === undefined ? undefined : checkedOrigin(publicOrigin);
  // Public opaque-frame assets bypass authenticated gateway admission. Bound
  // the whole response lifetime, including slow or disconnected sockets.
  const runtimeLimit = 256;
  let runtimeResponses = 0;
  const pending = new Set<Promise<void>>();
  let closing = false;
  const server = createServer((incoming, outgoing) => {
    if (closing) { outgoing.writeHead(503).end(); return; }
    const task = respond(incoming, outgoing);
    pending.add(task);
    void task.finally(() => pending.delete(task));
  });
  server.requestTimeout = 65_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 64;
  // There is no ambient upgrade route to DSH or the owner's workspace.
  server.on('upgrade', (request, socket, head) => {
    if(closing||!origin||request.headers.host!==origin.host||!request.url?.startsWith('/')||request.url.startsWith('//')||!api.upgrade){socket.destroy();return}
    const task=api.upgrade(request,socket,head).catch(()=>{socket.destroy()});
    pending.add(task);void task.finally(()=>pending.delete(task));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing remote listener address');
  let stopped: Promise<void> | undefined;
  return {
    upstream: `http://127.0.0.1:${address.port}`,
    /** Bind only after the managed tunnel reports its validated origin. Until
     * then every request is rejected. A listener cannot change identity. */
    activate(publicOrigin: string): void {
      const next = checkedOrigin(publicOrigin);
      if (closing || origin && origin.origin !== next.origin) throw new Error('Remote listener cannot change origin');
      origin = next;
    },
    close(): Promise<void> {
      if (stopped) return stopped;
      closing = true;
      const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      return stopped = (async () => {
        try { await api.close(); await Promise.allSettled([...pending]); }
        finally { server.closeAllConnections(); await closed; }
      })();
    },
  };

  async function respond(incoming: IncomingMessage, outgoing: ServerResponse): Promise<void> {
    const cancellation = new AbortController();
    const abort = () => cancellation.abort(new Error('Remote client disconnected'));
    incoming.once('aborted', abort);
    const onClose = () => { if (!outgoing.writableFinished) abort(); };
    outgoing.once('close', onClose);
    if (incoming.aborted || outgoing.destroyed) abort();
    try {
      if (!origin) { outgoing.writeHead(503, {'cache-control':'no-store'}).end();incoming.resume();return; }
      // Reject absolute-form targets and protocol-relative paths before URL parsing.
      if (incoming.headers.host !== origin.host || !incoming.url?.startsWith('/') || incoming.url.startsWith('//')) {
        outgoing.writeHead(403, { 'cache-control': 'no-store' }).end();
        incoming.resume();
        return;
      }
      if (new URL(incoming.url, origin).pathname.startsWith(NOTE_RUNTIME_ROOT)) {
        if (runtimeResponses >= runtimeLimit) {
          outgoing.writeHead(429, { 'cache-control': 'no-store', 'access-control-allow-origin': '*' }).end();
          incoming.resume(); return;
        }
        runtimeResponses++;
        let released = false;
        const release = () => {
          if (released) return;
          released = true; runtimeResponses--;
          outgoing.off('finish', release); outgoing.off('close', release); incoming.off('aborted', release);
        };
        outgoing.once('finish', release); outgoing.once('close', release); incoming.once('aborted', release);
      }
      if(await api.node?.(incoming,outgoing,cancellation.signal))return;
      const headers = new Headers();
      for (let i = 0; i < incoming.rawHeaders.length; i += 2) headers.append(incoming.rawHeaders[i]!, incoming.rawHeaders[i + 1]!);
      const method = incoming.method ?? 'GET';
      const request = new Request(new URL(incoming.url, origin), {
        method, headers, signal: cancellation.signal,
        ...(method !== 'GET' && method !== 'HEAD' ? { body: Readable.toWeb(incoming) as unknown as ReadableStream<Uint8Array>, duplex: 'half' } : {}),
      });
      const response = await api.handle(request);
      if (cancellation.signal.aborted || outgoing.destroyed) { await response.body?.cancel(); return; }
      // API responses are bounded JSON. Do not forward hop-by-hop or cookies.
      for (const name of ['content-type', 'content-encoding', 'content-length', 'vary', 'etag', 'cache-control', 'referrer-policy', 'x-content-type-options','content-security-policy','access-control-allow-origin']) {
        const value = response.headers.get(name);
        if (value !== null) outgoing.setHeader(name, value);
      }
      outgoing.writeHead(response.status);
      outgoing.end(new Uint8Array(await response.arrayBuffer()));
      incoming.resume();
    } catch {
      if (!outgoing.destroyed) {
        if (!outgoing.headersSent) outgoing.writeHead(503, { 'cache-control': 'no-store' });
        outgoing.end();
      }
    } finally {
      incoming.removeListener('aborted', abort);
      outgoing.removeListener('close', onClose);
    }
  }
}

function checkedOrigin(value: string): URL {
  const origin = new URL(value);
  if (origin.origin !== value || origin.username || origin.password
    || origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)))
    throw new Error('Invalid remote origin');
  return origin;
}
