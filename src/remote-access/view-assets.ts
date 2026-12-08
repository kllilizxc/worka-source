import {createHash} from 'node:crypto';
import {open,stat} from 'node:fs/promises';
import {extname} from 'node:path';
import {RemoteAccessError} from '../../sdk/remote-access/src';
import type {RemoteAccessAuthority,AccessLease} from './authority';
import {reclaimRevokedTickets} from './ticket-capacity';
import type {RemoteOperations} from './api';
import {injectNoteRuntime, injectRuntimeNoteLayout} from '../runtime-layout';
import {injectRuntimeTheme} from '../runtime-theme';
import {encodeResponse} from '../http-compression';
import {NOTE_SNAPSHOT_ASSET} from '../dom-snapshot-contract';
import {waitWithSignal} from '../runtime/rpc';
import type {IncomingMessage,ServerResponse} from 'node:http';
import type {Duplex} from 'node:stream';
import {sendFile} from '../http';
import { contentDispositionAttachment, type MediaCapabilities } from '../media-capabilities';
import { NOTE_CODE_QUERY, NOTE_CODE_INDEX_QUERY, NOTE_CODE_INDEX_HEADER, noteCodeIndexHeader, type NoteCodeIndex } from '../note-code-contract';
import { noteCodeRepresentation } from './note-code';
import { addNoteCodeIndex, noteStylesheets } from './note-code-index';
import { NOTE_STARTUP_QUERY, NOTE_STARTUP_HEADER, noteStartupHeader } from '../note-startup-contract';
import { injectNoteStartupPreloads, noteStartupDiscovery } from './note-startup';
import { currentNoteRuntimeVersion } from '../note-runtime-assets';
import { NOTE_RUNTIME_RELAY_QUERY } from '../note-runtime-contract';
import { injectEarlyHeadScript, ownerNoteLocalShimScript, parseEncodedLocalRoute, parseOwnerLocalTarget, proxyLocalHttp, proxyLocalUpgrade, type LocalTargetGuard } from './local-target';

const types:Record<string,string>={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8',
  '.css':'text/css; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg',
  '.webp':'image/webp','.gif':'image/gif','.woff':'font/woff','.woff2':'font/woff2','.ttf':'font/ttf',
  '.webm':'video/webm','.mp4':'video/mp4','.mov':'video/quicktime'};
type Target={kind:'note';id:string}|{kind:'component';id:string};
interface Ticket {bearer:string;target:Target;expiresAt:number}
const TICKET_IDLE_MS=30*60_000;
const MAX_VIEW_TICKETS=128;
// Content-hashed chunk names never change meaning, so browsers may keep them.
const HASHED_ASSET=/^[A-Za-z0-9_-]+-[a-z0-9]{8}\.(?:js|css)$/;
const ENCODED_CACHE_BYTES=32*1024*1024;

/** Memory-only, asset-only capabilities. Every request rechecks the durable
 * share/device grant and the note's current authored projection/version. */
export class RemoteViewAssets {
  private readonly tickets=new Map<string,Ticket>();
  /** Compressed asset bodies keyed by file identity and encoding preference. */
  private readonly encoded=new Map<string,{body:Buffer;headers:Record<string,string>}>();
  private encodedBytes=0;
  private closed=false;
  constructor(private readonly authority:Pick<RemoteAccessAuthority,'acquire'>,
    private readonly operations:RemoteOperations,
    private readonly file:(noteId:string,path:string)=>Promise<string>,private readonly now=Date.now,
    private readonly componentFile?:(componentId:string,path:string)=>Promise<string>,
    private readonly snapshotAsset?:string,
    private readonly media?:Pick<MediaCapabilities,'resolve'>,
    private readonly runtimeAssets?:string,
    private readonly localGuard?:LocalTargetGuard) {}

