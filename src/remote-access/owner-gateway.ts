import { desktopTargetQuery, validDesktopTarget } from '../worka-source-contract';
import type {IncomingMessage,ServerResponse} from 'node:http';
import type {Duplex} from 'node:stream';
import {RemoteAccessError} from '../../sdk/remote-access/src';
import type {RemoteAccessAuthority,AccessLease} from './authority';
import type {RemoteViewAssets} from './view-assets';
import type {OwnerPreviewAssets} from './preview-assets';
import {failurePage,isNavigation} from './failure-page';
import type {OwnerPeerConfig} from './owner-peer';
import {validOwnerPageReport} from './owner-page-diagnostics';
import { NOTE_RUNTIME_ROOT } from '../note-runtime-contract';
import { WORKBENCH_BOOTSTRAP_PATH } from '../workbench-bootstrap';
// Native owner navigation is installed by the standard owner composition.
// Optional native capability providers are separate from owner access.
export interface NativeMobileGateway { handle(request:IncomingMessage,response:ServerResponse):Promise<boolean>; hasActiveTraffic?():boolean; close():void }

/** A cloud workspace admits browsers through its account portal: the portal
 * posts a one-use ticket here, and the account service redeems it. */
export interface OwnerCloudEntry { portalOrigin:string; workspaceId?:string; enter(ticket:string,signal:AbortSignal):Promise<string> }

export type OwnerPreviewResolver=(bearer:string,noteId:string,url:string,signal:AbortSignal)=>Promise<{url:string;expiresAt:number}>;

export interface OwnerApplication {
  handle(request:IncomingMessage,response:ServerResponse,signal:AbortSignal,principal?:AccessLease['principal'],issueView?: (noteId:string,signal:AbortSignal)=>Promise<import('../workbench-bootstrap').OwnerViewTicket>):Promise<void>;
  upgrade?(request:IncomingMessage,socket:Duplex,head:Buffer,signal:AbortSignal):Promise<void>;
  close():Promise<void>|void;
}
type OwnerIngressRejection='host-mismatch'|'invalid-target'|'origin-mismatch'|'origin-required'|'cross-site';

/** Only the public desktop document can enter through the pairing bootstrap.
 * Fetches, frames, assets and operations retain their normal origin boundary. */
function isOwnerDocumentEntry(request:IncomingMessage,path:string) {
  return request.method==='GET'&&['/','/workbench','/workbench/'].includes(path)&&isNavigation(request)
    &&(!request.headers['sec-fetch-dest']||request.headers['sec-fetch-dest']==='document');
}
/** Every owner route and stream keeps a revocable device lease. A Workbench/DSH
 * cookie on its own is never authentication at this public boundary. */
