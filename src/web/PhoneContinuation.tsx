import { Button, Input, Label } from "@realiz3r/worka-ui";
import { Copy, Smartphone, X } from 'lucide-react';
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { SessionDetail, SessionSummary } from './api';
import { useWorkbenchRpc } from './connection-context';
import { useConnectedShell, useCurrentConnectionKind } from './connected-shell-context';
import { useHostLocale } from './locales';
import { nativeDeviceMenu } from './native-shell';
import { PanelHeader } from './PanelChrome';
import { RemoteAccessControl } from './RemoteAccessControl';
import { currentSource } from './source-bootstrap';
import { desktopEntryUrl, parseWorkaSource } from '../worka-source-contract';
import { ui } from './ui-copy';
import { escapeLayer, useEscapeBack } from './use-escape-back';

export const PHONE_DISCOVERY_KEY = 'worka:phone-discovery:v1';
export const PHONE_DISCOVERY_IDLE_MS = 1_500;

export type PhoneContinuationContext = {
  desktopId: string;
  sessions?: readonly SessionSummary[];
  activeSessionId?: string;
  /** Read at display time too: saves and editor guards can change without a render. */
  busy(): boolean;
};

/** The bootstrap is supplied by the platform; links carry navigation, never authority. */
export function phoneCloudLink(entry: string | undefined, desktopId: string | undefined): string | undefined {
  if (!entry || !desktopId) return;
  const source = parseWorkaSource({ version: 1, id: 'phone-entry', name: 'Worka', kind: 'cloud', cloudEntryUrl: entry });
  return source?.cloudEntryUrl ? desktopEntryUrl(source.cloudEntryUrl, desktopId) : undefined;
}

/** A successful completion must also contain a real, newer assistant message. */
export function hasUsefulPhoneReply(detail: SessionDetail, previousReplyAt: number): boolean {
  if (detail.status !== 'idle' && detail.status !== 'completed') return false;
  if (detail.interactions?.length) return false;
  const latest = [...detail.messages].reverse().find(message => message.role === 'assistant' || message.role === 'user');
  return latest?.role === 'assistant' && !!latest.content.trim()
    && !['failed', 'error', 'interrupted', 'stopped', 'running', 'streaming'].includes(latest.status ?? '')
    && Number.isFinite(Date.parse(latest.createdAt ?? '')) && Date.parse(latest.createdAt!) > previousReplyAt;
}

/** Stop at the newest user/assistant record; intervening tool pages must not hide it. */
export async function readUsefulPhoneReply(read: (cursor?: number) => Promise<SessionDetail>, previousReplyAt: number, current = () => true): Promise<boolean> {
  let cursor: number | undefined;
  while (current()) {
    const detail = await read(cursor);
    if (!current() || detail.status !== 'idle' && detail.status !== 'completed' || detail.interactions?.length) return false;
    if (detail.messages.some(message => message.role === 'assistant' || message.role === 'user')) return hasUsefulPhoneReply(detail, previousReplyAt);
    const next = detail.messagePage?.nextCursor;
    if (next == null) return false;
    cursor = next;
  }
  return false;
}

