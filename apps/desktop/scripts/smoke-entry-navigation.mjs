/** Four bounded entry cases in a NEW isolated Electron app. Never opens Chrome. */
import { _electron as electron } from 'playwright';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { cookieNames, startEntryFixture } from '../tests/entry-fixture-server.mjs';

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), '..'), repo = resolve(desktop, '../..');
if (process.platform !== 'darwin') throw new Error('The real Electron entry acceptance must run on macOS. Build/server tests can run separately.');
if (process.argv.includes('--packaged')) throw new Error('Entry acceptance only launches its temporary test-built app, never an installed or packaged Worka.app.');
const runtime = await realpath(join(desktop, '.runtime')).catch(() => { throw new Error('Prepare this checkout’s dedicated apps/desktop/.runtime first. Do not use the installed Worka.app runtime.'); });
const withinRepo = relative(repo, runtime);
if (withinRepo.startsWith('..' + sep) || withinRepo === '..') throw new Error('The prepared runtime must be inside this isolated source checkout.');
const executable = join(desktop, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
const bun = join(runtime, 'bin/bun');
await access(executable, constants.X_OK); await access(bun, constants.X_OK);
await access(join(desktop, 'dist/tray.png'));

async function treeDigests(path) {
  const result = {};
  async function visit(directory, prefix = '') {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const key = prefix + entry.name, file = join(directory, entry.name);
      if (entry.isDirectory()) await visit(file, key + '/');
      else if (entry.isFile()) result[key] = createHash('sha256').update(await readFile(file)).digest('hex');
      else throw new Error('Unexpected symlink in prepared Worka browser snapshot');
    }
  }
  await visit(path); return result;
}
// A new shell over an old Worka snapshot is not a current-source acceptance run.
const sourcePlugin = createHash('sha256').update(await readFile(join(repo, 'dist/plugin.js'))).digest('hex');
assert.equal(createHash('sha256').update(await readFile(join(runtime, 'worka/dist/plugin.js'))).digest('hex'), sourcePlugin, 'Dedicated runtime contains stale Worka. Rebuild/prepare it from this checkout before testing.');
assert.deepEqual(await treeDigests(join(runtime, 'worka/dist/web')), await treeDigests(join(repo, 'dist/web')), 'Dedicated runtime browser assets do not match the tested source build');

