import { NativeCapabilityGateway } from './capability-gateway';
import type { NativeMobileRegistry } from './registry';
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { RemoteAccessError } from '../../sdk/remote-access/src';
import type { RemoteAccessAuthority } from '../remote-access/authority';
import { validDesktopTarget } from '../worka-source-contract';
import { ownerDesktopRoute, withOwnerDesktop, type OwnerDesktopPorts } from './owner-desktops';

const prefix = '/remote/v1/native/';
class NativeInputError extends Error { constructor(readonly code: number) { super('Native request rejected'); } }
function fields(input: Record<string, unknown>, required: string[], optional: string[] = []) {
  if (required.some(key => !(key in input)) || Object.keys(input).some(key => !required.includes(key) && !optional.includes(key))) throw new NativeInputError(400);
}
function text(input: Record<string, unknown>, key: string, limit = 512): string {
  const value = input[key];
  if (typeof value !== 'string' || !value || value.length > limit || /[\u0000-\u001f]/.test(value)) throw new NativeInputError(400);
  return value;
}
function requestedDesktop(req: IncomingMessage, input: Record<string, unknown>): string | undefined {
  const header = req.headers['x-worka-desktop'];
  if (Array.isArray(header)) throw new NativeInputError(400);
  let candidate: string | undefined;
  if (typeof header === 'string') {
    if (!header || header.length > 1024) throw new NativeInputError(400);
    try { candidate = decodeURIComponent(header); } catch { throw new NativeInputError(400); }
  }
  if (input.desktopId !== undefined) {
    const bodyDesktop = text(input, 'desktopId', 256);
    if (candidate !== undefined && candidate !== bodyDesktop) throw new NativeInputError(400);
    candidate = bodyDesktop;
  }
  if (candidate !== undefined && (!validDesktopTarget(candidate) || candidate.includes('\u007f'))) throw new NativeInputError(400);
  return candidate;
}
async function readBody(req: IncomingMessage, signal: AbortSignal, limit: number): Promise<Record<string, unknown>> {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) throw new NativeInputError(400);
  const length = req.headers['content-length'];
  if (length && (!/^\d+$/.test(length) || Number(length) > limit)) throw new NativeInputError(413);
  const stop = () => req.destroy(); signal.addEventListener('abort', stop, {once:true});
  try {
    signal.throwIfAborted();
    const chunks: Buffer[] = []; let size = 0;
    for await (const chunk of req) {
      signal.throwIfAborted(); size += chunk.length;
      if (size > limit) throw new NativeInputError(413);
      chunks.push(Buffer.from(chunk));
    }
    const input = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(Buffer.concat(chunks)));
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new NativeInputError(400);
    return input;
  } catch (error) { if (error instanceof NativeInputError) throw error; throw new NativeInputError(400); }
  finally { signal.removeEventListener('abort', stop); }
}
interface WebTicket { bearer: string; expiresAt: number }

/** Native owner navigation, using the original mobile gateway's single-use
 * WebView ticket flow. Optional device capability providers are independent of
 * owner pairing: these routes work without an EventKit/mobile binding. */
