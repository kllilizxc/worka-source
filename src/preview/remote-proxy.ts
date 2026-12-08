import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Duplex } from 'node:stream';

export interface RemoteTarget {
  privateAccess?: boolean;
  upstream: URL;
  origin: string;
  alive(): boolean;
  sockets: Set<Duplex>;
}

const privateHeaders = /^(?:authorization|proxy-authorization|proxy-connection|x-workbench-.*|x-worka-device|forwarded|x-forwarded-.*)$/i;
const hopHeaders = /^(?:connection|keep-alive|transfer-encoding|te|trailer|upgrade)$/i;

/** Never forward Worka credentials or tunnel identity to candidate code. */
export function proxyHeaders(request: IncomingMessage, target: RemoteTarget, websocket = false) {
  const headers = { ...request.headers };
  const connectionHeaders = String(headers.connection ?? '').split(',').map(v => v.trim().toLowerCase());
  for (const key of Object.keys(headers)) if (privateHeaders.test(key) || hopHeaders.test(key) || connectionHeaders.includes(key)) delete headers[key];
  delete headers.cookie;
  // Cookie ports are not isolated by browsers. Only forward this candidate's namespace.
  const prefix = `worka_preview_${new URL(target.origin).port}_`;
  const cookies = request.headers.cookie?.split(';').map(v => v.trim()).filter(v => v.startsWith(prefix)).map(v => v.slice(prefix.length));
  if (cookies?.length) headers.cookie = cookies.join('; ');
  headers.host = target.upstream.host;
  if (headers.origin === target.origin) headers.origin = target.upstream.origin;
  if (headers.referer?.startsWith(target.origin + '/')) headers.referer = target.upstream.origin + headers.referer.slice(target.origin.length);
  if (websocket) { headers.connection = 'Upgrade'; headers.upgrade = 'websocket'; }
  return headers;
}

export function responseHeaders(headers: IncomingMessage['headers'], target: RemoteTarget) {
  const result = { ...headers };
  const connectionHeaders = String(result.connection ?? '').split(',').map(v => v.trim().toLowerCase());
  for (const key of Object.keys(result)) if (hopHeaders.test(key) || connectionHeaders.includes(key)) delete result[key];
  if (result.location) {
    const url = new URL(result.location, target.upstream);
    if (url.origin === target.upstream.origin) result.location = target.origin + url.pathname + url.search + url.hash;
  }
  const prefix = `worka_preview_${new URL(target.origin).port}_`;
  if (result['set-cookie']) result['set-cookie'] = result['set-cookie'].map(cookie => prefix + cookie.replace(/;\s*domain=[^;]*/ig, ''));
  result['referrer-policy'] = 'no-referrer';
  if(target.privateAccess){result['cache-control']='no-store';delete result['service-worker-allowed'];}
  return result;
}

export function proxyHttp(request: IncomingMessage, response: ServerResponse, path: string, target: RemoteTarget) {
  if (!target.alive()) { response.writeHead(410); response.end('Preview stopped'); return; }
  if (request.headers.origin && request.headers.origin !== target.origin) { response.writeHead(403); response.end('Preview origin mismatch'); return; }
  target.sockets.add(request.socket);
  response.on('close', () => target.sockets.delete(request.socket));
  const upstream = (target.upstream.protocol === 'https:' ? httpsRequest : httpRequest)({
    protocol: target.upstream.protocol, hostname: target.upstream.hostname.replace(/^\[|\]$/g, ''), port: target.upstream.port,
    method: request.method, path, headers: proxyHeaders(request, target),
  }, remote => {
    response.writeHead(remote.statusCode ?? 502, responseHeaders(remote.headers, target));
    remote.on('error', () => response.destroy());
    remote.pipe(response);
  });
  // Only time out establishment; SSE and streaming bodies may remain open indefinitely.
  const timeout = setTimeout(() => upstream.destroy(new Error('Preview connection timed out')), 15_000);
  upstream.once('response', () => clearTimeout(timeout));
  upstream.once('close', () => clearTimeout(timeout));
  upstream.on('error', () => { if (!response.headersSent) response.writeHead(502); response.end('Preview unavailable'); });
  response.on('close', () => upstream.destroy());
  request.on('error', () => upstream.destroy());
  request.pipe(upstream);
}

export function proxyUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer, path: string, target: RemoteTarget) {
  if (!target.alive() || request.headers.upgrade?.toLowerCase() !== 'websocket') { socket.destroy(); return; }
  if (request.headers.origin && request.headers.origin !== target.origin) { socket.destroy(); return; }
  const upstream = (target.upstream.protocol === 'https:' ? httpsRequest : httpRequest)({
    protocol: target.upstream.protocol, hostname: target.upstream.hostname.replace(/^\[|\]$/g, ''), port: target.upstream.port,
    path, headers: proxyHeaders(request, target, true),
  });
  const timeout = setTimeout(() => upstream.destroy(), 15_000);
  const clear = () => clearTimeout(timeout);
  upstream.once('upgrade', (response, remote, remoteHead) => {
    clear();
    if (!target.alive()) { remote.destroy(); socket.destroy(); return; }
    target.sockets.add(socket); target.sockets.add(remote);
    const headers = responseHeaders(response.headers, target);
    headers.connection = 'Upgrade'; headers.upgrade = 'websocket';
    socket.write(`HTTP/1.1 101 Switching Protocols\r\n${Object.entries(headers).flatMap(([key, value]) => (Array.isArray(value) ? value : [value]).map(v => `${key}: ${v}\r\n`)).join('')}\r\n`);
    if (remoteHead.length) socket.write(remoteHead);
    if (head.length) remote.write(head);
    const close = () => { socket.destroy(); remote.destroy(); target.sockets.delete(socket); target.sockets.delete(remote); };
    socket.on('error', close); remote.on('error', close); socket.on('close', close); remote.on('close', close);
    remote.pipe(socket); socket.pipe(remote);
  });
  upstream.on('response', remote => { clear(); remote.resume(); socket.destroy(); });
  upstream.on('error', () => { clear(); socket.destroy(); });
  socket.on('error', () => upstream.destroy());
  socket.on('close', () => { clear(); upstream.destroy(); });
  upstream.end();
}
