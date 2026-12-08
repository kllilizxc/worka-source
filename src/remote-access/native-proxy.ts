import {createHash} from 'node:crypto';
import {request as httpRequest,type IncomingMessage,type ServerResponse,type OutgoingHttpHeaders} from 'node:http';
import type {Duplex} from 'node:stream';
import type {OwnerApplication} from './owner-gateway';
import {promisify} from 'node:util';
import {brotliDecompress,gunzip,inflate} from 'node:zlib';
import {NativeClientAssets,sendNativeAsset} from './native-client-assets';
import {NativeBootBatches} from './native-boot-batches';
import {encodeResponse} from '../http-compression';
import {clientOffersPermessageDeflate,PERMESSAGE_DEFLATE_HEADER} from '../websocket-frames';
import {pipePermessageDeflateWebSocket} from './websocket-deflate';
import {waitWithSignal} from '../runtime/rpc';

const hop=new Set(['connection','keep-alive','proxy-authenticate','proxy-authorization','te','trailer','transfer-encoding','upgrade','set-cookie']);
const representation=new Set(['etag','last-modified','content-encoding','content-length','content-range','accept-ranges','content-md5','digest']);
const decodeGzip=promisify(gunzip),decodeBrotli=promisify(brotliDecompress),decodeDeflate=promisify(inflate);
const maxAssetBytes=32*1024*1024;
/** Fixed loopback DSH transport. Its launch token and browser cookie stay only
 * in this process; the public device lease is enforced by OwnerGateway. */
