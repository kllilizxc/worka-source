/**
 * Loopback-only HTTP fixture for the real Electron entry acceptance runner.
 * Authentication is synthetic, but cookies are issued only by HTTP Set-Cookie.
 * Nothing in these pages defines or replaces either product preload bridge.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

export const workspaceId = '01234567-1234-5678-9abc-0123456789ab';
export const desktopId = 'fixture-desktop-target';
export const extraDesktopId = 'fixture-desktop-other';
export const instanceId = 'fixture-instance-1';
export const portalHostname = 'cloud.worka-fixture.localhost';
export const workspaceHostname = `${workspaceId}.workspaces.worka-fixture.localhost`;
export const ticketTtlMs = 60_000;
export const cookieNames = Object.freeze({
  account: 'worka_fixture_account',
  access: 'worka_access',
  workbenchSession: 'workbench_session',
  portalProbe: 'worka_fixture_portal_probe',
  workspaceProbe: 'worka_fixture_workspace_probe',
});

const routes = new Set([
  '/api/desktop-sources', '/enter', '/fixture-login', '/_worka/enter',
  '/workbench/', '/workbench/desktops', '/probe-before', '/probe-set',
  '/probe-after', '/probe-document',
]);
const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);
// JSON embedded in a script must not be able to close its script element.
const scriptJson = value => JSON.stringify(value).replace(/[<>&\u2028\u2029]/g,
  char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
const validDesktop = value => typeof value === 'string' && value.length > 0
  && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value);
const readCookies = header => {
  const result = new Map();
  for (const pair of (header ?? '').split(';')) {
    const index = pair.indexOf('=');
    if (index < 1) continue;
    const name = pair.slice(0, index).trim();
    // Ambiguous duplicate cookies never authenticate a synthetic session.
    result.set(name, result.has(name) ? undefined : pair.slice(index + 1).trim());
  }
  return result;
};

function parseTarget(url, { workspace = false } = {}) {
  const permitted = new Set(workspace ? ['desktop', 'workspace'] : ['desktop']);
  if ([...url.searchParams.keys()].some(key => !permitted.has(key))
    || url.searchParams.getAll('desktop').length > 1
    || url.searchParams.getAll('workspace').length > 1
    || workspace && url.searchParams.has('workspace') && url.searchParams.get('workspace') !== workspaceId) return undefined;
  const value = url.searchParams.get('desktop') ?? desktopId;
  return validDesktop(value) ? value : undefined;
}

async function readForm(req) {
  if (req.headers['content-type']?.split(';', 1)[0].trim() !== 'application/x-www-form-urlencoded') return undefined;
  let body = '';
  for await (const chunk of req) {
    body += chunk.toString('utf8');
    if (Buffer.byteLength(body) > 4096) return undefined;
  }
  return new URLSearchParams(body);
}

/** `now` is injectable only to test expiry deterministically, without sleeping. */
export async function startEntryFixture({ now = Date.now } = {}) {
  const tickets = new Map();
  const stats = { logins: 0, entries: 0, catalogReads: 0, creates: 0, violations: [], requests: [] };
  let account, access, workbenchSession, portalProbe, workspaceProbe;
  let holdLogin = false;
  const reset = () => {
    account = randomUUID(); access = randomUUID(); workbenchSession = randomUUID();
    portalProbe = randomUUID(); workspaceProbe = randomUUID();
    tickets.clear(); stats.requests.length = 0; stats.violations.length = 0;
    stats.logins = 0; stats.entries = 0; stats.catalogReads = 0; stats.creates = 0; holdLogin = false;
  };
  reset();
  let portalOrigin, workspaceOrigin;

  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      // Never log request URLs, cookie values, tickets, or exception details.
      if (!res.headersSent) send(res, 500, 'Fixture request failed');
      else res.end();
    });
  });
  server.requestTimeout = 5_000;
  server.headersTimeout = 5_000;
  server.keepAliveTimeout = 1_000;
  server.maxHeadersCount = 32;

  function send(res, status, body, headers = {}) {
    res.writeHead(status, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'strict-origin' /* Keep real form Origin; never send a path/query referrer. */,
      ...headers,
    });
    res.end(body);
  }
  function json(res, status, body, headers = {}) {
    send(res, status, JSON.stringify(body), { 'content-type': 'application/json; charset=utf-8', ...headers });
  }
  function html(res, { title, body, script = '', formOrigin = "'self'", cookies = [] }) {
    const nonce = randomBytes(18).toString('base64');
    const csp = `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'none'; connect-src 'none'; img-src 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action ${formOrigin}`;
    send(res, 200, `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body>${body}${script ? `<script nonce="${nonce}">${script}</script>` : ''}</body></html>`, {
      'content-type': 'text/html; charset=utf-8', 'content-security-policy': csp,
      ...(cookies.length ? { 'set-cookie': cookies } : {}),
    });
  }
  const persistentCookie = (name, value) => `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600`;
  const entryPath = target => `/enter?workspace=${workspaceId}&desktop=${encodeURIComponent(target)}`;
  const workbenchPath = target => `/workbench/?desktop=${encodeURIComponent(target)}`;

  async function handle(req, res) {
    const cookie = readCookies(req.headers.cookie);
    const host = req.headers.host;
    const origin = host === new URL(portalOrigin).host ? 'portal'
      : host === new URL(workspaceOrigin).host ? 'workspace' : 'unknown';
    // Preserve only bounded route names and booleans: never record URL queries,
    // unrecognized paths, request bodies, or authentication values in evidence.
    const requestedPath = (req.url ?? '').split('?', 1)[0];
    const observation = {
      origin, method: ['GET', 'POST', 'HEAD'].includes(req.method) ? req.method : 'OTHER',
      route: routes.has(requestedPath) ? requestedPath : 'unrecognized', status: 0,
      cookies: Object.fromEntries(Object.values(cookieNames).map(name => [name, cookie.has(name)])),
    };
    stats.requests.push(observation);
    res.once('finish', () => { observation.status = res.statusCode; });
    const hostCount = req.rawHeaders.filter((_, index) => index % 2 === 0 && req.rawHeaders[index].toLowerCase() === 'host').length;
    if (origin === 'unknown' || hostCount !== 1) {
      stats.violations.push('unrecognized-host');
      return send(res, 421, 'Unrecognized fixture host');
    }
    if (!req.url?.startsWith('/') || req.url.startsWith('//')) return send(res, 400, 'Invalid fixture path');
    const url = new URL(req.url, origin === 'portal' ? portalOrigin : workspaceOrigin);
    if (url.pathname !== requestedPath || url.hash) return send(res, 400, 'Invalid fixture path');

    if (url.pathname.startsWith('/probe-')) {
      if (req.method !== 'GET' || url.search || !routes.has(url.pathname)) return send(res, 404, 'Not found');
      const ownName = origin === 'portal' ? cookieNames.portalProbe : cookieNames.workspaceProbe;
      const foreignNames = origin === 'portal'
        ? [cookieNames.workspaceProbe, cookieNames.access, cookieNames.workbenchSession]
        : [cookieNames.portalProbe, cookieNames.account];
      const ownValue = origin === 'portal' ? portalProbe : workspaceProbe;
      const ownCookie = cookie.get(ownName) === ownValue;
      const otherCookie = foreignNames.some(name => cookie.has(name));
      if (otherCookie) stats.violations.push('foreign-origin-cookie');
      if (url.pathname === '/probe-set') return html(res, {
        title: 'Cookie 隔离检查', body: `<h1>Cookie 隔离检查</h1><p data-probe-origin="${escapeHtml(origin)}">合成 Cookie 已设置</p>`,
        cookies: [persistentCookie(ownName, ownValue)],
      });
      if (url.pathname === '/probe-document') return html(res, {
        title: 'Cookie 隔离检查', body: '<h1>Cookie 隔离检查</h1><output id="cookie-visible">等待检查</output>',
        script: `document.getElementById('cookie-visible').textContent = document.cookie ? 'nonempty' : 'empty'; document.body.dataset.cookieVisible = String(document.cookie.length > 0);`,
      });
      return json(res, ownCookie && !otherCookie ? 200 : 401, { origin, ownCookie, otherCookie });
    }

    if (origin === 'portal') {
      if (req.method === 'GET' && url.pathname === '/api/desktop-sources' && !url.search) {
        if (cookie.get(cookieNames.account) !== account) return send(res, 401, 'Synthetic account sign-in required');
        return json(res, 200, { version: 1, sources: [source], checkoutOrigins: [] });
      }
      if (req.method === 'POST' && url.pathname === '/fixture-login') {
        const target = parseTarget(url, { workspace: true });
        if (!target || req.headers.origin !== portalOrigin) return send(res, 403, 'Invalid synthetic login');
        const form = await readForm(req);
        if (!form || [...form.keys()].length) return send(res, 400, 'Invalid synthetic login form');
        stats.logins++;
        return send(res, 303, '', {
          location: entryPath(target), 'set-cookie': persistentCookie(cookieNames.account, account),
        });
      }
      if (req.method === 'GET' && url.pathname === '/enter') {
        const target = parseTarget(url, { workspace: true });
        if (!target) return send(res, 400, 'Invalid public desktop target');
        if (cookie.get(cookieNames.account) !== account) return html(res, {
          title: '合成云桌面登录',
          body: `<h1>合成云桌面登录</h1><form method="post" action="${escapeHtml('/fixture-login' + entryPath(target).slice('/enter'.length))}"><button type="submit">登录测试账号</button></form>`,
        });
        if (holdLogin) return html(res, { title: '等待测试登录', body: '<h1>等待测试登录</h1>' });
        for (const [key, value] of tickets) if (value.expiresAt <= now()) tickets.delete(key);
        const ticket = randomUUID();
        tickets.set(ticket, { expiresAt: now() + ticketTtlMs, desktopId: target });
        const action = workspaceOrigin + '/_worka/enter';
        return html(res, {
          title: '正在进入合成云桌面', formOrigin: workspaceOrigin,
          body: `<h1>正在进入合成云桌面</h1><p id="entry-status">等待桌面准备</p><form id="entry-form" method="post" action="${escapeHtml(action)}"><input type="hidden" name="ticket" value="${escapeHtml(ticket)}"><input type="hidden" name="desktop" value="${escapeHtml(target)}"></form>`,
          script: `(async () => { try { if (!window.workaCloudEntry || typeof window.workaCloudEntry.prepare !== 'function') throw new Error('preload unavailable'); await window.workaCloudEntry.prepare({origin:${scriptJson(workspaceOrigin)}}); document.getElementById('entry-form').submit(); } catch { document.getElementById('entry-status').textContent = '桌面入口尚未准备好'; document.body.dataset.entryFailed = 'true'; } })();`,
        });
      }
      return send(res, 404, 'Not found');
    }

    if (req.method === 'POST' && url.pathname === '/_worka/enter') {
      if (url.search || req.headers.origin !== portalOrigin) return send(res, 403, 'Invalid synthetic entry');
      const form = await readForm(req);
      if (!form || form.getAll('ticket').length !== 1 || form.getAll('desktop').length !== 1
        || [...form.keys()].some(key => !['ticket', 'desktop'].includes(key))) return send(res, 400, 'Invalid synthetic entry form');
      const target = form.get('desktop');
      if (!validDesktop(target)) return send(res, 400, 'Invalid public desktop target');
      const ticket = form.get('ticket');
      const pending = tickets.get(ticket);
      tickets.delete(ticket);
      if (!pending || pending.expiresAt <= now() || pending.desktopId !== target) return send(res, 401, 'Synthetic entry expired or consumed');
      stats.entries++;
      return send(res, 303, '', { location: workbenchPath(target), 'set-cookie': persistentCookie(cookieNames.access, access) });
    }
    if (req.method === 'GET' && url.pathname === '/workbench/') {
      const target = parseTarget(url);
      if (!target) return send(res, 400, 'Invalid public desktop target');
      if (cookie.get(cookieNames.access) !== access) return send(res, 401, 'Synthetic workspace authorization required');
      return html(res, {
        title: '合成云桌面', body: `<h1>合成云桌面</h1><main id="fixture-desktop" data-desktop="${escapeHtml(target)}">${escapeHtml(target)}</main>`,
        // Match the product: HttpOnly, path-scoped, Strict, and SESSION-only.
        cookies: [`${cookieNames.workbenchSession}=${workbenchSession}; Path=/workbench; HttpOnly; SameSite=Strict`],
      });
    }
    if (req.method === 'POST' && url.pathname === '/workbench/desktops') stats.creates++;
    if (req.method === 'GET' && url.pathname === '/workbench/desktops' && !url.search) {
      stats.catalogReads++;
      if (cookie.get(cookieNames.access) !== access || cookie.get(cookieNames.workbenchSession) !== workbenchSession) return send(res, 401, 'Synthetic workbench session required');
      return json(res, 200, {
        desktopProtocolVersion: 1, instanceId,
        desktops: [
          { id: desktopId, name: '合成云桌面', archived: false },
          { id: extraDesktopId, name: '另一个合成桌面', archived: false },
        ],
      });
    }
    return send(res, 404, 'Not found');
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fixture failed to bind IPv4 loopback');
  portalOrigin = `http://${portalHostname}:${address.port}`;
  workspaceOrigin = `http://${workspaceHostname}:${address.port}`;
  const source = Object.freeze({
    id: `cloud-${workspaceId}`, name: '合成云端', kind: 'cloud',
    origin: workspaceOrigin, entryUrl: `${portalOrigin}/enter?workspace=${workspaceId}`,
  });
  return {
    portalOrigin, workspaceOrigin, workspaceId, desktopId, source, stats, reset,
    setHoldLogin(value) { holdLogin = Boolean(value); },
    async close() {
      server.closeAllConnections();
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}
