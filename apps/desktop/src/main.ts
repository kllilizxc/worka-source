import { createOwnerNavigator } from './owner-navigation';
import { DesktopOwnerDirectory, parseCloudDirectory, checkoutOrigins } from './owner-directory';
import { WORKA_CLOUD_PORTAL } from '../../../src/worka-source-contract';
import { desktopCopy, localePreference, localeWriter, readLocalePreference, resolveLocale } from './locale';
import { app, BrowserWindow, Menu, Tray, nativeImage, ipcMain, dialog, shell, Notification, nativeTheme } from 'electron';
import { captureCommentPage } from './comment-capture';
import { dirname, resolve } from 'node:path';
import { mkdir, writeFile, readFile, rename, stat, rm, copyFile } from 'node:fs/promises';
import { appendFileSync, existsSync, readFileSync, closeSync, constants } from 'node:fs';
import { spawn } from 'node:child_process';
import { initializeInstance } from './instance';
import { Maintenance } from './maintenance';
import { isAbortedDesktopNavigation } from './navigation-error';
import { APP_INSTALLATION_ERROR, AppUpdates, appUpdateSource } from './app-updates';
import { githubAppUpdaterFactory } from './github-app-updater';
import { CustomAppUpdater } from './custom-app-updater';
import { startRuntimeHost } from './candidate-startup';
import { prepareCustomInstall, prepareDifferentialRuntimeInstall } from './custom-app-installer';
import { memoizedElectronShellSha256, recordElectronExecutablePath, resolveActiveRuntime } from './versioned-runtime';
import { beginCustomAppLifecycle, transferCandidateLock, type Lifecycle } from './custom-app-lifecycle';
import type { SwapGuard } from './app-update-helper';
import { AgentRuntimes } from './agent-runtimes';
import { AgentSetupResume } from './agent-setup-resume';
import { Host, DesktopDataCompatibilityError } from './host';
import { saveUsageArchive } from './usage-history-save';
import { revealDesktopSource } from './source-folder';
import { isExternalUrl, isLocalNavigation, isWorkbenchDocument, canWriteWorkbenchClipboard, canUseWorkbenchMicrophone, canInvokeDesktop } from './policy';
import { installDesktopEscape } from './escape-navigation';
import { trustSystemCertificates } from './system-certificates';
import { confirmActiveWork } from './confirm-active';
import { finalizeAppRecovery } from './app-recovery-finalize';
import { commitWindowsUpdate, windowsLauncherExecutable } from './windows-app-installer';
import { commitUpdateRound, markUpdateBusinessReleased, readUpdateCommit, UpdateRound, type UpdateStage, type UpdateDetails } from './update-round';
import { cleanupCommittedCustomAppUpdates } from './custom-app-recovery';

trustSystemCertificates();
const applicationStartedAt = Date.now();

