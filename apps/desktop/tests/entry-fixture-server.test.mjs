/**
 * Node HTTP contract tests only. Manually supplied Host/Cookie headers prove
 * server behavior, NOT Chromium DNS resolution, cookie isolation, or preload IPC.
 * The separate Electron acceptance runner owns those browser assertions.
 */
import assert from 'node:assert/strict';
import { request } from 'node:http';
import test from 'node:test';
import {
  startEntryFixture, workspaceId, desktopId, extraDesktopId, instanceId,
  portalHostname, workspaceHostname, ticketTtlMs, cookieNames,
} from './entry-fixture-server.mjs';

async function setup(t, options) {
  const fixture = await startEntryFixture(options);
  t.after(() => fixture.close());
  return fixture;
}
function http(fixture, origin, path, { method = 'GET', cookie, form, headers = {} } = {}) {
  const url = new URL(origin);
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port: new URL(fixture.portalOrigin).port, method, path,
      headers: { Host: url.host, ...(cookie ? { Cookie: cookie } : {}),
        ...(form !== undefined ? { 'content-type': 'application/x-www-form-urlencoded',
          'content-length': Buffer.byteLength(form) } : {}), ...headers },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8'),
      }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(form);
  });
}
function issuedCookie(response, name) {
  const values = response.headers['set-cookie'] ?? [];
  const match = values.find(value => value.startsWith(name + '='));
  assert.ok(Boolean(match), `HTTP response must set ${name}`);
  return match;
}
const pair = value => value.split(';', 1)[0];
function attributes(value) {
  return Object.fromEntries(value.split(';').slice(1).map(part => {
    const [key, ...rest] = part.trim().split('=');
    return [key.toLowerCase(), rest.length ? rest.join('=') : true];
  }));
}
async function login(fixture, target = desktopId) {
  const response = await http(fixture, fixture.portalOrigin,
    `/fixture-login?workspace=${workspaceId}&desktop=${encodeURIComponent(target)}`, {
      method: 'POST', form: '', headers: { Origin: fixture.portalOrigin },
    });
  assert.equal(response.status, 303);
  return { account: pair(issuedCookie(response, cookieNames.account)), response };
}
function ticketFrom(response) {
  assert.equal(response.status, 200);
  const ticket = response.body.match(/name="ticket" value="([a-f0-9-]+)"/)?.[1];
  assert.ok(Boolean(ticket), 'Authenticated entry must include a hidden ticket');
  return ticket;
}
async function enter(fixture, account, target = desktopId) {
  const page = await http(fixture, fixture.portalOrigin,
    `/enter?workspace=${workspaceId}&desktop=${encodeURIComponent(target)}`, { cookie: account });
  return { page, ticket: ticketFrom(page) };
}
async function redeem(fixture, ticket, target = desktopId, options = {}) {
  return http(fixture, fixture.workspaceOrigin, '/_worka/enter', {
    method: 'POST', form: new URLSearchParams({ ticket, desktop: target }).toString(),
    headers: { Origin: fixture.portalOrigin }, ...options,
  });
}
async function authorize(fixture, target = desktopId) {
  const { account } = await login(fixture, target);
  const { ticket } = await enter(fixture, account, target);
  const exchange = await redeem(fixture, ticket, target);
  assert.equal(exchange.status, 303);
  const access = pair(issuedCookie(exchange, cookieNames.access));
  const document = await http(fixture, fixture.workspaceOrigin, exchange.headers.location, { cookie: access });
  const session = pair(issuedCookie(document, cookieNames.workbenchSession));
  return { account, access, session, document };
}