export class NativeOwnerProxy implements OwnerApplication {
  private readonly upstream:URL;
  private readonly shutdown=new AbortController();
  private readonly assets=new NativeClientAssets();
  private readonly batches=new NativeBootBatches(this.assets);
  private readonly rewrittenAccountCache=new Map<string,Buffer>();
  private credential?:Promise<string>;
  constructor(upstream:string,private readonly authenticatedUrl:()=>string){
    this.upstream=new URL(upstream);
    if(this.upstream.origin!==upstream||this.upstream.protocol!=='http:'||!['127.0.0.1','[::1]'].includes(this.upstream.hostname))throw Error('Native upstream must be fixed loopback');
  }
  private cookie():Promise<string>{
    return this.credential??=(async()=>{
      const url=new URL(this.authenticatedUrl());
      if(url.origin!==this.upstream.origin||url.pathname!=='/'||url.username||url.password)throw Error('Native bootstrap escaped loopback');
      const response=await fetch(url,{redirect:'manual',signal:AbortSignal.any([this.shutdown.signal,AbortSignal.timeout(10000)])});
      try{
        if(response.status!==303)throw Error('Native bootstrap unavailable');
        const cookies=response.headers.getSetCookie().map(value=>value.split(';')[0]!);
        if(!cookies.length||cookies.some(value=>!/^[-_A-Za-z0-9]+=([-_.A-Za-z0-9]+)$/.test(value)))throw Error('Invalid native session');
        return cookies.join('; ');
      }finally{await response.body?.cancel()}
    })().catch(error=>{this.credential=undefined;throw error});
  }
  private async headers(request:IncomingMessage,signal:AbortSignal,upgrade=false):Promise<OutgoingHttpHeaders>{
    const headers:OutgoingHttpHeaders={};
    const nominated=String(request.headers.connection??'').toLowerCase().split(',').map(value=>value.trim());
    for(const [name,value]of Object.entries(request.headers))if(!hop.has(name)&&!nominated.includes(name)&&!['host','cookie','authorization','origin','referer','forwarded'].includes(name)&&!name.startsWith('x-forwarded-'))headers[name]=value;
    headers.host=this.upstream.host;headers.origin=this.upstream.origin;
    // The proxy owns the shared login. Each device lease owns only its wait.
    headers.cookie=await waitWithSignal(this.cookie(),signal);
    if(upgrade){headers.connection='Upgrade';headers.upgrade=request.headers.upgrade}
    return headers;
  }
  private path(request:IncomingMessage){
    if(!request.url?.startsWith('/')||request.url.startsWith('//'))throw Error('Invalid native request');
    const url=new URL(request.url,this.upstream);
    // No browser-supplied launch token is forwarded or echoed in redirects.
    // DSH uses /plugins/??package/client.js&rev=... as an opaque combo URL.
    // Even deleting an absent parameter reserializes it and breaks that route.
    if(url.searchParams.has('token'))url.searchParams.delete('token');
    return url.pathname+url.search;
  }
  private async fetchUpstreamText(relativeUrl:string,signal:AbortSignal):Promise<string>{
    const target=new URL(relativeUrl,this.upstream);
    if(target.origin!==this.upstream.origin)throw Error('Native batch entry escaped loopback');
    const cookie=await this.cookie();signal.throwIfAborted();
    return await new Promise<string>((resolve,reject)=>{
      const req=httpRequest(this.upstream,{
        path:target.pathname+target.search,
        method:'GET',
        headers:{host:this.upstream.host,origin:this.upstream.origin,cookie,'accept-encoding':'identity'},
        signal:AbortSignal.any([signal,this.shutdown.signal]),
      },upstream=>{
        if(upstream.statusCode===401)this.credential=undefined;
        if(upstream.statusCode!==200){upstream.resume();reject(Error(`Native batch entry failed (${upstream.statusCode??0}): ${relativeUrl}`));return}
        readAsset(upstream).then(buf=>resolve(buf.toString('utf8')),err=>{upstream.destroy();reject(err)});
      });
      req.on('error',reject);req.end();
    });
  }
  async handle(request:IncomingMessage,response:ServerResponse,signal:AbortSignal):Promise<void>{
    if(await this.assets.handle(request,response,signal))return;
    if(await this.batches.handle(request,response,signal,(entryUrl,s)=>this.fetchUpstreamText(entryUrl,s)))return;
    const headers=await this.headers(request,signal);signal.throwIfAborted();
    // The phone may have disconnected while the shared native session was opening.
    if(response.destroyed)return;
    const path=this.path(request);
    const asset=!request.headers.range&&['GET','HEAD'].includes(request.method??'')
      &&(path.startsWith('/plugins/??')&&/[&]rev=[a-f0-9]+$/.test(path)
        ||/^\/worka-native-dsh\/[a-f0-9]{20}\/assets\/[^?]+\.(?:js|css)$/.test(path));
    // Plugin rewriting must repopulate images even for a browser HEAD/304.
    // Inventory-backed native assets keep their upstream representation.
    if(asset&&path.startsWith('/plugins/??')){headers['accept-encoding']='identity';delete headers['if-none-match'];delete headers['if-modified-since']}
    await new Promise<void>((resolve,reject)=>{
      const pending=httpRequest(this.upstream,{path,method:asset?'GET':request.method,headers,signal:AbortSignal.any([signal,this.shutdown.signal])},upstream=>{
        if(upstream.statusCode===401)this.credential=undefined; // Retry only on a future explicit request.
        const receive=async()=>{
          const contentType=String(upstream.headers['content-type']??'');
          // Inventory-backed native UI retains its immutable private cache.
          // Revisioned factories opt in below only after the upstream proves
          // immutability; user content, redirects and failures stay uncached.
          const assetPath=new URL(this.path(request),this.upstream).pathname;
          const cacheableAsset=['GET','HEAD'].includes(request.method??'')
            && /^\/worka-native-dsh\/[a-f0-9]{20}\/assets\/[A-Za-z0-9_./-]+$/.test(assetPath)
            && !assetPath.split('/').some(part=>part==='.'||part==='..')
            && [200,206,304].includes(upstream.statusCode??0)
            && upstream.headers['cache-control']==='private, max-age=31536000, immutable';
          const document=request.method==='GET'&&upstream.statusCode===200&&/^text\/html(?:;|$)/i.test(contentType);
          const immutableFactory=nativeFactoryPath(path) && !path.includes('@deepseek-ai/dsh-client-ui-settings-account/client.js')
            && /(?:^|,)\s*immutable\s*(?:,|$)/.test(String(upstream.headers['cache-control']??''));
          const transform=document||asset&&!cacheableAsset&&upstream.statusCode===200&&/^(?:(?:application|text)\/javascript|text\/css)(?:;|$)/i.test(contentType);
          const nominated=String(upstream.headers.connection??'').toLowerCase().split(',').map(value=>value.trim());
          for(const [name,value]of Object.entries(upstream.headers)){
            if(value===undefined||hop.has(name)||nominated.includes(name)||name==='location'||transform&&representation.has(name))continue;
            response.setHeader(name,value);
          }
          if(upstream.headers.location){
            const location=new URL(upstream.headers.location,this.upstream);
            if(location.origin!==this.upstream.origin)throw Error('Native redirect escaped gateway');
            if(location.searchParams.has('token'))location.searchParams.delete('token');
            response.setHeader('Location',location.pathname+location.search+location.hash);
          }
          response.setHeader('Cache-Control',cacheableAsset?'private, max-age=31536000, immutable':'no-store');response.setHeader('Referrer-Policy','no-referrer');
          if(transform){
            let body=await readAsset(upstream);
            signal.throwIfAborted();this.shutdown.signal.throwIfAborted();
            if(response.destroyed){resolve();return}
            if(path.startsWith('/plugins/??')&&path.includes('@deepseek-ai/dsh-client-ui-settings-account/client.js')){
              const rawHash=createHash('sha256').update(body).digest('hex');
              const cachedRewrite=this.rewrittenAccountCache.get(rawHash);
              if(cachedRewrite){body=cachedRewrite}
              else{
                body=Buffer.from(this.assets.rewrite(body.toString('utf8')));
                this.rewrittenAccountCache.set(rawHash,body);
                if(this.rewrittenAccountCache.size>4)this.rewrittenAccountCache.delete(this.rewrittenAccountCache.keys().next().value!);
              }
            }
            if(document){
              const html=this.batches.rewriteDocument(body.toString('utf8'),paths=>this.batches.warm(paths,(u,s)=>this.fetchUpstreamText(u,s)));
              body=Buffer.from(html,'utf8');
              const encoded=await encodeResponse(body,contentType,request.headers['accept-encoding']);
              signal.throwIfAborted();this.shutdown.signal.throwIfAborted();
              for(const [name,value]of Object.entries(encoded.headers))response.setHeader(name,value);
              response.setHeader('Content-Type',contentType);
              response.writeHead(200).end(encoded.body);resolve();return;
            }
            await sendNativeAsset(request,response,body,contentType,AbortSignal.any([signal,this.shutdown.signal]),immutableFactory);
            resolve();return;
          }
          response.writeHead(upstream.statusCode??502);
          if(request.method==='HEAD'){upstream.resume();response.end();resolve();return}
          upstream.pipe(response);
          upstream.on('end',resolve);upstream.on('error',reject);
        };
        void receive().catch(error=>{upstream.destroy();reject(error)});
      });
      const disconnect=()=>{pending.destroy();resolve()};response.once('close',disconnect);
      pending.on('error',reject);pending.once('close',()=>response.off('close',disconnect));
      request.pipe(pending);
    });
  }
  async upgrade(request:IncomingMessage,socket:Duplex,head:Buffer,signal:AbortSignal):Promise<void>{
    const negotiateDeflate=clientOffersPermessageDeflate(request.headers['sec-websocket-extensions']);
    const headers=await this.headers(request,signal,true);signal.throwIfAborted();
    delete headers['sec-websocket-extensions'];
    await new Promise<void>((resolve,reject)=>{
      const pending=httpRequest(this.upstream,{path:this.path(request),headers,signal:AbortSignal.any([signal,this.shutdown.signal])});
      const disconnect=()=>{pending.destroy();resolve()};socket.once('close',disconnect);
      pending.on('error',reject);pending.on('response',response=>{response.resume();reject(Error('Native upgrade rejected'))});
      pending.on('upgrade',(response,upstream,received)=>{
        if(signal.aborted||this.shutdown.signal.aborted){upstream.destroy();reject(Error('Native upgrade cancelled'));return}
        const lines=['HTTP/1.1 101 Switching Protocols','Connection: Upgrade','Upgrade: websocket'];
        for(const name of ['sec-websocket-accept','sec-websocket-protocol']){
          const value=response.headers[name];if(typeof value==='string')lines.push(`${name}: ${value}`);
        }
        if(negotiateDeflate)lines.push(`Sec-WebSocket-Extensions: ${PERMESSAGE_DEFLATE_HEADER}`);
        socket.write(lines.join('\r\n')+'\r\n\r\n');
        const close=()=>upstream.destroy();socket.once('close',close);signal.addEventListener('abort',close,{once:true});this.shutdown.signal.addEventListener('abort',close,{once:true});
        upstream.on('error',()=>socket.destroy());socket.on('error',close);
        upstream.once('close',()=>{socket.destroy();signal.removeEventListener('abort',close);this.shutdown.signal.removeEventListener('abort',close);resolve()});
        if(negotiateDeflate){
          pipePermessageDeflateWebSocket(socket,upstream,head,received);
        }else{
          if(received.length)socket.write(received);if(head.length)upstream.write(head);
          upstream.pipe(socket);socket.pipe(upstream);
        }
      });
      pending.end();
    });
  }
  close(){this.shutdown.abort();this.credential=undefined;this.rewrittenAccountCache.clear();this.batches.close();this.assets.close()}
}

