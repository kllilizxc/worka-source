import {randomBytes} from 'node:crypto';
import {request as httpRequest,type IncomingMessage,type ServerResponse} from 'node:http';
import {request as httpsRequest} from 'node:https';
import type {Duplex} from 'node:stream';
import {promisify} from 'node:util';
import {brotliDecompress,gunzip,inflate} from 'node:zlib';
import {RemoteAccessError,type RemotePrincipal} from '../../sdk/remote-access/src';
import type {AccessLease,RemoteAccessAuthority} from './authority';
import type {ManagedPreviewTarget} from '../preview/managed-target';
import {proxyHeaders,proxyHttp,proxyUpgrade,responseHeaders,type RemoteTarget} from '../preview/remote-proxy';
import {injectEarlyHeadScript,ownerPreviewLocalShimScript,parseEncodedLocalRoute,parseOwnerLocalTarget,proxyLocalHttp,proxyLocalUpgrade,type LocalTargetGuard} from './local-target';

type Credential={bearer:string;expiresAt:number;path?:string};
export interface PreviewGatewayPorts {
 authority:Pick<RemoteAccessAuthority,'acquire'>;
 target:ManagedPreviewTarget;
 noteId:string;
 /** Recheck current note/publication binding as well as the grant itself. */
 validate(principal:RemotePrincipal,signal:AbortSignal):Promise<void>;
 watch(listener:()=>void):()=>void;
 /** Enabled only on owner preview gateways so cross-port localhost calls work transparently. */
 localProxy?:LocalTargetGuard;
}
/** One gateway per preview execution and never-reused public origin. Handoff
 * tokens and cookie aliases cannot authorize another preview or Worka surface. */
