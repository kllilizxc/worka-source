import { applyTheme, resolveTheme, type Theme, type ThemeCatalog } from '@dsh-workbench/runtime/internal';
import light from '../../design/themes/light/theme.json';
import dark from '../../design/themes/dark/theme.json';
import { installOwnerPageDiagnostics, markOwnerPage } from '../browser/owner-page-diagnostics';
import { observeNativeReadable } from './native-readable';
import { createStartupCoordinator, parseWorkbenchBootstrap, readWorkbenchBootstrap } from './workbench-startup';
import { clearStartupContext, parseRecoveryContext, readStartupContext, saveStartupContext, startupContext,
  validRecoveryHash, type SavedStartupContext } from './startup-context';
import { getStartupState, reloadOnlineWorkbench, retryStartup, setStartupRetry, setStartupState } from './startup-state';
import { getWorkbenchPwaRegistration, registerWorkbenchPwa, retireStaleWorkbenchPwa, syncWorkbenchPwaUpdate } from './pwa-registration';
import { NOTE_RUNTIME_MOBILE_VIEWPORT, setHomeConversationPending, waitForHomeConversationSettled, waitForInitialDesktopQuiet, warmNoteRuntimeBroker } from './note-runtime-broker';
import { getWorkingSetStore } from './working-set';
import { validDesktopTarget } from '../worka-source-contract';
import { WORKBENCH_ONLINE_NAVIGATION, type WorkbenchBootstrap } from '../workbench-bootstrap';
import { clearOwnerOpening, ownerOpeningDesktopId, readOpeningHintShellVersion, readOwnerOpening, seedOwnerOpening, updateOpeningHintCookie } from './owner-opening';
import './generated.css';
import './host.css';
import './model-switch-progress.css';
import './home-reminder.css';
import './notification-toasts.css';
import './updates.css';
import './remote-access-control.css';
import './phone-continuation.css';
import './model-settings.css';
import './desktop-control.css';
import './connected-desktops.css';
import './super-agent-welcome.css';
import './styles/comments.css';
import './management.css';
import './desktop-window';

let openingBootstrap = readOwnerOpening();
const LAST_SHELL_VERSION_KEY = 'worka:last-shell-version';
const SEEN_SHELL_VERSIONS_KEY = 'worka:seen-shell-versions';
const currentShellVersion = document.documentElement.dataset.workaShellVersion;
const seenShellVersions = (() => {
  const seen: string[] = [];
  const push = (v: unknown) => {
    if (typeof v === 'string' && /^[a-f0-9]{16,64}$/.test(v) && !seen.some(item => item.startsWith(v) || v.startsWith(item))) {
      seen.push(v);
    }
  };
  try {
    const parsed = JSON.parse(localStorage.getItem(SEEN_SHELL_VERSIONS_KEY) ?? '[]');
    if (Array.isArray(parsed)) for (const item of parsed) push(item);
  } catch {}
  try { push(localStorage.getItem(LAST_SHELL_VERSION_KEY)); } catch {}
  push(readOpeningHintShellVersion());
  return seen;
})();
function recordSeenShellVersion(version: string) {
  if (!/^[a-f0-9]{16,64}$/.test(version)) return;
  try { localStorage.setItem(LAST_SHELL_VERSION_KEY, version); } catch {}
  const next = [version, ...seenShellVersions.filter(v => !version.startsWith(v) && !v.startsWith(version))].slice(0, 12);
  try { localStorage.setItem(SEEN_SHELL_VERSIONS_KEY, JSON.stringify(next)); } catch {}
  updateOpeningHintCookie({ shellVersion: version });
}
const isShellVersionUpdate = Boolean(
  currentShellVersion
  && /^[a-f0-9]{16,64}$/.test(currentShellVersion)
  && seenShellVersions.length > 0
  && !seenShellVersions.some(v => currentShellVersion.startsWith(v) || v.startsWith(currentShellVersion)),
);