const root = await mkdtemp(join(tmpdir(), 'worka-entry-acceptance-'));
const data = join(root, 'data'), home = join(root, 'home');
for (const directory of [data, home, join(home, 'codex'), join(home, 'claude'), join(root, 'tmp')]) await mkdir(directory, { recursive: true });
await writeFile(join(data, 'language.json'), JSON.stringify({ preference: 'zh-CN' }), { mode: 0o600 });
const fixture = await startEntryFixture();
const report = { version: 1, testOnly: true, root, sourcePlugin, phase: 'build', cases: [], cookiePreflight: [], windows: [], errors: [], scope: 'Real Electron main/preload/IPC/window/session.fetch and HTTP cookie jar; synthetic authentication and exact test-build-only loopback origins. Not production TLS/Secure/__Host, real account, payment, or model acceptance.' };
let application, main;
console.log('ENTRY_QA_ROOT', root);
const timer = (ms, message) => { let timeout; return { promise: new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error(message)), ms); }), stop: () => clearTimeout(timeout) }; };
async function bounded(promise, label, ms = 30_000) { const limit = timer(ms, label + ' timed out'); try { return await Promise.race([promise, limit.promise]); } finally { limit.stop(); } }
const environment = { HOME: home, CODEX_HOME: join(home, 'codex'), CLAUDE_CONFIG_DIR: join(home, 'claude'), WORKA_DESKTOP_DATA_DIR: data, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: join(root, 'tmp'), LANG: 'zh_CN.UTF-8' };
let appPath;
async function launch() {
  application = await bounded(electron.launch({ executablePath: executable, args: [appPath], env: environment, timeout: 90_000 }), 'isolated Electron launch', 100_000);
  main = await application.firstWindow(); main.setDefaultTimeout(30_000);
  main.on('pageerror', error => report.errors.push(String(error.message).slice(0, 500)));
  const isolation = await application.evaluate(({ app }) => ({ userData: app.getPath('userData'), sessionData: app.getPath('sessionData'), documents: app.getPath('documents'), packaged: app.isPackaged }));
  assert.equal(isolation.userData, data); assert.equal(isolation.sessionData, join(data, 'electron-session')); assert.equal(isolation.documents, join(data, 'documents')); assert.equal(isolation.packaged, false);
  report.windows.push({ phase: report.phase, isolation });
}
async function closeApp() {
  const app = application;
  if (!app) return;
  const child = app.process();
  try { await bounded(app.close(), 'isolated Electron shutdown', 25_000); application = undefined; }
  catch (error) {
    // Only this runner's exact child PID, never app names, host ports or another app.
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill('SIGTERM');
      await bounded(exited, 'isolated Electron child exit after SIGTERM', 5_000);
    }
    application = undefined;
    throw error;
  }
}
async function nativeJson(url) {
  return application.evaluate(async ({ session }, address) => { const response = await session.defaultSession.fetch(address, { credentials: 'include', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15_000) }); return { status: response.status, body: await response.json().catch(() => null) }; }, url);
}
async function cookieMetadata() {
  return application.evaluate(async ({ session }, origins) => {
    const result = [];
    for (const origin of origins) for (const cookie of await session.defaultSession.cookies.get({ url: origin })) result.push({ origin, name: cookie.name, domain: cookie.domain, hostOnly: cookie.hostOnly, httpOnly: cookie.httpOnly, secure: cookie.secure, session: cookie.session, path: cookie.path });
    return result;
  }, [fixture.portalOrigin, fixture.workspaceOrigin + '/workbench/']);
}
async function requestOwner(method, input = {}) {
  return main.evaluate(async ({ method, input }) => {
    if (!window.workaOwner) throw new Error('Real owner preload missing');
    return window.workaOwner.request({ version: 1, requestId: crypto.randomUUID(), method, input });
  }, { method, input });
}
function requireReply(reply) { assert.equal(reply?.ok, true, reply?.error?.message ?? 'Owner reply missing'); return reply.data; }
async function registry() { return JSON.parse(await readFile(join(data, 'desktop-sources.json'), 'utf8')); }
async function waitForCurrent() {
  const end = Date.now() + 10_000;
  while (Date.now() < end) { const state = await registry().catch(() => null); if (state?.current?.connectionId === fixture.source.id && state.current.desktopId === fixture.desktopId) return state; await new Promise(resolve => setTimeout(resolve, 50)); }
  throw new Error('Completed desktop target was not persisted');
}