declare const WORKA_CUSTOM_UPDATE_BUILD: boolean;
app.setName('Worka');
const windowIcon = resolve(app.getAppPath(), 'dist/window-icon.png');
if (process.platform === 'win32') app.setAppUserModelId('org.worka.desktop');
const bundledRuntime = app.isPackaged ? resolve(process.resourcesPath, 'runtime') : resolve(app.getAppPath(), '.runtime');
let runtime = bundledRuntime;
let internalEdition = false;
const root = process.env.WORKA_DESKTOP_DATA_DIR ? resolve(process.env.WORKA_DESKTOP_DATA_DIR) : app.isPackaged ? app.getPath('userData') : resolve(app.getAppPath(), '.development');
app.setPath('userData', root);
const localePath = resolve(root, 'language.json');
const saveLocale = localeWriter(localePath);
let preference = 'system';
function localizeHostUpdate<T extends {error?: string}>(view:T):T { return view.error ? {...view,error:ui(view.error)} : view; }
const language = () => resolveLocale(preference, app.getPreferredSystemLanguages());
const ui = (key: string) => desktopCopy(resolveLocale(preference, app.getPreferredSystemLanguages()), key);
let window: BrowserWindow | undefined, tray: Tray | undefined, host: Host | undefined;
let windowInitialized = false;
let startupNotice: string | undefined;
let usageExport: AbortController | undefined;
let usageExportPath: string | undefined;
let quitting = false, recovering = false, maintaining = false, transitioning = false;
let maintenance: Maintenance;
let lifecycle: Lifecycle | undefined;
let lifecycleGuard: SwapGuard | undefined;
let lifecycleProbe = '';
let appUpdates: AppUpdates;
let agents: AgentRuntimes;
const agentSetup = new AgentSetupResume();
let logPath: string;
let directory: DesktopOwnerDirectory;
const updateRounds = new Map<string, UpdateRound>();
function updateRound(id: string) {
  let value = updateRounds.get(id);
  if (!value) { value = new UpdateRound(root, id); updateRounds.set(id, value); }
  return value;
}
/** Diagnostics never hold the maintenance or business admission barriers. */
async function markUpdate(id: string, stage: UpdateStage, details?: UpdateDetails, at?: number) {
  try { await updateRound(id).mark(stage, details, at); }
  catch { log('App update timing could not be recorded'); }
}
function relaunchApp() { app.relaunch(process.platform === 'win32' ? { execPath: windowsLauncherExecutable() } : undefined); }
async function finishAppRecovery(roundId:string, detail='安装或启动核验失败，已恢复更新前的版本和数据。') {
  await finalizeAppRecovery(roundId,detail,{
    record:id=>host!.request('startup.recovered',{roundId:id}),
    markFailed:message=>appUpdates.failed(message),
    complete:()=>maintenance.complete(),
    legacy:()=>log('Restored Worka predates recovery indexing; backup receipt retained.'),
  });
}
const activeNotifications = new Set<Notification>();
function deliverNotification(message: { id: string; title?: string; content: string; href?: string }, acknowledge: (error?: string) => void) {
  if (!Notification.isSupported()) { const error = 'System notifications are unavailable'; log(`${error}; the notification remains in Activity.`); acknowledge(error); return; }
  const notice = new Notification({ title: message.title || 'Worka', body: message.content });
  activeNotifications.add(notice);
  const release = () => activeNotifications.delete(notice);
  notice.once('close', release);
  notice.once('show', () => acknowledge());
  notice.once('failed', (_event, error) => { release(); log(`System notification failed: ${String(error)}`); acknowledge(String(error)); });
  notice.once('click', () => {
    release(); show();
    // The renderer uses the same guarded navigation as in-app notification clicks.
    if (window && directory) window.webContents.send('worka:notification-open', { notificationId: message.id, ...(message.href ? { href: message.href } : {}), entryUrl: directory.local().entryUrl, connectionId: 'local' });
  });
  notice.show();
}
const authenticationWindows = new Map<number, { window: BrowserWindow; kind: 'cloud' | 'remote'; origin: string; approvedOrigins: Set<string> }>();
/** Authentication owns a separate unprivileged document. The old desk survives Cancel. */
function authenticate(url: string, kind: 'cloud' | 'remote', signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  return new Promise((resolveAuth, rejectAuth) => {
    const origin = new URL(url).origin;
    const auth = new BrowserWindow({ parent: window, modal: true, width: 960, height: 760, minWidth: 420, minHeight: 480, title: kind === 'cloud' ? '登录云端' : '连接电脑', ...(process.platform === 'win32' ? { icon: windowIcon } : {}), webPreferences: { preload: resolve(app.getAppPath(), 'dist/preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false } });
    if (process.platform === 'win32') auth.setMenu(null);
    const record = { window: auth, kind, origin, approvedOrigins: new Set([origin]) };
    // closed is emitted after native destruction; retain identity while alive.
    const senderId = auth.webContents.id;
    authenticationWindows.set(senderId, record);
    let settled = false;
    const finish = (error?: Error, value?: string) => {
      if (settled) return; settled = true; signal.removeEventListener('abort', cancel); authenticationWindows.delete(senderId);
      if (!auth.isDestroyed()) auth.destroy(); error ? rejectAuth(error) : resolveAuth(value!);
    };
    const cancel = () => finish(new Error('连接已取消'));
    signal.addEventListener('abort', cancel, { once: true });
    const allowed = (next: string) => { try { return record.approvedOrigins.has(new URL(next).origin); } catch { return false; } };
    auth.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    auth.webContents.on('will-navigate', (event, next) => { if (!allowed(next)) { event.preventDefault(); finish(new Error('连接尝试跳转到未授权地址')); } });
    auth.webContents.on('will-redirect', (event, next, _inPlace, mainFrame) => { if (mainFrame && !allowed(next)) { event.preventDefault(); finish(new Error('连接尝试跳转到未授权地址')); } });
    auth.webContents.on('will-attach-webview', event => event.preventDefault());
    auth.webContents.on('did-finish-load', () => { const next = new URL(auth.webContents.getURL()); if (allowed(next.href) && next.pathname === '/workbench/') finish(undefined, next.href); });
    auth.on('closed', () => finish(new Error('连接已取消')));
    void auth.loadURL(url).catch(() => finish(new Error('连接页面暂时无法打开，请重试')));
  });
}
const navigateOwner = createOwnerNavigator({ window: () => window!, isAdmittedDocument: url => directory.isAdmittedDocument(url), chooserUrl: () => directory.local().entryUrl + '?choose=1' });
function openRememberedDesktop() {
  if (!directory || maintaining) return;
  void directory.resumeTarget().then(url => window?.loadURL(url)).catch(async error => {
    if (isAbortedDesktopNavigation(error)) return;
    const choice = await dialog.showMessageBox(window!, { type: 'info', message: '桌面暂时无法打开', detail: error instanceof Error ? error.message : '可以重试，或选择其他桌面。', buttons: ['重试', '选择其他桌面'], defaultId: 0, cancelId: 1 });
    if (choice.response === 0) openRememberedDesktop();
    else await window?.loadURL(directory.local().entryUrl + '?choose=1');
  });
}

async function startHost(skipAgentUpdate = false) {
  if (!skipAgentUpdate) {
    await agents.updateInstalledPlugins();
    await agents.updateInstalled();
  }
  const instance = await initializeInstance(root, runtime);
  host!.workspace = instance.workspace;
  await new Promise<void>((done, reject) => {
    const timer = setTimeout(() => finish(new Error(ui('工作台启动超时'))), 90_000);
    const ready = () => finish();
    const failure = (error: Error) => finish(error);
    function finish(error?: Error) { clearTimeout(timer); host!.off('ready', ready); host!.off('failure', failure); error ? reject(error) : done(); }
    host!.once('ready', ready); host!.once('failure', failure); host!.start();
  });
}
let tail = '';
function log(message: string) {
  // Never emit credential values or authenticated launch URLs into desktop logs.
  const clean = message.replace(/([?&](?:token|auth)=)[^\s&]+/gi, '$1[redacted]').replace(/\bsk-[A-Za-z0-9_-]+/g, '[redacted]');
  tail = (tail + clean).slice(-64 * 1024);
  if (logPath) { try { appendFileSync(logPath, clean); } catch {} }
}
function show() {
  // macOS can activate the first instance before Electron or its initial window
  // is ready. Startup opens that window; an early activation must not race it.
  if (!windowInitialized || quitting) return;
  if (window?.isDestroyed()) window = undefined;
  if (!window) createWindow();
  window!.show(); window!.focus();
}
function updateMenus() {
  if (process.platform !== 'win32') Menu.setApplicationMenu(Menu.buildFromTemplate([
      { label: 'Worka', submenu: [{ role: 'about' }, { label: ui('模型接入…'), accelerator: 'CmdOrCtrl+,', click: () => { show(); window?.webContents.send('worka:settings'); } }, { label: ui('检查 Worka 更新…'), click: () => { show(); window?.webContents.send('worka:updates'); } }, { label: '选择桌面', click: () => { show(); if (directory && !maintaining) void window!.loadURL(directory.local().entryUrl + '?choose=1'); } }, { label: ui('打开画布'), click: () => { show(); if (!maintaining && host?.port) openRememberedDesktop(); } }, { label: ui('重启工作台'), enabled: !startupNotice, click: () => void (async () => { if (maintaining || transitioning || recovering || quitting || agentBusy) return; transitioning = true; try { if (await confirmActive() && await stopHost()) { loading(); const failed = await maintenance.recover(); await startHost(); if (failed) await finishAppRecovery(failed); } } finally { transitioning = false; } })().catch(error => recover(error instanceof Error ? error : String(error))) }, { label: ui('查看日志'), click: () => void shell.openPath(logPath) }, { type: 'separator' }, { label: ui('退出 Worka'), accelerator: 'CmdOrCtrl+Q', click: () => void quit() }] },
      { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' },
    ]));
  if (tray) tray.setContextMenu(Menu.buildFromTemplate([{ label: ui('打开 Worka'), click: show }, { label: ui('运行状态'), click: () => void dialog.showMessageBox({ message: host?.port ? ui('工作台正在运行，关闭窗口后仍会执行任务。') : ui('工作台尚未就绪。') }) }, { label: ui('退出 Worka'), click: () => void quit() }]));
}

function createWindow() {
  window = new BrowserWindow({ width: 1360, height: 900, minWidth: 420, minHeight: 480, title: 'Worka', backgroundColor: '#f8f7f4',
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 16, y: 27 } } : {}),
    ...(process.platform === 'win32' ? { titleBarStyle: 'hidden' as const, icon: windowIcon, titleBarOverlay: { color: '#00000000', symbolColor: nativeTheme.shouldUseDarkColors ? '#ffffff' : '#1c1c1c', height: 40 } } : {}),
    webPreferences: { preload: resolve(app.getAppPath(), 'dist/preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false } });
  if (process.platform === 'win32') window.setMenu(null);
  installDesktopEscape(window, url => !!directory?.isAdmittedDocument(url), error => log(`Escape navigation failed: ${String(error)}`));
  window.on('close', event => { if (!quitting) { event.preventDefault(); window!.hide(); } });
  // Keep the Web toolbar aligned when macOS enters or leaves native full screen.
  window.on('enter-full-screen', () => window?.webContents.send('worka:full-screen', true));
  window.on('leave-full-screen', () => window?.webContents.send('worka:full-screen', false));
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (host?.port && isLocalNavigation(url, host.port) || directory?.permits(url)) { void window?.loadURL(url); }
    else if (isExternalUrl(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event, url) => {
    if (host?.port && isLocalNavigation(url, host.port) || directory?.permits(url)) return;
    event.preventDefault(); if (isExternalUrl(url)) void shell.openExternal(url);
  });
  window.webContents.on('will-redirect', (event, url, _inPlace, mainFrame) => {
    if (!mainFrame || (host?.port && isLocalNavigation(url, host.port)) || directory?.permits(url)) return;
    event.preventDefault(); if (isExternalUrl(url)) void shell.openExternal(url);
  });
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  window.webContents.on('render-process-gone', () => void recover(ui('界面进程已停止')));
  window.webContents.on('did-navigate-in-page', (_event, url, isMainFrame) => { if (isMainFrame) void directory?.rememberLocation(url).catch(error => log(`Could not remember page location: ${String(error)}`)); });
  window.webContents.session.setPermissionRequestHandler((contents, permission, callback, details) => callback(
    !!host?.port && contents === window?.webContents && (canWriteWorkbenchClipboard(permission, details, contents.getURL(), host.port) || canUseWorkbenchMicrophone(permission, details, contents.getURL(), host.port))));
  window.webContents.session.setPermissionCheckHandler((contents, permission, _origin, details) =>
    !!host?.port && contents === window?.webContents && (canWriteWorkbenchClipboard(permission, details, contents.getURL(), host.port) || canUseWorkbenchMicrophone(permission, details, contents.getURL(), host.port)));
  if (startupNotice) void loading(startupNotice, false);
  else if (host?.port && directory) openRememberedDesktop();
  else loading();
}
function loading(message = language() === 'en' ? 'Starting Worka…' : '正在启动 Worka…', inProgress = true) {
  if (process.platform === 'win32') window?.setTitleBarOverlay({ symbolColor: nativeTheme.shouldUseDarkColors ? '#ffffff' : '#1c1c1c' });
  return window?.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(loadingPage(message, inProgress))).catch(error => {
    if (!isAbortedDesktopNavigation(error)) log(`Could not show desktop status: ${String(error)}\n`);
  });
}
/** The desktop app's first screen: the same mark, colours and quiet progress line as the canvas loading shell. */
function loadingPage(message: string, inProgress: boolean) {
  const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };
  const text = message.replace(/[&<>]/g, char => entities[char] ?? char);
  const progress = inProgress ? '<div class="track" aria-hidden="true"><i></i></div>' : '';
  return `<!doctype html><html lang="${language()}"><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>Worka</title><style>
:root{--bg:#f8fafc;--ink:#0f172a;--muted:#64748b;--line:#e2e8f0;--accent:#2563eb}
@media (prefers-color-scheme:dark){:root{--bg:#171a20;--ink:#e7e9ee;--muted:#9298a5;--line:#333842;--accent:#8baef2}}
html,body{height:100%;margin:0}
${process.platform === 'darwin' || process.platform === 'win32' ? 'body::before{content:"";position:fixed;inset:0 0 auto;height:68px;-webkit-app-region:drag}' : ''}
body{display:grid;place-items:center;background:var(--bg);color:var(--ink);font:14px -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;-webkit-user-select:none;user-select:none}
main{display:grid;justify-items:center;gap:22px;margin-top:-6vh;max-width:48ch;padding:0 24px;text-align:center}
.brand{display:flex;align-items:center;gap:12px;font-size:30px;font-weight:650;letter-spacing:-.03em}
.track{position:relative;width:160px;height:2px;overflow:hidden;border-radius:2px;background:var(--line)}
.track i{position:absolute;inset:0;width:40%;background:linear-gradient(90deg,transparent,var(--accent),transparent);animation:slide 1.4s ease-in-out infinite}
p{margin:0;color:var(--muted);font-size:13px}
@keyframes slide{from{transform:translateX(-100%)}to{transform:translateX(250%)}}
@media (prefers-reduced-motion:reduce){.track i{animation:none;width:100%;opacity:.5}}
</style><main><div class="brand"><svg width="34" height="34" viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="4.5" y="4.5" width="7" height="15" rx="2.5" transform="rotate(-15 8 12)" fill="currentColor" opacity=".45"/><rect x="12.5" y="4.5" width="7.5" height="15" rx="2.5" transform="rotate(15 16.2 12)" fill="var(--accent)"/><circle cx="16.5" cy="15.5" r="1.3" fill="#fff"/></svg>Worka</div>${progress}<p role="status">${text}</p></main></html>`;
}
async function recover(error: string | Error) {
  if (startupNotice || recovering || quitting || maintaining || transitioning) return;
  recovering = true;
  show();
  try {
    const pendingCandidate = await maintenance?.appCandidate();
    if (pendingCandidate) {
      await stopHost();
      try {
        await maintenance.recover();
        if (await readUpdateCommit(root, pendingCandidate.roundId)) {
          // The candidate committed before a later startup/cleanup failure.
          // Resume it through a normal startup, with no rollback or dead host.
          quitting = true; relaunchApp(); app.quit();
        }
      }
      catch (error) {
        if (lifecycle?.kind === 'candidate') { quitting = true; app.exit(1); return; }
        await dialog.showMessageBox(window!, { type: 'error', message: ui('Worka 更新未完成'), detail: String(error) });
      }
      return;
    }
    if (error instanceof DesktopDataCompatibilityError) {
      if (!await stopHost()) return;
      startupNotice = ui('本地数据与当前 Worka 版本不兼容。');
      updateMenus();
      await loading(startupNotice, false);
      return;
    }
    const message = typeof error === 'string' ? error : error.message;
    const result = await dialog.showMessageBox(window!, { type: 'error', message, detail: tail.slice(-1500) || ui('可以重启工作台，或打开日志查看原因。'), buttons: [ui('重启工作台'), ui('打开日志'), ui('退出')], defaultId: 0, cancelId: 2 });
    if (result.response === 0) { if (await stopHost()) { loading(); const failed = await maintenance.recover(); await startHost(); if (failed) await finishAppRecovery(failed); } }
    else if (result.response === 1) { await shell.openPath(logPath); }
    else await quit();
  } catch (error) { log(String(error)); await dialog.showMessageBox({ type: 'error', message: ui('恢复失败'), detail: String(error), buttons: [ui('返回')] }); } finally { recovering = false; }
}
async function stopHost(reason: 'quit' | 'restart' | 'update' = 'restart') {
  if (!host) return true;
  while (!await host.stop(reason)) {
    if (!host.child) return true;
    const controller = new AbortController();
    const stopped = () => controller.abort();
    host.once('stopped', stopped);
    try {
      if (!window || window.isDestroyed()) show();
      // macOS parentless message boxes block the main loop: even a finished
      // child cannot be reaped until someone dismisses the dialog. A sheet
      // stays asynchronous and closes itself when graceful shutdown finishes.
      const choice = await dialog.showMessageBox(window!, { type: 'warning', message: ui('工作台尚未停止'), detail: ui('强制停止可能中断正在写入的任务。'), buttons: [ui('继续等待'), ui('强制停止')], defaultId: 0, cancelId: 0, signal: controller.signal });
      if (!host.child) return true;
      if (choice.response === 1) { log('[desktop-lifecycle] user-requested-force-stop\n'); await host.forceStop(); return true; }
    } finally { host.off('stopped', stopped); }
  }
  return true;
}
async function confirmActive() {
  if (!host?.port) return true;
  return confirmActiveWork(async () => !!host?.port && (await host.request('activity')).active, async signal => {
    log('[desktop-lifecycle] waiting-for-active-task-confirmation\n');
    if (!window || window.isDestroyed()) show();
    const result = await dialog.showMessageBox(window!, { type: 'warning', message: ui('还有任务正在执行'), detail: ui('停止后任务不会自动重新执行。'), buttons: [ui('取消'), ui('停止任务并继续')], defaultId: 0, cancelId: 0, signal });
    return result.response === 1;
  });
}
async function quit() {
  if (quitting || maintaining || transitioning) return;
  transitioning = true;
  try {
    log('[desktop-quit] requested\n');
    // Installation/removal owns profile mutation and a host restart. Do not
    // stop its host concurrently or leave it restarting after the App quits.
    // Hold transitioning while waiting so no new maintenance can overtake us.
    if (agentBusy) log('[desktop-quit] waiting-for-agent-change\n');
    await agentBusy;
    log('[desktop-quit] checking-activity\n');
    if (!await confirmActive()) { log('[desktop-quit] cancelled\n'); return; }
    loading(ui('正在停止任务并退出 Worka…'));
    log('[desktop-quit] waiting-for-host\n');
    if (!await stopHost('quit')) return;
    quitting = true; tray?.destroy();
    log('[desktop-quit] host-stopped; requesting-app-quit\n');
    app.quit();
  }
  catch (error) { log('[desktop-quit] failed\n'); await dialog.showMessageBox({ type: 'error', message: String(error), buttons: [ui('返回')] }); }
  finally { transitioning = false; }
}
async function installWorka(roundId: string) {
  if (maintaining || quitting || recovering || transitioning || agentBusy) throw new Error(ui('正在处理桌面维护，请稍后重试'));
  maintaining = true;
  try {
    const appPlan = await appUpdates.prepared(roundId);
    if (appPlan) {
      // Recheck activity after taking the shared maintenance lock. Never turn an
      // automatic idle update into a request to cancel newly accepted work.
      if ((await host!.request('activity')).active) return;
      loading(ui('正在停止工作台以安装更新…'));
      await stopHost('update');
      await markUpdate(roundId, 'host-stopped');
      try {
        loading(ui('正在检查更新备份所需空间…'));
        await maintenance.prepareApp(roundId, appPlan.version, { targetBackupFormat: appPlan.backupFormat,
          onStage: (stage, detail) => {
            loading(ui(stage === 'space-checked' ? '正在备份 Worka 数据…' : '正在安装 Worka 更新…'));
            return markUpdate(roundId, stage, detail);
          } });
        if (process.platform === 'win32') {
          process.env.WORKA_UPDATE_ROUND_ID = roundId;
          process.env.WORKA_UPDATE_DATA_ROOT = root;
        }
        quitting = true;
        await appPlan.install(() => {
          if (!quitting) return;
          // Restart the shell to reset Squirrel's one-shot native handoff. The
          // journal restores the old profile before its next host can start.
          log('App installation failed');
          relaunchApp(); app.quit();
        });
      } catch {
        appUpdates.discard(roundId);
        await markUpdate(roundId, 'failed', { reason: 'installation' });
        if (quitting) { log('App installation failed'); relaunchApp(); app.quit(); return; }
        quitting = false;
        const failed = await maintenance.recover();
        await startHost();
        if (failed) await finishAppRecovery(failed);
        else await appUpdates.failed(APP_INSTALLATION_ERROR);
        openRememberedDesktop();
        throw new Error(APP_INSTALLATION_ERROR);
      }
      return;
    }
    throw new Error(ui('当前 App 未配置正式更新源，请先手动安装一次正式版 App。'));
  } finally { if (!quitting) maintaining = false; }
}
let acceptingAppUpdates = false, advancingAppUpdate = false, appUpdateTimer: NodeJS.Timeout | undefined;
async function advanceAppUpdate() {
  if (!acceptingAppUpdates || advancingAppUpdate) return;
  clearTimeout(appUpdateTimer); appUpdateTimer = undefined;
  if (quitting) return;
  if (!host?.port || maintaining || recovering || transitioning || agentBusy) {
    appUpdateTimer = setTimeout(() => void advanceAppUpdate(), 2000); appUpdateTimer.unref(); return;
  }
  advancingAppUpdate = true;
  let pending = true;
  try { pending = await appUpdates.advance(installWorka); }
  catch (error) { log(String(error)); }
  finally {
    advancingAppUpdate = false;
    if (pending && !quitting) { appUpdateTimer = setTimeout(() => void advanceAppUpdate(), 2000); appUpdateTimer.unref(); }
  }
}
async function checkLogin(provider: string): Promise<boolean> {
  const binary = await agents.resolve(provider);
  if (!binary) return false;
  const { loginProbe = [] } = await agents.spec(provider);
  return new Promise(resolveLogin => {
    const child = spawn(binary, loginProbe, { env: host!.environment(), stdio: ['ignore', 'pipe', 'pipe'] });
    let output = ''; const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    child.stdout.on('data', data => { output = (output + data).slice(-8192); });
    child.on('error', () => { clearTimeout(timer); resolveLogin(false); });
    child.on('exit', code => { clearTimeout(timer); if (provider === 'relay-codex') resolveLogin(code === 0); else { try { resolveLogin(code === 0 && JSON.parse(output).loggedIn === true); } catch { resolveLogin(false); } } });
  });
}
let agentBusy: Promise<void> | undefined;
// Binary runtimes download while the host keeps running; plugin installs mutate the
// profile through the package manager, so they happen with the host stopped.
async function changeAgent(provider: string, action: 'install' | 'remove') {
  if (agentBusy || maintaining || quitting || recovering || transitioning) throw new Error(ui('正在处理桌面维护，请稍后重试'));
  let finish!: () => void;
  agentBusy = new Promise<void>(resolve => { finish = resolve; });
  try {
    const spec = await agents.spec(provider);
    const binary = (spec.kind ?? 'binary') === 'binary';
    const progress = (percent: number) => window?.webContents.send('worka:agent-progress', { provider, percent });
    if (action === 'install' && binary) await agents.install(provider, progress);
    if (!await confirmActive()) return { changed: false };
    if (action === 'install' && !binary) await agents.prepareInstall(provider, progress);
    // The loaded page stays put while the host restarts; the dialog shows its own
    // busy state and the host 'ready' handler reloads the window when it is back.
    if (!await stopHost()) return { changed: false };
    try {
      if (action === 'install' && !binary) await agents.install(provider, progress);
      if (action === 'install' && binary) await agents.prune(provider);
      if (action === 'remove') await agents.remove(provider);
    } catch (error) {
      log(String(error));
      const failed = await maintenance.recover();
      await startHost();
      if (failed) await finishAppRecovery(failed);
      throw error;
    }
    const failed = await maintenance.recover();
    await startHost();
    if (failed) await finishAppRecovery(failed);
    return { changed: true };
  } finally { agentBusy = undefined; finish(); }
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', show);
  app.on('activate', show);
  app.on('window-all-closed', () => {});
  app.on('will-quit', () => { void lifecycleGuard?.close(); if(lifecycleProbe) void rm(lifecycleProbe,{force:true}); });
  app.on('before-quit', event => { if (!quitting) { event.preventDefault(); void quit(); } });
  void app.whenReady().then(async () => {
    await mkdir(root, { recursive: true, mode: 0o700 });
    logPath = resolve(root, 'desktop.log');
    if (existsSync(logPath) && (await stat(logPath)).size > 2 * 1024 * 1024) await writeFile(logPath, '');
    preference = await readLocalePreference(localePath);
    const candidateToken = process.env.WORKA_UPDATE_CANDIDATE_TOKEN, gateFd = Number(process.env.WORKA_UPDATE_GATE_FD), lifeFd = Number(process.env.WORKA_UPDATE_LIFE_FD); delete process.env.WORKA_UPDATE_CANDIDATE_TOKEN; delete process.env.WORKA_UPDATE_GATE_FD; delete process.env.WORKA_UPDATE_LIFE_FD;
    let activeRuntime = app.isPackaged ? await resolveActiveRuntime(root, bundledRuntime) : { runtime: bundledRuntime, version: app.getVersion() };
    runtime = activeRuntime.runtime;
    let activeVersion = activeRuntime.version || app.getVersion();
    let probe = '';
    if (app.isPackaged && WORKA_CUSTOM_UPDATE_BUILD) {
      probe = lifecycleProbe = resolve(root, '.worka-lifecycle-probe');
      await rm(probe,{force:true}); await copyFile(resolve(app.getAppPath(), 'dist/app-update-swap'), probe, constants.COPYFILE_EXCL);
      lifecycle = await beginCustomAppLifecycle(resolve(process.execPath, '../../..'), root, probe, activeVersion, {pid:process.pid,token:candidateToken,gate:gateFd,life:lifeFd});
      if (lifecycle.kind === 'busy') { await rm(probe,{force:true}); lifecycleProbe=''; await dialog.showMessageBox({message:ui('Worka 正在更新，或其他用户正在使用 Worka。请稍后重新打开。')}); quitting = true; app.exit(); return; }
      if (lifecycle.kind === 'restart') { await rm(probe,{force:true}); lifecycleProbe=''; quitting = true; relaunchApp(); app.exit(); return; }
      if (lifecycle.kind === 'normal') { lifecycleGuard = lifecycle.guard; await rm(probe,{force:true}); lifecycleProbe=''; }
    }
    activeRuntime = app.isPackaged ? await resolveActiveRuntime(root, bundledRuntime) : { runtime: bundledRuntime, version: app.getVersion() };
    runtime = activeRuntime.runtime;
    activeVersion = activeRuntime.version || app.getVersion();
    await recordElectronExecutablePath(root, process.execPath, runtime);
    internalEdition = existsSync(resolve(runtime, 'node_modules/@realiz3r/worka/dist/internal-release.json')) && JSON.parse(readFileSync(resolve(runtime, 'node_modules/@realiz3r/worka/dist/internal-release.json'), 'utf8')).edition === 'internal';
    createWindow();
    windowInitialized = true;
    updateMenus();
    const icon = nativeImage.createFromPath(resolve(app.getAppPath(), 'dist/tray.png'));
    tray = new Tray(icon); tray.setToolTip('Worka'); tray.on('click', show);
    updateMenus();
    maintenance = new Maintenance(root, runtime, () => host!.environment(), log);
    agents = new AgentRuntimes(root, runtime, { environment: () => host!.environment(), log });
    const startupJournal = await readFile(maintenance.journal, 'utf8').then(text => JSON.parse(text), error => { if (error.code !== 'ENOENT') throw error; });
    const committedStartup = startupJournal?.kind === 'app' && await readUpdateCommit(root, startupJournal.roundId);
    delete process.env.WORKA_UPDATE_ROUND_ID;
    delete process.env.WORKA_UPDATE_DATA_ROOT;
    const interrupted = await maintenance.recover();
    if (interrupted) {
      activeRuntime = app.isPackaged ? await resolveActiveRuntime(root, bundledRuntime) : { runtime: bundledRuntime, version: app.getVersion() };
      runtime = activeRuntime.runtime;
      activeVersion = activeRuntime.version || app.getVersion();
      internalEdition = existsSync(resolve(runtime, 'node_modules/@realiz3r/worka/dist/internal-release.json')) && JSON.parse(readFileSync(resolve(runtime, 'node_modules/@realiz3r/worka/dist/internal-release.json'), 'utf8')).edition === 'internal';
      await recordElectronExecutablePath(root, process.execPath, runtime);
      maintenance = new Maintenance(root, runtime, () => host!.environment(), log);
      agents = new AgentRuntimes(root, runtime, { environment: () => host!.environment(), log });
    }
    const candidate = await maintenance.appCandidate();
    if (candidate) await markUpdate(candidate.roundId, 'candidate-started', undefined, applicationStartedAt);
    // Profile files are made during startup, so inspect before initializeInstance.
    // Existing profiles (including upgrades) retain the legacy local-desktop migration.
    const firstInstallation = !existsSync(resolve(root, 'preferences.json'))
      && !existsSync(resolve(root, 'dsh')) && !existsSync(resolve(root, 'desktop-sources.json'));
    const instance = await initializeInstance(root, runtime);
    host = new Host(runtime, instance.home, instance.patch, instance.workspace, log);
    const appSourcePath = resolve(runtime, 'app-updates.json');
    const source = app.isPackaged && existsSync(appSourcePath)
      ? appUpdateSource(JSON.parse(readFileSync(appSourcePath, 'utf8')), internalEdition ? 'internal' : 'external') : undefined;
    const targetApp = resolve(process.execPath, '../../..');
    appUpdates = new AppUpdates(source, activeVersion, internalEdition ? 'internal' : 'external', (method, input) => host!.request(method, input, 10 * 60_000),
      source?.mode === 'custom' ? async (updateSource, version, context) => {
        const { token } = updateSource.requiresAuth ? await host!.request('desktop.appAuthorization') : {};
        return new CustomAppUpdater(updateSource, version, activeVersion, internalEdition ? 'internal' : 'external', token, resolve(root, 'app-downloads'),
          async (archive, manifest) => {
            const prepared = await prepareCustomInstall({ archive, manifest, target: targetApp, root, helper: resolve(app.getAppPath(), 'dist/app-update-helper.cjs'), swap: resolve(app.getAppPath(), 'dist/app-update-swap'), node: process.execPath, pid: process.pid, roundId: context?.roundId });
            return { backupFormat: prepared.backupFormat, launch: async () => { await prepared.launch(); app.quit(); } };
          },
          fetch,
          {
            root,
            currentRuntime: runtime,
            currentShellSha256: () => memoizedElectronShellSha256(targetApp),
            prepareRuntimeInstall: async (runtimePath, manifest) => {
              const prepared = await prepareDifferentialRuntimeInstall({ runtimePath, manifest, target: targetApp, root, helper: resolve(app.getAppPath(), 'dist/app-update-helper.cjs'), swap: resolve(app.getAppPath(), 'dist/app-update-swap'), node: process.execPath, pid: process.pid, currentVersion: activeVersion, currentRuntime: runtime, roundId: context?.roundId });
              return { backupFormat: prepared.backupFormat, launch: async () => { await prepared.launch(); app.quit(); } };
            },
          }, context);
      } : githubAppUpdaterFactory(() => host!.request('desktop.appAuthorization'), process.platform === 'win32' ? 'win32' : 'darwin',
        process.platform === 'win32' ? { installDir: dirname(process.execPath), root, quit: () => app.quit() } : undefined), log, {
        load: async () => {
          try { return JSON.parse(await readFile(resolve(root, 'app-update.json'), 'utf8')); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
          return undefined;
        },
        save: async state => { const file = resolve(root, 'app-update.json'); await writeFile(file + '.tmp', JSON.stringify(state), { mode: 0o600 }); await rename(file + '.tmp', file); window?.webContents.send('worka:host-update'); },
      }, updateRound);
    host.on('ready', () => { if (maintaining) return; openRememberedDesktop(); });
    host.on('updates', () => void advanceAppUpdate());
    host.on('notification', deliverNotification);
    host.on('failure', error => void recover(error));
    directory = new DesktopOwnerDirectory(resolve(root, 'desktop-sources.json'), {
      localOrigin: () => `http://127.0.0.1:${host!.port}`,
      fetch: (url, options) => window!.webContents.session.fetch(url, options),
      navigate: navigateOwner, authenticate,
    }, { localOnly: internalEdition });
    await directory.restore();
    if (firstInstallation) {
      await directory.requireFirstConnection();
      // Internal App starts locally, while retaining the first-model setup prompt.
      if (internalEdition) await directory.chooseLocal();
    }
    const mainOwner = (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) => event.sender === window?.webContents && event.senderFrame === window.webContents.mainFrame && directory.isAdmittedDocument(event.senderFrame.url);
    ipcMain.on('worka:titlebar-theme', (event, scheme: unknown) => {
      if (process.platform === 'win32' && mainOwner(event) && (scheme === 'light' || scheme === 'dark')) window!.setTitleBarOverlay({ symbolColor: scheme === 'dark' ? '#ffffff' : '#1c1c1c' });
    });
    ipcMain.on('worka:exit-full-screen', event => { if (mainOwner(event) && window!.isFullScreen()) window!.setFullScreen(false); });
    ipcMain.on('worka:entry-bootstrap', event => {
      const auth = authenticationWindows.get(event.sender.id);
      if (auth && event.senderFrame === auth.window.webContents.mainFrame && new URL(event.senderFrame.url).origin === WORKA_CLOUD_PORTAL && auth.kind === 'cloud') { event.returnValue = { portal: true }; return; }
      if (!mainOwner(event)) { event.returnValue = null; return; }
      event.returnValue = { owner: true, fullScreen: window?.isFullScreen() === true, cloudEnabled: !internalEdition, remoteConnectionsEnabled: !internalEdition, local: isWorkbenchDocument(event.senderFrame!.url, directory.local().origin), current: directory.bootstrap(event.senderFrame!.url) };
    });
    ipcMain.handle('worka:cloud-prepare', async (event, input: { origin?: string; purpose?: 'checkout' }) => {
      const auth = authenticationWindows.get(event.sender.id);
      if (!auth || auth.kind !== 'cloud' || event.senderFrame !== auth.window.webContents.mainFrame || new URL(event.senderFrame.url).origin !== WORKA_CLOUD_PORTAL) throw new Error('拒绝云端接入来源');
      const response = await auth.window.webContents.session.fetch(WORKA_CLOUD_PORTAL + '/api/desktop-sources', { credentials: 'include', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error('请重新登录云端');
      const metadata = await response.json();
      if (input?.purpose === 'checkout') {
        const origins = checkoutOrigins(metadata);
        if (!origins.includes(input.origin ?? '')) throw new Error('付款入口尚未确认');
        for (const origin of origins) auth.approvedOrigins.add(origin);
        return { ready: true };
      }
      if (!parseCloudDirectory(metadata).some(row => row.origin === input?.origin)) throw new Error('当前账号尚未授权这个云桌面');
      auth.approvedOrigins.add(input.origin!); return { ready: true };
    });
    ipcMain.handle('worka:owner', (event, request) => { if (!mainOwner(event)) throw new Error('拒绝桌面目录调用来源'); return directory.request(request); });
    ipcMain.on('worka:owner-cancel', (event, requestId: string) => { if (mainOwner(event)) directory.cancel(requestId); });
    ipcMain.handle('worka:desktop', async (event, method: string, input: any) => {
      const senderFrame = event.senderFrame;
      if (!host?.port || !senderFrame || !canInvokeDesktop(event.sender === window?.webContents, senderFrame === window?.webContents.mainFrame, senderFrame.url, host.port)) throw new Error(ui('拒绝桌面调用来源'));
      if (maintaining) throw new Error(ui('正在安装 Worka 更新'));
      switch (method) {
        case 'entry.bootstrap': { if (new URL(senderFrame.url).searchParams.get('choose') !== '1') await directory.migrateExistingLocal(); return { current: directory.bootstrap(senderFrame.url) }; }
        case 'phoneDiscovery.get': return { state: directory.phoneDiscovery() ?? null };
        case 'phoneDiscovery.set': await directory.rememberPhoneDiscovery(input?.state); return { saved: true };
        case 'entry.local': await directory.chooseLocal(); return { selected: true };
        case 'entry.modelSetupFinished': await directory.finishFirstLocalModelSetup(); return { saved: true };
        case 'locale.get': return { preference };
        case 'locale.set': { const next = localePreference(input?.preference); await saveLocale(next); preference = next; updateMenus(); return { preference }; }
        case 'usageHistory.cancel': usageExport?.abort(); return;
        case 'usageHistory.reveal': {
          if (!usageExportPath) throw new Error('No completed usage history export');
          await stat(usageExportPath);
          shell.showItemInFolder(usageExportPath);
          return;
        }
        case 'usageHistory.save': {
          if (!window || usageExport || (input?.range !== 'week' && input?.range !== 'all') || typeof input.includeText !== 'boolean' || typeof input.token !== 'string'
            || (input.jobId !== undefined && typeof input.jobId !== 'string'))
            throw new Error('Invalid usage history export');
          const controller = usageExport = new AbortController();
          const sender = event.sender, origin = new URL(senderFrame.url).origin;
          const stop = () => controller.abort();
          sender.once('destroyed', stop);
          sender.once('did-navigate', stop);
          try {
            const selected = await dialog.showSaveDialog(window, { defaultPath: 'worka-usage-history.jsonl.gz' });
            if (selected.canceled || !selected.filePath || controller.signal.aborted) return { saved: false };
            const archive = await fetch(new URL('/workbench/usage-history/export', origin), { method: 'POST', redirect: 'error',
              headers: { 'content-type': 'application/json', 'x-workbench-token': input.token },
              body: JSON.stringify({ range: input.range, includeText: input.includeText, jobId: input.jobId }), signal: controller.signal });
            await saveUsageArchive(selected.filePath, archive, controller.signal);
            usageExportPath = selected.filePath;
            return { saved: true };
          } finally {
            controller.abort();
            sender.off('destroyed', stop); sender.off('did-navigate', stop);
            usageExport = undefined;
          }
        }
        case 'comment.capture': {
          if (!window?.isVisible()) throw new Error(ui('工作台窗口不可见，请重新圈选'));
          return captureCommentPage(event.sender, input?.rect);
        }
        case 'noteFile.available': return process.platform === 'darwin';
        case 'noteFile.open': {
          if (process.platform !== 'darwin' || typeof input?.noteId !== 'string' || typeof input?.ref?.id !== 'string' ||
              (input.operation !== 'open' && input.operation !== 'reveal')) throw new Error('Invalid native note file request');
          const localHost = host, child = host.child, url = senderFrame.url;
          const path: string = await localHost.request('noteFile.materialize', { noteId: input.noteId, ref: { id: input.ref.id } });
          if (maintaining || host !== localHost || host.child !== child || event.sender !== window?.webContents ||
              event.senderFrame !== window.webContents.mainFrame || senderFrame.url !== url || !window.isFocused())
            throw new Error('Worka window changed');
          if (input.operation === 'reveal') shell.showItemInFolder(path);
          else {
            const error = await shell.openPath(path);
            if (error) throw new Error(error);
          }
          return { opened: true };
        }
        case 'source.open': {
          const localHost = host, child = host.child, frame = senderFrame, url = frame.url;
          return revealDesktopSource(input, localHost, () => host === localHost && host.child === child && !maintaining &&
            event.sender === window?.webContents && event.senderFrame === window.webContents.mainFrame && frame.url === url &&
            isWorkbenchDocument(frame.url, `http://127.0.0.1:${host.port}`), path => shell.showItemInFolder(path));
        }
        case 'hostUpdates.get': return localizeHostUpdate(await appUpdates.view());
        case 'hostUpdates.check': return localizeHostUpdate(await appUpdates.check());
        case 'hostUpdates.pause': return localizeHostUpdate(await appUpdates.pause());
        case 'hostUpdates.prepare': { try { const next = await appUpdates.prepare(input?.target); void advanceAppUpdate(); return localizeHostUpdate(next); } catch(error) { throw new Error(ui(error instanceof Error ? error.message : String(error))); } }
        case 'github.updateCredential': { await host.request(method, input); return localizeHostUpdate(await appUpdates.check()); }
        case 'hostUpdates.apply': return installWorka(input?.roundId).catch(error => recover(String(error)));
        case 'agents.list': return agents.list();
        case 'agents.install': return agentSetup.run(input?.provider, () => changeAgent(input?.provider, 'install'));
        case 'agents.resume': return agentSetup.take();
        case 'agents.remove': return changeAgent(input?.provider, 'remove').catch(async error => { await recover(String(error)); throw error; });
        case 'status': {
          const [status, codex, claude, agentList] = await Promise.all([host.request('status'), checkLogin('relay-codex'), checkLogin('relay-claude'), agents.list()]);
          const providers = Object.fromEntries(agentList.map(item => [item.provider, item.kind === 'plugin' && item.installed && item.configured === true]));
          return { ...status, codex, claude, providers, firstLocalModelSetupPending: directory.firstLocalModelSetupPending(), capabilities: { openDesktopSource: true } };
        }
        case 'deepseek.save': case 'deepseek.verify': return host.request(method, input);
        case 'model.select': {
          const target = input?.provider;
          if (['relay-codex', 'relay-claude'].includes(target) && !await checkLogin(target)) {
            if (!await agents.resolve(target)) throw new Error(ui('请先在模型接入中下载并接入该 Agent 运行时'));
            throw new Error(ui('请先在官方客户端登录，再重新检测'));
          }
          const plugin = (await agents.list()).find(item => item.provider === target && item.kind === 'plugin');
          if (plugin && !plugin.installed) throw new Error(ui('请先在模型接入中安装此接入插件'));
          if (plugin && !plugin.configured) throw new Error(ui('请先创建接入配置文件，再重新检测'));
          return host.request(method, input);
        }
        default: throw new Error(ui('不支持的桌面操作'));
      }
    });
    await startRuntimeHost({candidate: !!candidate, preparePlugins: () => agents.updateInstalledPlugins(), updateAgents: () => agents.updateInstalled(), start: () => startHost(true), report: error => log(String(error)), commit: async () => {
      if (!candidate) return;
      const verified = await host!.request('startup.verify', { roundId: candidate.roundId });
      if (startupJournal?.commitFormat === 1 && verified?.releaseAcknowledgement !== 1) throw new Error('更新目标不支持提交确认协议');
      await markUpdate(candidate.roundId, 'startup-verified');
      const commit = async () => {
        if (process.platform === 'win32') {
          await commitWindowsUpdate({ installDir: dirname(process.execPath), root, roundId: candidate.roundId, allowLegacy: startupJournal?.commitFormat !== 1 });
        } else await commitUpdateRound(root, candidate.roundId, { version: candidate.version, edition: internalEdition ? 'internal' : 'external' });
        await markUpdate(candidate.roundId, 'committed');
        await maintenance.complete();
      };
      if (lifecycle?.kind === 'candidate') {
        const adopted=await transferCandidateLock(lifecycle.candidate,probe); lifecycleGuard=adopted.guard;
        try { await commit(); }
        finally { closeSync(lifecycle.candidate.gate); closeSync(lifecycle.candidate.life); await adopted.adopted.close(); await rm(probe,{force:true}); lifecycleProbe=''; }
      } else await commit();
      if (verified?.releaseAcknowledgement === 1) await host!.request('startup.released', { roundId: candidate.roundId }, 10 * 60_000);
      // Legacy maintenance journals also acquire the new success acknowledgement.
      try {
        if (verified?.releaseAcknowledgement === 1) {
          const releasedAt = await markUpdateBusinessReleased(root, candidate.roundId);
          if (startupJournal?.commitFormat !== 1) await markUpdate(candidate.roundId, 'business-released', undefined, releasedAt);
        }
      } catch { log('App business release receipt deferred'); }
      await appUpdates.complete();
      void (async () => {
        await markUpdate(candidate.roundId, 'cleanup-started', { owner: 'runtime' });
        if (runtime === bundledRuntime) {
          await rm(resolve(root, 'runtimes/current'), { force: true });
          await rm(resolve(root, 'runtimes/previous'), { force: true });
        }
        await maintenance.cleanup();
        await markUpdate(candidate.roundId, 'cleanup-finished', { owner: 'runtime' });
      })().catch(() => { log('App runtime cleanup deferred'); void markUpdate(candidate.roundId, 'cleanup-pending', { owner: 'runtime' }); });
    }});
    if (committedStartup && !candidate) {
      try {
        const at = await markUpdateBusinessReleased(root, committedStartup.roundId);
        await markUpdate(committedStartup.roundId, 'business-released', undefined, at);
      } catch { log('App business release receipt deferred'); }
      void maintenance.cleanup().catch(() => log('App runtime cleanup deferred'));
    }
    if (interrupted) {
      let detail = '安装或启动核验失败，已恢复更新前的版本和数据。';
      const failurePath=resolve(root,'custom-update-failure.json');
      try { const failure=JSON.parse(await readFile(failurePath,'utf8')); if(failure.code==='other-instances' && failure.roundId===interrupted) detail='还有其他 Worka 实例正在运行，请关闭它们后重试更新。'; }
      catch(error) { if((error as NodeJS.ErrnoException).code!=='ENOENT') log('Invalid custom update failure record'); }
      await finishAppRecovery(interrupted,detail); await rm(failurePath,{force:true}); await (window && !window.isDestroyed() ? dialog.showMessageBox(window, { message: ui(detail) }) : dialog.showMessageBox({ message: ui(detail) }));
    }
    if (!candidate && !interrupted) await appUpdates.reconcileInstalled(async id => {
      const committed = await readUpdateCommit(root, id);
      if (committed?.version === activeVersion && committed.edition === (internalEdition ? 'internal' : 'external')) {
        try {
          const at = await markUpdateBusinessReleased(root, id);
          await markUpdate(id, 'business-released', undefined, at);
        } catch { log('App business release receipt deferred'); }
      }
    });
    if (app.isPackaged && process.platform === 'darwin' && source?.mode === 'custom') {
      // Cleanup runs in the helper or after business startup, never while the
      // candidate is loading and never while it can still need a rollback.
      void cleanupCommittedCustomAppUpdates(targetApp, root).catch(() => log('App staging cleanup deferred'));
    }
    acceptingAppUpdates = true;
    await advanceAppUpdate();
    void appUpdates.check().catch(error => log(String(error)));
    const updateTimer = setInterval(() => { if (!maintaining && !quitting && !transitioning && !recovering && host?.port) void appUpdates.check().catch(error => log(String(error))); }, 6 * 60 * 60_000);
    updateTimer.unref();
  }).catch(async error => {
    if (lifecycleProbe) { await rm(lifecycleProbe, { force: true }).catch(() => {}); lifecycleProbe = ''; }
    log(String(error));
    if (host || await maintenance?.appCandidate()) {
      void recover(error instanceof DesktopDataCompatibilityError ? error : ui('Worka 启动失败：') + String(error));
      return;
    }
    void dialog.showMessageBox({ type: 'error', message: ui('Worka 启动失败'), detail: String(error) }).then(() => { quitting = true; app.quit(); });
  });
}