async function readAsset(upstream:IncomingMessage):Promise<Buffer>{
  const chunks:Buffer[]=[];let size=0;
  for await(const chunk of upstream){
    size+=chunk.length;if(size>maxAssetBytes)throw Error('Native client asset too large');
    chunks.push(Buffer.from(chunk));
  }
  const body=Buffer.concat(chunks),options={maxOutputLength:maxAssetBytes};
  switch(upstream.headers['content-encoding']){
    case undefined:case 'identity':return body;
    case 'gzip':return decodeGzip(body,options);
    case 'br':return decodeBrotli(body,options);
    case 'deflate':return decodeDeflate(body,options);
    default:throw Error('Unsupported native asset encoding');
  }
}

/** Only revisioned classic module factories, which DSH marks immutable. */
function nativeFactoryPath(path: string): boolean {
  if (path.length > 4096) return false;
  const combo = /^\/plugins\/\?\?(.+)&rev=[a-f0-9]{12,64}$/.exec(path);
  const packageName = /^(?:@[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)?[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;
  if (combo) {
    const files = combo[1]!.split(',');
    return files.length <= 128 && files.every(file => file.endsWith('/client.js') && packageName.test(file.slice(0, -10)));
  }
  const chunk = /^\/plugins\/(.+)\/client\.[A-Za-z0-9][A-Za-z0-9_.-]*\.js\?rev=[a-f0-9]{12,64}$/.exec(path);
  return !!chunk && packageName.test(chunk[1]!);
}