test('fixture binds IPv4 loopback with exact, separate synthetic host authorities', async t => {
  const fixture = await setup(t);
  assert.equal(new URL(fixture.portalOrigin).hostname, portalHostname);
  assert.equal(new URL(fixture.workspaceOrigin).hostname, workspaceHostname);
  assert.equal(new URL(fixture.portalOrigin).port, new URL(fixture.workspaceOrigin).port);
  assert.ok(Number(new URL(fixture.portalOrigin).port) > 0);
  assert.equal(fixture.workspaceId, workspaceId);
  assert.equal(fixture.desktopId, desktopId);
  for (const host of ['127.0.0.1', 'localhost', portalHostname,
    portalHostname + '.evil.invalid:' + new URL(fixture.portalOrigin).port,
    'CLOUD.worka-fixture.localhost:' + new URL(fixture.portalOrigin).port,
    `${workspaceId}.evil.invalid:${new URL(fixture.portalOrigin).port}`]) {
    const response = await http(fixture, fixture.portalOrigin, '/enter', { headers: { Host: host } });
    assert.equal(response.status, 421);
    assert.equal(response.headers['set-cookie'], undefined);
  }
  assert.equal((await http(fixture, fixture.portalOrigin, '/no-such-route')).status, 404);
  assert.equal((await http(fixture, fixture.workspaceOrigin, '/fixture-login')).status, 404);
  assert.equal((await http(fixture, fixture.portalOrigin, '/workbench/desktops')).status, 404);
  assert.equal((await http(fixture, fixture.workspaceOrigin, '/api/desktop-sources')).status, 404);
  assert.equal((await http(fixture, fixture.portalOrigin, '//evil.invalid/enter')).status, 400);
});

test('portal directory requires real synthetic account cookie and returns matching public source metadata', async t => {
  const fixture = await setup(t);
  assert.equal((await http(fixture, fixture.portalOrigin, '/api/desktop-sources')).status, 401);
  assert.equal((await http(fixture, fixture.portalOrigin, '/api/desktop-sources', {
    cookie: `${cookieNames.account}=incorrect`,
  })).status, 401);
  const page = await http(fixture, fixture.portalOrigin, '/enter');
  assert.equal(page.status, 200);
  assert.match(page.body, /登录测试账号/);
  assert.match(page.body, /method="post"/);
  assert.equal(page.headers['set-cookie'], undefined);
  const { account, response } = await login(fixture);
  assert.deepEqual(attributes(issuedCookie(response, cookieNames.account)), {
    path: '/', httponly: true, samesite: 'Lax', 'max-age': '3600',
  });
  assert.equal(response.headers.location, `/enter?workspace=${workspaceId}&desktop=${desktopId}`);
  const directory = await http(fixture, fixture.portalOrigin, '/api/desktop-sources', { cookie: account });
  assert.equal(directory.status, 200);
  assert.deepEqual(JSON.parse(directory.body), {
    version: 1, sources: [{
      id: `cloud-${workspaceId}`, name: '合成云端', kind: 'cloud', origin: fixture.workspaceOrigin,
      entryUrl: `${fixture.portalOrigin}/enter?workspace=${workspaceId}`,
    }], checkoutOrigins: [],
  });
  assert.deepEqual(JSON.parse(directory.body).sources[0], fixture.source);
  const duplicate = await http(fixture, fixture.portalOrigin, '/api/desktop-sources', { cookie: account + '; ' + account });
  assert.equal(duplicate.status, 401);
});