const element = document.getElementById('root');
if (!element) throw new Error('工作台页面缺少根节点');
const entry = new URL(location.href);
if (entry.searchParams.has(WORKBENCH_ONLINE_NAVIGATION)) {
  entry.searchParams.delete(WORKBENCH_ONLINE_NAVIGATION);
  history.replaceState(history.state, '', entry.href);
}
let startupShellNode: HTMLElement | undefined, mounted = false, closed = false;
let releaseEarlyNativeReadable: (() => void) | undefined;
let saved: SavedStartupContext | undefined;
const nativeRecovery = parseRecoveryContext(window.__WORKA_RECOVERY__);
const recoveryDocument = window.__WORKA_RECOVERY__ !== undefined;
try { saved = nativeRecovery ? { ...nativeRecovery, remoteOwner: true, session: 1 }
  : readStartupContext(localStorage, location.origin); } catch { /* Storage is optional. */ }

function applyCatalog(catalog: ThemeCatalog = { revision: 'bundled', themes: [light, dark] as Theme[] }) {
  if (!catalog || !Array.isArray(catalog.themes) || !catalog.themes.length) return;
  let preference = 'system';
  try { preference = localStorage.getItem('worka:theme') || 'system'; } catch {}
  const darkPreferred = matchMedia('(prefers-color-scheme: dark)').matches;
  const previousCatalog = window.__WORKA_THEMES__;
  const previousResolved = previousCatalog?.themes?.length ? resolveTheme(previousCatalog.themes, preference, darkPreferred) : undefined;
  const resolved = resolveTheme(catalog.themes, preference, darkPreferred);
  window.__WORKA_THEMES__ = catalog;
  if (!previousResolved || document.documentElement.dataset.workaTheme !== resolved.id || JSON.stringify(previousResolved.tokens) !== JSON.stringify(resolved.tokens)) {
    applyTheme(resolved);
  }
  updateOpeningHintCookie({ scheme: resolved.colorScheme === 'dark' ? 'dark' : 'light' });
  window.dispatchEvent(new CustomEvent('worka-themes', { detail: catalog }));
}
applyCatalog();
// WK's private local resource scheme does not need Web Crypto's secure-context
// APIs. UUIDs are request identities, generated from the shared random source.
if (!crypto.randomUUID) Object.defineProperty(crypto, 'randomUUID', { value: () => {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 15) | 64; bytes[8] = (bytes[8]! & 63) | 128;
  const hex = [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
} });