  async handleLocal(request:IncomingMessage,response:ServerResponse,signal:AbortSignal):Promise<boolean> {
    const url=new URL(request.url??'/','http://view.invalid');
    const match=/^\/remote\/v1\/view\/([A-Za-z0-9_-]{43})\/local\/(.+)$/.exec(url.pathname);
    if(!match)return false;
    if(this.closed)throw new RemoteAccessError('closed','共享视图已关闭');
    const ticket=this.ticket(match[1]!);
    const lease=await this.acquire(ticket.bearer,ticket.target);
    const disconnected=new AbortController();
    const disconnect=()=>disconnected.abort();response.once('close',disconnect);
    const accessSignal=AbortSignal.any([signal,lease.signal,disconnected.signal]);
    const stop=()=>response.destroy();accessSignal.addEventListener('abort',stop,{once:true});
    try {
      if(lease.principal.kind!=='owner-device')throw new RemoteAccessError('forbidden','需要主人设备授权');
      await this.verify(ticket.target,lease,accessSignal);
      const target=parseEncodedLocalRoute(match[2]!,url.search,this.localGuard);
      const base=`/remote/v1/view/${match[1]!}/local/`;
      await proxyLocalHttp(request,response,target,accessSignal,redirected=>{
        const allowed=parseOwnerLocalTarget(redirected.href,this.localGuard);
        return `${base}${allowed.protocol.slice(0,-1)}/${allowed.host}${allowed.pathname}${allowed.search}${allowed.hash}`;
      });
    }finally{accessSignal.removeEventListener('abort',stop);response.off('close',disconnect);lease.release()}
    return true;
  }

  async upgradeLocal(request:IncomingMessage,socket:Duplex,head:Buffer,signal:AbortSignal):Promise<boolean> {
    const url=new URL(request.url??'/','http://view.invalid');
    const match=/^\/remote\/v1\/view\/([A-Za-z0-9_-]{43})\/local\/(.+)$/.exec(url.pathname);
    if(!match)return false;
    if(this.closed){socket.destroy();return true}
    let lease:AccessLease|undefined;
    const disconnected=new AbortController();
    const disconnect=()=>disconnected.abort();
    socket.once('end',disconnect);socket.once('close',disconnect);socket.once('error',disconnect);
    if(socket.destroyed||socket.readableEnded)disconnect();
    try {
      const ticket=this.ticket(match[1]!);
      lease=await this.acquire(ticket.bearer,ticket.target);
      if(lease.principal.kind!=='owner-device')throw new RemoteAccessError('forbidden','需要主人设备授权');
      const accessSignal=AbortSignal.any([signal,lease.signal,disconnected.signal]);
      await this.verify(ticket.target,lease,accessSignal);
      const target=parseEncodedLocalRoute(match[2]!,url.search,this.localGuard);
      await proxyLocalUpgrade(request,socket,head,target,accessSignal);
    }catch{socket.destroy()}
    finally{socket.off('end',disconnect);socket.off('close',disconnect);socket.off('error',disconnect);lease?.release()}
    return true;
  }

  /** File-only capability + view lease, never ambient cookies from a sandbox. */
  async handleMedia(request:IncomingMessage,response:ServerResponse,signal:AbortSignal):Promise<boolean> {
    const url=new URL(request.url??'/','http://view.invalid');
    const match=/^\/remote\/v1\/view\/([A-Za-z0-9_-]{43})\/media\/([A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43})$/.exec(url.pathname);
    if(!match)return false;
    if(this.closed)throw new RemoteAccessError('closed','共享视图已关闭');
    if(!this.media||!['GET','HEAD'].includes(request.method??''))throw new RemoteAccessError('not-found','媒体资源不存在');
    const ticket=this.ticket(match[1]!);
    const lease=await this.acquire(ticket.bearer,ticket.target);
    const disconnected=new AbortController();
    const disconnect=()=>disconnected.abort();response.once('close',disconnect);
    const accessSignal=AbortSignal.any([signal,lease.signal,disconnected.signal]);
    const stop=()=>response.destroy();accessSignal.addEventListener('abort',stop,{once:true});
    try {
      if(lease.principal.kind!=='owner-device')throw new RemoteAccessError('forbidden','需要主人设备授权');
      await this.verify(ticket.target,lease,accessSignal);
      const file=await this.media.resolve(match[2]!);
      await this.verify(ticket.target,lease,accessSignal);
      response.setHeader('Access-Control-Allow-Origin','*');
      response.setHeader('Referrer-Policy','no-referrer');
      response.setHeader('Content-Security-Policy',"sandbox; default-src 'none'");
      if(file.download)response.setHeader('Content-Disposition',contentDispositionAttachment(file.download));
      await sendFile(request,response,file.path,undefined,file.mimeType);
    }finally{accessSignal.removeEventListener('abort',stop);response.off('close',disconnect);lease.release()}
    return true;
  }

