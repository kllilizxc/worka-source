/** Packaged-App first-use check in an empty HOME. Model requests require --message. */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { _electron as electron } from 'playwright';

const argument = name => process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3);
assert.ok(argument('app') && argument('provider'), 'Supply --app=/path/App.app --provider=route');
const appBundle = resolve(argument('app'));
const runtime = resolve(appBundle, 'Contents/Resources/runtime');
const provider = argument('provider');
const spec = JSON.parse(await readFile(resolve(runtime, 'agents.json'), 'utf8')).agents.find(item => item.provider === provider);
assert.equal(spec?.kind, 'plugin');
assert.ok(spec.configDefaults && spec.configProbe, 'This check requires bundled plugin configuration');
const defaults = await readFile(resolve(runtime, spec.configDefaults));
assert.equal(spec.configDefaultsIntegrity, `sha256-${createHash('sha256').update(defaults).digest('base64')}`);
const home = await mkdtemp('/private/tmp/worka-first-use-');
const data = resolve(home, 'data');
const output = argument('out') ? resolve(argument('out')) : resolve(home, 'evidence');
await mkdir(data); await mkdir(output, { recursive: true });
await writeFile(resolve(data, 'language.json'), JSON.stringify({ preference: 'zh-CN' }));
await writeFile(resolve(data, 'preferences.json'), JSON.stringify({ workspace: resolve(home, 'workspace') }));
const configuration = resolve(home, spec.configProbe);
assert.equal(existsSync(configuration), false);
const env = { ...process.env, HOME: home, CODEX_HOME: resolve(home, 'codex'), CLAUDE_CONFIG_DIR: resolve(home, 'claude'),
  WORKA_DESKTOP_DATA_DIR: data, DSH_TELEMETRY_DISABLED: '1',
  WORKBENCH_CONNECTION_FILE: undefined, WORKA_DIAGNOSTICS_ONLY: undefined,
  WORKA_RELAY_ORIGIN: undefined, WORKA_TUNNEL_BINARY: undefined,
  TUNWG_TEST_LOCALHOST: undefined, TUNWG_TEST_LOCAL_PORT: undefined, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
let application, page;
const result = { appBundle, home, provider, initialConfigurationAbsent: true, submittedPromptCount: 0, passed: false };
async function launch() {
  application = await electron.launch({ executablePath: resolve(appBundle, 'Contents/MacOS/Worka'), env });
  page = await application.firstWindow(); page.setDefaultTimeout(30_000);
  await page.waitForURL(url => url.pathname === '/workbench/', { timeout: 90_000 });
}
async function settings() {
  await page.getByRole('button', { name: '个人与设置', exact: true }).click();
  await page.getByRole('button', { name: '模型接入', exact: true }).click();
  await page.locator('.desktop-settings[open]').waitFor();
}
async function rpc(method, input = {}) {
  const connection = JSON.parse(await readFile(resolve(data, 'dsh/workbench/connection.json'), 'utf8'));
  const response = await fetch(connection.url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-workbench-token': connection.token },
    body: JSON.stringify({ protocolVersion: connection.protocolVersion, method, input }) });
  const reply = await response.json(); assert.equal(reply.ok, true, JSON.stringify(reply.error)); return reply.data;
}
try {
  await launch();
  assert.equal(await application.evaluate(({ app }) => app.isPackaged), true);
  await page.getByRole('button', { name: /使用这台电脑/ }).click();
  await page.locator('.canvas-board').waitFor();
  await page.locator('.desktop-settings[open]').waitFor();
  await page.getByRole('button', { name: spec.name, exact: true }).click();
  const dialog = page.locator('.desktop-settings[open]');
  assert.ok((await dialog.innerText()).includes('已自带接入配置'));
  assert.equal(await dialog.locator('input').count(), 0);
  await page.screenshot({ path: resolve(output, 'before-install-light.png') });
  await page.getByRole('button', { name: '安装并接入', exact: true }).click();
  await page.waitForFunction(async provider => {
    try { return (await window.workaDesktop.call('agents.list')).some(item => item.provider === provider && item.installed && item.configured); }
    catch { return false; }
  }, provider, { timeout: 180_000, polling: 500 });
  await page.locator('.desktop-settings[open] .desktop-model-trigger').first().waitFor();
  assert.equal((await readFile(configuration)).equals(defaults), true);
  assert.equal((await stat(configuration)).mode & 0o777, 0o600);
  const status = await page.evaluate(() => window.workaDesktop.call('status'));
  const group = status.catalog.groups.find(item => item.id === provider);
  assert.ok(group?.models.length > 0, 'Installed provider must advertise its models');
  result.modelCount = group.models.length;
  const model = group.models[0]; result.model = model.id;
  await page.locator('.desktop-settings[open] .desktop-model-trigger').first().click();
  await page.getByRole('option', { name: model.name, exact: true }).click();
  await page.getByRole('button', { name: '使用此模型', exact: true }).click();
  await page.locator('.desktop-settings[open]').waitFor({ state: 'hidden' });
  result.installedWithoutUserConfiguration = true;
  await page.evaluate(() => localStorage.setItem('worka:theme', 'dark'));
  await page.setViewportSize({ width: 480, height: 740 }); await page.reload();
  await page.locator('.canvas-board').waitFor(); await settings();
  assert.ok((await page.locator('.desktop-provider-choice.is-selected').innerText()).includes(spec.name));
  assert.ok((await page.locator('.desktop-model-trigger').first().innerText()).includes(model.name));
  assert.equal(await page.locator('.desktop-settings[open]').evaluate(element => element.scrollWidth > element.clientWidth + 2), false);
  await page.screenshot({ path: resolve(output, 'connected-dark-narrow.png') });
  await page.getByRole('button', { name: '关闭模型接入', exact: true }).click();
  if (argument('message')) {
    await page.locator('.canvas-board').dblclick({ position: { x: 240, y: 180 } });
    const frame = page.frameLocator('iframe.native-conversation-frame');
    const composer = frame.locator('[data-worka-embedded] textarea, [data-worka-embedded] [contenteditable="true"]').first();
    await composer.waitFor({ state: 'visible' }); await composer.fill(argument('message')); await composer.press('Enter');
    result.submittedPromptCount = 1;
    const deadline = Date.now() + 180_000; let transcript;
    while (Date.now() < deadline) {
      const sessions = await rpc('session.list', { limit: 10 });
      if (sessions.length) {
        transcript = await rpc('session.get', { sessionId: sessions[0].id });
        if (transcript.messages.some(message => message.role === 'assistant' && message.content.trim() && message.status !== 'streaming') && transcript.status !== 'running') break;
      }
      await page.waitForTimeout(1000);
    }
    await writeFile(resolve(output, 'conversation.json'), JSON.stringify(transcript, null, 2));
    const response = transcript?.messages.filter(message => message.role === 'assistant').map(message => message.content).join('\n') ?? '';
    assert.ok(response.includes(argument('expect') ?? 'NEW_USER_MODEL_OK'), 'Expected an actual assistant reply');
    result.modelReplyVerified = true;
    await page.screenshot({ path: resolve(output, 'model-reply.png') });
  }
  await application.close(); application = undefined;
  await launch(); await page.locator('.canvas-board').waitFor();
  const reopened = await page.evaluate(() => window.workaDesktop.call('status'));
  assert.equal(reopened.modelSelected, true); assert.equal(reopened.defaultModel.provider, provider); assert.equal(reopened.defaultModel.model, model.id);
  assert.equal((await readFile(configuration)).equals(defaults), true);
  result.reopenPreservedConnection = true; result.passed = true;
  console.log('PACKAGED_PLUGIN_FIRST_USE_OK', JSON.stringify(result));
} catch (error) {
  result.error = String(error);
  if (page && !page.isClosed()) { await page.screenshot({ path: resolve(output, 'failure.png') }).catch(() => {}); await writeFile(resolve(output,'failure-ui.txt'),await page.locator('body').innerText().catch(() => '')); }
  throw error;
} finally {
  if (application) await application.close();
  await writeFile(resolve(output, 'result.json'), JSON.stringify(result, null, 2));
}