function applySaved(context: SavedStartupContext) {
  window.__WORKA_SOURCE__ = context.source;
  window.__WORKA_CONTENT_IDENTITY__ = context.identity;
  window.__WORKBENCH__ = { canvasDesktop: context.canvasMode !== 'dom', profileKey: context.profileKey, remoteOwner: context.remoteOwner, session: context.session };
  // Browser installations never revive a native bridge identity from disk.
  if (nativeRecovery && context.connectionId) window.__WORKA_OWNER_CLIENT__ = { connectionId: context.connectionId, desktopId: context.desktopId };
  if (context.desktopId && !new URL(location.href).searchParams.has('desktop')) {
    const url = new URL(location.href); url.searchParams.set('desktop', context.desktopId);
    try { history.replaceState(history.state, '', url); } catch {}
  }
  if (nativeRecovery && context.hash !== undefined) {
    const url = new URL(location.href); url.hash = context.hash;
    try { history.replaceState(history.state, '', url); } catch {}
  }
}
function saveNativeContext(context: SavedStartupContext) {
  const bridge = (window as unknown as { webkit?: { messageHandlers?: { workaStorage?: { postMessage(value: unknown): Promise<unknown> } } } }).webkit?.messageHandlers?.workaStorage;
  if (!bridge) return;
  void Promise.resolve().then(() => bridge.postMessage({ version: 1, method: 'context.save', context })).catch(() => {});
}
function saveContext() {
  if (!saved) return;
  if (!nativeRecovery) { try { saveStartupContext(localStorage, saved); } catch {} }
  saveNativeContext(saved);
}
let userInteracted = false;
for (const ev of ['keydown', 'input', 'paste', 'drop'] as const) {
  window.addEventListener(ev, () => { userInteracted = true; }, { once: true, capture: true, passive: true });
}
function isPageSafeForShellSwap() {
  if (userInteracted) return false;
  const active = document.activeElement;
  if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || (active as HTMLElement).isContentEditable)) return false;
  return true;
}
function reconcileShellVersion(serverShellVersion: string | undefined) {
  const localShellVersion = document.documentElement.dataset.workaShellVersion;
  if (!serverShellVersion || !localShellVersion || serverShellVersion === localShellVersion) return;
  const reloadGuardKey = 'worka:shell-version-reload';
  let alreadyReloadedFor = '';
  try { alreadyReloadedFor = sessionStorage.getItem(reloadGuardKey) ?? ''; } catch {}
  // On a fresh launch (e.g. a Service Worker served a cached offline-shell.html
  // from an earlier build), retire the stale worker first so subsequent normal
  // navigations stop serving the old shell, then swap to the online shell once.
  if (performance.now() < 8_000 && isPageSafeForShellSwap() && alreadyReloadedFor !== serverShellVersion) {
    void retireStaleWorkbenchPwa().finally(() => {
      if (closed || !isPageSafeForShellSwap()) return;
      try { sessionStorage.setItem(reloadGuardKey, serverShellVersion); } catch {}
      reloadOnlineWorkbench();
    });
    return;
  }
  // Ensure the Service Worker registration updates immediately in the background.
  void (getWorkbenchPwaRegistration() ? Promise.resolve(getWorkbenchPwaRegistration()) : registerWorkbenchPwa()).then(async reg => {
    if (!reg || closed) return;
    await syncWorkbenchPwaUpdate(isPageSafeForShellSwap);
  });
}
function applyOnline(bootstrap: WorkbenchBootstrap) {
  window.__WORKBENCH__ = bootstrap.workbench;
  window.__WORKA_SOURCE__ = bootstrap.source;
  window.__WORKA_CONTENT_IDENTITY__ = bootstrap.contentIdentity;
  const ownerDesktop = window.__WORKA_OWNER_CLIENT__?.desktopId;
  const embeddedDesktopId = bootstrap.opening?.desktopId ?? ownerOpeningDesktopId();
  if (ownerDesktop && embeddedDesktopId && embeddedDesktopId !== ownerDesktop) {
    clearOwnerOpening();
  } else if (bootstrap.opening) {
    seedOwnerOpening(bootstrap.opening);
  }
  if (bootstrap.themes) applyCatalog(bootstrap.themes);
  reconcileShellVersion(bootstrap.workbench.shellVersion);
  if (bootstrap.workbench.remoteOwner) {
    setHomeConversationPending(true);
    installOwnerPageDiagnostics();
    const runtimeVersion = bootstrap.workbench.noteRuntimeVersion;
    if (runtimeVersion && !window.matchMedia?.(NOTE_RUNTIME_MOBILE_VIEWPORT)?.matches) {
      void waitForHomeConversationSettled(14_000).then(() => warmNoteRuntimeBroker(runtimeVersion));
    }
  }
  const selected = ownerDesktop ?? new URL(location.href).searchParams.get('desktop');
  const earlyReadableDesktop = validDesktopTarget(selected) ? selected : embeddedDesktopId;
  if (!recoveryDocument && window.__WORKA_NATIVE_SHELL__ && earlyReadableDesktop) {
    releaseEarlyNativeReadable?.();
    releaseEarlyNativeReadable = observeNativeReadable(
      window,
      earlyReadableDesktop,
      window.__WORKA_OWNER_CLIENT__?.connectionId ?? bootstrap.source?.id ?? 'local',
    );
  }
  lastForegroundCheck = Date.now();
  saved = startupContext(bootstrap, location.origin, validDesktopTarget(selected) ? selected : saved?.desktopId, window.__WORKA_OWNER_CLIENT__?.connectionId);
  if (saved) saved.hash = location.hash;
  saveContext();
}
let pwaScheduled = false, pwaTimer: ReturnType<typeof setTimeout> | undefined;
function releaseStartupRoot() {
  releaseEarlyNativeReadable?.();
  releaseEarlyNativeReadable = undefined;
  if (startupShellNode?.parentNode === element) startupShellNode.remove();
  startupShellNode = undefined;
}
window.__WORKA_RELEASE_STARTUP_ROOT__ = releaseStartupRoot;

