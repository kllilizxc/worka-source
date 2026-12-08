import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { RemoteAccessError } from '../../sdk/remote-access/src';
import type { RemoteAccessAuthority } from '../remote-access/authority';
import type { NativeMobileRegistry } from './registry';
import type { MobileBindingRequest, NativeMobileOperation } from './contracts';

const prefix = '/remote/v1/native/';
const mobilePrefix = prefix + 'mobile/';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
class NativeInputError extends Error { constructor(readonly code: number) { super('Native request rejected'); } }
function fields(input: Record<string, unknown>, required: string[], optional: string[] = []) {
  if (required.some(key => !(key in input)) || Object.keys(input).some(key => !required.includes(key) && !optional.includes(key))) throw new NativeInputError(400);
}
function text(input: Record<string, unknown>, key: string, limit = 512): string {
  const value = input[key];
  if (typeof value !== 'string' || !value || value.length > limit || /[\u0000-\u001f]/.test(value)) throw new NativeInputError(400);
  return value;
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
function raceSignal<T>(promise: PromiseLike<T> | T, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}
function isReadOnlyMobileOperation(kind: NativeMobileOperation['kind']): boolean {
  return kind === 'info' || kind === 'actions' || kind === 'action' || kind === 'snapshot-read' || kind === 'receipt-status';
}
interface WebTicket { bearer: string; expiresAt: number }

/** Called before the generic owner cookie/Origin gate. Native capabilities use
 * a fixed typed provider; this is not a proxy to Workbench, DSH or mobile HTTP. */
export class NativeCapabilityGateway {
  private readonly shutdown = new AbortController();
  private readonly tickets = new Map<string, WebTicket>();
  private active = 0;
  private readonly origin: URL;
  constructor(origin: string, private readonly authority: Pick<RemoteAccessAuthority, 'withOwner' | 'withOwnerIdentity'>,
    private readonly mobile: NativeMobileRegistry, private readonly now = Date.now) {
    this.origin = new URL(origin);
    if (this.origin.origin !== origin || this.origin.username || this.origin.password || this.origin.protocol !== 'https:' && !(this.origin.protocol === 'http:' && ['127.0.0.1','localhost','[::1]'].includes(this.origin.hostname))) throw Error('Invalid native owner origin');
  }
  private bearer(req: IncomingMessage): string {
    const value = req.headers.authorization;
    if (!value?.startsWith('Bearer ') || value.length > 512 || /[\r\n]/.test(value)) throw new NativeInputError(401);
    return value.slice(7);
  }
  private json(res: ServerResponse, value: unknown, status = 200) {
    res.writeHead(status, {'content-type':'application/json; charset=utf-8', 'cache-control':'no-store', 'referrer-policy':'no-referrer', 'x-content-type-options':'nosniff'}).end(JSON.stringify(value));
  }
  async handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if (!req.url?.startsWith(prefix)) return false;
    if (res.destroyed) return true;
    const disconnected = new AbortController();
    const disconnect = () => disconnected.abort();
    // The incoming body can finish while the client still awaits the response.
    res.once('close', disconnect);
    if (res.destroyed || res.writableEnded) disconnect();
    try {
      if (this.shutdown.signal.aborted) throw new NativeInputError(503);
      if (this.active >= 64) throw new NativeInputError(429);
      if (req.headers.host !== this.origin.host || req.url.startsWith('//')) throw new NativeInputError(403);
      const url = new URL(req.url, this.origin), webSession = url.pathname === prefix + 'web-session';
      if (webSession) {
        // This native-initiated WebView navigation may carry browser fetch
        // metadata. Its one-use body ticket is the only authentication here.
        if (req.headers.origin !== undefined && req.headers.origin !== this.origin.origin || req.headers['sec-fetch-site'] === 'cross-site') throw new NativeInputError(403);
      } else if (req.headers.origin !== undefined || Object.keys(req.headers).some(key => key.startsWith('sec-fetch-'))) throw new NativeInputError(403);
      if (req.headers['x-worka-mobile-transport'] !== '1') throw new NativeInputError(426);
      this.active++;
      try {
        const hardSignal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(10_000)]);
        const signal = AbortSignal.any([hardSignal, disconnected.signal]);
        if (!url.pathname.startsWith(mobilePrefix)) {
          if (url.search || req.method !== 'POST') throw new NativeInputError(404);
          const input = await readBody(req, signal, 4096); signal.throwIfAborted();
          if (webSession) {
            fields(input, ['ticket']); const ticket = text(input, 'ticket', 43);
            const granted = this.tickets.get(ticket); this.tickets.delete(ticket);
            if (!granted || granted.expiresAt <= this.now()) throw new NativeInputError(401);
            await raceSignal(this.authority.withOwner(granted.bearer, () => {
              signal.throwIfAborted();
              const secure = this.origin.protocol === 'https:';
              res.writeHead(303, {'location':'/workbench/', 'cache-control':'no-store', 'referrer-policy':'no-referrer',
                'set-cookie':`${secure ? '__Host-worka_owner' : 'worka_owner'}=${granted.bearer}; Path=/; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}; Max-Age=2592000`}).end();
            }), signal); return true;
          }
          const bearer = this.bearer(req);
          const result = await raceSignal(this.authority.withOwner(bearer, async owner => {
            signal.throwIfAborted();
            const principal = {workspaceId:owner.workspaceId, ownerDeviceId:owner.deviceId};
            if (url.pathname === prefix + 'web-bootstrap') {
              fields(input, []);
              for (const [key, value] of this.tickets) if (value.expiresAt <= this.now()) this.tickets.delete(key);
              if (this.tickets.size >= 128) throw new NativeInputError(429);
              const ticket = randomBytes(32).toString('base64url'), expiresAt = this.now() + 60000;
              this.tickets.set(ticket, {bearer, expiresAt});
              return {mobileTransportVersion:1, ticket, expiresAt:new Date(expiresAt).toISOString(), origin:this.origin.origin, destination:'/workbench/'};
            }
            if (url.pathname === prefix + 'bindings') {
              fields(input, ['requestId','noteId','label','credential','adapterMode']);
              const request: MobileBindingRequest = {requestId:text(input,'requestId',36), noteId:text(input,'noteId'), label:text(input,'label',80), credential:text(input,'credential',43), adapterMode:text(input,'adapterMode',8) as 'eventkit'|'fake'};
              return raceSignal(this.mobile.run(provider => provider.requestBinding(principal, request)), hardSignal);
            }
            if (url.pathname === prefix + 'binding-targets') {
              fields(input,[]); return raceSignal(this.mobile.run(provider => provider.bindingTargets()), signal);
            }
            if (url.pathname === prefix + 'binding-status') {
              fields(input,['bindingId']); const id = text(input,'bindingId',36);
              if (!uuid.test(id)) throw new NativeInputError(400);
              return raceSignal(this.mobile.run(provider => provider.bindingStatus(principal,id)), signal);
            }
            throw new NativeInputError(404);
          }), url.pathname === prefix + 'bindings' ? hardSignal : signal); signal.throwIfAborted(); this.json(res,result); return true;
        }
        const route = url.pathname.slice(mobilePrefix.length), method = req.method;
        const paged = route === 'actions' && method === 'GET';
        if (url.search && (!paged || [...url.searchParams.keys()].some(key => !['before','view'].includes(key)) || ['before','view'].some(key => url.searchParams.getAll(key).length > 1))) throw new NativeInputError(400);
        if (url.searchParams.has('view') && url.searchParams.get('view') !== 'active') throw new NativeInputError(400);
        const match = /^actions\/([a-f0-9-]{36})(?:\/(start|cancel|receipt|receipt-status))?$/.exec(route);
        if (match && !uuid.test(match[1]!)) throw new NativeInputError(400);
        let operation: NativeMobileOperation | undefined;
        if (route === 'info' && method === 'GET') operation = {kind:'info'};
        else if (paged) operation = {kind:'actions', before:url.searchParams.get('before') ?? undefined, activeOnly:url.searchParams.get('view') === 'active'};
        else if (route === 'capabilities' && method === 'PUT') {
          const input = await readBody(req,signal,16384); fields(input,['listRef']); operation = {kind:'reminder-scope',listRef:text(input,'listRef',256)};
        } else if (route === 'capabilities/calendar' && method === 'PUT') {
          const input = await readBody(req,signal,16384); fields(input,['calendarRefs','includeLocation']);
          if (!Array.isArray(input.calendarRefs) || input.calendarRefs.length > 100 || input.calendarRefs.some(ref => typeof ref !== 'string' || !ref || ref.length > 256) || typeof input.includeLocation !== 'boolean') throw new NativeInputError(400);
          operation = {kind:'calendar-scope',calendarRefs:input.calendarRefs,includeLocation:input.includeLocation};
        } else if (route === 'calendar-snapshot' && method === 'GET') operation = {kind:'snapshot-read'};
        else if (route === 'calendar-snapshot' && method === 'DELETE') operation = {kind:'snapshot-delete'};
        else if (route === 'calendar-snapshot' && method === 'PUT') operation = {kind:'snapshot-write',snapshot:await readBody(req,signal,256 * 1024)};
        else if (match && method === 'GET' && !match[2]) operation = {kind:'action',requestId:match[1]!};
        else if (match && method === 'POST' && match[2] === 'cancel') operation = {kind:'cancel',requestId:match[1]!};
        else if (match && method === 'POST' && match[2] === 'start') {
          const input = await readBody(req,signal,16384); fields(input,['payloadHash']);
          if (!/^[a-f0-9]{64}$/.test(text(input,'payloadHash',64))) throw new NativeInputError(400);
          operation = {kind:'start',requestId:match[1]!,payloadHash:input.payloadHash as string};
        } else if (match && method === 'PUT' && match[2] === 'receipt') operation = {kind:'receipt',requestId:match[1]!,input:await readBody(req,signal,16384)};
        else if (match && method === 'GET' && match[2] === 'receipt-status') operation = {kind:'receipt-status',requestId:match[1]!};
        else throw new NativeInputError(404);
        const bearer = this.bearer(req); signal.throwIfAborted();
        const result = await this.mobile.run(async provider => {
          signal.throwIfAborted();
          if (bearer.startsWith('wa_finish.')) {
            if (match && method === 'GET' && match[2] === 'receipt-status') return raceSignal(provider.finish(bearer,{kind:'receipt-status',requestId:match[1]!}), signal);
            if (operation?.kind !== 'receipt') throw new NativeInputError(403);
            return raceSignal(provider.finish(bearer,operation), hardSignal);
          }
          if (!operation) throw new NativeInputError(403);
          const identity = await raceSignal(provider.authenticate(bearer), signal);
          signal.throwIfAborted();
          if (operation!.kind !== 'info' && req.headers['x-worka-mobile-binding'] !== String(identity.bindingRevision)) throw new NativeInputError(409);
          const execSignal = isReadOnlyMobileOperation(operation!.kind) ? signal : hardSignal;
          return raceSignal(this.authority.withOwnerIdentity(identity, () => {
            signal.throwIfAborted();
            return raceSignal(provider.execute(identity,operation!), execSignal);
          }), execSignal);
        }); signal.throwIfAborted(); this.json(res,result); return true;
      } finally { this.active--; }
    } catch (error) {
      const remoteStatus = {unauthorized:401,forbidden:403,expired:410,'not-found':404,'invalid-input':400,capacity:429,closed:503,'protocol-mismatch':426,unavailable:503,conflict:409};
      const candidate = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      const status = error instanceof RemoteAccessError ? remoteStatus[error.code]
        : typeof candidate === 'number' && [400,401,403,404,405,409,410,413,426,429,503].includes(candidate) ? candidate : 503;
      if (!res.destroyed) { if (res.headersSent) res.destroy(); else this.json(res,{error:'Native request rejected'},status); }
      req.resume(); return true;
    } finally { res.off('close', disconnect); }
  }
  close() { this.shutdown.abort(); this.tickets.clear(); }
}
