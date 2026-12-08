import { _electron as electron } from 'playwright';
import { prepareRemotePairing } from './remote-pairing-fixture.mjs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
const desktop = resolve(dirname(fileURLToPath(import.meta.url)), '..');
if (process.argv.includes('--entry-navigation')) { await import('./smoke-entry-navigation.mjs'); process.exit(process.exitCode ?? 0); }
if (process.argv.includes('--onboarding-only')) { await import('./smoke-local-startup.mjs'); process.exit(process.exitCode ?? 0); }
const packaged = process.argv.includes('--packaged');
const relayArgument=process.argv.find(value=>value.startsWith('--relay-origin='));
if(relayArgument&&!process.argv.includes('--remote-pairing'))throw Error('--relay-origin requires --remote-pairing');
const home = await mkdtemp(resolve(tmpdir(), 'worka-electron-smoke-'));
const data = resolve(home, 'data'), workspace = resolve(home, '工作 文件');
for (const dir of [data, resolve(home, '.codex'), resolve(home, '.claude')]) await mkdir(dir);
await writeFile(resolve(data, 'preferences.json'), JSON.stringify({ workspace }));
let executablePath = packaged ? resolve(desktop, '../../artifacts/desktop/mac-arm64/Worka.app/Contents/MacOS/Worka') : resolve(desktop, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
const env = { ...process.env, HOME: home, CODEX_HOME: resolve(home, '.codex'), CLAUDE_CONFIG_DIR: resolve(home, '.claude'), WORKA_DESKTOP_DATA_DIR: data, WORKA_RELAY_ORIGIN:undefined, WORKA_TUNNEL_BINARY:undefined, TUNWG_TEST_LOCALHOST:undefined, TUNWG_TEST_LOCAL_PORT:undefined, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
const launch = () => electron.launch({ executablePath, args: packaged ? [] : [desktop], env });
const pairing = process.argv.includes('--remote-pairing') ? await prepareRemotePairing({home,data,repository:resolve(desktop,'../..'),node:process.execPath,relayOrigin:relayArgument?.slice('--relay-origin='.length)}) : undefined;
let app = await launch(), appClosed = false;
try {
  let page = await app.firstWindow();
  await page.waitForURL('**/workbench/', { timeout: 90_000 });
  const actual = await app.evaluate(({ app }) => ({ packaged: app.isPackaged, data: app.getPath('userData') }));
  assert.equal(actual.packaged, packaged); assert.equal(actual.data, data);
  assert.equal(await page.evaluate(() => typeof window.require), 'undefined');
  assert.equal(await page.evaluate(() => !!window.workaDesktop), true);
  assert.equal(await page.getByRole('dialog', { name: '模型接入' }).count(), 0);
  await app.evaluate(({ app }) => app.focus({ steal: true }));
  await page.getByRole('textbox', { name: '你现在手上在忙什么', exact: true }).waitFor();
  await page.screenshot({ path: resolve(home, 'welcome-light.png') });
  await page.evaluate(() => localStorage.setItem('worka:theme', 'dark')); await page.reload();
  await page.setViewportSize({ width: 480, height: 740 });
  await page.getByRole('textbox', { name: '你现在手上在忙什么', exact: true }).waitFor();
  await page.screenshot({ path: resolve(home, 'welcome-dark-narrow.png') });
  await page.getByText('其他开始方式',{exact:true}).click();
  for(const name of ['空白桌面','从 GitHub 导入'])assert.equal(await page.getByRole('button',{name:new RegExp(name)}).count(),1);
  await page.getByRole('button', { name: /空白桌面/ }).click();
  await page.getByLabel('桌面名称', { exact: true }).fill('我的桌面');
  await page.getByRole('button', { name: /^进入桌面/ }).click();
  await page.getByRole('button', { name: '桌面：我的桌面', exact: true }).waitFor();
  if(process.argv.includes('--remote-only') || pairing){
    const protocolVersion=JSON.parse(await readFile(resolve(data,'dsh/workbench/connection.json'),'utf8')).protocolVersion;
    const settings=async()=>page.evaluate(async protocolVersion=>{const response=await fetch('/workbench/api',{method:'POST',headers:{'content-type':'application/json','x-workbench-token':window.__WORKBENCH__.token},body:JSON.stringify({protocolVersion,method:'remoteAccess.configuration.get',input:{}})});const result=await response.json();if(!result.ok)throw Error(JSON.stringify(result.error));return result.data},protocolVersion);
    const initial=await settings();assert.equal(initial.clientAvailable,true);assert.equal(initial.relayOrigin,null);
    await page.getByRole('button',{name:'远程连接',exact:true}).click();
    const relayOrigin=pairing?.relayOrigin??'https://relay.example.test';
    await page.getByRole('textbox',{name:'连接服务地址'}).fill(relayOrigin);await page.getByRole('button',{name:'保存连接服务'}).click();await page.getByText('连接服务已保存，可以连接并生成二维码。').waitFor();
    assert.equal((await settings()).relayOrigin,relayOrigin);await page.getByText('未连接',{exact:true}).waitFor();
    await page.screenshot({path:resolve(home,'remote-settings.png')});
    if(pairing)await pairing.verify(app,page);
    await app.close();appClosed=true;app=await launch();appClosed=false;page=await app.firstWindow();await page.waitForURL('**/workbench/',{timeout:90000});
    assert.equal((await settings()).relayOrigin,relayOrigin);assert.equal((await settings()).clientAvailable,true);
    await page.getByRole('button',{name:'远程连接',exact:true}).click();await page.getByText('未连接',{exact:true}).waitFor();await page.getByText('连接服务设置',{exact:true}).click();await page.getByRole('button',{name:'清除连接服务'}).click();await page.getByText('尚未配置连接服务',{exact:true}).waitFor();assert.equal((await settings()).relayOrigin,null);
    console.log('REMOTE_SETTINGS_AND_BUNDLED_CLIENT_OK',{packaged,home});
  } else {
  await page.evaluate(() => localStorage.setItem('worka:theme', 'light')); await page.reload();

  await page.setViewportSize({ width: 480, height: 740 });
  await page.getByRole('button', { name: '打开新建与最近会话', exact: true }).click();
  await page.getByRole('button', { name: '新建', exact: true }).click();
  await page.getByRole('button', { name: 'DeepSeek API', exact: true }).waitFor();
  assert.equal(await page.locator('.desktop-settings').evaluate(el => el.open), true);
  assert.equal(await page.locator('.desktop-conversation-draft').count(), 0);
  await page.getByRole('button', { name: '关闭模型接入', exact: true }).click();
  assert.equal(await page.locator('.native-conversation-popover:not([hidden])').count(), 0);
  const connection = JSON.parse(await readFile(resolve(data, 'dsh/workbench/connection.json'), 'utf8'));
  const sessionResponse = await fetch(connection.url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-workbench-token': connection.token }, body: JSON.stringify({ protocolVersion: connection.protocolVersion, method: 'session.list', input: {} }) });
  const sessionResult = await sessionResponse.json(); assert.equal(sessionResult.ok, true); assert.equal(sessionResult.data.length, 0);

  await page.setViewportSize({ width: 1360, height: 900 });
  await page.getByRole('button', { name: '模型接入', exact: true }).click();
  await page.getByRole('button', { name: 'DeepSeek API', exact: true }).click();
  await page.getByText('正在处理…', { exact: true }).waitFor({ state: 'hidden' });
  const fakeKey = 'sk-desktop-smoke-not-a-real-key';
  await page.getByLabel('API Key', { exact: true }).fill(fakeKey);
  await page.getByRole('button', { name: '保存 Key', exact: true }).click();
  await page.getByText('API Key 已保存', { exact: true }).waitFor();
  assert.equal(await page.getByLabel('API Key', { exact: true }).inputValue(), '');
  assert.equal(await page.evaluate(key => JSON.stringify(localStorage).includes(key), fakeKey), false);
  assert.equal((await readFile(resolve(data, 'desktop.log'), 'utf8')).includes(fakeKey), false);
  assert.equal((await readFile(resolve(data, 'preferences.json'), 'utf8')).includes(fakeKey), false);
  await page.screenshot({ path: resolve(home, 'light.png') });
  await page.evaluate(() => { const frame = document.createElement('iframe'); frame.id = 'boundary-check'; frame.sandbox = 'allow-scripts'; frame.src = '/workbench/'; document.body.appendChild(frame); });
  const sandboxed = await page.locator('#boundary-check').elementHandle();
  const frame = await sandboxed.contentFrame(); await frame.waitForLoadState();
  assert.equal(await frame.evaluate(() => typeof window.workaDesktop), 'undefined');
  assert.equal(await frame.evaluate(() => { try { return !!window.parent.workaDesktop; } catch { return false; } }), false);
  await page.locator('#boundary-check').evaluate(el => el.remove());
  await page.evaluate(() => localStorage.setItem('worka:theme', 'dark')); await page.reload();
  await page.getByRole('button', { name: '模型接入', exact: true }).click();
  await page.setViewportSize({ width: 480, height: 740 });
  await page.getByRole('button', { name: 'DeepSeek API', exact: true }).click();
  await page.getByText('正在处理…', { exact: true }).waitFor({ state: 'hidden' });
  await page.screenshot({ path: resolve(home, 'dark-narrow.png') });
  const status = await page.evaluate(() => window.workaDesktop.call('status'));
  const model = status.catalog.groups.find(group => group.id === 'deepseek-official').models[0];
  await page.getByLabel('新对话默认模型', { exact: true }).click();
  assert.ok(Number(await page.locator('.desktop-model-popover').evaluate(el => getComputedStyle(el).opacity)) > 0.9);
  await page.locator('.desktop-model-popover:not([data-entering="true"])').waitFor({ state: 'visible' });
  await page.screenshot({ path: resolve(home, 'model-list-dark-narrow.png') });
  await page.getByRole('option', { name: model.name, exact: true }).click();
  await page.getByRole('button', { name: '使用此模型', exact: true }).click();
  await page.getByRole('button', { name: '打开新建与最近会话', exact: true }).click();
  await page.getByRole('button', { name: '新建', exact: true }).click();
  await page.locator('.native-conversation-status').filter({ hasText: '已连接' }).waitFor({ state: 'attached' });
  const conversation = page.frameLocator('iframe.native-conversation-frame');
  const testingNotice = conversation.getByRole('button', { name: 'Continue', exact: true });
  if (await testingNotice.isVisible()) await testingNotice.click();
  await conversation.locator('textarea, [contenteditable="true"]').first().waitFor();
  assert.equal(await page.locator('.desktop-conversation-draft').count(), 0);
  await page.screenshot({ path: resolve(home, 'native-conversation-dark-narrow.png') });
  await page.getByRole('button', { name: '收起对话', exact: true }).click();
  await page.evaluate(() => localStorage.setItem('worka:theme', 'light')); await page.reload();
  await page.setViewportSize({ width: 1360, height: 900 });
  await app.evaluate(({ app }) => app.focus({ steal: true }));
  await page.locator('.canvas-board').dblclick({ position: { x: 700, y: 400 } });
  await page.locator('.native-conversation-status').filter({ hasText: '已连接' }).waitFor({ state: 'attached' });
  await page.screenshot({ path: resolve(home, 'native-conversation-light.png') });
  await page.getByRole('button', { name: '收起对话', exact: true }).click();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()), false);
  const secondExit = await new Promise((done, reject) => {
    const child = spawn(executablePath, packaged ? [] : [desktop], { env, stdio: 'ignore' });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Second instance did not exit')); }, 15_000);
    child.once('error', reject); child.once('exit', code => { clearTimeout(timer); done(code); });
  });
  assert.equal(secondExit, 0);
  await app.evaluate(({ app }) => app.emit('activate'));
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()), true);
  await app.close(); appClosed = true;
  if (packaged && process.argv.includes('--replacement')) {
    const replacement = resolve(home, 'Replacement Worka.app');
    execFileSync('/bin/cp', ['-cR', resolve(desktop, '../../artifacts/desktop/mac-arm64/Worka.app'), replacement]);
    executablePath = resolve(replacement, 'Contents/MacOS/Worka');
  }
  app = await launch(); appClosed = false; page = await app.firstWindow();
  await page.waitForURL('**/workbench/', { timeout: 90_000 });
  const state = await page.evaluate(() => window.workaDesktop.call('status'));
  assert.equal(state.deepseek, true); assert.equal(state.workspace, workspace);
  assert.equal(state.modelSelected, true);
  assert.equal(state.codex, false); assert.equal(state.claude, false);
  await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false }); });
  const leaseFile = resolve(data, 'dsh/workbench/updates/runtime.json');
  const beforeCrash = JSON.parse(await readFile(leaseFile, 'utf8'));
  process.kill(beforeCrash.pid, 'SIGKILL');
  const crashDeadline = Date.now() + 90_000;
  let recovered = false;
  while (Date.now() < crashDeadline) {
    const lease = JSON.parse(await readFile(leaseFile, 'utf8'));
    if (lease.pid !== beforeCrash.pid) { recovered = true; break; }
    await new Promise(done => setTimeout(done, 250));
  }
  assert.ok(recovered, 'Host crash did not offer a working restart');
  await page.waitForURL('**/workbench/', { timeout: 90_000 });
  assert.equal((await page.evaluate(() => window.workaDesktop.call('status'))).workspace, workspace);
  console.log('HOST_CRASH_RECOVERY_OK');
  console.log('ELECTRON_SMOKE_OK', { packaged, home, providers: state.catalog.groups.map(g => g.id) });
  }
} catch (error) { console.error('SMOKE_FAILURE', home, error); await pairing?.diagnose().catch(()=>{}); if (!appClosed) { try { const page = await app.firstWindow(); console.error(await page.locator('body').innerText()); await page.screenshot({ path: resolve(home, 'failure.png') }); } catch {} } throw error; } finally {
  if (!appClosed) {
    // This script owns the disposable home and may stop its startup jobs at teardown.
    // Preserve stop failures instead of silently choosing a forced shutdown.
    await app.evaluate(({ dialog }) => { dialog.showMessageBox = async options => {
      if (options.message === '还有任务正在执行') return { response: 1, checkboxChecked: false };
      if (options.message === '工作台尚未停止') return { response: 0, checkboxChecked: false };
      throw new Error('Unexpected shutdown dialog: ' + options.message);
    }; });
    await app.close();
  }
  await pairing?.close();
}