function schedulePwaRegistration(delayMs = 1_500) {
  if (pwaScheduled || closed || recoveryDocument
    || (window as Window & { __WORKA_DIAGNOSTIC_PAGE__?: boolean }).__WORKA_DIAGNOSTIC_PAGE__ === true) return;
  clearTimeout(pwaTimer);
  const remoteOwner = window.__WORKBENCH__?.remoteOwner === true;
  const effectiveDelay = remoteOwner ? Math.max(delayMs, 20_000) : delayMs;
  pwaTimer = setTimeout(() => {
    pwaTimer = undefined;
    if (pwaScheduled || closed) return;
    pwaScheduled = true;
    const register = () => {
      if (closed) return;
      void registerWorkbenchPwa().then(reg => {
        if (reg && !closed) void syncWorkbenchPwaUpdate(isPageSafeForShellSwap);
      });
    };
    const runWhenIdle = () => {
      if (closed) return;
      if (typeof requestIdleCallback === 'function') requestIdleCallback(register, { timeout: 2_000 });
      else register();
    };
    if (remoteOwner) void waitForInitialDesktopQuiet(6_000).then(runWhenIdle, () => {});
    else runWhenIdle();
  }, effectiveDelay);
}

let startupProgressState: { loadedBytes: number; totalBytes: number; visible: boolean; updating: boolean } | undefined;