  /** A live ticket slides its idle expiry forward on every use. */
  private ticket(key:string){
    const ticket=this.tickets.get(key);
    if(!ticket||ticket.expiresAt<=this.now())throw new RemoteAccessError('unauthorized','共享视图已过期，请刷新');
    ticket.expiresAt=this.now()+TICKET_IDLE_MS;return ticket;
  }
  /** The same bearer and target always get the same URL, so the browser cache
   * stays valid across re-issues and host restarts. The key is one-way: the
   * frame that sees it cannot recover the bearer. */
  private key(bearer:string,target:Target){
    return createHash('sha256').update(JSON.stringify(['worka-view-ticket',bearer,target.kind,target.id])).digest('base64url');
  }
  private remember(key:string,value:{body:Buffer;headers:Record<string,string>}){
    if(value.body.length>ENCODED_CACHE_BYTES/8)return;
    this.encodedBytes-=this.encoded.get(key)?.body.length??0;
    this.encoded.delete(key);this.encoded.set(key,value);this.encodedBytes+=value.body.length;
    for(const [old,entry] of this.encoded){if(this.encodedBytes<=ENCODED_CACHE_BYTES)break;this.encoded.delete(old);this.encodedBytes-=entry.body.length}
  }
  private async verify(target:Target,lease:AccessLease,signal:AbortSignal){
    signal.throwIfAborted();
    if(target.kind==='note')await this.operations.execute({kind:'note',noteId:target.id},{principal:lease.principal,signal});
    else {
      if(lease.principal.kind!=='owner-device'||!this.componentFile)throw new RemoteAccessError('forbidden','需要主人组件授权');
      await this.componentFile(target.id,'index.html');
    }
    signal.throwIfAborted();
  }
  private acquire(bearer:string,target:Target){
    return this.authority.acquire(bearer,target.kind==='note'?{kind:'note',noteId:target.id}:{kind:'workspace'});
  }
  issueComponent(bearer:string,componentId:string,signal:AbortSignal){
    return this.issueTarget(bearer,{kind:'component',id:componentId},signal);
  }

  issue(bearer:string,noteId:string,signal:AbortSignal) {
    return this.issueTarget(bearer,{kind:'note',id:noteId},signal);
  }
  private async issueTarget(bearer:string,target:Target,signal:AbortSignal) {
    if(this.closed)throw new RemoteAccessError('closed','共享视图已关闭');
    for(const [key,value] of this.tickets)if(value.expiresAt<=this.now())this.tickets.delete(key);
    const lease=await this.acquire(bearer,target);
    try {
      const accessSignal=AbortSignal.any([signal,lease.signal]);
      const key=this.key(bearer,target);
      if(!this.tickets.has(key)&&this.tickets.size>=MAX_VIEW_TICKETS)await reclaimRevokedTickets(this.tickets,bearer,accessSignal,
        ticket=>this.acquire(ticket.bearer,ticket.target),key=>this.tickets.delete(key));
      // getNote/component filesystem reads may already be in flight. Release the
      // request and its lease on disconnect without issuing a late ticket.
      await waitWithSignal(this.verify(target,lease,accessSignal),accessSignal);
      accessSignal.throwIfAborted();
      if(this.closed)throw new RemoteAccessError('closed','共享视图已关闭');
      const expiresAt=this.now()+TICKET_IDLE_MS;
      if(!this.tickets.has(key)&&this.tickets.size>=MAX_VIEW_TICKETS)throw new RemoteAccessError('capacity','打开的共享视图过多');
      this.tickets.set(key,{bearer,target,expiresAt});
      return {url:`/remote/v1/view/${key}/index.html`,expiresAt};
    }finally{lease.release()}
  }

