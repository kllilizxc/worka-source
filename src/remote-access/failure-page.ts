import type { IncomingMessage } from 'node:http';
import light from '../../design/themes/light/theme.json';
import dark from '../../design/themes/dark/theme.json';
import { GATEWAY_FAILURE_ATTRIBUTE } from '../worka-source-contract';

const copy = {
  zh: { title: '暂时连不上 Worka', unauthorized: '这台设备需要重新配对。', retrying: '正在自动重试…', retry: '重新加载', pair: '重新配对', fallback: '远程请求未完成。电脑可能正在休眠，或连接服务正在重连。' },
  en: { title: 'Worka is not responding', unauthorized: 'This device needs to be paired again.', retrying: 'Retrying automatically…', retry: 'Reload', pair: 'Pair again', fallback: 'The remote request did not complete. The computer may be asleep, or the connection is reconnecting.' },
};

/** A page or frame navigation, as opposed to a fetch, stream or subresource that a script handles itself. */
export function isNavigation(request: IncomingMessage) {
  if (!['GET', 'HEAD'].includes(request.method ?? '')) return false;
  const mode = request.headers['sec-fetch-mode'];
  if (mode) return mode === 'navigate';
  return String(request.headers.accept ?? '').split(',').some(value => value.trim().split(';')[0] === 'text/html');
}

const escape = (text: string) => text.replace(/[&<>"']/g, character => `&#${character.charCodeAt(0)};`);
const palette = (theme: { tokens: Record<string, string> }) => ['paper', 'surface', 'ink', 'ink-soft', 'muted', 'accent', 'accent-foreground', 'accent-pale']
  .map(name => `--${name}:${theme.tokens[name]};`).join('');

/** A recoverable failure document for a navigation through the owner gateway. A plain-text
 * error renders as a bare dark page on a phone with no way back; this one explains itself,
 * retries a top-level page with backoff, and offers reload and pairing. A failed frame is
 * left still: its host notices the marker and offers its own retry. */
export function failurePage(request: IncomingMessage, status: number, reason?: string) {
  const english = /^en\b/i.test(String(request.headers['accept-language'] ?? ''));
  const m = english ? copy.en : copy.zh;
  const unauthorized = status === 401;
  const frame = request.headers['sec-fetch-dest'] === 'iframe';
  const detail = unauthorized ? m.unauthorized : !english && reason ? reason : m.fallback;
  // A same-origin navigation sends the SameSite=Strict owner cookie a cross-site entry did not.
  const retry = `<script>(()=>{const key='worka:gateway-retry',now=Date.now();let state={n:0,t:0};try{state=JSON.parse(sessionStorage.getItem(key)||'')||state}catch{}if(now-state.t>60000)state.n=0;const delay=Math.min(30000,2000*2**state.n);const go=()=>{try{sessionStorage.setItem(key,JSON.stringify({n:state.n+1,t:Date.now()}))}catch{}location.replace(location.href)};document.getElementById('retry').onclick=go;${unauthorized || frame ? '' : "setTimeout(go,delay);addEventListener('online',go);document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible')go()});"}})()</script>`;
  const body = `<!doctype html><html lang="${english ? 'en' : 'zh-CN'}" ${GATEWAY_FAILURE_ATTRIBUTE}="${status}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="color-scheme" content="light dark"><title>Worka</title><style>
:root{color-scheme:light dark;${palette(light)}}
@media (prefers-color-scheme:dark){:root{${palette(dark)}}}
html,body{margin:0;min-height:100%;background:var(--surface);color:var(--ink);font:15px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI",system-ui,sans-serif}
main{box-sizing:border-box;display:flex;flex-direction:column;gap:12px;justify-content:center;min-height:100dvh;width:min(100%,420px);margin:0 auto;padding:max(24px,env(safe-area-inset-top)) max(16px,env(safe-area-inset-right)) max(24px,env(safe-area-inset-bottom)) max(16px,env(safe-area-inset-left))}
h1{margin:0;font-size:20px;font-weight:650}p{margin:0;color:var(--ink-soft);overflow-wrap:anywhere}small{color:var(--muted)}
nav{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}
button,a{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:0 18px;border:0;border-radius:999px;font:inherit;font-weight:600;text-decoration:none;cursor:pointer}
button{color:var(--accent-foreground);background:var(--accent)}a{color:var(--accent);background:var(--accent-pale)}
button:focus-visible,a:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
</style></head><body><main><h1>${m.title}</h1><p>${escape(detail)}</p>${unauthorized || frame ? '' : `<small>${m.retrying}</small>`}<nav><button id="retry" type="button">${m.retry}</button>${frame ? '' : `<a href="/pair">${m.pair}</a>`}</nav></main>${retry}</body></html>`;
  return {
    body: request.method === 'HEAD' ? '' : body,
    headers: { 'cache-control': 'no-store', 'content-type': 'text/html; charset=utf-8', 'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'" },
  };
}