export class OwnerGateway {
  private readonly shutdown=new AbortController();
  private cloudPaused=false;
  private active=0;
  // Long-lived streams (events, upgrades) and immutable static chunks have their own budgets so parallel module loads never starve RPCs.
  private streams=0;
  private assets=0;
  private readonly origin:URL;
  private readonly cookieName:string;
  private readonly ingressAt=new Map<string,number>();
  private readonly pageReports=new Map<string,number>();
  constructor(origin:string,private readonly authority:Pick<RemoteAccessAuthority,'acquire'>,
    private readonly application:OwnerApplication,private readonly views?:RemoteViewAssets,private readonly preview?:OwnerPreviewResolver,
    private readonly nativeMobile?:NativeMobileGateway,private readonly previews?:OwnerPreviewAssets,private readonly peer?:OwnerPeerConfig,
    private readonly cloud?:OwnerCloudEntry) {
    this.origin=new URL(origin);
    if(this.origin.origin!==origin||this.origin.username||this.origin.password
      ||this.origin.protocol!=='https:'&&!(this.origin.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(this.origin.hostname)))throw Error('Invalid owner origin');
    this.cookieName=this.origin.protocol==='https:'?'__Host-worka_owner':'worka_owner';
  }
  setCloudPaused(paused:boolean):void {
    this.cloudPaused=paused;
  }
  hasActiveTraffic():boolean {
    return this.active > 0 || this.streams > 0 || this.assets > 0 || Boolean(this.nativeMobile?.hasActiveTraffic?.());
  }
  private recordIngress(request:IncomingMessage,reason:OwnerIngressRejection,action:'rejected'|'public-bootstrap') {
    // Fixed facts only, bounded once per reason per 30 seconds. Never log the
    // URL/query, actual Origin/Host, cookies, credentials or private request data.
    const now=Date.now();
    const key=action+':'+reason;
    if(!this.ingressAt.has(key)||now-(this.ingressAt.get(key)??0)>=30_000){
      this.ingressAt.set(key,now);
      const known=(value:unknown,allowed:string[])=>value===undefined?'missing':typeof value==='string'&&allowed.includes(value)?value:'other';
      const agent=request.headers['user-agent']??'';
      try{console.warn('[worka-remote]',JSON.stringify({stage:'owner-ingress',reason,action,at:new Date(now).toISOString(),
        method:known(request.method,['GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS']),
        fetchSite:known(request.headers['sec-fetch-site'],['same-origin','same-site','cross-site','none']),
        fetchMode:known(request.headers['sec-fetch-mode'],['navigate','cors','no-cors','same-origin','websocket']),
        fetchDest:known(request.headers['sec-fetch-dest'],['document','iframe','empty','script','style','image','worker','serviceworker']),
        originState:request.headers.origin===undefined?'missing':request.headers.origin==='null'?'opaque':request.headers.origin===this.origin.origin?'matching':'mismatch',
        browserPlatform:/iPhone|iPad|iPod|Macintosh.*Mobile/i.test(agent)?'ios':/Android/i.test(agent)?'android':'other',
      }));}catch{ /* Diagnostic sinks must not change admission. */ }
    }
  }
  private reject(request:IncomingMessage,reason:OwnerIngressRejection,message:string):never {
    this.recordIngress(request,reason,'rejected');
    throw new RemoteAccessError('forbidden',message);
  }
  private check(request:IncomingMessage,unsafe=false,documentEntry=false) {
    if(this.shutdown.signal.aborted)throw new RemoteAccessError('closed','主人入口已关闭');
    if(request.headers.host!==this.origin.host)this.reject(request,'host-mismatch','地址不匹配');
    if(!request.url?.startsWith('/')||request.url.startsWith('//'))this.reject(request,'invalid-target','地址不匹配');
    if(!documentEntry){
      if(request.headers.origin!==undefined&&request.headers.origin!==this.origin.origin)this.reject(request,'origin-mismatch','请求来源不匹配');
      if(unsafe&&request.headers.origin!==this.origin.origin)this.reject(request,'origin-required','请求来源不匹配');
      if(request.headers['sec-fetch-site']==='cross-site')this.reject(request,'cross-site','请求来源不匹配');
    }
  }
  private token(request:IncomingMessage) {
    const values=(request.headers.cookie??'').split(';').map(value=>value.trim()).filter(value=>value.startsWith(this.cookieName+'='));
    if(values.length!==1)throw new RemoteAccessError('unauthorized','请先配对并获得主人批准');
    return values[0]!.slice(this.cookieName.length+1);
  }
  private async acquire(token:string) {
    const lease=await this.authority.acquire(token,{kind:'workspace'});
    if(lease.principal.kind!=='owner-device'){lease.release();throw new RemoteAccessError('forbidden','需要主人设备授权')}
    return lease;
  }
  private prepare(request:IncomingMessage,lease:AccessLease) {
    // Never accept transport/audit identity from a remote browser or untrusted proxy.
    for(const name of Object.keys(request.headers))if(name.startsWith('x-forwarded-')||['forwarded','authorization','x-worka-device'].includes(name))delete request.headers[name];
    request.headers['x-forwarded-proto']=this.origin.protocol.slice(0,-1);
    request.headers['x-worka-device']=lease.principal.kind==='owner-device'?`remote_${lease.principal.deviceId}`:undefined;
    request.headers.cookie=(request.headers.cookie??'').split(';').map(value=>value.trim()).filter(value=>!value.startsWith(this.cookieName+'=')).join('; ');
  }
  async handle(request:IncomingMessage,response:ServerResponse):Promise<boolean> {
    const path=new URL(request.url??'/',this.origin).pathname;
    if(path==='/remote/v1/probe')return false;
    if(this.cloudPaused){
      if(!response.destroyed){
        response.writeHead(503,{'Retry-After':'1','cache-control':'no-store','content-type':'text/plain; charset=utf-8'}).end('Worka 正在准备休眠，请稍后重试');
      }
      request.resume();
      return true;
    }
    if(await this.nativeMobile?.handle(request,response))return true;
    // Generated runtime JS is public code, needed by opaque note frames which
    // intentionally cannot send the owner's cookie. All other paths keep the gate.
    if (path.startsWith(NOTE_RUNTIME_ROOT) && request.headers.host === this.origin.host
      && request.url?.startsWith('/') && !request.url.startsWith('//')) return false;
    // These are the only unauthenticated routes delegated to the pairing shell/API.
    if(['/remote/v1/pair','/remote/v1/device','/remote/v1/probe','/pair'].includes(path)||path.startsWith('/owner-ui/'))return false;
    let lease:AccessLease|undefined;
    let counted:'active'|'streams'|'assets'|undefined;
    const disconnected=new AbortController();
    const disconnect=()=>{if(!response.writableFinished)disconnected.abort()};
    try{
      const rawUrl=request.url??'/';
      const isImmutableChunk= (request.method==='GET'||request.method==='HEAD')
        && (
          /^\/workbench\/(?:chunk-[A-Za-z0-9_-]{8,64}|desktop-presenter-v\d+)\.(?:js|css)$/.test(path)
          || (/^\/worka-native-dsh\/[a-f0-9]{20}\/assets\/[A-Za-z0-9_./-]+$/.test(path) && !path.split('/').some(part=>part==='.'||part==='..'))
          || /^\/worka-native-batches\/(?:required|conversation|optional)\.js\?rev=[a-f0-9]{12,64}$/.test(rawUrl)
          || /^\/plugins\/(?:\?\?.+&rev=[a-f0-9]{12,64}|.+\/client\.[A-Za-z0-9][A-Za-z0-9_.-]*\.js\?rev=[a-f0-9]{12,64})$/.test(rawUrl)
        );
      const lane=request.headers.accept?.includes('text/event-stream')?'streams':isImmutableChunk?'assets':'active';
      const limit=lane==='streams'?64:lane==='assets'?512:128;
      if(this[lane]>=limit)throw new RemoteAccessError('capacity','打开的远程请求过多');
      this[lane]++;counted=lane;
      if(this.previews&&path.startsWith('/remote/v1/preview/')){
        const abort=new AbortController();const disconnect=()=>abort.abort();response.once('close',disconnect);
        try{return await this.previews.handle(request,response,AbortSignal.any([abort.signal,this.shutdown.signal]))}
        finally{response.off('close',disconnect)}
      }
      // Opaque note frames use an asset-only ticket instead of ambient owner cookies.
      if(path.startsWith('/remote/v1/view/')&&this.views){
        if(request.headers.host!==this.origin.host||!request.url?.startsWith('/')||request.url.startsWith('//'))throw new RemoteAccessError('forbidden','地址不匹配');
        if(this.shutdown.signal.aborted)throw new RemoteAccessError('closed','主人入口已关闭');
        const abort=new AbortController();const disconnect=()=>abort.abort();response.once('close',disconnect);
        const viewSignal=AbortSignal.any([abort.signal,this.shutdown.signal]);
        try{
          if(await this.views.handleMedia(request,response,viewSignal))return true;
          if(await this.views.handleLocal(request,response,viewSignal))return true;
          const result=await this.views.handle(new Request(new URL(request.url,this.origin),{method:request.method,
            headers:Object.fromEntries(['accept-encoding','if-none-match'].flatMap(name=>typeof request.headers[name]==='string'?[[name,request.headers[name]!]]:[])),
            signal:viewSignal}),this.origin.origin);
          for(const [name,value]of result.headers)response.setHeader(name,value);
          response.writeHead(result.status).end(Buffer.from(await result.arrayBuffer()));
        }finally{response.off('close',disconnect)}
        return true;
      }
      if(path==='/remote/v1/owner/cloud-enter'&&this.cloud){await this.cloudEnter(request,response);return true}
      const entryReason=request.headers.origin!==undefined&&request.headers.origin!==this.origin.origin?'origin-mismatch'
        :request.headers['sec-fetch-site']==='cross-site'?'cross-site':undefined;
      const externalEntry=entryReason!==undefined&&isOwnerDocumentEntry(request,path);
      this.check(request,!['GET','HEAD'].includes(request.method??''),externalEntry);
      if(externalEntry){
        // A link/QR entry can omit the SameSite=Strict owner cookie. Load the
        // public pairing shell first; its same-origin status check restores an
        // approved device without exposing the authenticated application here.
        // Keep this public document at the original address. A home-screen
        // launch must not leave its application scope just to check a cookie.
        // An opaque launch Origin gets the same public-only bootstrap. It never
        // bypasses origin checks for the application, APIs, frames or upgrades.
        this.recordIngress(request,entryReason!,'public-bootstrap');
        request.url='/pair'+desktopTargetQuery(new URL(request.url!,this.origin));
        return false;
      }
      if(path==='/remote/v1/owner/status'||path===WORKBENCH_BOOTSTRAP_PATH)response.setHeader('X-Worka-Owner-Gateway','1');
      if(path==='/remote/v1/owner/session'){
        if(request.method!=='POST'||request.headers['x-worka-remote-protocol']!=='1')throw new RemoteAccessError('invalid-input','需要远程协议 POST');
        const authorization=request.headers.authorization;
        if(!authorization?.startsWith('Bearer ')||authorization.length>256)throw new RemoteAccessError('unauthorized','需要设备凭证');
        const token=authorization.slice(7);lease=await this.acquire(token);
        lease.signal.throwIfAborted();
        response.setHeader('Set-Cookie',`${this.cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict${this.origin.protocol==='https:'?'; Secure':''}; Max-Age=2592000`);
        response.writeHead(204,{'cache-control':'no-store'}).end();request.resume();return true;
      }
      const bearer=this.token(request);lease=await this.acquire(bearer);
      // A response may have already emitted close while authorization was pending.
      if(response.destroyed)return true;
      response.once('close',disconnect);
      const signal=AbortSignal.any([lease.signal,this.shutdown.signal,disconnected.signal]);signal.throwIfAborted();
      if(path==='/remote/v1/owner/page-diagnostics'){
        if(request.method!=='POST')throw new RemoteAccessError('invalid-input','需要 POST');
        const chunks:Buffer[]=[];let size=0;
        const bounded=AbortSignal.any([signal,AbortSignal.timeout(3000)]);
        const stop=()=>request.destroy();bounded.addEventListener('abort',stop,{once:true});
        try{for await(const chunk of request){size+=chunk.length;if(size>2048)throw new RemoteAccessError('invalid-input','诊断记录过大');chunks.push(Buffer.from(chunk))}}
        finally{bounded.removeEventListener('abort',stop)}
        let report:unknown;try{report=JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{throw new RemoteAccessError('invalid-input','诊断记录无效')}
        if(!validOwnerPageReport(report))throw new RemoteAccessError('invalid-input','诊断记录无效');
        const key=(lease.principal.kind==='owner-device'?lease.principal.deviceId:'')+':'+report.page;
        const count=this.pageReports.get(key)??0;
        if(count<16){
          if(this.pageReports.size>=128&&!this.pageReports.has(key))this.pageReports.delete(this.pageReports.keys().next().value!);
          this.pageReports.set(key,count+1);
          const agent=request.headers['user-agent']??'';
          const {stage:event,...facts}=report;
          try{console.warn('[worka-remote]',JSON.stringify({stage:'owner-page',event,at:new Date().toISOString(),
            browserPlatform:/iPhone|iPad|iPod|Macintosh.*Mobile/i.test(agent)?'ios':/Android/i.test(agent)?'android':'other',...facts}))}catch{}
        }
        response.writeHead(204,{'cache-control':'no-store'}).end();return true;
      }
      if(path==='/remote/v1/owner/peer/authorize'){
        // The connection edge answers the offer itself, but only after this
        // admits the device behind the phone's own credential.
        if(request.method!=='POST'||request.headers['x-worka-remote-protocol']!=='1')throw new RemoteAccessError('invalid-input','需要直连协商 POST');
        if(!this.peer)throw new RemoteAccessError('unavailable','直连尚未配置');
        if(lease.principal.kind!=='owner-device')throw new RemoteAccessError('forbidden','需要主人设备授权');
        response.writeHead(200,{'content-type':'application/json','cache-control':'no-store'})
          .end(JSON.stringify({device:lease.principal.deviceId,iceServers:this.peer.iceServers}));
        request.resume();return true;
      }
      // An offer reaches the host only when the edge has no direct link.
      if(path==='/remote/v1/owner/peer')throw new RemoteAccessError('unavailable','直连尚未配置');
      if(path==='/remote/v1/owner/status'){
        if(request.method!=='GET')throw new RemoteAccessError('invalid-input','需要 GET');
        response.writeHead(204,{'cache-control':'no-store'}).end();return true;
      }
      if(path==='/remote/v1/owner/preview'){
        if(request.method!=='POST')throw new RemoteAccessError('invalid-input','需要 POST');
        if(!this.preview)throw new RemoteAccessError('unavailable','远程预览尚未配置');
        const bounded=AbortSignal.any([signal,AbortSignal.timeout(60_000)]);
        const stop=()=>request.destroy();bounded.addEventListener('abort',stop,{once:true});
        try{
          const chunks:Buffer[]=[];let size=0;
          for await(const chunk of request){size+=chunk.length;if(size>8192)throw new RemoteAccessError('invalid-input','请求过大');chunks.push(Buffer.from(chunk))}
          let input:unknown;try{input=JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{throw new RemoteAccessError('invalid-input','预览请求无效')}
          if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).sort().join()!=='noteId,url')throw new RemoteAccessError('invalid-input','需要便笺和预览地址');
          const {noteId,url}=input as Record<string,unknown>;
          if(typeof noteId!=='string'||!noteId||noteId.length>256||typeof url!=='string'||!url||url.length>4096)throw new RemoteAccessError('invalid-input','预览请求无效');
          const data=await this.preview(bearer,noteId,url,bounded);bounded.throwIfAborted();
          response.writeHead(200,{'content-type':'application/json','cache-control':'no-store'}).end(JSON.stringify(data));
        }finally{bounded.removeEventListener('abort',stop)}
        return true;
      }
      if(path==='/remote/v1/owner/views'&&this.views){
        if(request.method!=='POST')throw new RemoteAccessError('invalid-input','需要 POST');
        const stop=()=>request.destroy();
        signal.addEventListener('abort',stop,{once:true});
        try{
          signal.throwIfAborted();
          const chunks:Buffer[]=[];let size=0;
          for await(const chunk of request){size+=chunk.length;if(size>16384)throw new RemoteAccessError('invalid-input','请求过大');chunks.push(Buffer.from(chunk))}
          let input:unknown;try{input=JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{throw new RemoteAccessError('invalid-input','需要便笺 ID 列表')}
          if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).join()!=='noteIds')throw new RemoteAccessError('invalid-input','需要便笺 ID 列表');
          const rawIds=(input as {noteIds?:unknown}).noteIds;
          if(!Array.isArray(rawIds)||rawIds.length>64||rawIds.some(id=>typeof id!=='string'||!id||id.length>256))throw new RemoteAccessError('invalid-input','需要有效的便笺 ID 列表');
          const uniqueIds=[...new Set(rawIds as string[])];
          const entries=await Promise.all(uniqueIds.map(async id=>{
            try{return [id,await this.views!.issue(bearer,id,signal)] as const;}
            catch(err){if(signal.aborted)throw err;return undefined;}
          }));
          signal.throwIfAborted();
          const urls=Object.fromEntries(entries.filter((entry):entry is readonly [string,{url:string;expiresAt:number}]=>entry!==undefined));
          response.writeHead(200,{'content-type':'application/json','cache-control':'no-store'}).end(JSON.stringify({urls}));return true;
        }finally{signal.removeEventListener('abort',stop)}
      }
      if(path==='/remote/v1/owner/view'&&this.views){
        if(request.method!=='POST')throw new RemoteAccessError('invalid-input','需要 POST');
        const stop=()=>request.destroy();
        signal.addEventListener('abort',stop,{once:true});
        try{
          signal.throwIfAborted();
          const chunks:Buffer[]=[];let size=0;
          for await(const chunk of request){size+=chunk.length;if(size>4096)throw new RemoteAccessError('invalid-input','请求过大');chunks.push(Buffer.from(chunk))}
          let input:unknown;try{input=JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{throw new RemoteAccessError('invalid-input','需要便笺 ID')}
          if(!input||typeof input!=='object')throw new RemoteAccessError('invalid-input','需要视图对象 ID');
          const key=Object.keys(input).join();
          if(!['noteId','componentId'].includes(key)||typeof (input as Record<string,unknown>)[key]!=='string'||!(input as Record<string,string>)[key])throw new RemoteAccessError('invalid-input','需要一个视图对象 ID');
          const id=(input as Record<string,string>)[key]!;
          const data=key==='noteId'?await this.views.issue(bearer,id,signal):await this.views.issueComponent(bearer,id,signal);
          signal.throwIfAborted();
          response.writeHead(200,{'content-type':'application/json','cache-control':'no-store'}).end(JSON.stringify(data));return true;
        }finally{signal.removeEventListener('abort',stop)}
      }
      {
        this.prepare(request,lease);
        // The request can finish reading while its response is still streaming.
        const done=response.writableFinished||response.closed||response.destroyed
          ?Promise.resolve()
          :new Promise<void>(resolve=>{response.once('finish',resolve);response.once('close',resolve)});
        const stop=()=>{request.destroy();response.destroy()};signal.addEventListener('abort',stop,{once:true});
        const issueView = path === '/workbench/' && this.views
          ? (noteId: string, budget: AbortSignal) => this.views!.issue(bearer, noteId, AbortSignal.any([signal, budget]))
          : undefined;
        try{signal.throwIfAborted();await this.application.handle(request,response,signal,lease.principal,issueView);await done}
        finally{signal.removeEventListener('abort',stop)}
      }
      return true;
    }catch(error){
      if(!response.destroyed){if(response.headersSent)response.destroy();else{
        const code=error instanceof RemoteAccessError?error.code:'unavailable';
        const status=code==='unauthorized'?401:code==='forbidden'?403:code==='invalid-input'?400:code==='capacity'?429:503;
        const documentEntry=status===401&&isOwnerDocumentEntry(request,path);
        if(documentEntry){request.url='/pair'+desktopTargetQuery(new URL(request.url??'/',this.origin));return false;}
        else if(isNavigation(request)){const page=failurePage(request,status,error instanceof RemoteAccessError?error.message:undefined);response.writeHead(status,page.headers).end(page.body)}
        else response.writeHead(status,{'cache-control':'no-store','content-type':'text/plain; charset=utf-8'}).end(status===401?'请重新配对主人设备':'远程请求未完成');
        request.resume();
      }}return true;
    }finally{response.off('close',disconnect);lease?.release();if(counted)this[counted]--}
  }
  private async cloudEnter(request:IncomingMessage,response:ServerResponse){
    if(this.shutdown.signal.aborted)throw new RemoteAccessError('closed','主人入口已关闭');
    if(request.headers.host!==this.origin.host)this.reject(request,'host-mismatch','地址不匹配');
    // Only the account portal may post a ticket, so no other site can sign a browser in.
    if(request.method!=='POST'||request.headers.origin!==this.cloud!.portalOrigin
      ||!request.headers['content-type']?.startsWith('application/x-www-form-urlencoded'))this.reject(request,'origin-mismatch','请求来源不匹配');
    const entryUrl=new URL(request.url??'/',this.origin);
    if([...entryUrl.searchParams.keys()].some(key=>key!=='desktop')||entryUrl.searchParams.getAll('desktop').length>1
      ||entryUrl.searchParams.has('desktop')&&!validDesktopTarget(entryUrl.searchParams.get('desktop')))throw new RemoteAccessError('invalid-input','桌面地址无效');
    const target=desktopTargetQuery(entryUrl).replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[ch]!);
    const chunks:Buffer[]=[];let size=0;
    const signal=AbortSignal.any([this.shutdown.signal,AbortSignal.timeout(15_000)]);
    const stop=()=>request.destroy();
    signal.addEventListener('abort',stop,{once:true});
    try{
      for await(const chunk of request){size+=chunk.length;if(size>4096)throw new RemoteAccessError('invalid-input','请求过大');chunks.push(Buffer.from(chunk))}
    }finally{signal.removeEventListener('abort',stop)}
    signal.throwIfAborted();
    const fields=new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
    if([...fields.keys()].length!==1||fields.getAll('ticket').length!==1)throw new RemoteAccessError('unauthorized','云端入口已失效，请从账号页面重新打开');
    const token=await this.cloud!.enter(fields.get('ticket')!,signal);
    signal.throwIfAborted();
    // The next page loads from this origin, so the Strict cookie goes with it.
    response.writeHead(200,{'set-cookie':`${this.cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict${this.origin.protocol==='https:'?'; Secure':''}; Max-Age=28800`,
      'content-type':'text/html; charset=utf-8','cache-control':'no-store','referrer-policy':'no-referrer',
      'content-security-policy':"default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"})
      .end(`<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=/workbench/${target}"><title>Worka</title>`);
  }
  async upgrade(request:IncomingMessage,socket:Duplex,head:Buffer):Promise<void>{
    if(this.cloudPaused){
      socket.end('HTTP/1.1 503 Service Unavailable\r\nRetry-After: 1\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    let lease:AccessLease|undefined;
    try{
      const upgradePath=new URL(request.url??'/',this.origin).pathname;
      if(this.views&&upgradePath.startsWith('/remote/v1/view/')){
        if(request.headers.host!==this.origin.host||!request.url?.startsWith('/')||request.url.startsWith('//')||this.streams>=64){socket.destroy();return}
        this.streams++;try{if(!await this.views.upgradeLocal(request,socket,head,this.shutdown.signal))socket.destroy()}finally{this.streams--}return;
      }
      if(this.previews&&upgradePath.startsWith('/remote/v1/preview/')){
        if(this.streams>=64){socket.destroy();return}
        this.streams++;try{await this.previews.upgrade(request,socket,head,this.shutdown.signal)}finally{this.streams--}return;
      }
      if(request.url?.startsWith('/remote/v1/native/'))throw new RemoteAccessError('forbidden','原生入口不支持升级连接');
      this.check(request,true);
      if(!this.application.upgrade||this.streams>=64)throw Error('Upgrade unavailable');
      const token=this.token(request);
      const disconnected=new AbortController();
      const closed=Promise.withResolvers<void>();
      const disconnect=()=>disconnected.abort();
      const onClose=()=>{disconnect();closed.resolve()};
      const stop=()=>socket.destroy();
      const pending=AbortSignal.any([disconnected.signal,this.shutdown.signal]);
      // A half-open socket can receive TCP end while queued for authorization.
      socket.once('end',disconnect);socket.once('error',disconnect);socket.once('close',onClose);
      pending.addEventListener('abort',stop,{once:true});
      this.streams++;
      try{
        if(socket.destroyed||socket.readableEnded)disconnect();
        pending.throwIfAborted();
        lease=await this.acquire(token);
        if(socket.destroyed||socket.readableEnded)disconnect();
        const signal=AbortSignal.any([pending,lease.signal]);signal.throwIfAborted();
        this.prepare(request,lease);
        lease.signal.addEventListener('abort',stop,{once:true});
        try{await this.application.upgrade(request,socket,head,signal);await closed.promise}
        finally{lease.signal.removeEventListener('abort',stop)}
      }finally{
        pending.removeEventListener('abort',stop);
        socket.off('end',disconnect);socket.off('error',disconnect);socket.off('close',onClose);
        this.streams--;
      }
    }catch{socket.destroy()}finally{lease?.release()}
  }
  async close(){this.shutdown.abort();this.nativeMobile?.close();this.views?.close();this.previews?.close();await this.application.close()}
}
