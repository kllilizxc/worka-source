import { createConnection } from 'node:net';
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Duplex } from 'node:stream';
import { IFRAME_BRIDGE_VERSION } from '@dsh-workbench/runtime/internal';
import { RemoteAccessError } from '../../sdk/remote-access/src';

/** Non-HTTP daemon, database and browser-debug ports that must never be proxied. */
const BLOCKED_LOCAL_PORTS = new Set([
  1433, 1521, 2049, 2375, 2376, 3306, 3389, 4369, 5432, 5672,
  5900, 5984, 6000, 6379, 6443, 7000, 7001, 9042, 9200, 9222,
  9229, 9300, 10080, 11211, 27017, 27018, 27019, 28017,
]);

export function isOwnerLocalHostname(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  if (host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
  if (/^(?:fc|fd)[0-9a-f]{2}:/i.test(host)) return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!ipv4) return false;
  const octets = ipv4.slice(1).map(Number);
  if (octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = octets as [number, number, number, number];
  if (a === 169 && b === 254) return false;
  if (a === 127 || a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

export function effectivePort(url: URL): number {
  if (url.port) return Number(url.port);
  return url.protocol === 'https:' || url.protocol === 'wss:' ? 443 : 80;
}

function isLoopbackAlias(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '0:0:0:0:0:0:0:1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

export interface LocalTargetGuard {
  readonly deniedOrigins?: readonly string[] | (() => readonly string[]);
}

function resolveDeniedOrigins(guard?: LocalTargetGuard): readonly string[] {
  if (!guard?.deniedOrigins) return [];
  return typeof guard.deniedOrigins === 'function' ? guard.deniedOrigins() : guard.deniedOrigins;
}

export function parseOwnerLocalTarget(raw: string, guard?: LocalTargetGuard): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new RemoteAccessError('invalid-input', '本地目标地址无效');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new RemoteAccessError('forbidden', '只能代理无凭据的 http/https 本地地址');
  }
  if (!isOwnerLocalHostname(url.hostname)) {
    throw new RemoteAccessError('forbidden', '只能代理本机或局域网地址');
  }
  const port = effectivePort(url);
  if (!Number.isInteger(port) || port < 80 || port > 65535 || BLOCKED_LOCAL_PORTS.has(port)) {
    throw new RemoteAccessError('forbidden', '不允许访问受保护的系统或服务端口');
  }
  const targetIsLoopback = isLoopbackAlias(url.hostname);
  for (const rawDenied of resolveDeniedOrigins(guard)) {
    if (!rawDenied) continue;
    let denied: URL;
    try { denied = new URL(rawDenied); } catch { continue; }
    const deniedPort = effectivePort(denied);
    if (deniedPort !== port) continue;
    if ((targetIsLoopback && isLoopbackAlias(denied.hostname))
      || denied.hostname.toLowerCase() === url.hostname.toLowerCase()) {
      throw new RemoteAccessError('forbidden', '不允许代理宿主自身控制端口');
    }
  }
  return url;
}

export function parseEncodedLocalRoute(rest: string, search: string, guard?: LocalTargetGuard): URL {
  const match = /^(https?)\/(\[[0-9a-fA-F:]+\](?::\d+)?|[A-Za-z0-9._-]+(?::\d+)?)(\/.*)?$/.exec(rest);
  if (!match) throw new RemoteAccessError('not-found', '本地资源路径无效');
  const [, scheme, hostPort, path = '/'] = match;
  return parseOwnerLocalTarget(`${scheme}://${hostPort}${path}${search}`, guard);
}

export async function probeLocalTarget(target: URL, signal: AbortSignal, timeoutMs = 1500): Promise<void> {
  signal.throwIfAborted();
  const host = target.hostname.replace(/^\[|\]$/g, '');
  const port = effectivePort(target);
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection({ host, port });
    let settled = false;
    const finish = (err?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      socket.destroy();
      if (err) reject(err);
      else resolve();
    };
    const onAbort = () => finish(signal.reason ?? new Error('Aborted'));
    const timer = setTimeout(() => finish(new RemoteAccessError('not-found', '目标本地服务未运行')), timeoutMs);
    signal.addEventListener('abort', onAbort, { once: true });
    socket.once('connect', () => finish());
    socket.once('error', () => finish(new RemoteAccessError('not-found', '目标本地服务未运行')));
  });
}