function formatByteSize(bytes: number): string {
  if (bytes <= 0) return '0 KB';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function renderStartupProgress() {
  if (!startupProgressState?.visible || startupProgressState.totalBytes <= 0) return;
  const isEn = typeof navigator !== 'undefined' && /^en\b/i.test(navigator.language || '');
  const rawRatio = Math.max(0, Math.min(1, startupProgressState.loadedBytes / startupProgressState.totalBytes));
  const barRatio = rawRatio > 0 ? Math.max(0.02, rawRatio) : 0;
  const percent = Math.min(100, Math.round(rawRatio * 100));
  const label = startupProgressState.updating
    ? (isEn ? `Updating Worka… ${percent}%` : `正在更新新版本界面… ${percent}%`)
    : (isEn ? `Syncing interface… ${percent}%` : `正在同步界面资源… ${percent}%`);
  const detail = `${formatByteSize(startupProgressState.loadedBytes)} / ${formatByteSize(startupProgressState.totalBytes)}`;

  if (startupShellNode) {
    const status = startupShellNode.querySelector<HTMLElement>('.loading-status');
    const track = startupShellNode.querySelector<HTMLElement>('.loading-track');
    const fill = track?.firstElementChild as HTMLElement | null;
    const textEl = status?.querySelector<HTMLElement>('p');
    if (status && track && fill && textEl) {
      track.classList.add('is-determinate');
      track.removeAttribute('aria-hidden');
      track.setAttribute('role', 'progressbar');
      track.setAttribute('aria-valuemin', '0');
      track.setAttribute('aria-valuemax', '100');
      track.setAttribute('aria-valuenow', String(percent));
      fill.style.transform = `scaleX(${barRatio.toFixed(4)})`;
      textEl.textContent = label;
      let meta = status.querySelector<HTMLElement>('.loading-progress-meta');
      if (!meta) {
        meta = document.createElement('span');
        meta.className = 'loading-progress-meta';
        status.append(meta);
      }
      meta.textContent = detail;
    }
  }
}

function observeStartupProgress() {
  const chunks = [...document.querySelectorAll<HTMLLinkElement>('link[rel="modulepreload"][data-worka-opening-preload]')]
    .map(link => ({ link, bytes: Number(link.dataset.workaOpeningPreload) }))
    .filter(chunk => chunk.bytes > 0);
  if (!chunks.length) return;
  const progress = { loadedBytes: 0, totalBytes: chunks.reduce((sum, chunk) => sum + chunk.bytes, 0), visible: false, updating: isShellVersionUpdate };
  startupProgressState = progress;
  const listeners = new AbortController();
  for (const { link, bytes } of chunks) {
    const loaded = () => {
      progress.loadedBytes += bytes;
      renderStartupProgress();
    };
    // The parser may have finished this module before the entry executed.
    // A successful link load also works for a CDN without timing headers.
    const alreadyLoaded = performance.getEntriesByName?.(link.href, 'resource').some(entry =>
      (entry as PerformanceResourceTiming).decodedBodySize === bytes);
    if (alreadyLoaded) loaded();
    else link.addEventListener('load', loaded, { once: true, signal: listeners.signal });
  }
  const revealTimer = setTimeout(() => {
    if (closed) return;
    progress.visible = true;
    renderStartupProgress();
  }, isShellVersionUpdate ? 180 : 700);
  return () => {
    clearTimeout(revealTimer);
    listeners.abort();
    startupProgressState = undefined;
  };
}

function showStartup() {
  if (mounted || closed) return;
  const state = getStartupState();
  const isEn = typeof navigator !== 'undefined' && /^en\b/i.test(navigator.language || '');
  const shell = document.createElement('div');
  shell.className = 'loading-shell';
  const center = document.createElement('div');
  center.className = 'loading-center';
  center.innerHTML = `<div class="loading-brand"><div class="loading-mark" aria-hidden="true"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><rect x="4.5" y="4.5" width="7" height="15" rx="2.5" transform="rotate(-15 8 12)" fill="currentColor" opacity="0.45"/><rect x="12.5" y="4.5" width="7.5" height="15" rx="2.5" transform="rotate(15 16.2 12)" fill="var(--primary)"/><circle cx="16.5" cy="15.5" r="1.3" fill="currentColor"/></svg></div><h1>Worka</h1></div>`;
  const content = document.createElement('div');
  content.className = 'loading-content';
  if (state.message) {
    const zone = document.createElement('div');
    zone.className = 'loading-error-zone';
    const copy = document.createElement('p');
    copy.setAttribute('role', 'alert');
    copy.className = 'error-copy';
    copy.textContent = state.message;
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'inline-flex items-center justify-center rounded-md px-3 py-1.5 text-sm font-medium bg-primary text-primary-foreground';
    retryBtn.textContent = isEn ? 'Reconnect' : '重新连接';
    retryBtn.addEventListener('click', () => { void retryStartup(); });
    zone.append(copy, retryBtn);
    content.append(zone);
  } else {
    const status = document.createElement('div');
    status.className = 'loading-status';
    status.setAttribute('role', 'status');
    const track = document.createElement('span');
    track.className = 'loading-track';
    track.setAttribute('aria-hidden', 'true');
    track.append(document.createElement('span'));
    const text = document.createElement('p');
    text.textContent = startupProgressState?.visible && startupProgressState.updating
      ? (isEn ? 'Updating Worka…' : '正在更新新版本界面…')
      : (isEn ? 'Opening Worka…' : '正在打开 Worka…');
    status.append(track, text);
    content.append(status);
  }
  center.append(content);
  shell.append(center);
  element!.replaceChildren(shell);
  startupShellNode = shell;
  if (!state.message) renderStartupProgress();
}
async function mount() {
  if (mounted || closed) return;
  mounted = true;
  // Keep LoadingShell visible while the main workbench chunk downloads over slow
  // mobile/relay links; mount-workbench releases startupRoot right before its render.
  const stopProgress = observeStartupProgress();
  try {
    try {
      await import('./mount-workbench');
    } catch (firstError) {
      if (closed) throw firstError;
      await new Promise(resolve => setTimeout(resolve, 600));
      if (closed) throw firstError;
      await import('./mount-workbench');
    }
    if (currentShellVersion) recordSeenShellVersion(currentShellVersion);
    schedulePwaRegistration(3_500);
  } catch {
    markOwnerPage('error');
    mounted = false;
    clearOwnerOpening();
    setStartupState({ phase: 'offline', message: '页面资源未完整下载，请联网后重新打开。' });
    setStartupRetry(async () => { reloadOnlineWorkbench(); });
    showStartup();
  } finally {
    stopProgress?.();
  }
}
function invalidate() {
  clearOwnerOpening();
  try { clearStartupContext(localStorage); } catch {}
  if (saved) void getWorkingSetStore().clearContent(saved.identity).catch(() => {});
  // The mounted resource owner removes only saved content, preserving drafts.
  window.dispatchEvent(new CustomEvent('worka-owner-revoked', { detail: { waitUntil: (work: Promise<unknown>) => { void work.catch(() => {}); } } }));
}
const coordinator = createStartupCoordinator({ cached: saved, async load(signal) {
  const embedded = openingBootstrap;
  openingBootstrap = undefined;
  if (embedded) {
    try {
      const verified = parseWorkbenchBootstrap(embedded);
      if (verified.workbench.remoteOwner) return verified;
    } catch { /* Continue with the normal online identity check. */ }
    clearOwnerOpening();
  }
  return readWorkbenchBootstrap(fetch, signal, window.__WORKBENCH__?.remoteOwner || saved?.remoteOwner ? 20_000 : 8_000);
}, apply: applyOnline, invalidate,
  state(state) { setStartupState(state); if (state.phase === 'online') void mount(); else showStartup(); },
});
setStartupState({ phase: saved ? 'cached' : 'starting' });
showStartup();
if (saved) { applySaved(saved); void mount(); }

setStartupRetry(async () => {
  if (recoveryDocument) {
    const bridge = (window as unknown as { webkit?: { messageHandlers?: { workaRecovery?: { postMessage(value: unknown): Promise<unknown> } } } }).webkit?.messageHandlers?.workaRecovery;
    await bridge?.postMessage({ version: 1, method: 'retry' }); return;
  }
  if (getStartupState().failure === 'version') {
    reloadOnlineWorkbench();
    return;
  }
  if (getStartupState().phase === 'blocked') {
    if (getStartupState().pairingRequired && !window.__WORKA_NATIVE_SHELL__) {
      const target = new URL(location.href).searchParams.get('desktop');
      location.assign('/pair?reason=revoked' + (target ? '&desktop=' + encodeURIComponent(target) : ''));
    } else reloadOnlineWorkbench();
    return;
  }
  await coordinator.refresh();
});
// Session refresh uses this same admission/identity check, not an HTML request
// which a Service Worker may legitimately serve from disk.
window.__WORKA_REFRESH_BOOTSTRAP__ = async () => {
  if (recoveryDocument) throw new Error('Local recovery is read-only');
  await coordinator.refresh();
  if (getStartupState().phase !== 'online') throw new Error('Worka session unavailable');
};
const remember = (event: Event) => {
  const detail = (event as CustomEvent<{ desktopId?: string; hash?: string }>).detail;
  if (saved && validDesktopTarget(detail?.desktopId)) {
    saved = { ...saved, desktopId: detail.desktopId, ...(validRecoveryHash(detail.hash) ? { hash: detail.hash } : {}) }; saveContext();
    updateOpeningHintCookie({ desktopId: detail.desktopId });
  }
  // Initial desktop identity is settled; offline shell install can proceed quietly.
  if (mounted && getStartupState().phase === 'online') schedulePwaRegistration(800);
};
const revoked = (event: Event) => {
  clearOwnerOpening();
  try { clearStartupContext(localStorage); } catch {}
  saved = undefined;
  const bridge = (window as unknown as { webkit?: { messageHandlers?: { workaStorage?: { postMessage(value: unknown): Promise<unknown> } } } }).webkit?.messageHandlers?.workaStorage;
  if (bridge) {
    const cleanup = Promise.resolve().then(() => bridge.postMessage({ version: 1, method: 'context.remove' })).catch(() => {});
    (event as CustomEvent<{ waitUntil?(work: Promise<unknown>): void }>).detail?.waitUntil?.(cleanup);
  }
};
window.addEventListener('worka-desktop-remembered', remember);
window.addEventListener('worka-navigation-remembered', remember);
window.addEventListener('worka-native-ready-request', saveContext);
window.addEventListener('worka-owner-revoked', revoked);
let lastForegroundCheck = Date.now();
const resume = () => {
  if (document.hidden || recoveryDocument) return;
  if (getStartupState().phase !== 'online') {
    void coordinator.refresh();
    return;
  }
  if (Date.now() - lastForegroundCheck > 20_000) {
    lastForegroundCheck = Date.now();
    void coordinator.refresh();
    void syncWorkbenchPwaUpdate(isPageSafeForShellSwap);
  }
};
const onPageShow = (event: PageTransitionEvent) => { if (event.persisted) resume(); };
window.addEventListener('online', resume);
window.addEventListener('pageshow', onPageShow);
document.addEventListener('visibilitychange', resume);
window.addEventListener('pagehide', event => {
  if (event.persisted) return;
  closed = true; clearTimeout(pwaTimer); coordinator.stop(); releaseStartupRoot();
  window.removeEventListener('online', resume); window.removeEventListener('pageshow', onPageShow); document.removeEventListener('visibilitychange', resume);
  window.removeEventListener('worka-desktop-remembered', remember); window.removeEventListener('worka-owner-revoked', revoked);
  window.removeEventListener('worka-navigation-remembered', remember);
  window.removeEventListener('worka-native-ready-request', saveContext);
});
if (recoveryDocument) {
  setStartupState(nativeRecovery ? { phase: 'offline', message: '正在显示此设备保存的内容，连接恢复后会继续更新。' }
    : { phase: 'blocked', message: '此设备保存的连接信息无法恢复，请重新连接。' });
  showStartup();
}
else { void coordinator.refresh(); }
