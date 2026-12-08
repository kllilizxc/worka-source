import { LoaderCircle } from "lucide-react";
import { Button, Input, Label } from "@realiz3r/worka-ui";
import { desktopEntryUrl, pairingEntry } from '../worka-source-contract';
import { memo, useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Copy, Smartphone } from 'lucide-react';
import { defineMessages } from '@dsh-workbench/runtime/internal';
import type { RemoteOwnerSettings } from '../remote-access/management';
import { useWorkbenchRpc } from './connection-context';
import { useCurrentConnectionKind } from './connected-shell-context';
import { useHostMessages } from './locales';
import { PanelHeader, StatusBadge } from './PanelChrome';
import { FeedbackNotice } from './FeedbackNotice';
import { errorMessage } from './view-model';
import { equal } from './snapshot-identity';
import { useEscapeBack, escapeLayer } from './use-escape-back';

const copy = defineMessages('zh-CN', {
  title: '连接手机', close: '关闭手机连接',
  serviceHelp: '通过 Worka 官方服务连接。', unavailable: '当前安装缺少连接客户端。请更新完整 Worka 应用，或为独立宿主安装连接客户端。',
  connect: '开启连接', connecting: '正在连接…', reconnecting: '正在重连…', cancel: '取消连接', disconnect: '断开连接', disconnecting: '正在断开…',
  disconnected: '未连接', connected: '已连接', checking: '正在确认连接', checkingHelp: '网络可能暂时波动，请保持 Worka 运行。', failed: '连接失败', unknown: '状态未知', loading: '正在读取连接状态…', retry: '重试',
  keepRunning: '请保持这台电脑唤醒。',
  connectionUnavailable: '连接通道暂不可用，请检查连接服务与网络后重试。',
  connectionRejected: '连接服务拒绝了现有凭证，请核对连接服务授权。',
  connectionLimited: '连接服务暂时限流，请稍后重试。',
  connectionProtocol: '连接客户端返回了不兼容的响应，请检查客户端版本。',
  connectionIdentity: '本机保存的连接身份记录异常，已有记录未被重置。',
  connectionEnrollment: '尚未建立连接身份。请点击“开启连接”完成首次注册。',
  connectionRetryAt: (time: string) => `可在 ${time} 后重试。`,
  failureCode: (code: string) => `诊断代码：${code}`,
  pair: '显示连接二维码', pairing: '正在生成二维码…', newPair: '刷新二维码', link: '一次性连接链接',
  linkHelp: '用手机相机扫描，再回到这里批准。',
  expires: (seconds: number) => `${Math.ceil(seconds / 60)} 分钟内有效`, expired: '二维码已过期，请刷新。',
  qr: '连接手机的二维码', qrUnavailable: '二维码暂时无法生成，请复制链接。',
  copy: '复制链接', copied: '链接已复制', copyFailed: '无法自动复制，请选中链接手动复制。',
  devices: '设备', noDevices: '还没有配对设备', pending: '等你批准', approved: '已批准', approve: '批准连接',
  approvalTitle: '允许这台设备连接？', review: '核对设备', reject: '拒绝连接', later: '稍后处理', deciding: '正在处理…',
  checkCode: '核对码', verify: '核对手机上显示的设备名称和核对码。',
  remove: '移除', confirmRemove: '确认移除', cancelRemove: '取消', removeHelp: '移除后这台设备需要重新配对。',
  actionFailed: '操作没有完成，请重试', statusFailed: '无法读取连接状态，请确认 Worka 仍在运行。',
}, { en: {
  title: 'Connect phone', close: 'Close phone connection',
  serviceHelp: 'Connect through the official Worka service.', unavailable: 'This installation is missing the connection client. Update the complete Worka app, or install the client for your standalone host.',
  connect: 'Start connection', connecting: 'Connecting…', reconnecting: 'Reconnecting…', cancel: 'Cancel connection', disconnect: 'Disconnect', disconnecting: 'Disconnecting…',
  disconnected: 'Disconnected', connected: 'Connected', checking: 'Checking connection', checkingHelp: 'The network may be temporarily unstable. Keep Worka running.', failed: 'Connection failed', unknown: 'Status unknown', loading: 'Reading connection status…', retry: 'Retry',
  keepRunning: 'Keep this computer awake.',
  connectionUnavailable: 'The connection is unavailable. Check the service and network, then retry.',
  connectionRejected: 'The service rejected the saved credential. Check its authorization.',
  connectionLimited: 'The connection service is temporarily rate-limiting requests. Retry later.',
  connectionProtocol: 'The connection client returned an incompatible response. Check its version.',
  connectionIdentity: 'The saved connection identity is invalid. Its existing records were preserved.',
  connectionEnrollment: 'No connection identity is saved yet. Choose Start connection to register this computer.',
  connectionRetryAt: (time: string) => `Retry after ${time}.`,
  failureCode: (code: string) => `Diagnostic code: ${code}`,
  pair: 'Show pairing QR code', pairing: 'Creating QR code…', newPair: 'Refresh QR code', link: 'Single-use connection link',
  linkHelp: 'Scan with your phone camera, then approve here.',
  expires: (seconds: number) => `Valid for ${Math.ceil(seconds / 60)} min`, expired: 'This QR code has expired. Refresh it.',
  qr: 'Phone pairing QR code', qrUnavailable: 'Could not generate a QR code. Copy the link instead.',
  copy: 'Copy link', copied: 'Link copied', copyFailed: 'Could not copy automatically. Select the link and copy it manually.',
  devices: 'Devices', noDevices: 'No paired devices yet', pending: 'Awaiting approval', approved: 'Approved', approve: 'Approve connection',
  approvalTitle: 'Allow this device to connect?', review: 'Verify device', reject: 'Reject connection', later: 'Decide later', deciding: 'Working…',
  checkCode: 'Verification code', verify: 'Match the device name and code shown on your phone.',
  remove: 'Remove', confirmRemove: 'Confirm removal', cancelRemove: 'Cancel', removeHelp: 'This device will need to pair again.',
  actionFailed: 'Could not finish. Try again.', statusFailed: 'Could not read connection status. Check that Worka is running.',
} });