const PRIVATE_REQUEST_HEADERS = /^(?:proxy-authorization|proxy-connection|x-workbench-.*|x-worka-.*|forwarded|x-forwarded-.*|sec-fetch-.*)$/i;
const HOP_HEADERS = /^(?:connection|keep-alive|transfer-encoding|te|trailer|upgrade)$/i;
const WORKA_COOKIE_PREFIX = /^(?:__Host-worka_|worka_|workbench_session=)/;

function filterRequestHeaders(request: IncomingMessage, target: URL, websocket = false): Record<string, string | string[] | undefined> {
  const headers: Record<string, string | string[] | undefined> = { ...request.headers };
  const connectionList = String(headers.connection ?? '').split(',').map(v => v.trim().toLowerCase()).filter(Boolean);
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (PRIVATE_REQUEST_HEADERS.test(lower) || HOP_HEADERS.test(lower) || connectionList.includes(lower)) {
      delete headers[key];
    }
  }
  if (typeof headers.cookie === 'string') {
    const kept = headers.cookie.split(';').map(v => v.trim()).filter(v => v && !WORKA_COOKIE_PREFIX.test(v));
    if (kept.length) headers.cookie = kept.join('; ');
    else delete headers.cookie;
  } else {
    delete headers.cookie;
  }
  headers.host = target.host;
  delete headers.referer;
  if (websocket) {
    headers.connection = 'Upgrade';
    headers.upgrade = 'websocket';
  }
  return headers;
}

function filterResponseHeaders(raw: IncomingMessage['headers']): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = {};
  const connectionList = String(raw.connection ?? '').split(',').map(v => v.trim().toLowerCase()).filter(Boolean);
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_HEADERS.test(lower) || connectionList.includes(lower) || lower === 'set-cookie' || lower === 'service-worker-allowed') continue;
    result[key] = value;
  }
  result['referrer-policy'] = 'no-referrer';
  return result;
}

/** Stream HTTP to a validated local/LAN target while preserving upstream's native CORS headers. */
export async function proxyLocalHttp(
  request: IncomingMessage,
  response: ServerResponse,
  target: URL,
  signal: AbortSignal,
  rewriteRedirect?: (locationUrl: URL) => string | undefined,
  maxBody = 32 * 1024 * 1024,
): Promise<void> {
  signal.throwIfAborted();
  if (Number(request.headers['content-length'] ?? 0) > maxBody) {
    throw new RemoteAccessError('capacity', '本地代理请求过大');
  }
  await new Promise<void>((resolve, reject) => {
    const outgoing = (target.protocol === 'https:' ? httpsRequest : httpRequest)(target, {
      method: request.method,
      headers: filterRequestHeaders(request, target),
    }, remote => {
      outgoing.setTimeout(0);
      const headers = filterResponseHeaders(remote.headers);
      if (remote.statusCode && remote.statusCode >= 300 && remote.statusCode < 400 && typeof remote.headers.location === 'string' && rewriteRedirect) {
        try {
          const redirected = new URL(remote.headers.location, target);
          const mapped = rewriteRedirect(redirected);
          if (mapped) headers.location = mapped;
        } catch { /* Preserve original header if malformed. */ }
      }
      response.writeHead(remote.statusCode ?? 502, headers);
      remote.once('error', () => response.destroy());
      remote.pipe(response);
      const finish = () => resolve();
      response.once('finish', finish);
      response.once('close', finish);
    });
    outgoing.setTimeout(15_000, () => outgoing.destroy(new RemoteAccessError('unavailable', '本地服务响应超时')));
    const onAbort = () => { outgoing.destroy(); response.destroy(); resolve(); };
    signal.addEventListener('abort', onAbort, { once: true });
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    outgoing.once('close', cleanup);
    outgoing.once('error', err => {
      cleanup();
      reject(err instanceof RemoteAccessError ? err : new RemoteAccessError('unavailable', '目标本地服务暂不可达'));
    });
    response.once('close', () => { outgoing.destroy(); resolve(); });
    let uploaded = 0;
    const onData = (chunk: Buffer) => {
      uploaded += chunk.length;
      if (uploaded > maxBody) outgoing.destroy(new RemoteAccessError('capacity', '本地代理请求过大'));
    };
    request.on('data', onData);
    outgoing.once('close', () => request.off('data', onData));
    request.once('error', err => { outgoing.destroy(); reject(err); });
    request.pipe(outgoing);
  });
}