class NativeOwnerGateway {
  private readonly shutdown = new AbortController();
  private readonly tickets = new Map<string, WebTicket>();
  private active = 0;
  private readonly origin: URL;
  constructor(origin: string, private readonly authority: Pick<RemoteAccessAuthority, 'withOwner' | 'acquire'>,
    private readonly desktops: OwnerDesktopPorts, private readonly now = Date.now) {
    this.origin = new URL(origin);
    if (this.origin.origin !== origin || this.origin.username || this.origin.password
      || this.origin.protocol !== 'https:' && !(this.origin.protocol === 'http:' && ['127.0.0.1','localhost','[::1]'].includes(this.origin.hostname)))
      throw Error('Invalid native owner origin');
  }
  private bearer(req: IncomingMessage): string {
    const value = req.headers.authorization;
    if (!value?.startsWith('Bearer ') || value.length > 512 || /[\r\n]/.test(value)) throw new NativeInputError(401);
    return value.slice(7);
  }
  private json(res: ServerResponse, value: unknown, status = 200) {
    res.writeHead(status, {'content-type':'application/json; charset=utf-8', 'cache-control':'no-store',
      'referrer-policy':'no-referrer', 'x-content-type-options':'nosniff'}).end(JSON.stringify(value));
  }
  async handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if (!req.url?.startsWith(prefix)) return false;
    const disconnected = new AbortController();
    const disconnect = () => disconnected.abort();
    res.once('close', disconnect);
    try {
      if (this.shutdown.signal.aborted) throw new NativeInputError(503);
      if (this.active >= 64) throw new NativeInputError(429);
      if (req.headers.host !== this.origin.host) throw new NativeInputError(403);
      const url = new URL(req.url, this.origin), webSession = url.pathname === prefix + 'web-session';
      if (webSession) {
        // WKWebView's native-initiated POST may carry browser fetch metadata.
        // Only this one-use body ticket can create its ordinary owner cookie.
        if (req.headers.origin !== undefined && req.headers.origin !== this.origin.origin
          || req.headers['sec-fetch-site'] === 'cross-site') throw new NativeInputError(403);
      } else if (req.headers.origin !== undefined || Object.keys(req.headers).some(key => key.startsWith('sec-fetch-'))) {
        throw new NativeInputError(403);
      }
      if (req.headers['x-worka-mobile-transport'] !== '1') throw new NativeInputError(426);
      if (url.search || url.hash || req.method !== 'POST'
        || !webSession && url.pathname !== prefix + 'web-bootstrap' && !ownerDesktopRoute(url.pathname)) throw new NativeInputError(404);
      this.active++;
      try {
        const signal = AbortSignal.any([this.shutdown.signal, disconnected.signal, AbortSignal.timeout(10_000)]);
        const input = await readBody(req, signal, url.pathname === prefix + 'notification-reply' ? 32768 : 4096); signal.throwIfAborted();
        if (webSession) {
          fields(input, ['ticket'], ['desktopId']); const ticket = text(input, 'ticket', 43);
          const desktopId = requestedDesktop(req, input);
          // Consume before the asynchronous authority check: concurrent uses,
          // expired tickets and revoked bearers cannot turn into reusable grants.
          const granted = this.tickets.get(ticket); this.tickets.delete(ticket);
          if (!granted || granted.expiresAt <= this.now()) throw new NativeInputError(401);
          await this.authority.withOwner(granted.bearer, owner => {
            signal.throwIfAborted();
            if (owner.workspaceId !== this.desktops.instanceId) throw new NativeInputError(403);
            const secure = this.origin.protocol === 'https:';
            const location = desktopId ? `/workbench/?desktop=${encodeURIComponent(desktopId)}` : '/workbench/';
            res.writeHead(303, {'location':location, 'cache-control':'no-store', 'referrer-policy':'no-referrer',
              'set-cookie':`${secure ? '__Host-worka_owner' : 'worka_owner'}=${granted.bearer}; Path=/; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}; Max-Age=2592000`}).end();
          });
          return true;
        }
        const bearer = this.bearer(req);
        // The lease helper must run outside withOwner's serialized callback.
        if (ownerDesktopRoute(url.pathname)) {
          const result = await withOwnerDesktop(this.authority, bearer, url.pathname, input, this.desktops, signal);
          signal.throwIfAborted(); this.json(res, result); return true;
        }
        const result = await this.authority.withOwner(bearer, owner => {
          signal.throwIfAborted(); fields(input, []);
          if (owner.workspaceId !== this.desktops.instanceId) throw new NativeInputError(403);
          for (const [key, value] of this.tickets) if (value.expiresAt <= this.now()) this.tickets.delete(key);
          if (this.tickets.size >= 128) throw new NativeInputError(429);
          const ticket = randomBytes(32).toString('base64url'), expiresAt = this.now() + 60_000;
          this.tickets.set(ticket, {bearer, expiresAt});
          return {mobileTransportVersion:1, ticket, expiresAt:new Date(expiresAt).toISOString(),
            origin:this.origin.origin, destination:'/workbench/'};
        });
        signal.throwIfAborted(); this.json(res, result); return true;
      } finally { this.active--; }
    } catch (error) {
      const remoteStatus = {unauthorized:401,forbidden:403,expired:410,'not-found':404,'invalid-input':400,
        capacity:429,closed:503,'protocol-mismatch':426,unavailable:503,conflict:409};
      const candidate = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      const status = error instanceof RemoteAccessError ? remoteStatus[error.code]
        : typeof candidate === 'number' && [400,401,403,404,405,409,410,413,426,429,503].includes(candidate) ? candidate : 503;
      if (!res.destroyed) { if (res.headersSent) res.destroy(); else this.json(res,{error:'Native request rejected'},status); }
      req.resume(); return true;
    } finally { res.off('close', disconnect); }
  }
  close() { this.shutdown.abort(); this.tickets.clear(); }
}

/** Owner navigation and optional native capabilities share the same authority. */
export class NativeMobileGateway {
  private readonly owner: NativeOwnerGateway | NativeCapabilityGateway;
  private readonly capabilities?: NativeCapabilityGateway;
  private active = 0;
  constructor(origin: string, authority: Pick<RemoteAccessAuthority, 'withOwner' | 'acquire' | 'withOwnerIdentity'>,
    adapter: OwnerDesktopPorts | NativeMobileRegistry, now = Date.now, mobile?: NativeMobileRegistry) {
    this.owner = 'instanceId' in adapter ? new NativeOwnerGateway(origin, authority, adapter, now)
      : new NativeCapabilityGateway(origin, authority, adapter, now);
    if (mobile) this.capabilities = new NativeCapabilityGateway(origin, authority, mobile, now);
  }
  hasActiveTraffic(): boolean {
    return this.active > 0;
  }
  async handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if (!req.url?.startsWith(prefix)) return false;
    const path = req.url.split('?')[0];
    const capability = path?.startsWith('/remote/v1/native/mobile/') || ['/remote/v1/native/bindings', '/remote/v1/native/binding-targets', '/remote/v1/native/binding-status'].includes(path ?? '');
    this.active++;
    try {
      return await (capability && this.capabilities ? this.capabilities : this.owner).handle(req, res);
    } finally {
      this.active--;
    }
  }
  close() { this.owner.close(); this.capabilities?.close(); }
}
