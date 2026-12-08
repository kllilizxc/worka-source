import {randomBytes} from 'node:crypto';
import {request as httpRequest,type IncomingMessage,type ServerResponse} from 'node:http';
import {request as httpsRequest} from 'node:https';
import type {Duplex} from 'node:stream';
import {promisify} from 'node:util';
import {gunzip,inflate,brotliDecompress} from 'node:zlib';
import {RemoteAccessError} from '../../sdk/remote-access/src';
import type {CoreStore} from '../core/store';
import type {RemoteAccessAuthority,AccessLease} from './authority';
import {reclaimRevokedTickets} from './ticket-capacity';
import type {PreviewManager} from '../preview';
import {encodeResponse} from '../http-compression';
import {parseEncodedLocalRoute,parseOwnerLocalTarget,probeLocalTarget,proxyLocalHttp,proxyLocalUpgrade,type LocalTargetGuard} from './local-target';

type Previews=Pick<PreviewManager,'list'|'isLive'|'watch'>;
type Ticket={bearer:string;noteId:string;key:string;executionId:string;managed:boolean;upstream:URL;expiresAt:number;sockets:Set<Duplex>};
const prefix='/remote/v1/preview/';
const localSubpath='_worka_local/';
const maxBody=32*1024*1024;
const maxPreviewTickets=64;

/** Owner preview proxy for environments without per-port tunnels (such as cloud
 * workspaces). Admits any reachable local/LAN HTTP port outside the host's own
 * control denylist while preserving revocable device leases. */
