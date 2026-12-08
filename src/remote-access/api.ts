import { AdmissionOwner } from '../lifecycle/admission-owner';
import * as s from '../rpc/schema';
import { assertRemoteProtocol, RemoteAccessError, type RemoteOperation, type RemoteJson,
  type RemotePrincipal,type RemotePreviewSelection } from '../../sdk/remote-access/src';
import type { RemoteAccessAuthority } from './authority';
import type { RemoteViewAssets } from './view-assets';

const identity = s.refine(s.text, value => value.length <= 512, '对象标识过长');
const requestId = s.refine(s.text, value => /^[A-Za-z0-9_-]{1,160}$/.test(value), '请求标识无效');
const operationSchema: s.Schema<RemoteOperation> = s.union(
  s.object({kind:s.literal('note'), noteId:identity}),
  s.object({kind:s.literal('view'), noteId:identity}),
  s.object({kind:s.literal('query'), noteId:identity, name:identity, input:s.wireJson}),
  s.object({kind:s.literal('action'), noteId:identity, name:identity, input:s.wireJson, requestId}),
  s.object({kind:s.literal('preview'), noteId:identity, key:identity}),
  s.object({kind:s.literal('preview'), noteId:identity, url:s.refine(s.text,value=>value.length>0&&value.length<=4096,'预览地址无效')}),
  s.object({kind:s.literal('context'), noteId:identity, requestId, input:s.wireJson}),
);
const pairSchema = s.object({ token:s.text, label:s.refine(s.text, value => value.length <= 80, '名称过长'),
  attempt:s.optional(s.refine(s.string, value => /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value), '配对请求标识无效')) });
export const remoteHttpStatus = { unauthorized:401, forbidden:403, expired:410, 'not-found':404, 'invalid-input':400,
  capacity:429, closed:503, 'protocol-mismatch':426, unavailable:503, conflict:409 } as const;

const headers = { 'content-type':'application/json; charset=utf-8', 'cache-control':'no-store',
  'referrer-policy':'no-referrer', 'x-content-type-options':'nosniff' };
const json = (status: number, value: unknown) => new Response(JSON.stringify(value), {status, headers});

export interface RemoteOperationContext {
  readonly principal: RemotePrincipal;
  readonly signal: AbortSignal;
}
export interface RemoteOperations {
  /** Must recheck current resource ownership and validate business input. An action's
   * requestId belongs to the durable command receipt, never an automatic replay loop. */
  execute(operation: RemoteOperation, context: RemoteOperationContext): Promise<RemoteJson>;
}

/** Dedicated public API. Never forwards unknown paths to WorkbenchHttp or DSH.
 * Host/Origin are checked against deployment configuration, not forwarded headers.
 * Bearers come only from Authorization (pairing material from its JSON body).
 * Browser pages therefore cannot authorize a mutation using ambient owner cookies. */
