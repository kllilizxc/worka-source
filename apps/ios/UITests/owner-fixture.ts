import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { RemoteAccessAuthority } from '../../../src/remote-access/authority';
import { RemoteApi } from '../../../src/remote-access/api';
import { OwnerGateway } from '../../../src/remote-access/owner-gateway';
import { NativeMobileGateway } from '../../../src/mobile-access/gateway';

// Two independent, in-memory synthetic owners. Authentication, revocation,
// native tickets and desktop admission are the actual production classes.
// The application below is a protocol carrier, not a Worka composer or DSH host.
const assets = resolve(process.argv[2]!);
const nativeAsset = await readFile(resolve(assets, 'native-shell.js'));
const ownerAsset = await readFile(resolve(assets, 'owner-navigation.js'));
const json = (response: any, value: unknown, status = 200) => response.writeHead(status, {'content-type':'application/json','cache-control':'no-store'}).end(JSON.stringify(value));
const html = (body: string) => `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><style>
body{margin:0;background:Canvas;color:CanvasText;color-scheme:light dark;font:17px -apple-system,sans-serif}
main{padding:calc(env(safe-area-inset-top) + 70px) 20px 100px}button,input,a{font:inherit;min-height:44px}button{margin:4px}
.personal{position:fixed;top:calc(env(safe-area-inset-top) + 12px);right:16px}#menu{position:fixed;top:calc(env(safe-area-inset-top) + 62px);right:16px;background:Canvas;box-shadow:0 8px 24px #0003;padding:12px;z-index:2}#menu button{display:block}
input{width:100%;box-sizing:border-box}#result{min-height:24px}#directory{display:flex;flex-wrap:wrap;gap:12px}#directory>div{max-width:340px}
</style>${body}</html>`;

function page(kind: string) {
  return html(`<button class="personal" aria-label="个人菜单" onclick="document.querySelector('#menu').hidden=!document.querySelector('#menu').hidden">☺</button>
<div id="menu" hidden><button data-native="openAccount">账户</button><button data-native="openSettings">连接与权限</button></div>
<main><p>测试${kind === 'local' ? '本地' : '云端'}工作台</p><p>真实原生网关与桥接验收；桌面数据、页面和账户均为合成样例。</p>
<p id="identity"></p><p id="ready" role="status"></p><a href="/login">登录测试</a><p id="result" role="status"></p><button id="connect">连接另一台电脑</button><button id="cancel">取消切换</button>
<button id="hide">仅显示本地</button><button id="hide-all">隐藏全部桌面</button><p id="visibility"></p><div id="directory"></div>
<label>测试输入<input aria-label="测试输入"></label></main>
<script type="module">
import { ownerNavigationGateway } from '/owner-navigation.js';
import { openNativeDeviceSurface } from '/native-shell.js';
const identity=window.__WORKA_OWNER_CLIENT__, bridge=window.workaOwner;
// This fixture's authored desktop is already present in the DOM. Confirm it
// before using the current-page-only directory bridge; pending pages cannot
// borrow business capabilities just to complete their handoff.
const readable=()=>window.webkit?.messageHandlers?.workaLifecycle?.postMessage({version:1,method:'workbench.readable',generation:window.__WORKA_NATIVE_SHELL__?.generation,connectionId:identity.connectionId,desktopId:identity.desktopId??'shared-desktop'});
await new Promise((resolve,reject)=>{const report=()=>readable()?.then(resolve).catch(()=>{});window.addEventListener('worka-native-ready-request',report);report();setTimeout(()=>reject(Error('Native readable handoff timed out')),19000);});
const result=document.querySelector('#result'), editor=document.querySelector('input');
document.querySelector('#identity').textContent=identity?'当前桌面 '+(identity.desktopId??'未选择'):'原生连接未接通';
if(!bridge) throw Error('Native owner bridge absent');
const gateway=ownerNavigationGateway(bridge,identity); let generation=0, operation;
const showError=error=>{result.textContent=error.message;};
async function refresh(){
 const serial=++generation,rows=await gateway.list(),visible=await gateway.readVisibility();
 const entries=await Promise.all(rows.map(async row=>({row,desks:row.status==='online'?await gateway.desktops(row.id).catch(()=>[]):[]})));
 if(serial!==generation)return;
 const directory=document.querySelector('#directory');directory.replaceChildren();
 for(const {row,desks} of entries){
  const item=document.createElement('div'),status=document.createElement('p');status.textContent=row.name+' '+row.status;item.append(status);
  const button=(label,handler)=>{const b=document.createElement('button');b.textContent=label;b.onclick=()=>handler().catch(showError);item.append(b);};
  for(const desk of desks.filter(d=>!d.archived))button('打开 '+row.name,async()=>{
   operation=new AbortController();editor.disabled=true;result.textContent='正在切换';
   try{await gateway.openDesktop({connectionId:row.id,desktopId:desk.id},AbortSignal.any([operation.signal,AbortSignal.timeout(20000)]));}
   catch(error){editor.disabled=false;showError(error);}
  });
  button('重连 '+row.name,async()=>{await gateway.reconnect(row.id);result.textContent='连接已恢复';await refresh();});
  button('重新授权 '+row.name,async()=>{await gateway.authorize(row.id);result.textContent='授权已恢复';await refresh();});
  directory.append(item);
 }
 document.querySelector('#visibility').textContent=visible===undefined?'显示设置 全部':visible.length===0?'显示设置 隐藏全部':'显示设置 '+visible.map(t=>rows.find(r=>r.id===t.connectionId)?.name??'?').join('、');
 // Readiness requires the current connection's actual native catalog, not just HTML.
 const active=entries.find(entry=>entry.row.id===identity.connectionId);
 const currentReady=active?.row.status==='online'&&active.desks.some(d=>!d.archived&&(!identity.desktopId||d.id===identity.desktopId));
 document.querySelector('#ready').textContent=currentReady?'来源已就绪 '+location.origin:'';
}
document.querySelectorAll('[data-native]').forEach(b=>b.onclick=async()=>{try{await openNativeDeviceSurface(b.dataset.native);document.querySelector('#menu').hidden=true;}catch(error){showError(error);}});
document.querySelector('#connect').onclick=async()=>{try{await gateway.connect('local');result.textContent='云端连接已批准';await refresh();}catch(error){showError(error);}};
document.querySelector('#cancel').onclick=()=>operation?.abort();
document.querySelector('#hide').onclick=async()=>{try{const rows=await gateway.list(),local=rows.find(r=>r.kind==='remote'),desks=await gateway.desktops(local.id);await gateway.saveVisibility(desks.map(d=>({connectionId:local.id,desktopId:d.id})));await refresh();}catch(error){showError(error);}};
document.querySelector('#hide-all').onclick=async()=>{try{await gateway.saveVisibility([]);await refresh();}catch(error){showError(error);}};
gateway.subscribe(()=>void refresh().catch(showError));
await refresh();
</script>`);
}