export class OwnerPreviewAssets {
  private readonly tickets=new Map<string,Ticket>();
  private closed=false;
  private readonly unwatch:()=>void;
  constructor(private readonly origin:string,private readonly authority:Pick<RemoteAccessAuthority,'acquire'>,
    private readonly previews?:Previews,private readonly now=Date.now,
    private readonly core?:Pick<CoreStore,'getNote'>,private readonly localGuard?:LocalTargetGuard) {
    this.unwatch=previews?previews.watch(record=>{
      for(const [id,ticket] of this.tickets)if(ticket.managed&&ticket.key===record.key&&!this.live(ticket))this.drop(id,ticket);
    }):()=>{};
  }
  private live(ticket:Ticket){
    if(this.closed||ticket.expiresAt<=this.now())return false;
    return ticket.managed?Boolean(this.previews?.isLive(ticket.key,ticket.executionId)):true;
  }
  private drop(id:string,ticket:Ticket){this.tickets.delete(id);for(const socket of ticket.sockets)socket.destroy()}
  private async verifyNote(noteId:string,signal:AbortSignal){
    if(!this.core)return;
    const note=(await this.core.getNote(noteId))?.value;
    signal.throwIfAborted();
    if(!note||(note.id&&note.id!==noteId)||note.archived||!note.codeVersion)throw new RemoteAccessError('not-found','便笺已不可用');
  }
  private async lease(ticket:Ticket,signal:AbortSignal):Promise<AccessLease> {
    signal.throwIfAborted();
    if(!this.live(ticket))throw new RemoteAccessError('not-found','预览已停止或过期，请重新打开');
    const lease=await this.authority.acquire(ticket.bearer,{kind:'preview',noteId:ticket.noteId});
    if(lease.principal.kind!=='owner-device'){lease.release();throw new RemoteAccessError('forbidden','需要主人设备授权')}
    try{await this.verifyNote(ticket.noteId,AbortSignal.any([signal,lease.signal]));return lease}
    catch(err){lease.release();throw err}
  }
  async issue(bearer:string,noteId:string,raw:string,signal:AbortSignal) {
    const selected=parseOwnerLocalTarget(raw,this.localGuard);
    await this.verifyNote(noteId,signal);
    const rows=this.previews?await this.previews.list():[];signal.throwIfAborted();
    const row=rows.find(item=>{
      if(item.value.noteId!==noteId||!this.previews!.isLive(item.value.key,item.value.executionId))return false;
      try{return new URL(item.value.url).origin===selected.origin}catch{return false}
    });
    if(!row)await probeLocalTarget(selected,signal);
    const key=row?row.value.key:`local:${selected.origin}`;
    const executionId=row?row.value.executionId:`dynamic:${selected.origin}`;
    const managed=Boolean(row);
    for(const [id,ticket] of this.tickets)if(!this.live(ticket))this.drop(id,ticket);
    const findExisting=()=>[...this.tickets].find(([,ticket])=>ticket.bearer===bearer&&ticket.noteId===noteId&&ticket.key===key&&ticket.executionId===executionId);
    const candidate:Ticket={bearer,noteId,key,executionId,managed,
      upstream:new URL(row?row.value.url:selected.origin),expiresAt:this.now()+30*60_000,sockets:new Set<Duplex>()};
    const lease=await this.lease(candidate,signal);
    try {
      const accessSignal=AbortSignal.any([signal,lease.signal]);
      let existing=findExisting();
      if(!existing && this.tickets.size>=maxPreviewTickets) {
        await reclaimRevokedTickets(this.tickets,bearer,accessSignal,
          ticket=>this.authority.acquire(ticket.bearer,{kind:'preview',noteId:ticket.noteId}),
          (id,ticket)=>this.drop(id,ticket));
        await this.verifyNote(noteId,accessSignal);
        // Another opener may have claimed the freed slot for this same preview.
        existing=findExisting();
      }
      accessSignal.throwIfAborted();
      if(!existing&&this.tickets.size>=maxPreviewTickets)throw new RemoteAccessError('capacity','打开的预览过多');
      const [id,ticket]=existing??[randomBytes(32).toString('base64url'),candidate];
      if(!this.live(ticket))throw new RemoteAccessError('not-found','预览已停止');
      ticket.expiresAt=this.now()+30*60_000;
      this.tickets.set(id,ticket);
      return {url:prefix+id+selected.pathname+selected.search+selected.hash,expiresAt:ticket.expiresAt};
    }finally{lease.release()}
  }
  private route(request:IncomingMessage) {
    if(request.headers.host!==new URL(this.origin).host||!request.url?.startsWith('/')||request.url.startsWith('//'))throw new RemoteAccessError('forbidden','地址不匹配');
    const url=new URL(request.url,this.origin),match=/^\/remote\/v1\/preview\/([A-Za-z0-9_-]{43})(\/.*)$/.exec(url.pathname);
    const ticket=match&&this.tickets.get(match[1]!);
    if(!match||!ticket)throw new RemoteAccessError('unauthorized','预览入口已过期，请重新打开');
    if(request.headers.origin!==undefined&&!['null',this.origin].includes(request.headers.origin))throw new RemoteAccessError('forbidden','预览来源不匹配');
    const base=prefix+match[1]!+'/';
    if(match[2]!.startsWith('/'+localSubpath)){
      const localTarget=parseEncodedLocalRoute(match[2]!.slice(1+localSubpath.length),url.search,this.localGuard);
      return {ticket,target:localTarget,base,crossLocal:true};
    }
    const target=new URL(match[2]!+url.search,ticket.upstream.origin);
    if(target.origin!==ticket.upstream.origin)throw new RemoteAccessError('forbidden','预览地址不能选择其他服务');
    return {ticket,target,base,crossLocal:false};
  }
  private headers(request:IncomingMessage,ticket:Ticket,upgrade=false) {
    const headers={...request.headers};
    const hop=String(headers.connection??'').split(',').map(value=>value.trim().toLowerCase());
    for(const name of Object.keys(headers))if(hop.includes(name)||/^(?:cookie|authorization|proxy-.*|connection|keep-alive|te|trailer|transfer-encoding|upgrade|forwarded|x-forwarded-.*|x-workbench-.*|x-worka-.*|sec-fetch-.*)$/i.test(name))delete headers[name];
    headers.host=ticket.upstream.host;headers['accept-encoding']='identity';
    if(headers.origin)headers.origin=ticket.upstream.origin;
    delete headers.referer;
    if(upgrade){headers.connection='Upgrade';headers.upgrade='websocket'}
    return headers;
  }
  async handle(request:IncomingMessage,response:ServerResponse,signal:AbortSignal):Promise<boolean> {
    if(!new URL(request.url??'/',this.origin).pathname.startsWith(prefix))return false;
    const {ticket,target,base,crossLocal}=this.route(request),lease=await this.lease(ticket,signal);
    const bounded=AbortSignal.any([signal,lease.signal]);
    if(crossLocal){
      ticket.sockets.add(request.socket);
      try{
        await proxyLocalHttp(request,response,target,bounded,redirected=>{
          const allowed=parseOwnerLocalTarget(redirected.href,this.localGuard);
          return `${base}${localSubpath}${allowed.protocol.slice(0,-1)}/${allowed.host}${allowed.pathname}${allowed.search}${allowed.hash}`;
        },maxBody);
      }finally{ticket.sockets.delete(request.socket);lease.release()}
      return true;
    }
    const done=new Promise<void>(resolve=>{response.once('finish',resolve);response.once('close',resolve)});
    ticket.sockets.add(request.socket);
    const stop=()=>response.destroy();bounded.addEventListener('abort',stop,{once:true});
    try {
      bounded.throwIfAborted();
      if(request.method==='OPTIONS') {
        response.writeHead(204,{'Access-Control-Allow-Origin':'*','Access-Control-Allow-Methods':'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS',
          'Access-Control-Allow-Headers':'content-type','Cache-Control':'no-store'}).end();return true;
      }
      if(Number(request.headers['content-length']??0)>maxBody)throw new RemoteAccessError('capacity','预览请求过大');
      await new Promise<void>((resolve,reject)=>{
        const outgoing=(target.protocol==='https:'?httpsRequest:httpRequest)(target,{method:request.method==='HEAD'?'GET':request.method,headers:this.headers(request,ticket)},remote=>{
          outgoing.setTimeout(0);
          void (async()=>{
            const type=String(remote.headers['content-type']??'application/octet-stream');
            const common={'Cache-Control':'private, no-cache','Access-Control-Allow-Origin':'*','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'};
            if(remote.statusCode&&remote.statusCode>=300&&remote.statusCode<400&&remote.headers.location) {
              const redirect=new URL(remote.headers.location,target);
              if(redirect.origin!==ticket.upstream.origin)throw new RemoteAccessError('forbidden','预览不能跳转到其他服务');
              remote.resume();response.writeHead(remote.statusCode,{...common,Location:base+redirect.pathname.slice(1)+redirect.search+redirect.hash}).end();return;
            }
            if(type.startsWith('text/event-stream')) {
              response.writeHead(remote.statusCode??200,{...common,'Content-Type':type});response.flushHeaders();
              remote.once('error',()=>response.destroy());
              remote.pipe(response);return;
            }
            remote.setTimeout(30_000,()=>remote.destroy(new Error('Preview body timeout')));
            const chunks:Buffer[]=[];let bytes=0;
            for await(const chunk of remote){bytes+=chunk.length;if(bytes>maxBody)throw new RemoteAccessError('capacity','预览资源过大');chunks.push(Buffer.from(chunk))}
            let body=Buffer.concat(chunks);
            if(remote.headers['content-encoding']==='gzip')body=await promisify(gunzip)(body,{maxOutputLength:maxBody});
            else if(remote.headers['content-encoding']==='br')body=await promisify(brotliDecompress)(body,{maxOutputLength:maxBody});
            else if(remote.headers['content-encoding']==='deflate')body=await promisify(inflate)(body,{maxOutputLength:maxBody});
            if(type.includes('text/html'))body=Buffer.from(previewHtml(body.toString('utf8'),base,ticket.upstream.origin));
            else if(type.includes('text/css'))body=Buffer.from(previewCss(body.toString('utf8'),base));
            const encoded=await encodeResponse(body,type,remote.statusCode===206?undefined:request.headers['accept-encoding']);
            bounded.throwIfAborted();if(!this.live(ticket))throw new RemoteAccessError('not-found','预览已停止');
            const csp=`sandbox allow-scripts allow-forms allow-downloads; default-src 'none'; script-src 'self' 'unsafe-inline' 'unsafe-eval' https: http: blob:; style-src 'self' 'unsafe-inline' https: http:; img-src 'self' https: http: data: blob:; media-src 'self' https: http: data: blob:; font-src 'self' https: http: data:; connect-src 'self' https: http: wss: ws: data: blob:; worker-src 'self' blob:; frame-src ${this.origin+base} https: http:`;
            response.writeHead(remote.statusCode??200,{...common,'Content-Type':type,'Content-Security-Policy':csp,...encoded.headers,
              ...(remote.headers['content-range']?{'Content-Range':remote.headers['content-range']}:{}),
              ...(remote.headers['accept-ranges']?{'Accept-Ranges':remote.headers['accept-ranges']}:{}),
            }).end(request.method==='HEAD'?undefined:encoded.body);
          })().then(resolve,reject);
        });
        outgoing.setTimeout(15_000,()=>outgoing.destroy(new Error('Preview response timeout')));
        const cancel=()=>outgoing.destroy();bounded.addEventListener('abort',cancel,{once:true});
        const disconnect=()=>{outgoing.destroy();resolve()};response.once('close',disconnect);
        outgoing.once('error',reject);outgoing.once('close',()=>bounded.removeEventListener('abort',cancel));
        let uploaded=0;
        const limit=(chunk:Buffer)=>{uploaded+=chunk.length;if(uploaded>maxBody)outgoing.destroy(new RemoteAccessError('capacity','预览请求过大'))};
        request.on('data',limit);outgoing.once('close',()=>request.off('data',limit));
        request.once('error',reject);request.pipe(outgoing);
      });
      await done;
    }finally{bounded.removeEventListener('abort',stop);ticket.sockets.delete(request.socket);lease.release()}
    return true;
  }
  async upgrade(request:IncomingMessage,socket:Duplex,head:Buffer,signal:AbortSignal) {
    const {ticket,target,crossLocal}=this.route(request);
    const stop=()=>socket.destroy();
    // An upgraded socket may receive FIN while the device lease is still queued.
    socket.once('end',stop);socket.once('error',stop);
    signal.addEventListener('abort',stop,{once:true});
    ticket.sockets.add(socket);
    let lease:AccessLease|undefined;
    try {
      lease=await this.lease(ticket,signal);
      if(socket.destroyed||socket.readableEnded){stop();return}
      const bounded=AbortSignal.any([signal,lease.signal]);
      bounded.throwIfAborted();
      if(crossLocal){await proxyLocalUpgrade(request,socket,head,target,bounded);return}
      lease.signal.addEventListener('abort',stop,{once:true});
      await new Promise<void>((resolve,reject)=>{
        const outgoing=(target.protocol==='https:'?httpsRequest:httpRequest)(target,{headers:this.headers(request,ticket,true)});
        outgoing.setTimeout(15_000,()=>outgoing.destroy());
        outgoing.once('upgrade',(remote,upstream,upstreamHead)=>{
          outgoing.setTimeout(0);upstream.setTimeout(0);
          if(bounded.aborted||!this.live(ticket)){upstream.destroy();socket.destroy();resolve();return}
          ticket.sockets.add(upstream);
          const headers=Object.entries(remote.headers).filter(([name])=>!['set-cookie','authorization','connection','upgrade','transfer-encoding'].includes(name));
          socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n'+headers.map(([name,value])=>`${name}: ${value}\r\n`).join('')+'\r\n');
          if(upstreamHead.length)socket.write(upstreamHead);if(head.length)upstream.write(head);
          const close=()=>{socket.destroy();upstream.destroy();ticket.sockets.delete(upstream);resolve()};
          socket.once('close',close);upstream.once('close',close);socket.once('error',close);upstream.once('error',close);
          socket.pipe(upstream);upstream.pipe(socket);
        });
        outgoing.once('response',remote=>{remote.resume();socket.destroy();resolve()});
        outgoing.once('error',reject);socket.once('close',()=>{outgoing.destroy();resolve()});outgoing.end();
      });
    }finally{
      socket.off('end',stop);socket.off('error',stop);
      signal.removeEventListener('abort',stop);lease?.signal.removeEventListener('abort',stop);
      ticket.sockets.delete(socket);lease?.release();
    }
  }
  close(){this.closed=true;this.unwatch();for(const [id,ticket] of this.tickets)this.drop(id,ticket)}
}

