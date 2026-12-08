import { LoaderCircle } from "lucide-react";
import { Button } from '@realiz3r/worka-ui/components/ui/button';
import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { LanguagePicker } from './LanguagePicker';
import { HomeSettingsControl } from './HomeSettingsControl';
import { ChatIconSettingsControl } from './ChatIconSettingsControl';
import { hostMessages } from './host-messages';
import { useHostMessages } from './locales';
import { WorkaMark } from './WorkaMark';
import { useEscapeBack, escapeLayer } from "./use-escape-back";
import { errorMessage } from './view-model';
import { Bell, Archive, Store, CalendarClock, ChevronRight, Cloud, ClipboardList, ExternalLink, Languages, MessageCircle, Monitor, PictureInPicture2, Search, Smartphone, UserRound } from 'lucide-react';
import { lazy, memo, Suspense, useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { frontendAdmission } from './frontend-admission';
import { hasActiveNoteSync, subscribeNoteSyncing, SyncSpinner } from './NoteLoadingCard';
import { modKey } from './ShortcutsSheet';
import { type PanelKind } from './ui-types';
import { useConnectedShell, useCurrentConnectionKind, type ConnectedShell } from './connected-shell-context';
import { currentSource } from './source-bootstrap';
import { WORKA_CLOUD_PORTAL } from '../worka-source-contract';
import './profile-controls.css';
import type { PhoneContinuationContext } from './PhoneContinuation';
import { getNativeMiniWindowState, nativeDeviceMenu, openNativeDeviceSurface, subscribeNativeMiniWindowState, toggleNativeMiniWindow, type NativeDeviceCommand } from './native-shell';
import { RenderBoundary } from './RenderBoundary';

const ProfileSettingsActions = lazy(() => import('./ProfileSettingsActions').then(module => ({ default: module.ProfileSettingsActions })));
const PhoneContinuation = lazy(() => import('./PhoneContinuation').then(module => ({ default: module.PhoneContinuation })));

export function ConfirmStowDialog({
  title,
  onConfirm,
  onClose,
}: {
  title: string;
  onConfirm: () => Promise<void>;
  onClose: () => void;
}) {
  useHostLocale();
  const m = useHostMessages(hostMessages);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const close = () => { if (busy) return false; onClose(); };
  useEscapeBack(true, escapeLayer.confirmation, close);
  const confirm = async () => {
    if (busy) return;
    setBusy(true); setError('');
    try { await onConfirm(); }
    catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  };
  return (
    <div
      className="confirm-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="confirm-stow-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className="confirm-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="confirm-dialog-header">
          <div className="confirm-dialog-icon">
            <Archive size={18} />
          </div>
          <div className="confirm-dialog-title">
            <h3 id="confirm-stow-title">{ui.rich("收起“{p0}”？", { p0: title })}</h3>
            <p>{ui.rich("它会移到市场「已获取」里的“已收起”，后台工作随之暂停，随时可以放回。")}</p>
          </div>
        </div>
        {error && <p className="panel-status is-error" role="alert">{error}</p>}
        <div className="confirm-dialog-actions">
          <Button size="sm" variant="ghost" autoFocus disabled={busy} onClick={close}>
            {m.cancel}
          </Button>
          <Button size="sm" variant="default" disabled={busy} onClick={() => void confirm()}>
            {busy && <LoaderCircle size={16} className="animate-spin" />}{m.stow}
          </Button>
        </div>
      </div>
    </div>
  );
}

export { LoadingShell } from './LoadingShell';

/** Web owns the sole shared personal entry on every
 * shell (including iOS/cloud); native shells must not add a header or avatar.
 * Floating controls reserve no row in the canvas. Wide screens retain direct
 * view shortcuts; the same buttons move into the personal menu on phones. */
const subscribeSyncActivity = (listener: () => void) => {
  const a = frontendAdmission.subscribeActivity(listener);
  const b = subscribeNoteSyncing(listener);
  return () => { a(); b(); };
};
const readSyncIdle = () => frontendAdmission.isIdle() && !hasActiveNoteSync();
function resolveCloudPortalHref(): string | undefined {
  const source = currentSource();
  if (source) {
    if (!source.cloudEntryUrl) return undefined;
    try { return new URL(source.cloudEntryUrl).origin + '/'; } catch { return undefined; }
  }
  return window.workaOwner ? WORKA_CLOUD_PORTAL + '/' : undefined;
}

export const Topbar = memo(function Topbar({ updateControl, desktopMenu, panel, onPanelChange, onSearch, onPublishMascot, activityCounts, interruptedCount = 0, updateCount = 0, phoneContinuation, openModelSettingsRequest, onModelSettingsClosed, deferSettings = false, syncing = false }: {
  deferSettings?: boolean;
  syncing?: boolean;
  phoneContinuation?: PhoneContinuationContext;
  openModelSettingsRequest?: number;
  onModelSettingsClosed?: () => void;
  updateControl?: ReactNode;
  desktopMenu: ReactNode;
  panel: PanelKind;
  onPanelChange: (panel: PanelKind) => void;
  onSearch: () => void;
  onPublishMascot?: (packId: string) => void;
  /** Activity attention belongs to the activity entry; the personal entry counts updates. */
  updateCount?: number;
  activityCounts: { todo: number; badge: number };
  /** Infrequent restart recovery action; reuses the Recent Conversations entry. */
  interruptedCount?: number;
}) {
  useHostLocale();
  const messages = useHostMessages(hostMessages);
  const connected = useConnectedShell();
  const connectionKind = useCurrentConnectionKind();
  const [open, setOpen] = useState(false);
  const [settingsRequested, requestSettings] = useState(false);
  const [nativeError, setNativeError] = useState(false);
  const [miniWindowError, setMiniWindowError] = useState(false);
  const miniWindow = useSyncExternalStore(subscribeNativeMiniWindowState, getNativeMiniWindowState, getNativeMiniWindowState);
  const [providerSettingsRequest, setProviderSettingsRequest] = useState(0);
  const [modelSettingsRequest, setModelSettingsRequest] = useState(0);
  useEffect(() => {
    const show = () => setModelSettingsRequest(request => request + 1);
    window.addEventListener('worka:open-model-settings', show);
    return () => window.removeEventListener('worka:open-model-settings', show);
  }, []);
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const close = useCallback(() => {
    setOpen(false);
    if (popover.current?.contains(document.activeElement)) trigger.current?.focus({ preventScroll: true });
  }, []);
  const returnFocus = useCallback(() => trigger.current?.focus({ preventScroll: true }), []);
  const manageProviders = useCallback(() => setProviderSettingsRequest(value => value + 1), []);
  useEscapeBack(open, escapeLayer.connection, close, popover);
  useEffect(() => {
    if (!open) return;
    popover.current?.focus({ preventScroll: true });
    const outside = (event: PointerEvent) => {
      // Portalled settings/update dialogs own their own dismissal and drafts.
      if (document.querySelector('dialog:modal')) return;
      if (event.target instanceof Element && event.target.closest('[data-profile-menu-layer]')) return;
      if (!container.current?.contains(event.target as Node)) close();
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open, close]);
  const choosePanel = useCallback((next: PanelKind) => { close(); onPanelChange(next); }, [close, onPanelChange]);
  const openDevice = async (method: NativeDeviceCommand) => {
    setNativeError(false);
    setMiniWindowError(false);
    try { await openNativeDeviceSurface(method); close(); }
    catch { setNativeError(true); }
  };
  const toggleMini = async () => {
    setNativeError(false);
    setMiniWindowError(false);
    try { await toggleNativeMiniWindow(); close(); }
    catch { setMiniWindowError(true); }
  };
  const badgeLabel = ui("{p0} 件事等你处理", { p0: activityCounts.todo });
  const interruptedLabel = interruptedCount ? ui("继续 {p0} 个被中断的对话", { p0: interruptedCount }) : undefined;
  const panelBadge = (panel: PanelKind) => panel === 'activity'
    ? { count: activityCounts.badge, label: badgeLabel }
    : panel === 'recent' ? { count: interruptedCount, label: interruptedLabel } : { count: 0, label: undefined };
  const frontendsIdle = useSyncExternalStore(subscribeSyncActivity, readSyncIdle, readSyncIdle);
  const activeSync = Boolean(syncing || !frontendsIdle);
  const cloudPortalHref = connectionKind === 'cloud' && !nativeDeviceMenu && window.workaOwner?.cloudEnabled !== false
    ? resolveCloudPortalHref()
    : undefined;
  return <>
    <div className="shell-desktop-entry">
      {desktopMenu}
      <nav className="shell-view-shortcuts" aria-label={ui("工作台快捷视图")}>
        {TOOLBAR_PANELS.map(item => <ToolbarPanelButton key={item.panel} item={item} selected={panel === item.panel} badge={panelBadge(item.panel).count} badgeLabel={panelBadge(item.panel).label} onPanelChange={choosePanel} />)}
      </nav>
    </div>
    <div className="profile-controls" data-open={open || undefined} ref={container}>
      {open && <div className="profile-dismiss" aria-hidden="true" onClick={close} />}
      <span className="shell-sync-indicator" data-active={activeSync || undefined} role={activeSync ? "status" : undefined} aria-busy={activeSync || undefined} aria-label={activeSync ? ui("正在同步") : undefined} title={activeSync ? ui("正在同步") : undefined} aria-hidden={!activeSync || undefined}>
        <SyncSpinner size={16} />
      </span>
      <button ref={trigger} type="button" className="icon-button profile-trigger" aria-label={ui("个人与设置")}
        title={ui("账号、连接与设置")} aria-haspopup="dialog" aria-expanded={open} aria-controls={menuId}
        onClick={() => { if (open) close(); else { requestSettings(true); setOpen(true); } }}>
        <UserRound size={20} aria-hidden="true" />
        <span className="profile-unread" aria-live="polite">{updateCount > 0 && <span className="ui-badge" data-solid aria-label={ui("{p0} 个项目可更新", { p0: updateCount })}>{updateCount}</span>}</span>
      </button>
      <div ref={popover} id={menuId} tabIndex={-1} className="profile-popover" role="dialog" aria-label={ui("个人与设置")} hidden={!open}>
        {connected && window.workaOwner?.remoteConnectionsEnabled !== false && <ConnectionIdentity connected={connected} onOpen={() => { close(); connected.openConnections(); }} />}
        {cloudPortalHref && <a className="profile-menu-action" data-profile-action href={cloudPortalHref} target="_blank" rel="noopener noreferrer" onClick={close}>
          <Cloud size={16} aria-hidden="true" /><span>{ui("云端账户与订阅")}</span><ExternalLink size={14} aria-hidden="true" />
        </a>}
        {nativeDeviceMenu && <>
          {!(connected && window.workaOwner?.remoteConnectionsEnabled !== false) && <button type="button" className="profile-menu-action" data-profile-action onClick={() => void openDevice('openAccount')}><UserRound size={16} aria-hidden="true" /><span>{ui("账户")}</span></button>}
          {miniWindow.supported && <button type="button" className="profile-menu-action" data-profile-action aria-pressed={miniWindow.active || miniWindow.pinned} onClick={() => void toggleMini()}><PictureInPicture2 size={16} aria-hidden="true" /><span>{miniWindow.active ? ui("关闭小窗") : miniWindow.pinned ? ui("取消小窗待命") : ui("开启小窗")}</span></button>}
          <button type="button" className="profile-menu-action" data-profile-action onClick={() => void openDevice('openSettings')}><Smartphone size={16} aria-hidden="true" /><span>{ui("连接与权限")}</span></button>
          <button type="button" className="profile-menu-action" data-profile-action onClick={() => void openDevice('openTasks')}><ClipboardList size={16} aria-hidden="true" /><span>{ui("本机任务")}</span></button>
          {nativeError && <p role="alert">{ui("设备设置没有打开，请重试")}</p>}
          {miniWindowError && <p role="alert">{ui("小窗没有打开，请重试")}</p>}
        </>}
        <button type="button" className="profile-search" data-profile-action aria-label={typeof window !== 'undefined' && window.matchMedia?.('(max-width: 768px), (pointer: coarse)').matches ? ui("搜索与命令") : ui("搜索与命令 ({p0} K)", { p0: modKey() })} onClick={() => { close(); onSearch(); }}>
          <Search size={16} aria-hidden="true" /><span>{ui.rich("搜索与命令")}</span><kbd className="ui-kbd">{modKey() === '⌘' ? '⌘K' : 'Ctrl K'}</kbd>
        </button>
        {/* Keep this slot mounted even while the menu is closed. DesktopControl
            owns first-model/native-menu listeners and portals dialogs
            to body, so hiding their triggers never hides/resets those dialogs. */}
        {/* A tile here opens its own modal dialog: the menu steps away so it does not show through the dialog's glass. */}
        <div className="profile-settings-actions" role="group" aria-label={ui("设置")} onClick={event => { if ((event.target as Element).closest('[data-profile-action]')) setOpen(false); }}>
          {(!deferSettings || settingsRequested || modelSettingsRequest > 0 || Boolean(openModelSettingsRequest)) && <RenderBoundary fallback={<p role="alert">{ui("设置没有读到")}</p>}>
            <Suspense fallback={<p role="status">{ui("正在读取设置…")}</p>}>
              <ProfileSettingsActions hideTrigger menuOpen={open} openModelSettingsRequest={openModelSettingsRequest}
                openProviderPickerRequest={providerSettingsRequest} onModelSettingsClosed={onModelSettingsClosed} onReturnFocus={returnFocus}
                modelSettingsRequest={modelSettingsRequest} onManageProviders={manageProviders} onPublishMascot={onPublishMascot} updateControl={updateControl} />
            </Suspense>
          </RenderBoundary>}
        </div>
        <Suspense fallback={null}>{window.workaOwner?.remoteConnectionsEnabled !== false && (connectionKind === 'local' || connectionKind === 'cloud') &&
          <PhoneContinuation context={phoneContinuation} menuOpen={open} onOpen={close} onReturnFocus={returnFocus} />}</Suspense>
        <nav className="profile-navigation" aria-label={ui("工作台视图")}>
          {TOOLBAR_PANELS.map(item => <ToolbarPanelButton key={item.panel} item={item} selected={panel === item.panel} badge={panelBadge(item.panel).count} badgeLabel={panelBadge(item.panel).label} onPanelChange={choosePanel} />)}
        </nav>
        <div className="profile-preferences">
          <HomeSettingsControl />
          <ChatIconSettingsControl menuOpen={open} />
          <div className="profile-preference-row"><Languages size={16} aria-hidden="true" /><span aria-hidden="true">{messages.language}</span><LanguagePicker /></div>
        </div>
      </div>
    </div>
  </>;
});

/** Who and where you are: the connection in use, its state, and one tap to switch. */
function ConnectionIdentity({ connected, onOpen }: { connected: ConnectedShell; onOpen: () => void }) {
  useHostLocale();
  const row = (connected.connections ?? []).find(item => item.id === connected.currentConnectionId);
  const cloud = row?.kind === 'cloud';
  const name = row?.name.trim() || (cloud ? ui("云端") : ui("我的电脑"));
  const state = !row ? undefined : row.status === 'online' ? ui("在线") : row.status === 'connecting' ? ui("连接中") : row.status === 'auth-required' ? ui("待授权") : ui("离线");
  return <button type="button" className="profile-menu-action profile-identity" data-profile-action aria-label={ui("{p0}，账号与连接", { p0: name })} onClick={onOpen}>
    <span className="ui-tile" data-tone="neutral" aria-hidden="true">{cloud ? <Cloud size={16} /> : <Monitor size={16} />}</span>
    <span className="profile-identity-copy"><strong>{name}</strong>{state && <small data-status={row?.status}><i aria-hidden="true" />{state}</small>}</span>
    <ChevronRight size={16} aria-hidden="true" />
  </button>;
}

const TOOLBAR_PANELS = [
  { panel: "recent", get label() { return ui("对话（列表）"); }, Icon: MessageCircle },
  { panel: "library", get label() { return ui("市场"); }, Icon: Store },
  { panel: "schedules", get label() { return ui("计划"); }, Icon: CalendarClock },
  { panel: "activity", get label() { return ui("通知"); }, Icon: Bell },
] as const;
const ToolbarPanelButton = memo(function ToolbarPanelButton({ item, selected, badge, badgeLabel, onPanelChange }: {
  item: typeof TOOLBAR_PANELS[number]; selected: boolean; badge: number; badgeLabel?: string; onPanelChange: (panel: PanelKind) => void;
}) {
  useHostLocale();
  const { panel, label, Icon } = item;
  return <button type="button" data-profile-action aria-label={label} aria-pressed={selected} className={`profile-menu-action${badge > 0 ? " inbox-unread" : ""}`} title={badgeLabel} onClick={() => onPanelChange(selected ? null : panel)}>
    <Icon size={16} aria-hidden="true" /><span>{label}</span>
    {badgeLabel !== undefined && <span aria-live="polite">{badge > 0 && <em className="ui-badge" data-solid aria-label={badgeLabel}>{badge}</em>}</span>}
  </button>;
});

export const DesktopBrand = memo(function DesktopBrand({ workspaceName }: { workspaceName: string }) {
  useHostLocale();
  const m = useHostMessages(hostMessages);
  const isCustom = workspaceName && workspaceName !== "我的工作台" && workspaceName !== "工作台";
  return (
    <div className="desktop-brand" aria-label={m.brand}>
      <div className="desktop-brand-mark" aria-hidden="true">
        <WorkaMark />
      </div>
      <div className="desktop-brand-info">
        <span className="desktop-brand-title">Worka</span>
        {isCustom && (
          <>
            <span className="desktop-brand-sep">/</span>
            <span className="desktop-brand-sub">{workspaceName}</span>
          </>
        )}
      </div>
    </div>
  );
});
