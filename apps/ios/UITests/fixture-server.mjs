import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

// A bounded native protocol fixture, not a Worka business UI or relay server.
// All data is synthetic, temporary and confined to a dedicated simulator.
const bridgeAsset = await readFile(process.argv[2]);
let workbenchStatus = 200;
const pending = new Set();
const device = { id: '22222222-2222-4222-8222-222222222222', label: '测试设备', createdAt: 0 };
const html = body => `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><style>
body{margin:0;font:17px -apple-system,sans-serif;background:Canvas;color:CanvasText;color-scheme:light dark}
button,input,a{font:inherit;min-height:44px}main{padding:calc(env(safe-area-inset-top) + 70px) max(24px,env(safe-area-inset-right)) 100px max(24px,env(safe-area-inset-left))}
.personal{position:fixed;top:calc(env(safe-area-inset-top) + 12px);right:max(16px,env(safe-area-inset-right));min-width:44px}#menu{position:fixed;top:calc(env(safe-area-inset-top) + 62px);right:max(16px,env(safe-area-inset-right));background:Canvas;padding:12px;box-shadow:0 8px 24px #0002}
#menu button{display:block}input{position:fixed;bottom:calc(env(safe-area-inset-bottom) + 16px);left:max(16px,env(safe-area-inset-left));right:max(16px,env(safe-area-inset-right));box-sizing:border-box}
</style>${body}</html>`;
const workbench = html(`<button class="personal" aria-label="个人菜单" onclick="document.querySelector('#menu').hidden=!document.querySelector('#menu').hidden">☺</button>
<div id="menu" hidden><button id="miniBtn">开启小窗</button><button data-native="openAccount">账户</button><button data-native="openSettings">连接与权限</button></div>
<main><p>原生接线测试页面</p><p>只验证页面导航、系统安全区、键盘与既有菜单桥。</p><a href="/login">登录测试</a><p id="result" role="status"></p><p id="miniState" role="status"></p></main><input aria-label="测试输入" placeholder="测试输入">
<script type="module">import { getNativeMiniWindowState, openNativeDeviceSurface, postNativeMiniWindowSync, subscribeNativeMiniWindowState, syncNativeAppearance, toggleNativeMiniWindow } from '/native-shell.js';
const readable=()=>window.webkit?.messageHandlers?.workaLifecycle?.postMessage({version:1,method:'workbench.readable',generation:window.__WORKA_NATIVE_SHELL__?.generation}).catch(()=>{});
window.addEventListener('worka-native-ready-request',readable);readable();
syncNativeAppearance(matchMedia('(prefers-color-scheme:dark)').matches?'dark':'light');
postNativeMiniWindowSync({desktopId:'desk-1',state:'working',headline:'Super Agent',detail:'已收到',runningCount:1,todoCount:0,online:true,targetHref:'/',mascot:{sessionId:'home',working:true,reply:'已收到'}});
const renderMini=()=>{const s=getNativeMiniWindowState();const btn=document.querySelector('#miniBtn');btn.textContent=s.active?'关闭小窗':s.pinned?'取消小窗待命':'开启小窗';document.querySelector('#miniState').textContent='mini:'+(s.supported?'supported':'unsupported')+':'+(s.active?'active':s.pinned?'pinned':s.armed?'armed':'idle');};
subscribeNativeMiniWindowState(renderMini);renderMini();
document.querySelector('#miniBtn').onclick=async()=>{try{await toggleNativeMiniWindow();document.querySelector('#menu').hidden=true;renderMini();}catch{document.querySelector('#result').textContent='小窗未打开';}};
document.querySelectorAll('[data-native]').forEach(button=>button.onclick=async()=>{try{await openNativeDeviceSurface(button.dataset.native);document.querySelector('#menu').hidden=true;}catch{document.querySelector('#result').textContent='设备入口未打开';}});
</script>`);
const login = html(`<main><p>合成登录页面</p><button onclick="location.href='/workbench/'">返回桌面</button></main>`);
const server = createServer(async (request, response) => {
  const path = new URL(request.url, 'http://127.0.0.1').pathname;
  response.setHeader('Cache-Control', 'no-store');
  if (request.method === 'POST' && path === '/fixture/drain') {
    await Promise.all(pending); response.writeHead(204).end(); request.resume(); return;
  }
  if (request.method === 'POST' && ['/fixture/ready', '/fixture/unavailable', '/fixture/auth-required'].includes(path)) {
    workbenchStatus = path.endsWith('/unavailable') ? 503 : path.endsWith('/auth-required') ? 401 : 200;
    response.writeHead(204).end(); request.resume(); return;
  }
  if (request.method === 'POST' && ['/remote/v1/pair', '/remote/v1/device'].includes(path)) {
    const chunks = []; let size = 0;
    for await (const chunk of request) { size += chunk.length; if (size > 8192) { response.writeHead(413).end(); return; } chunks.push(chunk); }
    let input; try { input = JSON.parse(Buffer.concat(chunks).toString()); } catch { response.writeHead(400).end(); return; }
    if (path.endsWith('/pair') && input.token?.endsWith('C'.repeat(43))) { response.writeHead(503).end(); return; }
    if (path.endsWith('/pair') && input.token?.endsWith('D'.repeat(43))) {
      const delay = new Promise(resolve => setTimeout(resolve, 3000));
      pending.add(delay); await delay; pending.delete(delay);
    }
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ ok: true, data: path.endsWith('/pair') ? { device, token: `wa_device.${device.id}.${'B'.repeat(43)}` } : { device, approved: false } })); return;
  }
  if (path === '/native-shell.js') { response.setHeader('Content-Type', 'text/javascript'); response.end(bridgeAsset); return; }
  if (path === '/login') { response.setHeader('Content-Type', 'text/html; charset=utf-8'); response.end(login); return; }
  if (['/workbench/', '/workbench'].includes(path)) {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.writeHead(workbenchStatus).end(workbenchStatus !== 200 ? html('<main>测试服务暂时不可用</main>') : workbench); return;
  }
  response.writeHead(404).end();
});
server.listen(0, '127.0.0.1', () => process.stdout.write(JSON.stringify({ origin: `http://127.0.0.1:${server.address().port}` }) + '\n'));
process.on('SIGTERM', () => server.close());