async function owner(kind: 'local' | 'cloud') {
  let durable: unknown, lastDevice: string | undefined, mode = 'ready';
  const authority = new RemoteAccessAuthority({async read(){return structuredClone(durable);},async update(change){durable=structuredClone(change(structuredClone(durable)));}});
  await authority.ready;
  const instanceId = (await authority.status()).workspaceId;
  const rows = [{id:'shared-desktop',name:'合成桌面',archived:false}];
  const active = new Set<Promise<unknown>>();
  const holds = new Set<() => void>();
  const counters = {list:0,create:0,workbench:0,cancelled:0,pairs:0};
  let notify = false;
  const replies: {sessionId: string; text: string}[] = [];
  let gateway: OwnerGateway, api: RemoteApi, origin: string;
  const server = createServer((request, response) => {
    const task = (async () => {
      const path = new URL(request.url!, origin).pathname;
      if(request.headers.host !== new URL(origin).host){response.writeHead(403).end();return;}
      if(path.startsWith('/fixture/')){
        if(request.method!=='POST'){response.writeHead(405).end();return;}
        const chunks=[];let length=0;for await(const chunk of request){length+=chunk.length;if(length>4096){response.writeHead(413).end();return;}chunks.push(Buffer.from(chunk));}
        const input=JSON.parse(Buffer.concat(chunks).toString()||'{}');
        if(path==='/fixture/conversation-notice'){notify=true;json(response,{ready:true});return;}
        if(path==='/fixture/replies'){json(response,{replies});return;}
        if(path==='/fixture/invitation'){const invite=await authority.beginPairing();json(response,{link:origin+'/pair?desktop=shared-desktop#'+invite.token});return;}
        if(path==='/fixture/approve'){if(!lastDevice)throw Error('No synthetic pending device');await authority.approveDevice(lastDevice);json(response,{approved:true});return;}
        if(path==='/fixture/revoke'){if(!lastDevice)throw Error('No synthetic device');await authority.revokeDevice(lastDevice);json(response,{revoked:true});return;}
        if(path==='/fixture/mode'){
          if(!['ready','offline','hold'].includes(input.mode)){response.writeHead(400).end();return;}
          mode=input.mode;if(mode!=='hold')for(const release of [...holds])release();json(response,{mode});return;
        }
        if(path==='/fixture/counters'){json(response,{...counters,held:holds.size});return;}
        response.writeHead(404).end();return;
      }
      if(mode==='offline'){json(response,{error:'Synthetic owner offline'},503);request.resume();return;}
      if(await gateway.handle(request,response))return;
      const chunks=[];for await(const chunk of request)chunks.push(Buffer.from(chunk));
      const reply=await api.handle(new Request(new URL(request.url!,origin),{method:request.method,headers:request.headers as Record<string,string>,
        ...(request.method!=='GET'&&request.method!=='HEAD'?{body:Buffer.concat(chunks)}:{})}));
      if(path==='/remote/v1/pair'&&reply.ok){lastDevice=(await reply.clone().json()).data.device.id;counters.pairs++;}
      for(const [name,value]of reply.headers)response.setHeader(name,value);
      response.writeHead(reply.status).end(Buffer.from(await reply.arrayBuffer()));
    })().catch(()=>{if(!response.destroyed){if(response.headersSent)response.destroy();else json(response,{error:'Synthetic fixture request failed'},500);}});
    active.add(task);void task.finally(()=>active.delete(task));
  });
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  origin='http://127.0.0.1:'+ (server.address() as {port:number}).port;
  const native=new NativeMobileGateway(origin,authority,{instanceId,
    async notifications(){return notify ? [{id:'session-reply:home',occurrenceId:'first',desktopId:'shared-desktop',
      title:'Trail plan ready',body:'The map is ready.',replySessionId:'home',updatedAt:1}] : [];},
    async reply(input){
      if(!notify || input.sessionId!=='home' || input.desktopId!=='shared-desktop' ||
          input.notificationId!=='session-reply:home' || input.occurrenceId!=='first')throw Error('Wrong synthetic conversation');
      replies.push({sessionId:input.sessionId,text:input.text});
    },
    async list(signal){signal.throwIfAborted();counters.list++;return rows.map(row=>({...row}));},
    async create(name,signal){signal.throwIfAborted();counters.create++;const row={id:randomUUID(),name,archived:false};rows.push(row);return {id:row.id};},
  });
  gateway=new OwnerGateway(origin,authority,{async handle(request,response,signal){
    const path=new URL(request.url!,origin).pathname;
    response.setHeader('cache-control','no-store');
    if(path==='/native-shell.js'){response.setHeader('content-type','text/javascript');response.end(nativeAsset);return;}
    if(path==='/owner-navigation.js'){response.setHeader('content-type','text/javascript');response.end(ownerAsset);return;}
    // Only authored-copy rendering is externalized from the real bridge adapter;
    // the fixture does not test the React/localization stack or product layout.
    if(path==='/ui-copy'){response.setHeader('content-type','text/javascript');response.end('export const ui=value=>value, uiLocale=()=>"zh-CN";');return;}
    if(path==='/login'){response.setHeader('content-type','text/html; charset=utf-8');response.end(html('<main><p>合成登录页面</p><button onclick="location.href=\'/workbench/\'">返回桌面</button><p id="bridge"></p><script>document.querySelector(\'#bridge\').textContent=window.workaOwner?\'登录页错误暴露连接桥\':\'登录页无连接桥\';</script></main>'));return;}
    if(['/workbench/','/workbench'].includes(path)){
      counters.workbench++;
      if(mode==='hold')await new Promise<void>((resolve,reject)=>{
        const cleanup=()=>{holds.delete(release);response.off('close',cancel);signal.removeEventListener('abort',cancel);};
        const release=()=>{cleanup();resolve();};
        const cancel=()=>{counters.cancelled++;cleanup();reject(Error('Provisional fixture cancelled'));};
        holds.add(release);response.once('close',cancel);signal.addEventListener('abort',cancel,{once:true});
        if(signal.aborted)cancel();
      });
      signal.throwIfAborted();response.setHeader('content-type','text/html; charset=utf-8');response.end(page(kind));return;
    }
    response.writeHead(404).end();
  },close(){for(const release of [...holds])release();}},undefined,undefined,native);
  api=new RemoteApi(origin,authority,{async execute(){throw Error('No synthetic business operation');}});
  return {origin,async close(){await gateway.close();await api.close();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await Promise.allSettled(active);await authority.close();}};
}
const local=await owner('local'),cloud=await owner('cloud');
process.stdout.write(JSON.stringify({origin:local.origin,cloudOrigin:cloud.origin})+'\n');
let closing=false;
async function close(){if(closing)return;closing=true;await Promise.allSettled([local.close(),cloud.close()]);process.exit(0);}
process.once('SIGTERM',()=>void close());process.once('SIGINT',()=>void close());
