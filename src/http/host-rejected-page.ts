import type { IncomingMessage } from 'node:http';
import light from '../../design/themes/light/theme.json';
import dark from '../../design/themes/dark/theme.json';
import { isNavigation } from '../remote-access/failure-page';

const copy = {
  zh: {
    title: '此地址仅限本机访问',
    detail: '本机工作台端口只接受本机回环地址。在手机上远程使用 Worka，请在电脑右上角「个人与设置 → 连接手机」开启连接并扫描配对二维码。',
    hint: '若通过受控 HTTPS 反向代理调试工作台入口，启动宿主时需显式传入 --trusted-host。',
  },
  en: {
    title: 'Local loopback access only',
    detail: 'This local Worka port only accepts loopback requests. To connect from a phone, open Profile & Settings → Connect phone on your computer and scan the pairing QR code.',
    hint: 'For controlled HTTPS reverse-proxy debugging, pass --trusted-host when starting the host.',
  },
};

const palette = (theme: { tokens: Record<string, string> }) =>
  ['surface', 'ink', 'ink-soft', 'muted'].map(name => `--${name}:${theme.tokens[name]};`).join('');

export function isUntrustedWorkbenchDocument(request: IncomingMessage): boolean {
  if (!isNavigation(request)) return false;
  const pathname = (request.url ?? '').split('?')[0];
  return pathname === '/' || pathname === '/workbench' || pathname === '/workbench/';
}

export function untrustedHostPage(request: IncomingMessage) {
  const english = /^en\b/i.test(String(request.headers['accept-language'] ?? ''));
  const m = english ? copy.en : copy.zh;
  const body = `<!doctype html><html lang="${english ? 'en' : 'zh-CN'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="color-scheme" content="light dark"><title>Worka</title><style>
:root{color-scheme:light dark;${palette(light)}}
@media (prefers-color-scheme:dark){:root{${palette(dark)}}}
html,body{margin:0;min-height:100%;background:var(--surface);color:var(--ink);font:15px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI",system-ui,sans-serif}
main{box-sizing:border-box;display:flex;flex-direction:column;gap:12px;justify-content:center;min-height:100dvh;width:min(100%,440px);margin:0 auto;padding:max(24px,env(safe-area-inset-top)) max(16px,env(safe-area-inset-right)) max(24px,env(safe-area-inset-bottom)) max(16px,env(safe-area-inset-left))}
h1{margin:0;font-size:20px;font-weight:650}p{margin:0;color:var(--ink-soft)}small{color:var(--muted)}
</style></head><body><main><h1>${m.title}</h1><p>${m.detail}</p><small>${m.hint}</small></main></body></html>`;
  return {
    body: request.method === 'HEAD' ? '' : body,
    headers: {
      'cache-control': 'no-store',
      'content-type': 'text/html; charset=utf-8',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    },
  };
}
