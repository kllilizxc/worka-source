import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {randomBytes} from 'node:crypto';

// Synthetic account/cookie service for native lifecycle validation. It reuses
// the actual Web owner adapter; it does not claim to test Better Auth, payment,
// production gateways, a DSH composer, or any real cloud account.
const assets=resolve(process.argv[2]!);
const ownerAsset=await readFile(resolve(assets,'owner-navigation.js'));
const nativeAsset=await readFile(resolve(assets,'native-shell.js'));
// Match the production persistent-session contract; session-only cookies do
// not promise survival across a process termination. Keep test grants short.
const workspace='11111111-1111-4111-8111-111111111111';
let portalOrigin='',workspaceOrigin='',portalSession='',workbenchSession='',mode='ready',holdEntry=false;
const tickets=new Set<string>();
const counters={login:0,entry:0,catalog:0,workbench:0,create:0};
const requests:{service:string;path:string;method:string;status:number;portalCookiePresent:boolean;workspaceCookiePresent:boolean}[]=[];
function observe(service:string,request:any,response:any,path:string){
 if(path.startsWith('/fixture/'))return;
 const portalCookiePresent=!!cookie(request,'portal_session'),workspaceCookiePresent=!!cookie(request,'workbench_session');
 response.once('finish',()=>{
  requests.push({service,path,method:request.method??'GET',status:response.statusCode,portalCookiePresent,workspaceCookiePresent});
  if(requests.length>200)requests.shift();
 });
}
const json=(response:any,value:unknown,status=200)=>response.writeHead(status,{'content-type':'application/json','cache-control':'no-store'}).end(JSON.stringify(value));
const html=(body:string)=>`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><style>body{font:17px -apple-system,sans-serif;background:Canvas;color:CanvasText;color-scheme:light dark;margin:0}main{padding:calc(env(safe-area-inset-top) + 60px) 20px 100px}button,input{font:inherit;min-height:44px;margin:8px 0}input{display:block;width:100%}.personal{position:fixed;right:16px;top:calc(env(safe-area-inset-top) + 12px)}</style>${body}</html>`;
const cookie=(request:any,name:string)=>String(request.headers.cookie??'').split(';').map(value=>value.trim()).find(value=>value.startsWith(name+'='))?.slice(name.length+1);
async function body(request:any){let text='';for await(const chunk of request){text+=chunk;if(text.length>4096)throw Error('large body');}return text;}
const page=()=>html(`<button class="personal" aria-label="个人菜单">账户</button><main><p>合成云桌面</p><p id="bridge">正在读取连接</p><p id="directory"></p><label>测试输入<input aria-label="测试输入"></label><button id="connect">添加云端连接</button><p id="result"></p></main><script type="module">
import {ownerNavigationGateway} from '/workbench/owner-navigation.js';
if(window.workaOwner){
 const identity=window.__WORKA_OWNER_CLIENT__;
 const readable=()=>window.webkit?.messageHandlers?.workaLifecycle?.postMessage({version:1,method:'workbench.readable',generation:window.__WORKA_NATIVE_SHELL__?.generation,connectionId:identity.connectionId,desktopId:identity.desktopId??'cloud-desktop'});
 await new Promise((resolve,reject)=>{const report=()=>readable()?.then(resolve).catch(()=>{});window.addEventListener('worka-native-ready-request',report);report();setTimeout(()=>reject(Error('Native readable handoff timed out')),19000);});
 const gateway=ownerNavigationGateway(window.workaOwner,window.__WORKA_OWNER_CLIENT__);
 document.querySelector('#bridge').textContent='云端原生连接已就绪';
 const rows=await gateway.list();document.querySelector('#directory').textContent=rows.map(row=>row.name+' '+row.kind+' '+row.status).join('、');
 document.querySelector('#connect').onclick=async()=>{try{await gateway.connect('cloud');}catch(error){document.querySelector('#result').textContent=error.message;}};
}else{document.querySelector('#bridge').textContent='正在完成云端登录';}
</script>`);
const workspaceServer=createServer((request,response)=>{void(async()=>{
 const url=new URL(request.url!,workspaceOrigin);
 observe('workspace',request,response,url.pathname);
 if(request.headers.host!==new URL(workspaceOrigin).host){response.writeHead(403).end();return;}
 if(url.pathname==='/fixture/counters'){json(response,{...counters,requests});return;}
 if(url.pathname==='/fixture/hold-entry'){holdEntry=JSON.parse(await body(request)).hold;json(response,{hold:holdEntry});return;}
 if(url.pathname==='/fixture/expire'){workbenchSession='';json(response,{expired:true});return;}
 if(url.pathname==='/fixture/mode'){mode=JSON.parse(await body(request)).mode;json(response,{mode});return;}
 if(mode==='offline'){json(response,{error:'offline'},503);return;}
 if(url.pathname==='/workbench/bootstrap'&&request.method==='POST'){
  const ticket=new URLSearchParams(await body(request)).get('ticket')??'';
  if(request.headers.origin!==portalOrigin||!tickets.delete(ticket)){response.writeHead(403).end();return;}
  counters.entry++;workbenchSession=randomBytes(24).toString('hex');
  response.writeHead(303,{'location':'/workbench/','set-cookie':`workbench_session=${workbenchSession}; Path=/workbench; HttpOnly; SameSite=Lax; Max-Age=600`,'cache-control':'no-store'}).end();return;
 }
 if(!workbenchSession||cookie(request,'workbench_session')!==workbenchSession){json(response,{error:'login_required'},401);return;}
 if(url.pathname==='/workbench/desktops'){
  if(request.headers.origin!==workspaceOrigin){response.writeHead(403).end();return;}
  counters.catalog++;json(response,{desktopProtocolVersion:1,instanceId:'synthetic-cloud-instance',desktops:[{id:'cloud-desktop',name:'我的桌面',archived:false}]});return;
 }
 if(url.pathname==='/workbench/owner-navigation.js'){response.writeHead(200,{'content-type':'text/javascript'}).end(ownerAsset);return;}
 if(url.pathname==='/workbench/native-shell.js'){response.writeHead(200,{'content-type':'text/javascript'}).end(nativeAsset);return;}
 if(url.pathname==='/workbench/ui-copy'){response.writeHead(200,{'content-type':'text/javascript'}).end('export const ui=value=>value;');return;}
 if(url.pathname==='/workbench/'){counters.workbench++;response.writeHead(200,{'content-type':'text/html;charset=utf-8'}).end(page());return;}
 response.writeHead(404).end();
})().catch(()=>json(response,{error:'fixture_failure'},500));});
const portalServer=createServer((request,response)=>{void(async()=>{
 const url=new URL(request.url!,portalOrigin);
 observe('portal',request,response,url.pathname);
 if(request.headers.host!==new URL(portalOrigin).host){response.writeHead(403).end();return;}
 if(url.pathname==='/login'&&request.method==='POST'){
  await body(request);counters.login++;portalSession=randomBytes(24).toString('hex');
  response.writeHead(303,{'location':'/enter','set-cookie':`portal_session=${portalSession}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600`,'cache-control':'no-store'}).end();return;
 }
 const authenticated=portalSession&&cookie(request,'portal_session')===portalSession;
 if(url.pathname==='/api/desktop-sources'){
  if(!authenticated){json(response,{error:'login_required'},401);return;}
  json(response,{version:1,sources:[{id:'cloud-'+workspace,name:'云端',kind:'cloud',origin:workspaceOrigin,entryUrl:portalOrigin+'/enter?workspace='+workspace}]});return;
 }
 if(url.pathname==='/enter'){
  if(holdEntry){response.writeHead(200,{'content-type':'text/html;charset=utf-8'}).end(html('<main><p>等待合成云端入口</p></main>'));return;}
  if(!authenticated){response.writeHead(200,{'content-type':'text/html;charset=utf-8'}).end(html('<main><p>合成云端登录</p><form method="POST" action="/login"><label>邮箱<input aria-label="邮箱" name="email"></label><button type="submit">登录云端</button></form></main>'));return;}
  const ticket=randomBytes(32).toString('base64url');tickets.add(ticket);
  response.writeHead(200,{'content-type':'text/html;charset=utf-8','cache-control':'no-store'}).end(html(`<main><p>正在准备云桌面</p><form method="POST" action="${workspaceOrigin}/workbench/bootstrap"><input type="hidden" name="ticket" value="${ticket}"></form></main><script>document.querySelector('form').submit()</script>`));return;
 }
 response.writeHead(404).end();
})().catch(()=>json(response,{error:'fixture_failure'},500));});
async function listen(server:any){await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));return 'http://127.0.0.1:'+server.address().port;}
workspaceOrigin=await listen(workspaceServer);portalOrigin=await listen(portalServer);
process.stdout.write(JSON.stringify({origin:workspaceOrigin,cloudOrigin:workspaceOrigin,portalOrigin})+'\n');
function close(){for(const server of [portalServer,workspaceServer]){server.closeAllConnections();server.close();}process.exit(0);}
process.once('SIGTERM',close);process.once('SIGINT',close);