export class RemoteApi {
  private readonly owner = new AdmissionOwner('remote API', () => new RemoteAccessError('closed', '远程入口已关闭'));
  private readonly shutdown = new AbortController();
  private readonly origin: string;
  private active = 0;
  constructor(
    origin: string,
    private readonly authority: Pick<RemoteAccessAuthority, 'claimPairing' | 'deviceStatus' | 'acquire'>,
    private readonly operations: RemoteOperations,
    private readonly views?: RemoteViewAssets,
    private readonly preview?:(bearer:string,noteId:string,selection:RemotePreviewSelection,signal:AbortSignal)=>Promise<RemoteJson>,
  ) {
    const url = new URL(origin);
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash
      || url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname)))
      throw new Error('远程入口需要 HTTPS origin；仅回环测试允许 HTTP');
    this.origin = url.origin;
  }

  async handle(request: Request): Promise<Response> {
    try {
      return await this.owner.run(async () => {
        const url = new URL(request.url);
        if(url.origin===this.origin&&url.pathname.startsWith('/remote/v1/view/')&&this.views) {
          if(this.active>=64)throw new RemoteAccessError('capacity','远程请求过多，请稍后重试');
          this.active++;
          try {
            const signal=AbortSignal.any([request.signal,this.shutdown.signal,AbortSignal.timeout(60_000)]);
            const response=await this.views.handle(new Request(request,{signal}),this.origin);
            signal.throwIfAborted();return response;
          }finally{this.active--}
        }
        if (url.origin !== this.origin || request.headers.get('origin') && request.headers.get('origin') !== this.origin)
          throw new RemoteAccessError('forbidden', '远程请求来源不匹配');
        if (url.search || !['/remote/v1/pair', '/remote/v1/device', '/remote/v1/operation'].includes(url.pathname))
          throw new RemoteAccessError('not-found', '找不到远程入口');
        if (request.method !== 'POST') return json(405, {ok:false, error:{code:'invalid-input', message:'需要 POST'}});
        // Numeric spelling is exact: missing/unknown versions never fall through.
        const version = request.headers.get('x-worka-remote-protocol');
        assertRemoteProtocol(version === '1' ? 1 : version);
        if (this.active >= 64) throw new RemoteAccessError('capacity', '远程请求过多，请稍后重试');
        this.active++;
        const signal = AbortSignal.any([request.signal, this.shutdown.signal, AbortSignal.timeout(60_000)]);
        try {
          const input = await readJson(request, signal);
          if (url.pathname === '/remote/v1/pair') {
            const pair = parse(pairSchema, input);
            signal.throwIfAborted();
            return json(200, {ok:true, data:await this.authority.claimPairing(pair.token, pair.label, pair.attempt)});
          }
          const bearer = request.headers.get('authorization');
          if (!bearer?.startsWith('Bearer ') || bearer.length > 256) throw new RemoteAccessError('unauthorized', '需要远程访问凭证');
          const token = bearer.slice(7);
          if (url.pathname === '/remote/v1/device') {
            parse(s.object({}), input);
            return json(200, {ok:true, data:await this.authority.deviceStatus(token)});
          }
          const operation = parse(operationSchema, input);
          const lease = await this.authority.acquire(token, operation);
          try {
            const accessSignal = AbortSignal.any([signal, lease.signal]);
            accessSignal.throwIfAborted();
            let data = operation.kind==='view'&&this.views?await this.views.issue(token,operation.noteId,accessSignal)
              :await this.operations.execute(operation, {principal:lease.principal, signal:accessSignal});
            if(operation.kind==='preview'){
              if(!this.preview)throw new RemoteAccessError('unavailable','远程预览尚未就绪');
              data=await this.preview(token,operation.noteId,'key' in operation?{key:operation.key}:{url:operation.url},accessSignal);
            }
            // An operation that completed after revocation cannot return private data.
            accessSignal.throwIfAborted();
            return json(200, {ok:true, data});
          } catch (error) {
            // A late operation error describes the old scope once its lease has ended.
            lease.signal.throwIfAborted();
            throw error;
          } finally { lease.release(); }
        } finally { this.active--; }
      });
    } catch (cause) {
      const error = cause instanceof RemoteAccessError ? cause
        : new RemoteAccessError('unavailable', '远程请求未完成，请重新核对状态后再试');
      // Unexpected domain failures do not disclose paths, tokens or private object data.
      return json(remoteHttpStatus[error.code], {ok:false, error:{code:error.code, message:error.message}});
    }
  }
  close(): Promise<void> {
    this.shutdown.abort(new RemoteAccessError('closed', '远程入口已关闭'));
    this.views?.close();
    return this.owner.close();
  }
}

function parse<T>(schema: s.Schema<T>, input: unknown): T {
  try { return schema.parse(input); }
  catch { throw new RemoteAccessError('invalid-input', '远程请求格式无效'); }
}
async function readJson(request: Request, signal: AbortSignal): Promise<unknown> {
  if (!/^application\/json(?:;|$)/i.test(request.headers.get('content-type') ?? ''))
    throw new RemoteAccessError('invalid-input', '需要 JSON 请求');
  const limit = 1024 * 1024;
  const length = request.headers.get('content-length');
  if (length && (!/^\d+$/.test(length) || Number(length) > limit))
    throw new RemoteAccessError('invalid-input', '请求内容过大');
  const reader = request.body?.getReader();
  if (!reader) throw new RemoteAccessError('invalid-input', '请求内容为空');
  const cancel = () => { void reader.cancel(signal.reason).catch(() => {}); };
  signal.addEventListener('abort', cancel, {once:true});
  try {
    signal.throwIfAborted();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const next = await reader.read();
      signal.throwIfAborted();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > limit) { await reader.cancel(); throw new RemoteAccessError('invalid-input', '请求内容过大'); }
      chunks.push(next.value);
    }
    const joined = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength; }
    try { return JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(joined)); }
    catch { throw new RemoteAccessError('invalid-input', '请求内容不是有效 JSON'); }
  } finally { signal.removeEventListener('abort', cancel); reader.releaseLock(); }
}