  async handle(request:Request,parentOrigin:string):Promise<Response> {
    if(this.closed)throw new RemoteAccessError('closed','共享视图已关闭');
    if(!['GET','HEAD'].includes(request.method))throw new RemoteAccessError('not-found','视图资源不存在');
    const url=new URL(request.url);
    const match=/^\/remote\/v1\/view\/([A-Za-z0-9_-]{43})\/(.+)$/.exec(url.pathname);
    if(!match)throw new RemoteAccessError('unauthorized','共享视图已过期，请刷新');
    const ticket=this.ticket(match[1]!);
    let path:string;
    try {path=decodeURIComponent(match![2]!)}catch{throw new RemoteAccessError('not-found','视图资源不存在')}
    const ext=extname(path);
    // Component bundles own a directory tree (including localized animations).
    // Only passive media can use nested names; executable note assets retain
    // their existing published-name contract. The component resolver also
    // checks realpath containment, including symlinks.
    const componentMedia=ticket.target.kind==='component'&&/^(?:image|video|font)\//.test(types[ext]??'')
      &&path.split('/').every(part=>/^[\p{L}\p{N}_][\p{L}\p{N}_. -]*$/u.test(part));
    if((!componentMedia&&(!/^[A-Za-z0-9_.-]+$/.test(path)||path.startsWith('.')))||!types[ext]
      ||ext==='.html'&&path!=='index.html'||ext==='.js'&&!['entry-bundle.js','worker-bundle.js',...(this.snapshotAsset?[NOTE_SNAPSHOT_ASSET]:[])].includes(path)&&!/^[A-Za-z0-9_-]+-[a-z0-9]{8}\.js$/.test(path))
      throw new RemoteAccessError('not-found','视图资源不存在');
    const lease=await this.acquire(ticket.bearer,ticket.target);
    try {
      const isOwner=lease.principal.kind==='owner-device';
      const signal=AbortSignal.any([request.signal,lease.signal]);
      await this.verify(ticket.target,lease,signal);
      const resolveFile=ticket.target.kind==='note'?this.file:this.componentFile!;
      const locate=async(name:string)=>name===NOTE_SNAPSHOT_ASSET?this.snapshotAsset!:await resolveFile(ticket.target.id,name);
      const html=path==='index.html';
      const plain=!html&&!url.searchParams.has(NOTE_CODE_QUERY);
      const cacheControl=html||!plain?'no-store':HASHED_ASSET.test(path)?'private, max-age=31536000, immutable':'private, no-cache';
      if(plain) {
        // Plain assets are validated by file identity, so a revalidation or a
        // repeat download never rereads, rehashes or recompresses the file.
        const located=await locate(path),info=await stat(located);
        if(info.size>16*1024*1024)throw new RemoteAccessError('capacity','视图资源过大');
        const etag=`W/"${info.ino}-${info.size}-${info.mtimeMs}-${info.ctimeMs}"`;
        const unchanged=(request.headers.get('if-none-match')??'').split(',').some(value=>value.trim()==='*'||value.trim().replace(/^W\//,'')===etag.slice(2));
        const accept=request.headers.get('accept-encoding')??'';
        const cacheKey=JSON.stringify([located,etag,accept]);
        // HEAD reports the same representation a GET would send.
        let encoded=unchanged?undefined:this.encoded.get(cacheKey);
        if(!unchanged&&!encoded){
          signal.throwIfAborted();
          const file=await open(located,'r');
          let body:Buffer;try{body=await file.readFile()}finally{await file.close()}
          encoded=await encodeResponse(body,types[ext]!,accept||undefined,'asset');
          this.remember(cacheKey,encoded);
        }
        await this.verify(ticket.target,lease,signal);
        signal.throwIfAborted();
        return new Response(unchanged||request.method==='HEAD'?null:encoded!.body as BodyInit,{status:unchanged?304:200,
          headers:{'content-type':types[ext]!,'cache-control':cacheControl,'referrer-policy':'no-referrer',etag,'Vary':'Accept-Encoding',...encoded?.headers,
            ...this.securityHeaders(ticket,url,match[1]!,parentOrigin,isOwner)}});
      }
      const read = async (name: string) => {
        signal.throwIfAborted();
        const file=await open(await locate(name),'r');
        try {if((await file.stat()).size>16*1024*1024)throw new RemoteAccessError('capacity','视图资源过大');return await file.readFile()}
        finally{await file.close()}
      };
      let body:Buffer=await read(path);
      // RuntimeNoteFrame already declares its initial mode. The ordinary HTML
      // path must consume startup discovery, not only an experimental reader.
      const mode = url.searchParams.get(NOTE_STARTUP_QUERY) ?? url.searchParams.get('mode');
      const wantRelay = html && request.method === 'GET' && url.searchParams.get(NOTE_RUNTIME_RELAY_QUERY) === '1' && Boolean(this.runtimeAssets);
      let startup: string[] | undefined;
      let runtimeSpecifiers: string[] | undefined;
      let codeIndex: NoteCodeIndex | undefined;
      if (html && request.method === 'GET' && (mode === 'compact' || mode === 'expanded')
        && /<script\b[^>]*\bsrc\s*=\s*["'](?:\.\/)?entry-bundle\.js["']/i.test(body.toString('utf8'))) {
        // Optional discovery never makes a formerly usable view unavailable.
        // Revocation and active-note checks still run after the local reads.
        const candidate: NoteCodeIndex | undefined = url.searchParams.get(NOTE_CODE_INDEX_QUERY) === '1' ? {} : undefined;
        let describedBytes = 0;
        const discovered = await noteStartupDiscovery(async name => {
          const body = await read(name); describedBytes += body.length;
          if (candidate) addNoteCodeIndex(candidate, name, body, types['.js']!);
          return body;
        }, mode, signal, undefined, wantRelay && !candidate).catch(() => undefined);
        startup = discovered?.modules;
        runtimeSpecifiers = discovered?.runtimeSpecifiers;
        if (startup && candidate) {
          for (const name of noteStylesheets(body.toString('utf8'))) {
            if (describedBytes >= 24 * 1024 * 1024) break;
            try {
              const style = await read(name); describedBytes += style.length;
              if (describedBytes <= 24 * 1024 * 1024) addNoteCodeIndex(candidate, name, style, types['.css']!);
            } catch { /* Ordinary CSS reads retain their errors and authorization. */ }
          }
          codeIndex = candidate;
        }
      }
      if(html) {
        const version = this.runtimeAssets ? (await currentNoteRuntimeVersion(this.runtimeAssets)) : undefined;
        const relay = wantRelay && version
          ? { startupModules: startup ?? ['entry-bundle.js'], runtimeSpecifiers: runtimeSpecifiers ?? [] }
          : undefined;
        const document = startup && !relay ? injectNoteStartupPreloads(body.toString('utf8'), startup) : body.toString('utf8');
        let rendered = injectNoteRuntime(injectRuntimeTheme(injectRuntimeNoteLayout(document,!!this.snapshotAsset)), version, relay);
        if (isOwner && ticket.target.kind === 'note') {
          rendered = injectEarlyHeadScript(rendered, ownerNoteLocalShimScript(url.origin, `/remote/v1/view/${match[1]!}/local/`));
        }
        body=Buffer.from(rendered);
      }
      const code = request.method === 'GET' ? noteCodeRepresentation(body, types[ext]!, url.searchParams.get(NOTE_CODE_QUERY)) : undefined;
      if (code) body = code.body;
      const etag=`W/"${createHash('sha256').update(body).digest('hex')}"`;
      const unchanged=!html&&!code&&(request.headers.get('if-none-match')??'').split(',').some(value=>value.trim()==='*'||value.trim().replace(/^W\//,'')===etag.slice(2));
      const encoded=unchanged?undefined:await encodeResponse(body,types[ext]!,request.headers.get('accept-encoding')??undefined,html?'dynamic':'asset');
      // Revalidate active note binding after file I/O/compression and revocation.
      await this.verify(ticket.target,lease,signal);
      signal.throwIfAborted();
      return new Response(request.method==='HEAD'||unchanged?null:encoded!.body as BodyInit,{
        status:unchanged?304:200,
        headers:{'content-type':types[ext]!,'cache-control':html||code?'no-store':cacheControl,'referrer-policy':'no-referrer',
          ...(!html?{etag}:{}),...encoded?.headers,...code?.headers,...(startup?{[NOTE_STARTUP_HEADER]:noteStartupHeader(startup)}:{}),...(codeIndex?{[NOTE_CODE_INDEX_HEADER]:noteCodeIndexHeader(codeIndex)}:{}),...(!html?{'Vary':'Accept-Encoding'}:{}),
          ...this.securityHeaders(ticket,url,match[1]!,parentOrigin,isOwner)},
      });
    }finally{lease.release()}
  }
  private securityHeaders(ticket:Ticket,url:URL,key:string,parentOrigin:string,isOwner=false){
    const sandbox=`sandbox allow-scripts allow-forms${ticket.target.kind==='note'?' allow-downloads':''}`;
    const csp=isOwner
      ? `${sandbox}; default-src 'none'; script-src 'self' 'unsafe-inline' https: http: blob:; style-src 'self' 'unsafe-inline' https: http:; img-src 'self' https: http: data: blob:; media-src 'self' https: http: data: blob:; font-src 'self' https: http: data:; connect-src 'self' https: http: wss: ws: data: blob:; worker-src 'self' blob:; frame-src ${url.origin}/remote/v1/ https: http:; frame-ancestors ${parentOrigin}`
      : `${sandbox}; default-src 'none'; script-src 'self' 'unsafe-inline' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; connect-src ${url.origin}/remote/v1/view/${key}/; worker-src blob:; frame-src ${url.origin}/remote/v1/preview/; frame-ancestors ${parentOrigin}`;
    return {'x-content-type-options':'nosniff','access-control-allow-origin':'*','content-security-policy':csp};
  }
  close(){this.closed=true;this.tickets.clear();this.encoded.clear();this.encodedBytes=0}
}