function discoverySeen() {
  try { return localStorage.getItem(PHONE_DISCOVERY_KEY) !== null; } catch { return false; }
}
function rememberDiscovery(state: 'displayed' | 'dismissed') {
  if (window.workaDesktop) void window.workaDesktop.call('phoneDiscovery.set', { state }).catch(() => {});
  try { localStorage.setItem(PHONE_DISCOVERY_KEY, state); } catch { /* Keep the current mount's state if storage is disabled. */ }
}
function mobileClient() {
  return nativeDeviceMenu || window.matchMedia('(max-width: 768px)').matches
    || /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
}
function documentBusy(root: Document): boolean {
  const active = root.activeElement;
  if (active?.matches('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return true;
  return [...root.querySelectorAll<HTMLElement>('dialog[open], [role="dialog"][aria-modal="true"], [aria-busy="true"]')]
    .some(element => !element.closest('[hidden], [aria-hidden="true"]'));
}
function obstructed() {
  if (document.visibilityState !== 'visible' || documentBusy(document)) return true;
  // The conversation owns native approvals and model dialogs in its same-origin document.
  for (const frame of document.querySelectorAll<HTMLIFrameElement>('.native-conversation-popover:not([hidden]) iframe')) {
    try { if (!frame.contentDocument || documentBusy(frame.contentDocument)) return true; }
    catch { return true; }
  }
  return false;
}

/** A quiet once-per-browser introduction, separate from the permanent menu action. */
export const PhoneContinuation = memo(function PhoneContinuation({ context, menuOpen, onOpen, onReturnFocus }: {
  context?: PhoneContinuationContext;
  menuOpen: boolean;
  onOpen(): void;
  onReturnFocus(): void;
}) {
  useHostLocale();
  const rpc = useWorkbenchRpc();
  const connected = useConnectedShell();
  const kind = useCurrentConnectionKind();
  const source = currentSource();
  const selectedSource = !connected || connected.currentConnectionId === source?.id ? source : undefined;
  const cloud = kind === 'cloud', local = kind === 'local';
  const link = cloud && selectedSource?.kind === 'cloud' ? phoneCloudLink(selectedSource.cloudEntryUrl, context?.desktopId) : undefined;
  const [devicesKnown, setDevicesKnown] = useState(false);
  useEffect(() => { setDevicesKnown(false); }, [rpc]);
  const available = cloud ? !!link : local && devicesKnown;
  const [remoteRequest, setRemoteRequest] = useState(0);
  const [entryOpen, setEntryOpen] = useState(false);
  const [prompt, setPrompt] = useState(false);
  const [useful, setUseful] = useState(false);
  const seen = useRef(discoverySeen());
  const [seenReady, setSeenReady] = useState(!window.workaDesktop);
  useEffect(() => {
    if (!window.workaDesktop) return;
    let active = true;
    void window.workaDesktop.call('phoneDiscovery.get').then(result => { if (active && result.state) { seen.current = true; setPrompt(false); } }).catch(() => { if (active) seen.current = true; }).finally(() => { if (active) setSeenReady(true); });
    return () => { active = false; };
  }, []);
  const latest = useRef({ context, menuOpen, entryOpen, available });
  latest.current = { context, menuOpen, entryOpen, available };
  const replies = useRef(new Map<string, number>());
  const scope = useRef('');
  const generation = useRef(0);
  const inFlight = useRef(new Set<string>());

  useEffect(() => {
    if ((!cloud && !local) || seen.current || !context?.sessions || mobileClient()) return;
    const nextScope = `${connected?.currentConnectionId ?? 'local'}:${context.desktopId}`;
    if (scope.current !== nextScope) {
      scope.current = nextScope; generation.current++; replies.current.clear(); inFlight.current.clear();
      setUseful(false);
    }
    for (const session of context.sessions) {
      const at = session.lastReplyAt ?? 0, previous = replies.current.get(session.id);
      replies.current.set(session.id, at);
      // Initial history, newly loaded sessions and blank desktops never count.
      if (previous === undefined || at <= previous || at <= 0 || session.id !== context.activeSessionId
        || session.status !== 'idle' && session.status !== 'completed' || inFlight.current.has(session.id)) continue;
      const epoch = generation.current;
      inFlight.current.add(session.id);
      const current = () => generation.current === epoch && !seen.current;
      void readUsefulPhoneReply(async cursor => {
        const detail = await rpc('session.get', { sessionId: session.id, direction: 'backward', limit: 20, ...(cursor === undefined ? {} : { cursor }) });
        if (detail.id !== session.id) throw new Error('Session identity changed');
        return detail;
      }, previous, current).then(useful => {
        if (current() && useful) setUseful(true);
      }).catch(() => { /* An unverified reply never triggers promotion. */ }).finally(() => { if (generation.current === epoch) inFlight.current.delete(session.id); });
    }
  }, [context?.desktopId, context?.sessions, context?.activeSessionId, connected?.currentConnectionId, cloud, local, rpc]);
  useEffect(() => () => { generation.current++; }, []);

  useEffect(() => {
    if (!useful || seen.current || !seenReady || !available) return;
    let idleSince = Date.now();
    const active = () => { idleSince = Date.now(); };
    const tick = () => {
      const state = latest.current;
      if (seen.current || discoverySeen()) { seen.current = true; clearInterval(timer); return; }
      if (mobileClient() || state.menuOpen || state.entryOpen || !state.available || state.context?.busy() || obstructed()) { active(); return; }
      if (Date.now() - idleSince < PHONE_DISCOVERY_IDLE_MS) return;
      seen.current = true; rememberDiscovery('displayed'); setPrompt(true);
      clearInterval(timer);
    };
    document.addEventListener('pointerdown', active, true);
    document.addEventListener('keydown', active, true);
    const timer = setInterval(tick, 250);
    return () => { clearInterval(timer); document.removeEventListener('pointerdown', active, true); document.removeEventListener('keydown', active, true); };
  }, [useful, available, seenReady]);
  useEffect(() => {
    if (!prompt) return;
    const hideWhenBusy = () => {
      if (mobileClient() || latest.current.menuOpen || latest.current.context?.busy() || obstructed()) setPrompt(false);
    };
    const timer = setInterval(hideWhenBusy, 250);
    window.addEventListener('resize', hideWhenBusy); document.addEventListener('focusin', hideWhenBusy);
    return () => { clearInterval(timer); window.removeEventListener('resize', hideWhenBusy); document.removeEventListener('focusin', hideWhenBusy); };
  }, [prompt]);
  const dismiss = useCallback(() => { seen.current = true; rememberDiscovery('dismissed'); setPrompt(false); }, []);
  const devicesChanged = useCallback((hasApprovedDevice: boolean) => { setDevicesKnown(true); if (hasApprovedDevice) dismiss(); }, [dismiss]);
  const open = () => { dismiss(); onOpen(); if (cloud) setEntryOpen(true); else setRemoteRequest(value => value + 1); };
  return <>
    {cloud ? <button type="button" className="profile-menu-action" data-profile-action onClick={open}><Smartphone size={16} aria-hidden="true" /><span>{ui("在手机上继续")}</span></button>
      : local && <RemoteAccessControl desktopId={context?.desktopId} openRequest={remoteRequest} onDevicesChanged={devicesChanged} onOpen={() => { dismiss(); onOpen(); }} onReturnFocus={onReturnFocus} />}
    {available && prompt && createPortal(<aside className="phone-continuation-hint" aria-label={ui("在手机上继续")}>
      <div className="phone-continuation-heading"><Smartphone size={18} aria-hidden="true" /><strong>{ui("也可以在手机上继续")}</strong><button type="button" className="icon-button" aria-label={ui("关闭手机使用提示")} onClick={dismiss}><X size={16} /></button></div>
      <p>{ui("手机入口保留在右上角的个人菜单中。")}</p>
      <Button size="sm" variant="secondary" onClick={open}>{ui("查看手机入口")}</Button>
    </aside>, document.body)}
    {cloud && <PhoneEntryDialog open={entryOpen} link={link} onClose={() => setEntryOpen(false)} onReturnFocus={onReturnFocus} />}
  </>;
});

function PhoneEntryDialog({ open, link, onClose, onReturnFocus }: { open: boolean; link?: string; onClose(): void; onReturnFocus(): void }) {
  const dialog = useRef<HTMLDialogElement>(null), field = useRef<HTMLInputElement>(null);
  const [qr, setQr] = useState(''), [failed, setFailed] = useState(false), [notice, setNotice] = useState('');
  const close = useCallback(() => onClose(), [onClose]);
  useEscapeBack(open, escapeLayer.confirmation, close, dialog);
  useEffect(() => {
    if (!open) { dialog.current?.close(); return; }
    dialog.current?.showModal(); dialog.current?.focus(); setNotice('');
  }, [open]);
  useEffect(() => {
    let cancelled = false; setQr(''); setFailed(false);
    if (open && link) void import('qrcode').then(module => module.default.toString(link, { type: 'svg', margin: 4, errorCorrectionLevel: 'M' }))
      .then(svg => { if (!cancelled) setQr(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`); })
      .catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, [open, link]);
  async function copy() {
    if (!link) return;
    try { await navigator.clipboard.writeText(link); setNotice(ui("手机入口已复制")); }
    catch { field.current?.focus(); field.current?.select(); setNotice(ui("请选中并复制下方链接")); }
  }
  return createPortal(<dialog ref={dialog} className="phone-continuation-dialog" tabIndex={-1} aria-labelledby="phone-continuation-title"
    onCancel={event => { event.preventDefault(); close(); }} onClose={() => { onClose(); onReturnFocus(); }}>
    <PanelHeader icon={<Smartphone size={17} />} title={<span id="phone-continuation-title">{ui("在手机上继续")}</span>} closeLabel={ui("关闭手机入口")} onClose={close} />
    <div className="phone-continuation-body overflow-auto">
      {link ? <>
        {qr && <img className="phone-continuation-qr" src={qr} alt={ui("云端桌面入口二维码")} />}
        <p>{ui("用手机相机扫码，打开当前云端桌面。访问权限由云端服务验证。")}</p>
        {failed && <p>{ui("二维码暂时无法显示，可以复制下方链接。")}</p>}
        <Label className="grid gap-2"><Input ref={field} onFocus={event => event.currentTarget.select()} value={link} readOnly aria-label={ui("云端桌面入口")} /></Label>
        <Button variant="default" onClick={() => void copy()}><Copy size={16} />{ui("复制手机入口")}</Button>
        {notice && <p role="status">{notice}</p>}
      </> : <p>{ui("云端服务尚未提供手机入口，请稍后重试。")}</p>}
    </div>
  </dialog>, document.body);
}
