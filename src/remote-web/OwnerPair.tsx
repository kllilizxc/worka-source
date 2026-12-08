import { LoaderCircle } from "lucide-react";
import { Button, Input, Label } from "@realiz3r/worka-ui";
import { desktopTargetQuery } from '../worka-source-contract';
// Owner pairing only; no shared-note shell or legacy workbench is bundled here.
import { useEffect, useRef, useState } from 'react';
import { Check, CircleAlert, QrCode, Smartphone, WifiOff } from 'lucide-react';
import { WorkaMark } from '../web/WorkaMark';
import { applyTheme, type Theme } from '../../sdk/runtime/src/theme';
import light from '../../design/themes/light/theme.json';
import dark from '../../design/themes/dark/theme.json';
import { ownerRequest, pairingFailure, pairingForInvitation, readInvitation, rememberPairing, storedPairing, validDeviceToken, type PendingPairing } from './owner-request';
import { checkOwnerSession } from '../browser/owner-session';
import { clearStartupContext } from '../web/startup-context';
import { deviceModel, deviceName } from './device-name';

export function OwnerPair() {
  const [initial] = useState(() => {
    const revoked = new URL(location.href).searchParams.get('reason') === 'revoked';
    const invitation = readInvitation();
    const saved = storedPairing();
    const pairing = invitation !== null ? pairingForInvitation(invitation, saved) : revoked ? undefined : saved;
    rememberPairing(pairing);
    return { pairing, revoked };
  });
  const [label, setLabel] = useState(deviceName);
  const labelEdited = useRef(false);
  const [deviceLabel, setDeviceLabel] = useState('');
  const [approved, setApproved] = useState(false);
  const [checkingSession, setCheckingSession] = useState(!initial.pairing?.token && !initial.revoked);
  const [pairing, setPairing] = useState(initial.pairing);
  const pairingRef = useRef(pairing);
  const token = pairing?.token ?? '', invitation = pairing?.invitation ?? '';
  const [busy, setBusy] = useState(false), [error, setError] = useState(initial.revoked ? '此浏览器的授权已失效，原桌面页面已结束，未保存的修改可能丢失。请在 Mac 的“连接手机”中生成新链接，再重新配对。' : ''), [retry, setRetry] = useState(0);
  const [online, setOnline] = useState(navigator.onLine);
  const generation = useRef(0);
  const claiming = useRef<AbortController | undefined>(undefined), polling = useRef<AbortController | undefined>(undefined);
  const navigate = () => location.replace('/workbench/' + desktopTargetQuery(new URL(location.href)));

  function savePairing(next?: PendingPairing) {
    pairingRef.current = next;
    rememberPairing(next);
    setPairing(next);
  }
  function stop(next?: PendingPairing, checkSession = false) {
    generation.current++;
    claiming.current?.abort(); claiming.current = undefined;
    polling.current?.abort(); polling.current = undefined;
    savePairing(next);
    setBusy(false); setDeviceLabel(''); setApproved(false); setCheckingSession(checkSession); setError('');
    if (next || checkSession) setRetry(value => value + 1);
  }
  useEffect(() => {
    const rescan = () => {
      const invitation = readInvitation();
      if (invitation === null) return;
      const next = pairingForInvitation(invitation, pairingRef.current);
      stop(next, !next?.token);
    };
    const network = () => { setOnline(navigator.onLine); if (navigator.onLine) setRetry(value => value + 1); };
    const visible = () => { if (document.visibilityState === 'visible') setRetry(value => value + 1); };
    window.addEventListener('hashchange', rescan);
    window.addEventListener('online', network); window.addEventListener('offline', network);
    window.addEventListener('pageshow', visible); document.addEventListener('visibilitychange', visible);
    return () => {
      generation.current++; claiming.current?.abort(); polling.current?.abort();
      window.removeEventListener('hashchange', rescan);
      window.removeEventListener('online', network); window.removeEventListener('offline', network);
      window.removeEventListener('pageshow', visible); document.removeEventListener('visibilitychange', visible);
    };
  }, []);
  useEffect(() => {
    let current = true;
    void deviceModel().then(model => { if (current && model && !labelEdited.current) setLabel(model); });
    return () => { current = false; };
  }, []);
  useEffect(() => {
    const preference = matchMedia('(prefers-color-scheme: dark)');
    const apply = () => applyTheme((preference.matches ? dark : light) as Theme);
    apply(); preference.addEventListener('change', apply);
    document.title = 'Worka · 连接设备';
    return () => preference.removeEventListener('change', apply);
  }, []);
  useEffect(() => {
    if ((!token && !checkingSession) || !online) return;
    const revision = generation.current, request = new AbortController();
    polling.current = request;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const current = () => !request.signal.aborted && generation.current === revision;
    async function check() {
      try {
        if (!token) {
          const authorized = await checkOwnerSession(request.signal);
          if (!current()) return;
          if (authorized) {
            savePairing(); setCheckingSession(false); setApproved(true);
            navigate(); return;
          }
          setCheckingSession(false); setError(''); return;
        }
        const result = await ownerRequest<{ approved: boolean; device?: { id: string; label: string } }>('/remote/v1/device', {}, token, request.signal);
        if (!current()) return;
        if (typeof result?.approved !== 'boolean') throw new Error('Invalid device response');
        if (result.device?.id === token.split('.')[1] && typeof result.device.label === 'string') setDeviceLabel(result.device.label);
        setApproved(result.approved);
        if (result.approved) {
          await ownerRequest('/remote/v1/owner/session', {}, token, request.signal);
          if (!current()) return;
          // A new device cookie starts a new content identity on this origin.
          try { clearStartupContext(localStorage); } catch { /* Storage is optional. */ }
          rememberPairing();
          navigate(); return;
        }
        setError('');
      } catch (cause) {
        if (!current()) return;
        if (pairingFailure(cause) === 'expired') {
          stop(); setError('配对已过期或授权已撤销。请在 Mac 生成新的连接链接，再打开或扫描。'); return;
        }
        setError('暂时连不上 Mac。请确认 Worka 仍在运行，网络恢复后会继续检查。');
      }
      if (current()) timer = setTimeout(check, 2_000);
    }
    void check();
    return () => { request.abort(); clearTimeout(timer); if (polling.current === request) polling.current = undefined; };
  }, [token, retry, online, checkingSession, invitation]);

  async function pair() {
    if (claiming.current || checkingSession || !pairing?.invitation || !label.trim() || !online) return;
    const revision = generation.current, request = new AbortController();
    claiming.current = request; labelEdited.current = true; setBusy(true); setError('');
    const current = () => claiming.current === request && !request.signal.aborted && generation.current === revision;
    try {
      const result = await ownerRequest<{ token: unknown; device?: { label: string } }>('/remote/v1/pair',
        { token: pairing.invitation, label: label.trim(), attempt: pairing.attempt }, undefined, request.signal);
      if (!current()) return;
      if (!validDeviceToken(result?.token)) throw new Error('Invalid pairing response');
      savePairing({ ...pairing, token: result.token });
      setDeviceLabel(typeof result.device?.label === 'string' ? result.device.label : label.trim());
    } catch (cause) {
      if (!current()) return;
      if (pairingFailure(cause) === 'expired') { savePairing(); setError('连接链接已使用或已过期。请在 Mac 生成新的链接。'); }
      else setError('暂时无法确认申请，网络恢复后可重试。');
    } finally { if (claiming.current === request) { claiming.current = undefined; setBusy(false); } }
  }
  const code = token.split('.')[1]?.slice(0, 8).toUpperCase();
  return <main className="remote-pair">
    <header className="remote-pair-brand"><WorkaMark size={30} /><span>Worka</span></header>
    <section className="remote-pair-card" aria-labelledby="remote-pair-title">
      <h1 id="remote-pair-title">连接这台设备</h1>
      {!online && <p className="remote-pair-offline" role="status"><WifiOff size={15} aria-hidden="true" />设备当前离线，请先恢复网络连接。</p>}
      {checkingSession || approved && !token ? <>
        <div className="remote-pair-status" role="status" data-approved={approved || undefined}>{approved ? <Check size={16} aria-hidden="true" /> : online && <LoaderCircle size={16} className="animate-spin" />}<strong>{approved ? '已批准，正在连接' : '正在检查已保存的连接'}</strong></div>
        <p>{approved ? '正在打开你的桌面，请保留此页。' : '已批准的设备会自动打开桌面。'}</p>
        {error && <div className="remote-pair-actions"><Button disabled={!online} onClick={() => setRetry((value) => value + 1)}>重新检查</Button></div>}
      </> : token ? <>
        <div className="remote-pair-status" data-approved={approved || undefined}>{approved ? <Check size={16} aria-hidden="true" /> : online && <LoaderCircle size={16} className="animate-spin" />}<strong>{approved ? '已批准，正在连接' : '等你批准'}</strong></div>
        <div className="remote-pair-code"><span>核对码</span><code>{code}</code></div>
        {deviceLabel && <p className="remote-pair-device"><Smartphone size={15} aria-hidden="true" />设备名称 <strong>{deviceLabel}</strong></p>}
        <p>{approved ? 'Mac 已批准连接，正在打开你的桌面，请保留此页。' : '在电脑上核对设备名称和核对码并批准，桌面会自动打开。'}</p>
        <div className="remote-pair-actions">
          {error && <Button disabled={!online} onClick={() => setRetry((value) => value + 1)}>重新检查</Button>}
          <Button variant="ghost" onClick={() => { stop(); setError('已停止等待。请在 Mac 移除旧申请，再生成新的连接链接。'); }}>停止等待</Button>
        </div>
      </> : <>
        {!invitation && <div className="remote-pair-empty"><span className="remote-pair-tile" aria-hidden="true"><QrCode size={22} /></span><p>请打开电脑上新生成的连接链接，或扫描连接二维码。</p></div>}
        {invitation && <p>在这台设备上使用电脑的 Worka 桌面。连接需要你在电脑上批准。</p>}
        <Label className="grid gap-2"><span>设备名称</span><Input maxLength={80} autoComplete="off" value={label} onChange={(event) => ((value) => { labelEdited.current = true; setLabel(value); })(event.currentTarget.value)} disabled={busy} aria-label="设备名称" /></Label>
        <div className="remote-pair-actions">
          <Button disabled={busy || !invitation || !label.trim() || !online} onClick={() => void pair()}>{busy ? '正在申请…' : '申请连接'}</Button>
          {busy && <Button variant="ghost" onClick={() => { stop(); setError('已停止申请。请在 Mac 生成新的连接链接。'); }}>取消申请</Button>}
        </div>
      </>}
      {error && <p className="remote-pair-error" role="alert"><CircleAlert size={16} aria-hidden="true" /><span>{error}</span></p>}
    </section>
  </main>;
}