export async function proxyLocalUpgrade(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  target: URL,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  if (request.headers.upgrade?.toLowerCase() !== 'websocket') {
    socket.destroy();
    return;
  }
  await new Promise<void>(resolve => {
    const outgoing = (target.protocol === 'https:' ? httpsRequest : httpRequest)(target, {
      headers: filterRequestHeaders(request, target, true),
    });
    outgoing.setTimeout(15_000, () => outgoing.destroy());
    const stop = () => { outgoing.destroy(); socket.destroy(); resolve(); };
    signal.addEventListener('abort', stop, { once: true });
    const cleanup = () => signal.removeEventListener('abort', stop);
    outgoing.once('upgrade', (remote, upstream, upstreamHead) => {
      outgoing.setTimeout(0);
      upstream.setTimeout(0);
      if (signal.aborted) { upstream.destroy(); socket.destroy(); cleanup(); resolve(); return; }
      const headers = filterResponseHeaders(remote.headers);
      const lines = Object.entries(headers).flatMap(([k, v]) => (Array.isArray(v) ? v : [v]).map(item => `${k}: ${item}\r\n`)).join('');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n${lines}\r\n`);
      if (upstreamHead.length) socket.write(upstreamHead);
      if (head.length) upstream.write(head);
      const close = () => { cleanup(); socket.destroy(); upstream.destroy(); resolve(); };
      socket.once('close', close);
      upstream.once('close', close);
      socket.once('error', close);
      upstream.once('error', close);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    outgoing.once('response', remote => { cleanup(); remote.resume(); socket.destroy(); resolve(); });
    outgoing.once('error', () => { cleanup(); socket.destroy(); resolve(); });
    socket.once('close', () => { cleanup(); outgoing.destroy(); resolve(); });
    socket.once('error', () => { cleanup(); outgoing.destroy(); resolve(); });
    outgoing.end();
  });
}

function browserLocalHelperSource(): string {
  return `const isLocalHost=(raw)=>{
    const h=String(raw||"").trim().toLowerCase().replace(/^\\[|\\]$/g,"").replace(/\\.$/,"");
    if(!h)return false;
    if(h==="localhost"||h.endsWith(".localhost")||h.endsWith(".local")||h==="::1"||h==="0:0:0:0:0:0:0:1"||/^(?:fc|fd)[0-9a-f]{2}:/i.test(h))return true;
    const m=/^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$/.exec(h);
    if(!m)return false;
    const o=m.slice(1).map(Number);
    if(o.some(n=>n<0||n>255))return false;
    if(o[0]===169&&o[1]===254)return false;
    return o[0]===127||o[0]===10||(o[0]===192&&o[1]===168)||(o[0]===172&&o[1]>=16&&o[1]<=31);
  };
  const isLoopback=(raw)=>{
    const h=String(raw||"").trim().toLowerCase().replace(/^\\[|\\]$/g,"").replace(/\\.$/,"");
    return h==="localhost"||h.endsWith(".localhost")||h==="::1"||h==="0:0:0:0:0:0:0:1"||/^127\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}$/.test(h);
  };`;
}

/** Injected into remote owner note HTML so local/LAN fetch/WS/media/iframes work with zero note code changes. */
export function ownerNoteLocalShimScript(gatewayOrigin: string, localBasePath: string): string {
  return `<script data-worka-owner-local>(()=>{
  const gatewayOrigin=${JSON.stringify(gatewayOrigin)};
  const localBase=gatewayOrigin+${JSON.stringify(localBasePath)};
  ${browserLocalHelperSource()}
  const mapUrl=(raw)=>{
    if(raw==null)return raw;
    const text=String(raw);
    if(!text||text.startsWith("data:")||text.startsWith("blob:"))return text;
    let u;try{u=new URL(text,document.baseURI)}catch{return text}
    if(u.origin===gatewayOrigin)return text;
    if(u.protocol!=="http:"&&u.protocol!=="https:")return text;
    if(!isLocalHost(u.hostname))return text;
    return localBase+u.protocol.slice(0,-1)+"/"+u.host+u.pathname+u.search+u.hash;
  };
  const origFetch=globalThis.fetch;
  if(typeof origFetch==="function"){
    globalThis.fetch=function(input,init){
      if(input instanceof Request){
        const mapped=mapUrl(input.url);
        return mapped===input.url?origFetch.call(this,input,init):origFetch.call(this,new Request(mapped,input),{...init,credentials:"omit"});
      }
      const raw=input instanceof URL?input.href:String(input);
      const mapped=mapUrl(raw);
      return mapped===raw?origFetch.call(this,input,init):origFetch.call(this,mapped,{...init,credentials:"omit"});
    };
  }
  if(typeof XMLHttpRequest==="function"){
    const origOpen=XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open=function(method,url,...rest){
      return origOpen.call(this,method,mapUrl(url),...rest);
    };
  }
  if(typeof WebSocket==="function"){
    const OrigWS=WebSocket;
    globalThis.WebSocket=class extends OrigWS{
      constructor(raw,protocols){
        let next=raw;
        try{
          const u=new URL(String(raw),document.baseURI);
          if((u.protocol==="ws:"||u.protocol==="wss:")&&u.origin!==gatewayOrigin.replace(/^http/,"ws")&&isLocalHost(u.hostname)){
            const scheme=u.protocol==="wss:"?"https":"http";
            next=localBase.replace(/^http/,"ws")+scheme+"/"+u.host+u.pathname+u.search;
          }
        }catch{}
        super(next,protocols);
      }
    };
  }
  if(typeof EventSource==="function"){
    const OrigES=EventSource;
    globalThis.EventSource=class extends OrigES{
      constructor(raw,init){super(mapUrl(raw),init)}
    };
  }
  const pageUrl=new URL(location.href);
  const bridgeToken=pageUrl.searchParams.get("token")||"";
  const parentOrigin=pageUrl.searchParams.get("origin")||"*";
  let iframeSeq=0;
  const pendingFrames=new Map();
  if(bridgeToken&&parent&&parent!==window){
    addEventListener("message",(ev)=>{
      if(ev.source!==parent||(parentOrigin!=="*"&&ev.origin!==parentOrigin))return;
      const msg=ev.data;
      if(!msg||msg.bridge!=="dsh-workbench-parent"||msg.token!==bridgeToken||msg.kind!=="response")return;
      const entry=pendingFrames.get(msg.id);
      if(!entry)return;
      pendingFrames.delete(msg.id);
      if(!msg.error&&typeof msg.result==="string"&&entry.frame.dataset.workaPendingSrc===entry.raw){
        delete entry.frame.dataset.workaPendingSrc;
        entry.set(msg.result);
      }
    });
  }
  const resolveFrame=(frame,raw,setter)=>{
    let u;try{u=new URL(String(raw),document.baseURI)}catch{setter(raw);return}
    if(u.origin===gatewayOrigin||!["http:","https:"].includes(u.protocol)||!isLocalHost(u.hostname)){setter(raw);return}
    if(!bridgeToken||!parent||parent===window){setter(mapUrl(u.href));return}
    const id="owner-local-frame-"+(++iframeSeq);
    frame.dataset.workaPendingSrc=u.href;
    pendingFrames.set(id,{frame,raw:u.href,set:setter});
    parent.postMessage({bridge:"dsh-workbench-iframe",version:${IFRAME_BRIDGE_VERSION},token:bridgeToken,kind:"request",id,method:"ui.resolvePreviewUrl",params:{url:u.href}},parentOrigin);
  };
  for(const [Proto,attr] of [[HTMLImageElement?.prototype,"src"],[HTMLMediaElement?.prototype,"src"],[HTMLSourceElement?.prototype,"src"],[HTMLScriptElement?.prototype,"src"],[HTMLLinkElement?.prototype,"href"]] ){
    if(!Proto)continue;
    const desc=Object.getOwnPropertyDescriptor(Proto,attr);
    if(desc?.set)Object.defineProperty(Proto,attr,{...desc,set(v){desc.set.call(this,mapUrl(v))}});
  }
  if(typeof HTMLIFrameElement==="function"){
    const desc=Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype,"src");
    if(desc?.set)Object.defineProperty(HTMLIFrameElement.prototype,"src",{...desc,set(v){resolveFrame(this,v,(next)=>desc.set.call(this,next))}});
  }
  const origSetAttr=Element.prototype.setAttribute;
  Element.prototype.setAttribute=function(name,value){
    const lower=String(name).toLowerCase();
    if(this instanceof HTMLIFrameElement&&lower==="src"){
      resolveFrame(this,value,(next)=>origSetAttr.call(this,name,next));
      return;
    }
    if(lower==="src"||lower==="href"||lower==="poster")return origSetAttr.call(this,name,mapUrl(value));
    return origSetAttr.call(this,name,value);
  };
})();</script>`;
}

/** Injected into owner PreviewGateway HTML: leaves root '/' untouched in top-level tabs,
 * routes localhost/LAN calls, and scopes paths + storage when inside an inherited opaque sandbox. */
export function ownerPreviewLocalShimScript(gatewayOrigin: string, upstreamOrigin: string, localBasePath: string, pathPrefix = '/'): string {
  const scoped = pathPrefix !== '/';
  const importMap = scoped
    ? `<script type="importmap">${JSON.stringify({ imports: { [pathPrefix]: pathPrefix, '/': pathPrefix, [upstreamOrigin + '/']: pathPrefix } }).replaceAll('<', '\\u003c')}</script>`
    : '';
  return `${importMap}<script data-worka-preview-local>(()=>{
  const gatewayOrigin=${JSON.stringify(gatewayOrigin)};
  const pathPrefix=${JSON.stringify(pathPrefix)};
  const scoped=${JSON.stringify(scoped)};
  const upstream=new URL(${JSON.stringify(upstreamOrigin)});
  const upstreamPort=upstream.port||(upstream.protocol==="https:"?"443":"80");
  const localBase=gatewayOrigin+${JSON.stringify(localBasePath)};
  if(globalThis.origin==="null"){
    const makeStore=()=>{const m=new Map();return{get length(){return m.size},key:(i)=>[...m.keys()][i]??null,getItem:(k)=>m.has(String(k))?m.get(String(k)):null,setItem:(k,v)=>{m.set(String(k),String(v))},removeItem:(k)=>{m.delete(String(k))},clear:()=>{m.clear()}}};
    for(const name of ["localStorage","sessionStorage"]){
      try{void globalThis[name]?.length}catch{try{Object.defineProperty(globalThis,name,{configurable:true,value:makeStore()})}catch{}}
    }
  }
  ${browserLocalHelperSource()}
  const sameUpstream=(u)=>{
    const p=u.port||(u.protocol==="https:"||u.protocol==="wss:"?"443":"80");
    if(p!==upstreamPort)return false;
    return u.hostname.toLowerCase()===upstream.hostname.toLowerCase()||(isLoopback(u.hostname)&&isLoopback(upstream.hostname));
  };
  const scopeRoot=(pathname,search,hash)=>gatewayOrigin+(scoped?pathPrefix+pathname.replace(/^\\//,""):pathname)+search+hash;
  const mapUrl=(raw)=>{
    if(raw==null)return raw;
    const text=String(raw);
    if(!text||text.startsWith("#")||text.startsWith("data:")||text.startsWith("blob:"))return text;
    if(!scoped&&(text.startsWith("/")||text.startsWith(".")))return text;
    let u;try{u=new URL(text,document.baseURI)}catch{return text}
    if(u.origin===gatewayOrigin){
      if(scoped&&!u.pathname.startsWith(pathPrefix)&&!u.pathname.startsWith("/_worka/"))return scopeRoot(u.pathname,u.search,u.hash);
      return u.href;
    }
    if(u.protocol!=="http:"&&u.protocol!=="https:")return text;
    if(!isLocalHost(u.hostname))return text;
    if(sameUpstream(u))return scopeRoot(u.pathname,u.search,u.hash);
    return localBase+u.protocol.slice(0,-1)+"/"+u.host+u.pathname+u.search+u.hash;
  };
  const origFetch=globalThis.fetch;
  if(typeof origFetch==="function"){
    globalThis.fetch=function(input,init){
      const nextInit=globalThis.origin==="null"?{...init,credentials:"omit"}:init;
      if(input instanceof Request){
        const mapped=mapUrl(input.url);
        return mapped===input.url?origFetch.call(this,input,nextInit):origFetch.call(this,new Request(mapped,input),nextInit);
      }
      const raw=input instanceof URL?input.href:String(input);
      const mapped=mapUrl(raw);
      return mapped===raw?origFetch.call(this,input,nextInit):origFetch.call(this,mapped,nextInit);
    };
  }
  if(typeof XMLHttpRequest==="function"){
    const origOpen=XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open=function(method,url,...rest){
      return origOpen.call(this,method,mapUrl(url),...rest);
    };
  }
  if(typeof WebSocket==="function"){
    const OrigWS=WebSocket;
    globalThis.WebSocket=class extends OrigWS{
      constructor(raw,protocols){
        let next=raw;
        try{
          const u=new URL(String(raw),document.baseURI);
          if((u.protocol==="ws:"||u.protocol==="wss:")){
            const gwWs=gatewayOrigin.replace(/^http/,"ws");
            if(u.origin===gwWs){
              if(scoped&&!u.pathname.startsWith(pathPrefix)&&!u.pathname.startsWith("/_worka/")){
                next=gwWs+pathPrefix+u.pathname.replace(/^\\//,"")+u.search;
              }
            }else if(isLocalHost(u.hostname)){
              if(sameUpstream(u))next=gwWs+(scoped?pathPrefix+u.pathname.replace(/^\\//,""):u.pathname)+u.search;
              else next=localBase.replace(/^http/,"ws")+(u.protocol==="wss:"?"https":"http")+"/"+u.host+u.pathname+u.search;
            }
          }
        }catch{}
        super(next,protocols);
      }
    };
  }
  if(typeof EventSource==="function"){
    const OrigES=EventSource;
    globalThis.EventSource=class extends OrigES{
      constructor(raw,init){super(mapUrl(raw),init)}
    };
  }
  for(const [Proto,attr] of [[HTMLImageElement?.prototype,"src"],[HTMLMediaElement?.prototype,"src"],[HTMLSourceElement?.prototype,"src"],[HTMLScriptElement?.prototype,"src"],[HTMLLinkElement?.prototype,"href"],[HTMLIFrameElement?.prototype,"src"]]){
    if(!Proto)continue;
    const desc=Object.getOwnPropertyDescriptor(Proto,attr);
    if(desc?.set)Object.defineProperty(Proto,attr,{...desc,set(v){desc.set.call(this,mapUrl(v))}});
  }
  const origSetAttr=Element.prototype.setAttribute;
  Element.prototype.setAttribute=function(name,value){
    const lower=String(name).toLowerCase();
    if(lower==="src"||lower==="href"||lower==="poster"||lower==="action")return origSetAttr.call(this,name,mapUrl(value));
    return origSetAttr.call(this,name,value);
  };
})();</script>`;
}

export function injectEarlyHeadScript(html: string, scriptTag: string): string {
  const importMapEnd = /<script\b[^>]*\btype\s*=\s*["']importmap["'][^>]*>[\s\S]*?<\/script>/i.exec(html);
  if (importMapEnd) {
    const pos = importMapEnd.index + importMapEnd[0].length;
    return html.slice(0, pos) + scriptTag + html.slice(pos);
  }
  const head = /<head\b[^>]*>/i.exec(html);
  if (head) {
    const pos = head.index + head[0].length;
    return html.slice(0, pos) + scriptTag + html.slice(pos);
  }
  return scriptTag + html;
}