export class PreviewGateway {
 private readonly origin:URL;
 private readonly cookie:string;
 private readonly shutdown=new AbortController();
 private readonly launches=new Map<string,Credential>();
 private readonly sessions=new Map<string,Credential>();
 private readonly target:RemoteTarget;
 private unwatch:()=>void=()=>{};
 private active=0;
 private validationEpoch=0;
 private rechecking=false;
 private readonly admitted=new Set<{lease:AccessLease;abort:AbortController}>();
 private lastReleaseAt = -Infinity;
 hasActivitySince(cutoff: number) {
  return this.admitted.size > 0 || this.lastReleaseAt > cutoff;
 }
 private async recheck(){
  this.validationEpoch++;
  if(this.rechecking)return;
  this.rechecking=true;
  try{
   let epoch:number;
   do{
    epoch=this.validationEpoch;
    await Promise.all([...this.admitted].map(async item=>{
     try{await this.ports.validate(item.lease.principal,item.lease.signal);if(!this.ports.target.alive())item.abort.abort()}
     catch{item.abort.abort()}
    }));
   }while(epoch!==this.validationEpoch&&!this.shutdown.signal.aborted);
  }finally{this.rechecking=false}
 }
 constructor(origin:string,private readonly ports:PreviewGatewayPorts,private readonly now=Date.now){
  this.origin=new URL(origin);
  if(this.origin.origin!==origin||this.origin.username||this.origin.password||this.origin.protocol!=='https:'&&!(this.origin.protocol==='http:'&&['127.0.0.1','[::1]'].includes(this.origin.hostname)))throw Error('Invalid preview origin');
  this.cookie=this.origin.protocol==='https:'?'__Host-worka_preview':'worka_preview';
  this.target={origin,upstream:ports.target.upstream,sockets:new Set(),alive:()=>!this.shutdown.signal.aborted&&ports.target.alive(),privateAccess:true};
  this.unwatch=ports.watch(()=>{if(!ports.target.alive())this.close();else void this.recheck()});
  if(this.shutdown.signal.aborted)this.unwatch();
 }
 private sweep(){for(const map of [this.launches,this.sessions])for(const [key,value]of map)if(value.expiresAt<=this.now())map.delete(key)}
 private isSafeDocumentNavigation(request:IncomingMessage){
  return ['GET','HEAD'].includes(request.method??'')
   && request.headers.origin===undefined
   && request.headers['sec-fetch-mode']==='navigate'
   && ['document','iframe'].includes(String(request.headers['sec-fetch-dest']??''));
 }
 private check(request?:IncomingMessage,allowCrossContext=false){
  if(!this.target.alive())throw new RemoteAccessError('closed','预览已停止');
  const allowNavigation=allowCrossContext||(request?this.isSafeDocumentNavigation(request):false);
  if(request&&(request.headers.host!==this.origin.host||!request.url?.startsWith('/')||request.url.startsWith('//')||!allowNavigation&&(request.headers.origin!==undefined&&request.headers.origin!==this.origin.origin||request.headers['sec-fetch-site']==='cross-site')))throw new RemoteAccessError('forbidden','预览来源不匹配');
 }
 private async acquire(bearer:string,signal:AbortSignal){
  this.check();signal.throwIfAborted();const lease=await this.ports.authority.acquire(bearer,{kind:'preview',noteId:this.ports.noteId});
  const abort=new AbortController(),combined=AbortSignal.any([signal,lease.signal,this.shutdown.signal,abort.signal]);
  try{
   let epoch:number;
   do{epoch=this.validationEpoch;combined.throwIfAborted();await this.ports.validate(lease.principal,combined)}while(epoch!==this.validationEpoch);
   this.check();combined.throwIfAborted();
   const admitted={lease:{principal:lease.principal,signal:combined,release:()=>{
    this.admitted.delete(admitted);
    this.lastReleaseAt = this.now();
    lease.release();
   }},abort};
   this.admitted.add(admitted);return admitted.lease;
  }catch(error){lease.release();throw error}
 }
 async issue(bearer:string,signal:AbortSignal,path=this.ports.target.path){
  const destination=new URL(path,this.origin);
  if(!path.startsWith('/')||destination.origin!==this.origin.origin)throw new RemoteAccessError('invalid-input','预览路径无效');
  const lease=await this.acquire(bearer,signal);
  try{lease.signal.throwIfAborted();this.sweep();if(this.launches.size>=128)throw new RemoteAccessError('capacity','预览打开请求过多');
   const token=randomBytes(32).toString('base64url'),expiresAt=this.now()+60_000;this.launches.set(token,{bearer,expiresAt,path:destination.pathname+destination.search+destination.hash});
   return {url:this.origin.origin+'/_worka/enter#'+token,expiresAt};
  }finally{lease.release()}
 }
 private credential(request:IncomingMessage){
  this.sweep();const values=(request.headers.cookie??'').split(';').map(v=>v.trim()).filter(v=>v.startsWith(this.cookie+'='));
  const credential=values.length===1?this.sessions.get(values[0]!.slice(this.cookie.length+1)):undefined;
  if(!credential)throw new RemoteAccessError('unauthorized','预览访问已失效');return credential;
 }
 private page(response:ServerResponse){
  const nonce=randomBytes(18).toString('base64url');
  response.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store','referrer-policy':'no-referrer','content-security-policy':`default-src 'none'; script-src 'nonce-${nonce}'; connect-src ${this.origin.origin}; base-uri 'none'; form-action 'none'`});
  response.end(`<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>打开共享预览</title><p id="status">正在打开预览…</p><script nonce="${nonce}">const ticket=location.hash.slice(1);history.replaceState(null,'',location.pathname);const opaque=globalThis.origin==='null';const framed=opaque||window!==window.top;fetch(${JSON.stringify(this.origin.origin+'/_worka/session')},{method:'POST',credentials:opaque?'omit':'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify(opaque?{ticket,framed:true,opaque:true}:framed?{ticket,framed:true}:{ticket})}).then(async response=>{if(!response.ok)throw Error();const data=await response.json();location.replace(data.url)}).catch(()=>{document.getElementById('status').textContent='预览访问已失效，请返回共享便笺重新打开。'});</script></html>`);
 }
 private proxyWithHtmlShim(request:IncomingMessage,response:ServerResponse,path:string,localBasePath='/_worka/local/',pathPrefix='/'){
  if(!this.target.alive()){response.writeHead(410);response.end('Preview stopped');return}
  if(request.headers.origin&&request.headers.origin!==this.target.origin&&(pathPrefix==='/'||request.headers.origin!=='null')){response.writeHead(403);response.end('Preview origin mismatch');return}
  this.target.sockets.add(request.socket);
  response.on('close',()=>this.target.sockets.delete(request.socket));
  const upstreamHeaders=proxyHeaders(request,this.target);
  if(pathPrefix!=='/'&&upstreamHeaders.origin==='null')upstreamHeaders.origin=this.target.upstream.origin;
  const outgoing=(this.target.upstream.protocol==='https:'?httpsRequest:httpRequest)({
   protocol:this.target.upstream.protocol,hostname:this.target.upstream.hostname.replace(/^\[|\]$/g,''),port:this.target.upstream.port,
   method:request.method,path,headers:upstreamHeaders,
  },remote=>{
   clearTimeout(timeout);
   const contentType=String(remote.headers['content-type']??'');
   const status=remote.statusCode??502;
   const headers=responseHeaders(remote.headers,this.target);
   if(pathPrefix!=='/'){
    headers['access-control-allow-origin']='*';
    if(headers.location&&typeof headers.location==='string'&&headers.location.startsWith(this.origin.origin+'/')){
     headers.location=this.origin.origin+pathPrefix+headers.location.slice(this.origin.origin.length+1);
    }
   }
   if(!contentType.includes('text/html')||status===101||status===204||status===304||request.method==='HEAD'){
    if(contentType.includes('text/css')&&pathPrefix!=='/'&&status===200){
     void (async()=>{
      const chunks:Buffer[]=[];for await(const chunk of remote)chunks.push(Buffer.from(chunk));
      let css=Buffer.concat(chunks);
      if(remote.headers['content-encoding']==='gzip')css=await promisify(gunzip)(css,{maxOutputLength:16*1024*1024});
      else if(remote.headers['content-encoding']==='br')css=await promisify(brotliDecompress)(css,{maxOutputLength:16*1024*1024});
      else if(remote.headers['content-encoding']==='deflate')css=await promisify(inflate)(css,{maxOutputLength:16*1024*1024});
      const rewritten=Buffer.from(css.toString('utf8').replace(/url\(\s*(["']?)(\/(?!\/)[^\s)'";]+)\1\s*\)/g,(_m,q,p)=>`url(${q}${pathPrefix+p.slice(1)}${q})`));
      delete headers['content-encoding'];headers['content-length']=String(rewritten.length);
      response.writeHead(status,headers).end(rewritten);
     })().catch(()=>{if(!response.headersSent)response.writeHead(502);response.end('Preview unavailable')});
     return;
    }
    response.writeHead(status,headers);
    remote.on('error',()=>response.destroy());
    remote.pipe(response);
    return;
   }
   void (async()=>{
    const chunks:Buffer[]=[];let bytes=0;
    for await(const chunk of remote){bytes+=chunk.length;if(bytes>16*1024*1024){response.destroy();return}chunks.push(Buffer.from(chunk))}
    let body=Buffer.concat(chunks);
    const encoding=remote.headers['content-encoding'];
    if(encoding==='gzip')body=await promisify(gunzip)(body,{maxOutputLength:16*1024*1024});
    else if(encoding==='br')body=await promisify(brotliDecompress)(body,{maxOutputLength:16*1024*1024});
    else if(encoding==='deflate')body=await promisify(inflate)(body,{maxOutputLength:16*1024*1024});
    let htmlText=body.toString('utf8');
    if(pathPrefix!=='/'){
     htmlText=htmlText.replace(/\b(src|href|action|poster)\s*=\s*(["'])(\/(?!\/)[^"']*)\2/gi,(_all,name,quote,p)=>`${name}=${quote}${pathPrefix+p.slice(1)}${quote}`);
    }
    const injected=Buffer.from(injectEarlyHeadScript(htmlText,ownerPreviewLocalShimScript(this.origin.origin,this.target.upstream.origin,localBasePath,pathPrefix)));
    delete headers['content-encoding'];
    headers['content-length']=String(injected.length);
    response.writeHead(status,headers).end(injected);
   })().catch(()=>{if(!response.headersSent)response.writeHead(502);response.end('Preview unavailable')});
  });
  const timeout=setTimeout(()=>outgoing.destroy(new Error('Preview connection timed out')),15_000);
  outgoing.once('response',()=>clearTimeout(timeout));
  outgoing.once('close',()=>clearTimeout(timeout));
  outgoing.on('error',()=>{if(!response.headersSent)response.writeHead(502);response.end('Preview unavailable')});
  response.on('close',()=>outgoing.destroy());
  request.on('error',()=>outgoing.destroy());
  request.pipe(outgoing);
 }
 async handle(request:IncomingMessage,response:ServerResponse,caller:AbortSignal):Promise<boolean>{
  let lease:AccessLease|undefined,counted=false;
  try{
   const parsedUrl=new URL(request.url??'/',this.origin),path=parsedUrl.pathname;
   const tokenMatch=this.ports.localProxy?/^\/_worka\/t\/([A-Za-z0-9_-]{43})(\/.*)?$/.exec(path):null;
   const isOpaqueSessionEntry=Boolean(this.ports.localProxy)&&path==='/_worka/session'&&request.method==='POST'&&request.headers.origin==='null';
   const isTokenScoped=Boolean(tokenMatch)&&(request.headers.origin===undefined||request.headers.origin==='null'||request.headers.origin===this.origin.origin);
   this.check(request,(request.method==='GET'&&path==='/_worka/enter')||isOpaqueSessionEntry||isTokenScoped);
   caller.throwIfAborted();
   if(request.method==='GET'&&parsedUrl.pathname==='/remote/v1/probe')return false;
   if(this.active>=128)throw new RemoteAccessError('capacity','预览请求过多');this.active++;counted=true;
   if(path==='/_worka/enter'&&request.method==='GET'){this.page(response);return true}
   if(!['GET','HEAD'].includes(request.method??'')&&request.headers.origin!==this.origin.origin&&!isOpaqueSessionEntry&&!(isTokenScoped&&request.headers.origin==='null'))throw new RemoteAccessError('forbidden','预览来源不匹配');
   if(path==='/_worka/session'){
    if(request.method!=='POST')throw new RemoteAccessError('invalid-input','需要 POST');
    const chunks:Buffer[]=[];let size=0;const stop=()=>request.destroy();const timeout=setTimeout(stop,5000);this.shutdown.signal.addEventListener('abort',stop,{once:true});
    try{for await(const chunk of request){size+=chunk.length;if(size>1024)throw new RemoteAccessError('invalid-input','请求过大');chunks.push(Buffer.from(chunk))}}finally{clearTimeout(timeout);this.shutdown.signal.removeEventListener('abort',stop)}
    let input:any;try{input=JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{throw new RemoteAccessError('invalid-input','请求无效')}
    this.sweep();
    const keys=input&&typeof input==='object'&&!Array.isArray(input)?Object.keys(input):[];
    const validShape=keys.includes('ticket')&&keys.every(k=>k==='ticket'||((k==='framed'||k==='opaque')&&typeof input[k]==='boolean'));
    const launch=validShape&&typeof input?.ticket==='string'?this.launches.get(input.ticket):undefined;
    if(!launch)throw new RemoteAccessError('unauthorized','预览访问已失效');
    if(isOpaqueSessionEntry&&input.opaque!==true)throw new RemoteAccessError('forbidden','预览来源不匹配');
    // Consume synchronously before asynchronous validation: a launch is one-use.
    this.launches.delete(input.ticket);lease=await this.acquire(launch.bearer,caller);lease.signal.throwIfAborted();
    if(this.sessions.size>=128)throw new RemoteAccessError('capacity','预览会话过多');
    const alias=randomBytes(32).toString('base64url');this.sessions.set(alias,{bearer:launch.bearer,expiresAt:this.now()+24*60*60_000});
    const sameSite=input.framed===true&&this.origin.protocol==='https:'?'SameSite=None; Secure; Partitioned':`SameSite=Strict${this.origin.protocol==='https:'?'; Secure':''}`;
    response.setHeader('Set-Cookie',`${this.cookie}=${alias}; Path=/; HttpOnly; ${sameSite}; Max-Age=86400`);
    const targetUrl=input.opaque===true?`${this.origin.origin}/_worka/t/${alias}${launch.path}`:`${this.origin.origin}${launch.path}`;
    const sessionHeaders:Record<string,string>={'content-type':'application/json','cache-control':'no-store'};
    if(isOpaqueSessionEntry)sessionHeaders['access-control-allow-origin']='*';
    response.writeHead(200,sessionHeaders).end(JSON.stringify({url:targetUrl}));return true;
   }
   if(tokenMatch){
    this.sweep();
    const session=this.sessions.get(tokenMatch[1]!);
    if(!session)throw new RemoteAccessError('unauthorized','预览访问已失效');
    const subPath=tokenMatch[2]??'/';
    const tokenPrefix=`/_worka/t/${tokenMatch[1]!}/`;
    if(request.method==='OPTIONS'){
     response.writeHead(204,{'Access-Control-Allow-Origin':'*','Access-Control-Allow-Methods':'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS','Access-Control-Allow-Headers':'content-type, authorization','Cache-Control':'no-store'}).end();
     return true;
    }
    lease=await this.acquire(session.bearer,caller);
    const signal=lease.signal;signal.throwIfAborted();
    if(this.ports.localProxy&&subPath.startsWith('/_worka_local/')){
     const target=parseEncodedLocalRoute(subPath.slice('/_worka_local/'.length),parsedUrl.search,this.ports.localProxy);
     await proxyLocalHttp(request,response,target,signal,redirected=>{
      const allowed=parseOwnerLocalTarget(redirected.href,this.ports.localProxy);
      return `${tokenPrefix}_worka_local/${allowed.protocol.slice(0,-1)}/${allowed.host}${allowed.pathname}${allowed.search}${allowed.hash}`;
     });
     return true;
    }
    const done=new Promise<void>(resolve=>{response.once('finish',resolve);response.once('close',resolve)});
    const stop=()=>{request.destroy();response.destroy()};signal.addEventListener('abort',stop,{once:true});
    try{
     this.proxyWithHtmlShim(request,response,subPath+parsedUrl.search,`${tokenPrefix}_worka_local/`,tokenPrefix);
     await done;
    }finally{signal.removeEventListener('abort',stop)}
    return true;
   }
   if(this.ports.localProxy&&path.startsWith('/_worka/local/')){
    lease=await this.acquire(this.credential(request).bearer,caller);
    const signal=lease.signal;signal.throwIfAborted();
    const target=parseEncodedLocalRoute(path.slice('/_worka/local/'.length),parsedUrl.search,this.ports.localProxy);
    await proxyLocalHttp(request,response,target,signal,redirected=>{
     const allowed=parseOwnerLocalTarget(redirected.href,this.ports.localProxy);
     return `/_worka/local/${allowed.protocol.slice(0,-1)}/${allowed.host}${allowed.pathname}${allowed.search}${allowed.hash}`;
    });
    return true;
   }
   if(path.startsWith('/_worka/'))throw new RemoteAccessError('not-found','预览资源不存在');
   lease=await this.acquire(this.credential(request).bearer,caller);
   const signal=lease.signal;signal.throwIfAborted();
   const done=new Promise<void>(resolve=>{response.once('finish',resolve);response.once('close',resolve)});
   const stop=()=>{request.destroy();response.destroy()};signal.addEventListener('abort',stop,{once:true});
   try{
    if(this.ports.localProxy)this.proxyWithHtmlShim(request,response,request.url!);
    else proxyHttp(request,response,request.url!,this.target);
    await done;
   }finally{signal.removeEventListener('abort',stop)}
  }catch(error){if(!response.destroyed){if(response.headersSent)response.destroy();else{const code=error instanceof RemoteAccessError?error.code:'unavailable';response.writeHead(code==='unauthorized'?401:code==='forbidden'?403:code==='closed'?410:code==='capacity'?429:code==='not-found'?404:code==='invalid-input'?400:503,{'cache-control':'no-store','content-type':'text/plain; charset=utf-8'}).end('预览访问未完成，请返回共享便笺重试。');request.resume()}}}
  finally{lease?.release();if(counted)this.active--}return true;
 }
 async upgrade(request:IncomingMessage,socket:Duplex,head:Buffer){
  let lease:AccessLease|undefined,counted=false;
  // Upgraded Node sockets are half-open: TCP end need not produce close.
  const disconnected=new AbortController(),disconnect=()=>disconnected.abort();
  socket.once('end',disconnect);socket.once('close',disconnect);socket.once('error',disconnect);
  if(socket.destroyed||socket.readableEnded)disconnect();
  try{
   const parsedUrl=new URL(request.url!,this.origin),path=parsedUrl.pathname;
   const tokenMatch=this.ports.localProxy?/^\/_worka\/t\/([A-Za-z0-9_-]{43})(\/.*)?$/.exec(path):null;
   if(tokenMatch){
    this.check(request,request.headers.origin==='null'||request.headers.origin===this.origin.origin);
    disconnected.signal.throwIfAborted();
    if((request.headers.origin!==this.origin.origin&&request.headers.origin!=='null')||this.active>=128)throw Error('Invalid upgrade');
    this.active++;counted=true;
    this.sweep();
    const session=this.sessions.get(tokenMatch[1]!);
    if(!session)throw Error('Expired preview session');
    lease=await this.acquire(session.bearer,disconnected.signal);
    const signal=lease.signal;signal.throwIfAborted();
    const subPath=tokenMatch[2]??'/';
    if(this.ports.localProxy&&subPath.startsWith('/_worka_local/')){
     const target=parseEncodedLocalRoute(subPath.slice('/_worka_local/'.length),parsedUrl.search,this.ports.localProxy);
     await proxyLocalUpgrade(request,socket,head,target,signal);
     return;
    }
    const done=new Promise<void>(resolve=>socket.once('close',resolve));
    const stop=()=>socket.destroy();signal.addEventListener('abort',stop,{once:true});
    const savedOrigin=request.headers.origin;
    if(savedOrigin==='null')request.headers.origin=this.origin.origin;
    try{proxyUpgrade(request,socket,head,subPath+parsedUrl.search,this.target);await done}finally{request.headers.origin=savedOrigin;signal.removeEventListener('abort',stop)}
    return;
   }
   this.check(request);disconnected.signal.throwIfAborted();
   const isLocalUpgrade=Boolean(this.ports.localProxy&&path.startsWith('/_worka/local/'));
   if(request.headers.origin!==this.origin.origin||this.active>=128||(path.startsWith('/_worka/')&&!isLocalUpgrade))throw Error('Invalid upgrade');
   this.active++;counted=true;
   lease=await this.acquire(this.credential(request).bearer,disconnected.signal);
   const signal=lease.signal;signal.throwIfAborted();
   if(isLocalUpgrade){
    const target=parseEncodedLocalRoute(path.slice('/_worka/local/'.length),parsedUrl.search,this.ports.localProxy);
    await proxyLocalUpgrade(request,socket,head,target,signal);
    return;
   }
   const done=new Promise<void>(resolve=>socket.once('close',resolve));
   const stop=()=>socket.destroy();signal.addEventListener('abort',stop,{once:true});
   try{proxyUpgrade(request,socket,head,request.url!,this.target);await done}finally{signal.removeEventListener('abort',stop)}
  }catch{socket.destroy()}finally{socket.off('end',disconnect);socket.off('close',disconnect);socket.off('error',disconnect);lease?.release();if(counted)this.active--}
 }
 close(){if(this.shutdown.signal.aborted)return;this.shutdown.abort();this.unwatch();for(const socket of this.target.sockets)socket.destroy();this.launches.clear();this.sessions.clear()}
}