test('entry awaits the real preload bridge and carries a one-use ticket in the form body only', async t => {
  const fixture = await setup(t);
  const { account } = await login(fixture);
  const { page, ticket } = await enter(fixture, account);
  assert.match(page.body, /await window\.workaCloudEntry\.prepare\(\{origin:/);
  assert.match(page.body, /await window\.workaCloudEntry\.prepare[\s\S]*document\.getElementById\('entry-form'\)\.submit\(\)/);
  assert.doesNotMatch(page.body, /window\.(?:workaOwner|workaCloudEntry)\s*=/);
  assert.ok(!page.body.match(/action="([^"]*)"/)?.[1].includes(ticket), 'Ticket must not appear in form URL');
  assert.ok(page.body.includes(`action="${fixture.workspaceOrigin}/_worka/enter"`));
  assert.ok(page.body.includes(`name="desktop" value="${desktopId}"`));
  assert.equal(page.headers['set-cookie'], undefined);
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.equal(page.headers['referrer-policy'], 'strict-origin');
  assert.match(page.headers['content-security-policy'], /default-src 'none'/);
  assert.match(page.headers['content-security-policy'], /script-src 'nonce-[A-Za-z0-9+/]+'/);
  assert.ok(page.headers['content-security-policy'].includes('form-action ' + fixture.workspaceOrigin));
  assert.doesNotMatch(page.headers['content-security-policy'], /unsafe-inline|unsafe-eval|\*/);
  const getAttempt = await http(fixture, fixture.workspaceOrigin, '/_worka/enter?ticket=' + ticket);
  assert.equal(getAttempt.status, 404);
  const exchange = await redeem(fixture, ticket);
  assert.equal(exchange.status, 303);
  assert.equal(exchange.headers.location, '/workbench/?desktop=' + desktopId);
  assert.ok(!exchange.headers.location.includes(ticket), 'Redirect must not include ticket');
  assert.deepEqual(attributes(issuedCookie(exchange, cookieNames.access)), {
    path: '/', httponly: true, samesite: 'Lax', 'max-age': '3600',
  });
  const replay = await redeem(fixture, ticket);
  assert.equal(replay.status, 401);
  assert.equal(replay.headers['set-cookie'], undefined);
});

test('workspace directory requires access plus path-scoped Strict SESSION cookie issued by the document', async t => {
  const fixture = await setup(t);
  assert.equal((await http(fixture, fixture.workspaceOrigin, '/workbench/desktops')).status, 401);
  assert.equal((await http(fixture, fixture.workspaceOrigin, '/workbench/')).status, 401);
  const { account } = await login(fixture);
  const { ticket } = await enter(fixture, account);
  const exchange = await redeem(fixture, ticket);
  const access = pair(issuedCookie(exchange, cookieNames.access));
  assert.equal((await http(fixture, fixture.workspaceOrigin, '/workbench/desktops', { cookie: access })).status, 401);
  const document = await http(fixture, fixture.workspaceOrigin, exchange.headers.location, { cookie: access });
  assert.equal(document.status, 200);
  assert.match(document.body, /<h1>合成云桌面<\/h1>/);
  assert.ok(document.body.includes(`data-desktop="${desktopId}"`));
  const sessionHeader = issuedCookie(document, cookieNames.workbenchSession);
  assert.deepEqual(attributes(sessionHeader), { path: '/workbench', httponly: true, samesite: 'Strict' });
  const session = pair(sessionHeader);
  assert.equal((await http(fixture, fixture.workspaceOrigin, '/workbench/desktops', { cookie: session })).status, 401);
  const directory = await http(fixture, fixture.workspaceOrigin, '/workbench/desktops', { cookie: access + '; ' + session });
  assert.equal(directory.status, 200);
  assert.deepEqual(JSON.parse(directory.body), {
    desktopProtocolVersion: 1, instanceId,
    desktops: [
      { id: desktopId, name: '合成云桌面', archived: false },
      { id: extraDesktopId, name: '另一个合成桌面', archived: false },
    ],
  });
});

test('tickets expire and are bound to the public target with no query or cross-origin redemption', async t => {
  let time = 1_000;
  const fixture = await setup(t, { now: () => time });
  const { account } = await login(fixture);
  const expired = await enter(fixture, account);
  time += ticketTtlMs;
  assert.equal((await redeem(fixture, expired.ticket)).status, 401);
  const mismatched = await enter(fixture, account);
  assert.equal((await redeem(fixture, mismatched.ticket, extraDesktopId)).status, 401);
  assert.equal((await redeem(fixture, mismatched.ticket)).status, 401);
  const valid = await enter(fixture, account);
  assert.equal((await redeem(fixture, valid.ticket, desktopId, { headers: { Origin: 'https://evil.invalid' } })).status, 403);
  assert.equal((await http(fixture, fixture.workspaceOrigin, '/_worka/enter?ticket=' + valid.ticket, {
    method: 'POST', form: '', headers: { Origin: fixture.portalOrigin },
  })).status, 403);
  assert.equal((await redeem(fixture, valid.ticket, desktopId, { form: `ticket=${valid.ticket}&ticket=${valid.ticket}&desktop=${desktopId}` })).status, 400);
  assert.equal((await redeem(fixture, valid.ticket)).status, 303);
  const concurrent = await enter(fixture, account);
  const attempts = await Promise.all([redeem(fixture, concurrent.ticket), redeem(fixture, concurrent.ticket)]);
  assert.deepEqual(attempts.map(response => response.status).sort(), [303, 401]);
});

test('login validates its exact origin, query, and empty synthetic form without accepting credentials', async t => {
  const fixture = await setup(t);
  for (const origin of [undefined, 'null', fixture.workspaceOrigin, 'https://evil.invalid']) {
    const result = await http(fixture, fixture.portalOrigin, '/fixture-login', {
      method: 'POST', form: '', headers: origin ? { Origin: origin } : {},
    });
    assert.equal(result.status, 403);
    assert.equal(result.headers['set-cookie'], undefined);
  }
  assert.equal((await http(fixture, fixture.portalOrigin, '/fixture-login', {
    method: 'POST', form: 'username=unneeded', headers: { Origin: fixture.portalOrigin },
  })).status, 400);
  for (const query of ['workspace=wrong', 'workspace=' + workspaceId + '&workspace=' + workspaceId,
    'desktop=one&desktop=two', 'desktop=%00', 'ticket=unwanted']) {
    assert.equal((await http(fixture, fixture.portalOrigin, '/enter?' + query)).status, 400);
  }
});

test('hold-login leaves an authenticated window open without issuing a ticket, then resumes normally', async t => {
  const fixture = await setup(t);
  const { account } = await login(fixture);
  fixture.setHoldLogin(true);
  const waiting = await http(fixture, fixture.portalOrigin, '/enter', { cookie: account });
  assert.equal(waiting.status, 200);
  assert.match(waiting.body, /等待测试登录/);
  assert.doesNotMatch(waiting.body, /<form|<script|name="ticket"|workaCloudEntry/);
  fixture.setHoldLogin(false);
  assert.ok((await enter(fixture, account)).ticket);
});

test('all public desktop markup is escaped and is retained across login and entry', async t => {
  const fixture = await setup(t);
  const target = 'public-<img src=x onerror="boom">&\' desktop';
  const before = await http(fixture, fixture.portalOrigin, '/enter?desktop=' + encodeURIComponent(target));
  assert.doesNotMatch(before.body, /<img/);
  const { account, response } = await login(fixture, target);
  assert.equal(new URL(response.headers.location, fixture.portalOrigin).searchParams.get('desktop'), target);
  const { ticket, page } = await enter(fixture, account, target);
  assert.doesNotMatch(page.body, /<img/);
  const exchange = await redeem(fixture, ticket, target);
  assert.equal(exchange.status, 303);
  assert.equal(new URL(exchange.headers.location, fixture.workspaceOrigin).searchParams.get('desktop'), target);
  const document = await http(fixture, fixture.workspaceOrigin, exchange.headers.location, {
    cookie: pair(issuedCookie(exchange, cookieNames.access)),
  });
  assert.equal(document.status, 200);
  assert.doesNotMatch(document.body, /<img/);
  assert.match(document.body, /&lt;img src=x onerror=&quot;boom&quot;&gt;&amp;&#39; desktop/);
});

test('HTTP cookie preflight issues different host-only HttpOnly probes and rejects foreign cookies', async t => {
  const fixture = await setup(t);
  const origins = [fixture.portalOrigin, fixture.workspaceOrigin];
  const names = [cookieNames.portalProbe, cookieNames.workspaceProbe];
  const probeCookies = [];
  for (const [index, origin] of origins.entries()) {
    const before = await http(fixture, origin, '/probe-before');
    assert.equal(before.status, 401);
    assert.deepEqual(JSON.parse(before.body), { origin: index === 0 ? 'portal' : 'workspace', ownCookie: false, otherCookie: false });
    const issued = await http(fixture, origin, '/probe-set');
    assert.equal(issued.status, 200);
    assert.match(issued.headers['content-type'], /^text\/html/);
    const header = issuedCookie(issued, names[index]);
    assert.deepEqual(attributes(header), { path: '/', httponly: true, samesite: 'Lax', 'max-age': '3600' });
    probeCookies.push(pair(header));
  }
  const authorization = await authorize(fixture);
  for (const [index, origin] of origins.entries()) {
    const foreignAuth = index === 0 ? authorization.access + '; ' + authorization.session : authorization.account;
    const contaminated = await http(fixture, origin, '/probe-after', { cookie: probeCookies[index] + '; ' + foreignAuth });
    assert.equal(contaminated.status, 401);
    assert.equal(JSON.parse(contaminated.body).otherCookie, true);
    const after = await http(fixture, origin, '/probe-after', { cookie: probeCookies[index] });
    assert.equal(after.status, 200);
    assert.deepEqual(JSON.parse(after.body), { origin: index === 0 ? 'portal' : 'workspace', ownCookie: true, otherCookie: false });
    const foreign = await http(fixture, origin, '/probe-after', { cookie: probeCookies[1 - index] });
    assert.equal(foreign.status, 401);
    assert.deepEqual(JSON.parse(foreign.body), { origin: index === 0 ? 'portal' : 'workspace', ownCookie: false, otherCookie: true });
    assert.equal((await http(fixture, origin, '/probe-after', { cookie: probeCookies.join('; ') })).status, 401);
    const document = await http(fixture, origin, '/probe-document', { cookie: probeCookies[index] });
    assert.equal(document.status, 200);
    assert.match(document.body, /document\.cookie/);
    assert.ok(probeCookies.every(value => !document.body.includes(value.split('=')[1])), 'Probe document never includes cookie values');
  }
});

test('stats retain only route metadata and cookie-name booleans; reset revokes previous synthetic sessions', async t => {
  const fixture = await setup(t);
  const { account, access, session } = await authorize(fixture);
  await http(fixture, fixture.portalOrigin, '/unrecognized-sensitive-value?ticket=hidden-value', { cookie: account });
  const evidence = JSON.stringify(fixture.stats);
  for (const cookie of [account, access, session]) {
    assert.ok(!evidence.includes(cookie.split('=')[1]), 'Stats must never contain cookie values');
  }
  assert.doesNotMatch(evidence, /unrecognized-sensitive-value|hidden-value|ticket|expiresAt/);
  assert.ok(fixture.stats.requests.length > 0);
  for (const entry of fixture.stats.requests) {
    assert.deepEqual(Object.keys(entry).sort(), ['cookies', 'method', 'origin', 'route', 'status']);
    assert.ok(Object.values(entry.cookies).every(value => typeof value === 'boolean'));
    assert.deepEqual(Object.keys(entry.cookies).sort(), Object.values(cookieNames).sort());
  }
  assert.equal(fixture.stats.logins, 1);
  assert.equal(fixture.stats.entries, 1);
  assert.equal(fixture.stats.catalogReads, 0);
  assert.equal(fixture.stats.creates, 0);
  assert.deepEqual(fixture.stats.violations, []);
  fixture.reset();
  assert.deepEqual(fixture.stats, { logins: 0, entries: 0, catalogReads: 0, creates: 0, violations: [], requests: [] });
  assert.equal((await http(fixture, fixture.portalOrigin, '/api/desktop-sources', { cookie: account })).status, 401);
  assert.equal((await http(fixture, fixture.workspaceOrigin, '/workbench/desktops', { cookie: access + '; ' + session })).status, 401);
});