export function previewCss(source:string,base:string){return source.replace(/url\(\s*(["']?)(\/(?!\/)[^\s)'";]+)\1\s*\)/g,(_all,quote,path)=>`url(${quote}${base+path.slice(1)}${quote})`)}

export function previewHtml(source:string,base:string,upstream:string) {
  // Prefix imports at resolution time, including Vite's development modules.
  // The identity mapping prevents already scoped relative imports being prefixed twice.
  const imports={imports:{[base]:base,'/':base,[upstream+'/']:base}};
  const bootstrap=`<script type="importmap">${JSON.stringify(imports).replaceAll('<','\\u003c')}</script><script>(${previewBootstrap.toString()})(${JSON.stringify(base)},${JSON.stringify(upstream)})</script>`;
  const html=source.replace(/\b(src|href|action|poster)\s*=\s*(["'])(\/(?!\/)[^"']*)\2/gi,(_all,name,quote,path)=>`${name}=${quote}${base+path.slice(1)}${quote}`)
    .replace(/<img\b[^>]*>/gi,tag=>/\bcrossorigin\s*(?:=|\s|\/?>)/i.test(tag)?tag:tag.replace(/^<img\b/i,'<img crossorigin="anonymous"'));
  return /<head\b[^>]*>/i.test(html)?html.replace(/<head\b[^>]*>/i,match=>match+bootstrap):bootstrap+html;
}

/** Resource routing only; preview code never receives an owner cookie/token. */
function previewBootstrap(base:string,upstream:string) {
  const isLocalHost=(raw:string)=>{
    const h=String(raw||'').trim().toLowerCase().replace(/^\[|\]$/g,'').replace(/\.$/,'');
    if(!h)return false;
    if(h==='localhost'||h.endsWith('.localhost')||h.endsWith('.local')||h==='::1'||h==='0:0:0:0:0:0:0:1'||/^(?:fc|fd)[0-9a-f]{2}:/i.test(h))return true;
    const m=/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
    if(!m)return false;
    const o=m.slice(1).map(Number);
    if(o.some(n=>n<0||n>255)||(o[0]===169&&o[1]===254))return false;
    return o[0]===127||o[0]===10||(o[0]===192&&o[1]===168)||(o[0]===172&&o[1]>=16&&o[1]<=31);
  };
  const map=(raw:string|URL)=>{
    const value=String(raw),url=new URL(value,document.baseURI),owner=location.origin;
    if(!['http:','https:'].includes(url.protocol))return value;
    if(url.origin===upstream||url.origin===owner&&!url.pathname.startsWith(base))return owner+base+url.pathname.slice(1)+url.search+url.hash;
    if(url.origin!==owner&&isLocalHost(url.hostname))return owner+base+'_worka_local/'+url.protocol.slice(0,-1)+'/'+url.host+url.pathname+url.search+url.hash;
    return url.href;
  };
  // The preview has an opaque sandbox origin. CORS image requests keep its
  // canvas readable without granting preview code the owner's browser origin.
  const imageCors=(element:Element,value:string)=>{
    if(element instanceof HTMLImageElement&&!element.crossOrigin&&new URL(value,document.baseURI).pathname.startsWith(base))element.crossOrigin='anonymous';
  };
  const originalFetch=window.fetch;
  window.fetch=((input:RequestInfo|URL,init?:RequestInit)=>originalFetch(input instanceof Request?new Request(map(input.url),input):map(input),{...init,credentials:'omit'})) as typeof window.fetch;
  const originalOpen=XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open=function(this:XMLHttpRequest,method:string,url:string|URL,...rest:unknown[]){
    return Reflect.apply(originalOpen,this,[method,map(url),...rest]);
  } as typeof originalOpen;
  const OriginalWebSocket=window.WebSocket;
  window.WebSocket=class extends OriginalWebSocket {
    constructor(raw:string|URL,protocols?:string|string[]) {
      const url=new URL(raw,location.href),http=new URL(url.href.replace(/^ws/,'http'));
      super(map(http).replace(/^http/,'ws'),protocols);
    }
  };
  for(const [prototype,name] of [[HTMLImageElement.prototype,'src'],[HTMLMediaElement.prototype,'src'],[HTMLSourceElement.prototype,'src'],
    [HTMLScriptElement.prototype,'src'],[HTMLLinkElement.prototype,'href'],[HTMLIFrameElement.prototype,'src']] as const) {
    const descriptor=Object.getOwnPropertyDescriptor(prototype,name);
    if(descriptor?.set)Object.defineProperty(prototype,name,{...descriptor,set(value:string){const routed=map(value);imageCors(this,routed);descriptor.set!.call(this,routed)}});
  }
  const originalSetAttribute=Element.prototype.setAttribute;
  Element.prototype.setAttribute=function(name,value){
    const attribute=name.toLowerCase(),routed=['src','href','action','poster'].includes(attribute)?map(value):value;
    if(attribute==='src')imageCors(this,routed);
    return originalSetAttribute.call(this,name,routed);
  };
}
