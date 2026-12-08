import { _electron as electron } from 'playwright';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile, readdir, realpath, rm, symlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

// An admitted root page may checkpoint its implicit '/' after initial selection.
const normalizedTarget = target => ({ ...target, href: target.href ?? '/' });

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const specifiedApp = process.argv.find(arg => arg.startsWith('--app='))?.slice('--app='.length);
const packaged = process.argv.includes('--packaged') || !!specifiedApp;
const upgrade = process.argv.includes('--app-upgrade');
const windows = process.platform === 'win32';
const artifacts = resolve(desktop, '../../artifacts/desktop');
let windowsApp = specifiedApp ? resolve(specifiedApp) : resolve(artifacts, 'win-unpacked');
if (packaged && windows && !specifiedApp && !existsSync(windowsApp)) {
  // app:build promotes the unpacked tree to the edition's delivery directory.
  const { edition } = JSON.parse(await readFile(resolve(artifacts, 'windows-artifacts.json'), 'utf8'));
  assert.ok(edition === 'internal' || edition === 'external');
  windowsApp = resolve(artifacts, edition, 'win-x64/Worka');
}
const macApp = specifiedApp ? resolve(specifiedApp) : resolve(artifacts, 'mac-arm64/Worka.app');
const runtime = packaged ? (windows ? resolve(windowsApp, 'resources/runtime') : resolve(macApp, 'Contents/Resources/runtime')) : resolve(desktop, '.runtime');
const home = await mkdtemp(resolve(tmpdir(), 'worka-local-startup-'));
const data = resolve(home, 'data');
await mkdir(data);
await writeFile(resolve(data, 'language.json'), JSON.stringify({ preference: 'zh-CN' }));
await writeFile(resolve(data, 'preferences.json'), JSON.stringify({ workspace: resolve(home, '工作 文件') }));
const env = { ...process.env, ELECTRON_RUN_AS_NODE: undefined, HOME: home, CODEX_HOME: resolve(home, 'codex'), CLAUDE_CONFIG_DIR: resolve(home, 'claude'), WORKA_DESKTOP_DATA_DIR: data, WORKA_RELAY_ORIGIN: undefined, WORKA_TUNNEL_BINARY: undefined, TUNWG_TEST_LOCALHOST: undefined, TUNWG_TEST_LOCAL_PORT: undefined, PATH: windows ? `${process.env.SystemRoot}\\System32;${process.env.SystemRoot}` : '/usr/bin:/bin:/usr/sbin:/sbin' };
// Playwright attaches to Electron itself; native launcher/recovery acceptance is
// exercised separately by windows-update.native.test.mjs.
const windowsElectron = resolve(windowsApp, existsSync(resolve(windowsApp, 'Worka-runtime.exe')) ? 'Worka-runtime.exe' : 'Worka.exe');
const executablePath = packaged ? (windows ? windowsElectron : resolve(macApp, 'Contents/MacOS/Worka')) : resolve(desktop, windows ? 'node_modules/electron/dist/electron.exe' : 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
const launch = () => electron.launch({ executablePath, args: packaged ? [] : [desktop], env });
let application = await launch();
const watchPage = page => {
  page.on('pageerror', error => console.error('LOCAL_STARTUP_PAGE_ERROR', error));
  page.on('console', message => { if (message.type() === 'error') console.error('LOCAL_STARTUP_CONSOLE_ERROR', message.text()); });
  page.on('requestfailed', request => console.error('LOCAL_STARTUP_REQUEST_FAILED', request.url(), request.failure()?.errorText));
};
try {
  let desktopName = '我的桌面';
  let page = await application.firstWindow();
  watchPage(page);
  await page.waitForURL(url => url.pathname === '/workbench/', { timeout: 90_000 });
  const actual = await application.evaluate(({ app }) => ({ packaged: app.isPackaged, data: app.getPath('userData') }));
  assert.equal(actual.packaged, packaged); assert.equal(actual.data, data);
  assert.equal(await page.evaluate(() => typeof window.require), 'undefined');
  const useLocal = page.getByRole('button', { name: /使用这台电脑/ });
  const desktopReady = page.getByRole('button', { name: `桌面：${desktopName}`, exact: true });
  // A fresh local App can connect automatically; older entry flows ask first.
  await useLocal.or(desktopReady).first().waitFor({ timeout: 90_000 });
  await page.screenshot({ path: resolve(home, 'entry.png') });
  if (await useLocal.isVisible()) await useLocal.click();
  const ready = async (firstRun = false) => {
    await page.getByRole('button', { name: `桌面：${desktopName}`, exact: true }).waitFor({ timeout: 90_000 });
    const dialog = page.locator('dialog.desktop-settings[open]');
    const dismissModel = dialog.getByRole('button', { name: '关闭模型接入', exact: true });
    if (firstRun) {
      await dialog.waitFor({ state: 'visible', timeout: 90_000 });
      await dismissModel.click();
    } else if (await dialog.isVisible()) await dismissModel.click();
    await page.locator('.canvas-board, .desktop-world').first().waitFor({ state: 'attached', timeout: 90_000 });
    await page.locator('.canvas-loading').waitFor({ state: 'hidden', timeout: 90_000 });
    assert.equal(await page.locator('.canvas-status-error').count(), 0);
  };
  await ready(true);
  // The actual Host must mount the optional voice bundle, not merely carry it
  // on disk or resolve it in the packaging process.
  const speech = await page.evaluate(async () => {
    const endpoint = 'speech/catalog', rpcId = crypto.randomUUID();
    const response = await fetch('/api/' + endpoint, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload: { args: {} } }) });
    if (!response.ok) throw new Error('Speech catalog unavailable: HTTP ' + response.status);
    return (await response.json()).result;
  });
  assert.equal(speech.ok, true, 'Speech catalog failed');
  assert.ok(speech.value.providers.some(provider => provider.id === 'sensevoice-local'), 'Local speech provider is missing');
  assert.equal((await page.evaluate(() => window.workaDesktop.call('status'))).modelSelected, false);
  const registry = JSON.parse(await readFile(resolve(data, 'desktop-sources.json'), 'utf8'));
  assert.equal(registry.current.connectionId, 'local');
  assert.ok(registry.current.desktopId);
  await page.screenshot({ path: resolve(home, 'local-light.png') });
  await page.evaluate(() => localStorage.setItem('worka:theme', 'dark')); await page.reload();
  await page.setViewportSize({ width: 480, height: 740 }); await ready();
  await page.screenshot({ path: resolve(home, 'local-dark-narrow.png') });
  if (upgrade) {
    const connection = JSON.parse(await readFile(resolve(data, 'dsh/workbench/connection.json'), 'utf8'));
    const rpc = async (method, input = {}) => {
      const response = await fetch(connection.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-workbench-token': connection.token, origin: new URL(connection.url).origin },
        body: JSON.stringify({ protocolVersion: connection.protocolVersion, method, input }),
      });
      const body = await response.json();
      assert.equal(body.ok, true, `${method} failed: ${JSON.stringify(body)}`);
      return body.data;
    };
    desktopName = '升级保留的桌面';
    await rpc('desktop.update', { desktopId: registry.current.desktopId, name: desktopName });
    await ready();
    const createdNote = await rpc('note.create', { desktopId: registry.current.desktopId, name: '离线编译便笺' });
    const savedCode = await rpc('code.save', {
      noteId: createdNote.id,
      files: [
        { path: 'package.json', content: JSON.stringify({ name: 'offline-smoke-note', version: '0.1.0', private: true, type: 'module', dependencies: { '@dsh-workbench/runtime': 'file:./.sdk/runtime', '@dsh-workbench/react': 'file:./.sdk/react', '@realiz3r/worka-ui': 'file:./.sdk/ui', '@adobe/react-spectrum': '^3.47.5', '@spectrum-icons/workflow': '^4.3.2', 'react-aria': '^3.52.1', mermaid: '^12.0.0', 'date-fns': '^4.4.0', 'lucide-react': '^1.43.0', react: '^19.0.0', 'react-dom': '^19.0.0' } }, null, 2) },
        { path: 'model.ts', content: 'import { defineNote, z } from "@realiz3r/worka-runtime";\nexport const note = defineNote({ collections: { items: { schema: z.object({ title: z.string() }) } } });\n' },
        { path: 'actions.ts', content: 'import { z } from "@realiz3r/worka-runtime";\nimport { note } from "./model";\nexport { note } from "./model";\nexport const add = note.mutation({ description: "Add item", input: z.object({ title: z.string() }), output: z.string() }, (ctx, input) => ctx.db.insert("items", { title: input.title }));\nexport const list = note.query({ visibility: "public", description: "List items", output: z.array(z.object({ id: z.string(), title: z.string() })) }, ctx => ctx.db.list("items"));\n' },
        { path: 'view.tsx', content: `import React from "react";
import {Provider, defaultTheme, Button} from "@adobe/react-spectrum";
import Add from "@spectrum-icons/workflow/Add";
import {useButton} from "react-aria";
import {Check} from "lucide-react";
import {format, addDays} from "date-fns";
import {zhCN} from "date-fns/locale/zh-CN";
import mermaid from "mermaid";
export default function View() {
  const [diagram, setDiagram] = React.useState("");
  React.useEffect(() => { mermaid.initialize({startOnLoad:false}); void mermaid.render("smoke-diagram", "graph TD\\nA-->B").then(value => setDiagram(value.svg), error => setDiagram(String(error))); }, []);
  void useButton;
  return <Provider theme={defaultTheme}><Button variant="primary"><Add/><Check/>{format(addDays(new Date(2024,0,2),3),"yyyy-MM-dd",{locale:zhCN})}</Button><div data-smoke-diagram dangerouslySetInnerHTML={{__html:diagram}} /></Provider>;
}
` },
      ],
    });
    await rpc('code.activate', { noteId: createdNote.id, version: savedCode.version });
    const codeState = await rpc('code.get', { noteId: createdNote.id });
    assert.equal(codeState.activeVersion, savedCode.version);
    await rpc('action.invoke', { noteId: createdNote.id, action: 'add', input: { title: 'Sandboxed Electron Node Worker OK' } });
    const queryResult = await rpc('note.query', { noteId: createdNote.id, name: 'list', input: {} });
    assert.equal(queryResult.data.length, 1);
    assert.equal(queryResult.data[0].title, 'Sandboxed Electron Node Worker OK');
    const deadline = Date.now() + 60_000;
    let rendered = false;
    while (Date.now() < deadline && !rendered) {
      for (const frame of page.frames()) {
        const date = frame.getByText('2024-01-05', { exact: true });
        const diagram = frame.locator('[data-smoke-diagram] svg');
        if (await date.count().catch(() => 0) && await diagram.count().catch(() => 0)
          && await date.first().isVisible().catch(() => false) && await diagram.first().isVisible().catch(() => false)) { rendered = true; break; }
      }
      if (!rendered) await page.waitForTimeout(500);
    }
    assert.equal(rendered, true, 'Spectrum, lucide, date-fns and Mermaid note did not render');
  }
  await application.close(); application = undefined;
  if (upgrade) {
    // Synthetic older self-update, never a copy of a personal profile. If the
    // overlay is accidentally loaded its entry fails instead of hiding the bug.
    const profile = resolve(data, 'dsh/profiles/web'), previous = resolve(home, 'old-preview');
    await mkdir(previous);
    const bundled = JSON.parse(await readFile(resolve(runtime, 'node_modules/@realiz3r/worka/package.json'), 'utf8'));
    await writeFile(resolve(previous, 'package.json'), JSON.stringify({ ...bundled, version: '0.0.1-preview.3', peerDependencies: { '@deepseek-ai/dsh': '0.1.5-rc.2' } }));
    await writeFile(resolve(previous, 'local-code.txt'), 'preserved older preview');
    await writeFile(resolve(previous, 'plugin.js'), 'throw new Error("Stale preview must not load");');
    const manifest = JSON.parse(await readFile(resolve(profile, 'package.json'), 'utf8'));
    manifest.dependencies['@realiz3r/worka'] = `link:${previous}`;
    await writeFile(resolve(profile, 'package.json'), JSON.stringify(manifest));
    await rm(resolve(profile, 'node_modules/@realiz3r/worka')); await symlink(previous, resolve(profile, 'node_modules/@realiz3r/worka'), 'dir');
    await writeFile(resolve(profile, 'pnpm-lock.yaml'), `lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      '@realiz3r/worka': {specifier: 'link:${previous}', version: 'link:${previous}'}\n`);
  }
  application = await launch(); page = await application.firstWindow(); watchPage(page);
  await page.waitForURL(url => url.pathname === '/workbench/', { timeout: 90_000 }); await ready();
  assert.deepEqual(normalizedTarget(JSON.parse(await readFile(resolve(data, 'desktop-sources.json'), 'utf8')).current), normalizedTarget(registry.current));
  assert.equal((await page.evaluate(() => window.workaDesktop.call('status'))).modelSelected, false);
  if (upgrade) {
    const profile = resolve(data, 'dsh/profiles/web');
    assert.equal(JSON.parse(await readFile(resolve(profile, 'package.json'), 'utf8')).dependencies['@realiz3r/worka'], undefined);
    assert.equal(await realpath(resolve(profile, 'node_modules/@realiz3r/worka')), await realpath(resolve(runtime, 'node_modules/@realiz3r/worka')));
    const [id] = await readdir(resolve(data, 'worka-bundle-backups'));
    assert.equal(await readFile(resolve(data, 'worka-bundle-backups', id, 'worka/local-code.txt'), 'utf8'), 'preserved older preview');
    await application.close(); application = undefined;
    application = await launch(); page = await application.firstWindow(); watchPage(page);
    await page.waitForURL(url => url.pathname === '/workbench/', { timeout: 90_000 }); await ready();
    assert.deepEqual(await readdir(resolve(data, 'worka-bundle-backups')), [id]);
    assert.deepEqual(normalizedTarget(JSON.parse(await readFile(resolve(data, 'desktop-sources.json'), 'utf8')).current), normalizedTarget(registry.current));
    console.log('APP_UPGRADE_PRESERVES_DESKTOP_AND_REOPEN_OK', { packaged, home, modelCalls: 0 });
  }
  console.log('LOCAL_STARTUP_AND_REOPEN_OK', { packaged, home, modelCalls: 0 });
} catch (error) {
  console.error('LOCAL_STARTUP_FAILURE', home, error);
  if (application) { const page = await application.firstWindow(); console.error(await page.locator('body').innerText()); await page.screenshot({ path: resolve(home, 'failure.png') }); }
  throw error;
} finally { if (application) await application.close(); }