try {
  // The helper produces a separate app. No build transform enters release output.
  const output = execFileSync(bun, [join(desktop, 'tests/entry-fixture-build.ts'), '--directory', join(root, 'app'), '--portal', fixture.portalOrigin, '--workspace', fixture.workspaceOrigin, '--runtime', runtime], { cwd: repo, encoding: 'utf8', timeout: 90_000, maxBuffer: 4 * 1024 * 1024 });
  const build = JSON.parse(output.trim().split('\n').at(-1)); appPath = build.appPath; report.build = build.manifest;
  report.phase = 'cookie-preflight'; await launch();
  await main.waitForURL(url => url.hostname === '127.0.0.1' && url.pathname === '/workbench/', { timeout: 90_000 });
  assert.notEqual(new URL(main.url()).port, '57081');
  const probeNames = [cookieNames.portalProbe, cookieNames.workspaceProbe];
  for (const [index, origin] of [fixture.portalOrigin, fixture.workspaceOrigin].entries()) {
    assert.equal((await nativeJson(origin + '/probe-before')).status, 401);
    const observed = await bounded(application.evaluate(async ({ BrowserWindow, session }, { origin, name }) => {
      const window = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false } });
      try {
        await window.loadURL(origin + '/probe-set');
        const visible = await window.webContents.executeJavaScript('document.cookie');
        const response = await session.defaultSession.fetch(origin + '/probe-after', { credentials: 'include', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15_000) });
        const cookie = (await session.defaultSession.cookies.get({ url: origin, name }))[0];
        return { status: response.status, body: await response.json(), documentCookie: visible, cookie: cookie && { name: cookie.name, hostOnly: cookie.hostOnly, httpOnly: cookie.httpOnly, session: cookie.session, domain: cookie.domain } };
      } finally { window.destroy(); }
    }, { origin, name: probeNames[index] }), 'real HTTP cookie preflight');
    assert.equal(observed.status, 200); assert.equal(observed.body.ownCookie, true); assert.equal(observed.body.otherCookie, false);
    assert.equal(observed.documentCookie, ''); assert.equal(observed.cookie?.hostOnly, true); assert.equal(observed.cookie?.httpOnly, true); assert.equal(observed.cookie?.session, false);
    report.cookiePreflight.push({ origin, ...observed, documentCookie: '<empty>' });
  }
  for (const origin of [fixture.portalOrigin, fixture.workspaceOrigin]) { const check = await nativeJson(origin + '/probe-after'); assert.equal(check.status, 200); assert.equal(check.body.otherCookie, false); }
  assert.equal((await nativeJson(fixture.portalOrigin + '/api/desktop-sources')).status, 401);
  assert.equal((await nativeJson(fixture.workspaceOrigin + '/workbench/desktops')).status, 401);
  console.log('ENTRY_COOKIE_PREFLIGHT_PASS');

  report.phase = 'cloud-login';
  assert.equal(await main.getByRole('dialog', { name: '模型接入', exact: true }).count(), 0);
  const authWindow = application.waitForEvent('window', { timeout: 30_000 });
  await main.getByRole('button', { name: /使用云端/ }).click();
  const auth = await authWindow; await auth.waitForURL(url => url.origin === fixture.portalOrigin && url.pathname === '/enter');
  const authBridges = await auth.evaluate(() => ({ cloud: !!window.workaCloudEntry, owner: !!window.workaOwner, desktop: !!window.workaDesktop }));
  assert.deepEqual(authBridges, { cloud: true, owner: false, desktop: false });
  await auth.getByRole('button', { name: '登录测试账号', exact: true }).click();
  await main.waitForURL(url => url.origin === fixture.workspaceOrigin && url.pathname === '/workbench/' && url.searchParams.get('desktop') === fixture.desktopId);
  await main.getByRole('heading', { name: '合成云桌面', exact: true }).waitFor();
  const cloudBridges = await main.evaluate(() => ({ owner: !!window.workaOwner, desktop: !!window.workaDesktop, cloud: !!window.workaCloudEntry, selected: window.__WORKA_OWNER_CLIENT__, visibleCookie: document.cookie }));
  assert.equal(cloudBridges.owner, true); assert.equal(cloudBridges.desktop, false); assert.equal(cloudBridges.cloud, false); assert.equal(cloudBridges.visibleCookie, '');
  assert.equal(cloudBridges.selected.connectionId, fixture.source.id); assert.equal(cloudBridges.selected.desktopId, fixture.desktopId);
  const metadata = await cookieMetadata();
  for (const name of [cookieNames.account, cookieNames.access, cookieNames.workbenchSession]) { const cookie = metadata.find(row => row.name === name); assert.ok(cookie); assert.equal(cookie.hostOnly, true); assert.equal(cookie.httpOnly, true); }
  assert.equal(metadata.find(row => row.name === cookieNames.workbenchSession).session, true);
  const firstRegistry = await waitForCurrent();
  await main.screenshot({ path: join(root, 'cloud-entry.png') });
  report.cases.push({ name: 'cloud-login', passed: true, current: firstRegistry.current, cookies: metadata });
  console.log('ENTRY_CLOUD_LOGIN_PASS');

  report.phase = 'cancel-preserves-document'; fixture.setHoldLogin(true);
  const before = main.url(), marker = 'entry-fixture-original-document';
  const pendingAuth = application.waitForEvent('window', { timeout: 30_000 });
  await main.evaluate(marker => { window.__entryQaMarker = marker; window.__entryQaConnectOutcome = undefined; void window.workaOwner.request({ version: 1, requestId: crypto.randomUUID(), method: 'connections.connect', input: { kind: 'cloud' } }).then(result => { window.__entryQaConnectOutcome = result; }, () => { window.__entryQaConnectOutcome = { transportRejected: true }; }); }, marker);
  const cancelledAuth = await pendingAuth; await cancelledAuth.getByRole('heading', { name: '等待测试登录', exact: true }).waitFor();
  await cancelledAuth.close();
  await main.waitForFunction(() => window.__entryQaConnectOutcome !== undefined);
  const cancelled = await main.evaluate(() => window.__entryQaConnectOutcome);
  assert.equal(cancelled?.ok, false, 'Cancellation must resolve the owner RPC, not reject transport or leave it pending');
  assert.equal(cancelled.error?.message, '连接已取消');
  assert.equal(main.url(), before); assert.equal(await main.evaluate(() => window.__entryQaMarker), marker);
  assert.deepEqual((await registry()).current, firstRegistry.current);
  fixture.setHoldLogin(false); report.cases.push({ name: 'cancel-preserves-document', passed: true }); console.log('ENTRY_CANCEL_PASS');

  report.phase = 'restart-restores-target';
  const logins = fixture.stats.logins;
  report.firstLaunchGuard = await application.evaluate(() => globalThis.__workaEntryQA);
  assert.deepEqual(report.firstLaunchGuard.externalOpens, []); assert.deepEqual(report.firstLaunchGuard.blockedRequests, []);
  await closeApp(); await launch();
  await main.waitForURL(url => url.origin === fixture.workspaceOrigin && url.pathname === '/workbench/' && url.searchParams.get('desktop') === fixture.desktopId, { timeout: 90_000 });
  await main.getByRole('heading', { name: '合成云桌面', exact: true }).waitFor();
  assert.equal(fixture.stats.logins, logins, 'Restart unexpectedly required another account login');
  assert.deepEqual((await waitForCurrent()).current, firstRegistry.current);
  report.cases.push({ name: 'restart-restores-target', passed: true, cookies: await cookieMetadata() }); console.log('ENTRY_RESTART_PASS');

  report.phase = 'new-source-catalog';
  const connections = requireReply(await requestOwner('connections.list'));
  assert.equal(connections.find(row => row.id === 'local')?.status, 'online', 'Fresh private-host cookie was not re-established after cloud restore');
  assert.equal(connections.find(row => row.id === fixture.source.id)?.kind, 'cloud'); assert.equal(connections.find(row => row.id === fixture.source.id)?.status, 'online');
  const catalog = requireReply(await requestOwner('desktops.list', { connectionId: fixture.source.id }));
  assert.equal(catalog.instanceId, 'fixture-instance-1'); assert.ok(catalog.desktops.some(row => row.id === fixture.desktopId));
  const saved = await registry(), allowedFields = new Set(['id', 'name', 'kind', 'origin', 'entryUrl', 'instanceId']);
  assert.equal(saved.sources.length, 1); assert.ok(saved.sources.every(source => Object.keys(source).every(key => allowedFields.has(key))));
  for (const origin of [fixture.portalOrigin, fixture.workspaceOrigin]) { const probe = await nativeJson(origin + '/probe-after'); assert.equal(probe.status, 200); assert.equal(probe.body.otherCookie, false); }
  assert.equal(fixture.stats.creates, 0); assert.deepEqual(fixture.stats.violations, []);
  const guard = await application.evaluate(() => globalThis.__workaEntryQA);
  assert.deepEqual(guard.externalOpens, []); assert.deepEqual(guard.blockedRequests, []);
  report.cases.push({ name: 'new-source-catalog', passed: true, connections, catalog }); report.guard = guard;
  console.log('ENTRY_CATALOG_PASS'); report.phase = 'complete'; report.passed = true;
} catch (error) {
  report.passed = false; report.failure = { phase: report.phase, message: String(error?.message ?? error).slice(0, 1500) };
  console.error('ENTRY_QA_FAILED', report.failure.phase, report.failure.message);
  process.exitCode = 1;
} finally {
  fixture.setHoldLogin(false);
  try { await closeApp(); } catch (error) { report.passed = false; report.cleanupError = String(error?.message ?? error).slice(0, 500); process.exitCode = 1; }
  report.fixture = fixture.stats; await fixture.close();
  await writeFile(join(root, 'result.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
  console.log('ENTRY_QA_RESULT', join(root, 'result.json'));
}