type Method = 'connect' | 'disconnect' | 'pair' | 'approve' | 'revoke';
type Invitation = { url: string; expiresAt: number };

/** This entry is local-only presentation. The server independently rejects
 * management through an owner gateway; hiding this is not an access boundary. */
type RemoteAccessControlProps = { desktopId?: string; openRequest?: number; onOpen?: () => void; onReturnFocus?: () => void; onDevicesChanged?: (hasApprovedDevice: boolean) => void };
export const RemoteAccessControl = memo(function RemoteAccessControl({ desktopId, openRequest, onOpen, onReturnFocus, onDevicesChanged }: RemoteAccessControlProps) {
  const kind = useCurrentConnectionKind();
  if (kind !== 'local') return null;
  return <LocalRemoteAccessControl desktopId={desktopId} openRequest={openRequest} onOpen={onOpen} onReturnFocus={onReturnFocus} onDevicesChanged={onDevicesChanged} />;
});
function LocalRemoteAccessControl({ desktopId, openRequest, onOpen, onReturnFocus, onDevicesChanged }: RemoteAccessControlProps) {
  const m = useHostMessages(copy), rpc = useWorkbenchRpc();
  const [open, setOpen] = useState(false), [state, setState] = useState<RemoteOwnerSettings>();
  const [busy, setBusy] = useState<Method>();
  const [pairing, setPairing] = useState<Invitation>(), [now, setNow] = useState(Date.now());
  const pairingUrl = pairing && desktopEntryUrl(pairing.url, desktopId);
  const [actionError, setActionError] = useState(''), [statusError, setStatusError] = useState(''), [notice, setNotice] = useState('');
  const [dismissed, setDismissed] = useState<string[]>([]), [approvalError, setApprovalError] = useState('');
  const [removing, setRemoving] = useState(''), [qr, setQr] = useState<{ url: string; image?: string }>();
  const approvalTitleId = useId(), approvalDescriptionId = useId();
  const approvalDialog = useRef<HTMLDialogElement>(null);
  const dialog = useRef<HTMLDialogElement>(null), link = useRef<HTMLInputElement>(null), trigger = useRef<HTMLButtonElement>(null);
  const lifetime = useRef(0), operation = useRef(0), reads = useRef(0), active = useRef<Method | undefined>(undefined);
  const autoPairAttempted = useRef(false), openRef = useRef(false), stateRef = useRef<RemoteOwnerSettings | undefined>(undefined);
  const lastRead = useRef(0), readRequest = useRef<AbortController | undefined>(undefined);
  // Closing presentation keeps the single-use invitation and any in-flight operation.
  const close = useCallback(() => { openRef.current = false; setOpen(false); setRemoving(''); }, []);
  const requestedOpen = useRef(openRequest);
  const show = () => { onOpen?.(); autoPairAttempted.current = false; openRef.current = true; setOpen(true); };
  useEffect(() => {
    if (openRequest === requestedOpen.current) return;
    requestedOpen.current = openRequest;
    if (openRequest) show();
  }, [openRequest]);
  useEscapeBack(open, escapeLayer.confirmation, close, dialog);
  const invoke = useCallback((method: string, input: Record<string, string | null> = {}, signal?: AbortSignal) => rpc('extension.invoke', { extension: 'remote-access', method, input }, { signal }), [rpc]);
  const accept = (next: RemoteOwnerSettings) => {
    stateRef.current = next;
    setState(previous => previous && equal(previous, next) ? previous : next);
    setStatusError('');
    onDevicesChanged?.(next.devices.some(device => device.approved));
    const pending = next.devices.filter(device => !device.approved);
    setDismissed(current => {
      const filtered = current.filter(id => pending.some(device => device.id === id));
      return filtered.length === current.length ? current : filtered;
    });
    // A pending request takes over pairing. Never leave a possibly consumed QR
    // on screen or mint a new invitation behind the approval dialog.
    if (pending.length) autoPairAttempted.current = true;
    const owner = next.owner;
    setPairing(current => {
      if (!current || pending.length) return undefined;
      if (owner.phase === 'reconnecting') return current;
      return owner.phase === 'connected' && new URL(current.url).origin === owner.origin ? current : undefined;
    });
  };
  async function refresh() {
    if (active.current || readRequest.current) return;
    const session = lifetime.current, read = ++reads.current, request = new AbortController();
    readRequest.current = request; lastRead.current = Date.now();
    const timeout = setTimeout(() => request.abort(), 15_000);
    try {
      const next = await invoke('status', {}, request.signal) as RemoteOwnerSettings;
      if (session !== lifetime.current || read !== reads.current || active.current) return;
      accept(next);
    } catch { if (session === lifetime.current && read === reads.current) setStatusError(m.statusFailed); }
    finally { clearTimeout(timeout); if (readRequest.current === request) readRequest.current = undefined; }
  }
  useEffect(() => {
    lifetime.current++; autoPairAttempted.current = false;
    stateRef.current = undefined; setState(undefined); setPairing(undefined);
    setDismissed([]); setApprovalError(''); active.current = undefined; setBusy(undefined);
    // Poll only metadata. Disconnected, closed settings read at most once per
    // 30 seconds; a healthy connection notices incoming requests within 2 seconds.
    void refresh();
    const timer = setInterval(() => {
      const phase = stateRef.current?.owner.phase;
      const watching = openRef.current || phase === 'connected' || phase === 'connecting' || phase === 'reconnecting';
      if (document.visibilityState === 'visible' && (watching || Date.now() - lastRead.current >= 30_000)) void refresh();
    }, 2_000);
    const visible = () => { if (document.visibilityState === 'visible') void refresh(); };
    window.addEventListener('online', visible); document.addEventListener('visibilitychange', visible);
    return () => {
      lifetime.current++; reads.current++;
      readRequest.current?.abort(); readRequest.current = undefined;
      clearInterval(timer); window.removeEventListener('online', visible); document.removeEventListener('visibilitychange', visible);
    };
  }, [invoke]);
  useEffect(() => {
    if (!open) { dialog.current?.close(); return; }
    dialog.current?.showModal(); dialog.current?.focus();
    setNotice(''); setActionError(''); setNow(Date.now());
    void refresh();
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [open]);
  useEffect(() => {
    if (!open || !state || pairing || busy || statusError || autoPairAttempted.current
      || state.owner.phase !== 'connected' || state.owner.health === 'checking' || state.devices.some(device => !device.approved)) return;
    // Exactly one attempt on an intentional opening, never on every poll or on
    // expiry. Failures and expiry keep an explicit one-click retry.
    autoPairAttempted.current = true;
    void act('pair');
  }, [open, state, pairing, busy, statusError]);
  const pendingDevice = state?.devices.find(device => !device.approved && !dismissed.includes(device.id));
  const dismissApproval = () => {
    if (!pendingDevice || active.current === 'approve' || active.current === 'revoke') return false;
    setDismissed(current => [...current, pendingDevice.id]); setApprovalError('');
  };
  useEscapeBack(!!pendingDevice, escapeLayer.confirmation, dismissApproval, approvalDialog);
  useEffect(() => {
    if (!pendingDevice) { approvalDialog.current?.close(); return; }
    const element = approvalDialog.current!;
    const opener = document.activeElement;
    setApprovalError(''); element.showModal(); element.focus({ preventScroll: true });
    return () => {
      element.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, [pendingDevice?.id]);
  useEffect(() => {
    let cancelled = false; setQr(undefined);
    if (pairingUrl && pairing.expiresAt > Date.now()) {
      void import('qrcode').then(module => module.default.toString(pairingUrl, { type: 'svg', margin: 4, errorCorrectionLevel: 'M' }))
        .then(svg => { if (!cancelled) setQr({ url: pairingUrl, image: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}` }); })
        .catch(() => { if (!cancelled) setQr({ url: pairingUrl }); });
    }
    return () => { cancelled = true; };
  }, [pairing, pairingUrl]);

  async function act(method: Method, input: Record<string, string | null> = {}) {
    // A cancel may overtake connect. Older completions cannot resurrect the UI.
    if (active.current && !(method === 'disconnect' && active.current === 'connect')) return false;
    const decision = method === 'approve' || method === 'revoke' && stateRef.current?.devices.some(device => device.id === input.id && !device.approved);
    const session = lifetime.current, id = ++operation.current;
    reads.current++; readRequest.current?.abort(); readRequest.current = undefined; active.current = method; setBusy(method); setActionError(''); setNotice(''); if (decision) setApprovalError('');
    if (method === 'disconnect' || method === 'connect') setPairing(undefined);
    try {
      const result = await invoke(method, input);
      // Keep the native modal inert for the rest of a double-click gesture.
      // An immediate successful reply must not expose a control under click two.
      if (decision) await new Promise(resolve => setTimeout(resolve, 500));
      if (session !== lifetime.current || operation.current !== id) return false;
      if (method === 'pair') {
        const invitation = result as Invitation;
        setPairing({ url: pairingEntry(invitation.url), expiresAt: invitation.expiresAt });
        setNow(Date.now());
      }
      else {
        const next = result as RemoteOwnerSettings;
        accept(next);
        if (method === 'revoke') setRemoving('');
      }
      return true;
    } catch (cause) { if (session === lifetime.current && operation.current === id) (decision ? setApprovalError : setActionError)(errorMessage(cause, m.actionFailed)); return false; }
    finally { if (session === lifetime.current && operation.current === id) { active.current = undefined; setBusy(undefined); if (method === 'connect') void refresh(); } }
  }
  async function copyLink() {
    const session = lifetime.current;
    try {
      if (!pairingUrl || pairing.expiresAt <= Date.now() || state?.owner.phase !== 'connected' || state.owner.health === 'checking' || statusError || busy === 'disconnect') return;
      await navigator.clipboard.writeText(pairingUrl);
      if (session === lifetime.current) { setActionError(''); setNotice(m.copied); }
    } catch { if (session === lifetime.current) { link.current?.focus(); link.current?.select(); setActionError(m.copyFailed); } }
  }
  const phase = state?.owner.phase;
  // Only display known protocol codes, never arbitrary server diagnostics or secrets.
  const failureDetails = { unavailable: m.connectionUnavailable, rejected: m.connectionRejected, 'rate-limited': m.connectionLimited, 'invalid-protocol': m.connectionProtocol, 'invalid-state': m.connectionIdentity, 'enrollment-required': m.connectionEnrollment };
  const failureCode = state?.owner.phase === 'failed' && Object.hasOwn(failureDetails, state.owner.code)
    ? state.owner.code as keyof typeof failureDetails : undefined;
  const retryAt = state?.owner.phase === 'failed' && state.owner.code === 'rate-limited' ? state.owner.retryAt : undefined;
  const retryDate = typeof retryAt === 'number' && Number.isFinite(retryAt) ? new Date(retryAt) : undefined;
  const retryTime = retryDate && Number.isFinite(retryDate.getTime()) ? retryDate.toLocaleString() : undefined;
  const rateLimited = typeof retryAt === 'number' && Number.isFinite(retryAt) && retryAt > now;
  const checking = state?.owner.phase === 'connected' && state.owner.health === 'checking';
  const connecting = busy === 'connect' || phase === 'connecting' || phase === 'reconnecting';
  const online = phase === 'connected' && !statusError && busy !== 'disconnect';
  const statusLabel = busy === 'disconnect' ? m.disconnecting : busy === 'connect' ? m.connecting : statusError ? m.unknown
    : checking ? m.checking : phase === 'connected' ? m.connected : phase === 'connecting' ? m.connecting : phase === 'reconnecting' ? m.reconnecting : phase === 'failed' ? m.failed : m.disconnected;
  const tone = statusError || checking ? 'warning' : busy || connecting ? 'accent' : online ? 'success' : phase === 'failed' ? 'danger' : 'neutral';
  const seconds = pairing ? Math.max(0, Math.ceil((pairing.expiresAt - now) / 1000)) : 0;
  return <>
    <button ref={trigger} type="button" className="profile-menu-action" data-profile-action onClick={show}><Smartphone size={16} aria-hidden="true" /><span>{m.title}</span></button>
    {createPortal(<dialog className="remote-access-dialog" ref={dialog} tabIndex={-1} aria-labelledby="remote-access-title"
      onCancel={event => { event.preventDefault(); close(); }} onClose={() => { if (open) close(); if (onReturnFocus) onReturnFocus(); else trigger.current?.focus({ preventScroll: true }); }}>
      <PanelHeader icon={<Smartphone size={17} />} title={<span id="remote-access-title">{m.title}</span>} closeLabel={m.close} onClose={close} />
      <div className="remote-access-body overflow-auto">
        {!state && !statusError && <p className="remote-access-loading" role="status"><LoaderCircle size={16} className="animate-spin" />{m.loading}</p>}
        {state && <>
          <section className="remote-access-section">
            <p>{m.serviceHelp}</p>
            {!state.configuration.clientAvailable && <p role="alert">{m.unavailable}</p>}
            {checking && <p role="status">{m.checkingHelp}</p>}
            {failureCode && !busy && !statusError && <p role="alert" data-connection-failure-code={failureCode}>{failureDetails[failureCode]} {m.failureCode(failureCode)}</p>}
            {retryTime && !busy && !statusError && <p role="status" data-connection-retry-at={retryAt}>{m.connectionRetryAt(retryTime)}</p>}
            {pairing && online && <div className="remote-access-invitation">
              {seconds > 0 && qr && qr.url === pairingUrl && (qr.image ? <img className="remote-access-qr" src={qr.image} alt={m.qr} /> : <p>{m.qrUnavailable}</p>)}
              <p>{m.linkHelp}</p><p role="status">{seconds > 0 ? m.expires(seconds) : m.expired}</p>
              <div className="remote-access-link"><Label className="grid gap-2"><Input ref={link} onFocus={(event) => event.currentTarget.select()} value={seconds > 0 ? pairingUrl : ''} readOnly aria-label={m.link} /></Label></div>
            </div>}
            {online && !state.devices.some(device => !device.approved) && <div className="remote-access-actions remote-access-primary">
              {pairing && <Button variant="secondary" disabled={seconds <= 0 || checking} onClick={() => void copyLink()}><Copy size={15} />{m.copy}</Button>}
              <Button variant={pairing && seconds > 0 ? "ghost" : "default"} disabled={!!busy || checking} onClick={() => void act('pair')}>{busy === 'pair' ? m.pairing : pairing ? m.newPair : m.pair}</Button>
            </div>}
            {(state.configuration.configured || connecting || online) && <div className="remote-access-actions remote-access-footer">
              <div className="remote-access-heading"><StatusBadge tone={tone} dot live={connecting}>{statusLabel}</StatusBadge></div>
              {online && <p>{m.keepRunning}</p>}
              {connecting ? <Button variant="ghost" disabled={busy === 'disconnect'} onClick={() => void act('disconnect')}>{busy === 'disconnect' ? m.disconnecting : m.cancel}</Button>
                : phase === 'connected' ? <Button variant="ghost" disabled={!!busy} onClick={() => void act('disconnect')}>{busy === 'disconnect' ? m.disconnecting : m.disconnect}</Button>
                : state.configuration.configured && <Button disabled={!!busy || !!statusError || !state.configuration.clientAvailable || rateLimited} onClick={() => void act('connect')}>{m.connect}</Button>}
            </div>}
          </section>
          {state.devices.length > 0 && <section className="remote-access-section"><h3>{m.devices}</h3>
            {<>
              <ul className="remote-access-devices">{state.devices.map(device => <li key={device.id}>
                <div className="remote-access-device-copy"><strong>{device.label}</strong><StatusBadge tone={device.approved ? 'neutral' : 'warning'}>{device.approved ? m.approved : m.pending}</StatusBadge>
                  <p>{m.checkCode} <code>{device.id.slice(0, 8).toUpperCase()}</code></p></div>
                <div className="remote-access-actions">
                  {!device.approved && <Button variant="secondary" disabled={!!busy} onClick={() => setDismissed(current => current.filter(id => id !== device.id))}>{m.review}</Button>}
                  {device.approved && (removing !== device.id ? <Button variant="ghost" disabled={!!busy} onClick={() => setRemoving(device.id)}>{m.remove}</Button> : <>
                    <p>{m.removeHelp}</p><Button variant="destructive" disabled={!!busy} onClick={() => void act('revoke', { id: device.id })}>{m.confirmRemove}</Button>
                    <Button variant="ghost" disabled={!!busy} onClick={() => setRemoving('')}>{m.cancelRemove}</Button>
                  </>)}
                </div>
              </li>)}</ul>
            </>}
          </section>}
        </>}
        {(actionError || statusError || notice) && <div className="remote-access-feedback"><FeedbackNotice message={actionError || statusError || notice} tone={actionError || statusError ? 'warning' : 'info'}
          action={statusError ? { label: m.retry, onPress: () => void refresh() } : undefined} onClose={statusError ? undefined : () => { setActionError(''); setNotice(''); }} /></div>}
      </div>
    </dialog>, document.body)}
    {createPortal(<dialog className="remote-access-dialog remote-approval-dialog" ref={approvalDialog} tabIndex={-1}
      aria-labelledby={approvalTitleId} aria-describedby={approvalDescriptionId}
      onCancel={event => { event.preventDefault(); dismissApproval(); }}>
      {pendingDevice && <>
        <PanelHeader icon={<Smartphone size={17} />} title={<span id={approvalTitleId}>{m.approvalTitle}</span>}
          closeLabel={m.later} onClose={dismissApproval} />
        <div className="remote-access-body overflow-auto">
          <section className="remote-access-section remote-approval-device">
            <strong>{pendingDevice.label}</strong>
            <p>{m.checkCode}</p><code>{pendingDevice.id.slice(0, 8).toUpperCase()}</code>
            <p id={approvalDescriptionId}>{m.verify}</p>
          </section>
          {(approvalError || statusError) && <FeedbackNotice message={approvalError || statusError} tone="warning"
            action={statusError ? { label: m.retry, onPress: () => void refresh() } : undefined} />}
          <div className="remote-access-actions remote-approval-actions">
            <Button variant="secondary" disabled={!!busy || !!statusError} onClick={() => void act('revoke', { id: pendingDevice.id })}>{busy === 'revoke' && <LoaderCircle size={16} className="animate-spin" />}{busy === 'revoke' ? m.deciding : m.reject}</Button>
            <Button disabled={!!busy || !!statusError} onClick={() => void act('approve', { id: pendingDevice.id })}>{busy === 'approve' && <LoaderCircle size={16} className="animate-spin" />}{busy === 'approve' ? m.deciding : m.approve}</Button>
          </div>
        </div>
      </>}
    </dialog>, document.body)}
  </>;
}
