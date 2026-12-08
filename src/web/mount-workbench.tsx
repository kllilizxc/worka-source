import { currentSource } from './source-bootstrap';
import { browserConnectionGateway } from './browser-connections';
import { BrowserConnectionDialog } from './BrowserConnectionDialog';
import { monitorOwnerSession } from '../browser/owner-session';
import { markOwnerPage } from '../browser/owner-page-diagnostics';
import { ui } from './ui-copy';
import { selectMessages } from '@dsh-workbench/runtime/internal';
import { hostMessages } from './host-messages';
import { hostLocale } from './locales';
import { ownerNavigationGateway } from './owner-navigation-adapter';
import { installEscapeNavigation } from './use-escape-back';
import { StrictMode, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { getStartupState, reloadOnlineWorkbench, subscribeStartup, retryStartup } from "./startup-state";
import { createPageRoot } from './page-root';
import { ConnectedWorka } from "./ConnectedWorka";
import { LoadingShell } from "./Shell";
import { RenderBoundary } from "./RenderBoundary";

let bootstrapError: string | undefined;
markOwnerPage('module');
const releaseEscapeNavigation = installEscapeNavigation();
try {
  if (/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.workspaces\.wor-ka\.top$/.test(location.hostname) && !currentSource()) throw new Error(ui('云桌面来源信息未加载，请重试'));
  if (window.workaOwner) window.workaConnections = ownerNavigationGateway(window.workaOwner, window.__WORKA_OWNER_CLIENT__); else window.workaConnections ??= browserConnectionGateway(); }
catch (cause) { bootstrapError = cause instanceof Error ? cause.message : ui("电脑连接信息无效，请重新打开"); }

function StartupBoundary() {
  const startup = useSyncExternalStore(subscribeStartup, getStartupState);
  if (startup.phase === 'blocked') return <LoadingShell error={startup.message ?? null} onRetry={() => { void retryStartup(); }} />;
  return <>
    {bootstrapError
      ? <LoadingShell error={bootstrapError} onRetry={reloadOnlineWorkbench} />
      : <RenderBoundary fallback={(error, reset) => (
          <LoadingShell
            error={error.message || ui("页面渲染出错，请重试或选择其他桌面。")}
            onRetry={() => { reset(); reloadOnlineWorkbench(); }}
            onConnections={() => location.assign(`${location.pathname}?choose=1`)}
          />
        )}>
          <ConnectedWorka />
        </RenderBoundary>}
    <BrowserConnectionDialog />
  </>;
}

function applyLanguage() {
  const locale = hostLocale.getSnapshot();
  document.documentElement.lang = locale;
  document.title = selectMessages(hostMessages, locale).pageTitle;
}
const releaseLanguage = hostLocale.subscribe(applyLanguage);
applyLanguage();

const root = document.getElementById("root");

if (!root) throw new Error(ui("工作台页面缺少根节点"));
let releaseDesktopLanguage: (() => void) | undefined;
const releaseOwnerSession = monitorOwnerSession(window.__WORKBENCH__?.remoteOwner === true && !window.__WORKA_RECOVERY__);
let pageDisposed = false;
let pageRoot: ReturnType<typeof createPageRoot> | undefined;
const cleanupPage = () => {
  if (pageDisposed) return;
  pageDisposed = true;
  releaseEscapeNavigation();
  releaseLanguage();
  releaseDesktopLanguage?.();
  releaseOwnerSession();
};
const preMountLeave = (event: PageTransitionEvent) => { if (!event.persisted) cleanupPage(); };
window.addEventListener('pagehide', preMountLeave);

// Electron's localhost port changes after a restart. Restore from its local
// preference file before mounting UI, then mirror future selections.
async function mount() {
  if (window.workaDesktop) {
    try {
      const entry = await window.workaDesktop.call('entry.bootstrap');
      if (pageDisposed) return;
      if (window.workaOwner && entry.current?.connectionId) window.workaConnections = ownerNavigationGateway(window.workaOwner, entry.current);

      const saved = await window.workaDesktop.call('locale.get');
      if (pageDisposed) return;
      hostLocale.setPreference(saved.preference);
      let previous = hostLocale.getPreference();
      releaseDesktopLanguage = hostLocale.subscribe(() => {
        const next = hostLocale.getPreference();
        if (next === previous) return;
        previous = next;
        void window.workaDesktop!.call('locale.set', { preference: next }).catch(error => console.error('Could not save language preference', error));
      });
    } catch (error) { console.error('Could not restore language preference', error); }
  }
  if (pageDisposed) return;
  window.removeEventListener('pagehide', preMountLeave);
  window.__WORKA_RELEASE_STARTUP_ROOT__?.();
  pageRoot = createPageRoot(root!, cleanupPage);
  flushSync(() => {
    pageRoot!.render(
      <StrictMode>
        <StartupBoundary />
      </StrictMode>,
    );
  });

}
void mount();
markOwnerPage('mount-requested');
