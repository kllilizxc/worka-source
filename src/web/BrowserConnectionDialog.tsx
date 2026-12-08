import { Button } from '@realiz3r/worka-ui/components/ui/button';
import { Input } from '@realiz3r/worka-ui/components/ui/input';
import { Label } from '@realiz3r/worka-ui/components/ui/label';
import { useEffect, useState } from 'react';
import { Cloud, Monitor } from 'lucide-react';
import { PanelHeader } from './PanelChrome';
import { useEscapeBack, escapeLayer } from './use-escape-back';
import { ui } from './ui-copy';
import type { BrowserConnectionRequest } from './browser-connections';

/** A real browser navigation into the destination's own sign-in/pairing flow. */
export function BrowserConnectionDialog() {
  const [request, setRequest] = useState<BrowserConnectionRequest>();
  const [value, setValue] = useState(''), [error, setError] = useState('');
  useEffect(() => {
    const receive = (event: Event) => { const next = (event as CustomEvent<BrowserConnectionRequest>).detail; setValue(''); setError(''); setRequest(next); };
    window.addEventListener('worka-connect-source', receive);
    return () => window.removeEventListener('worka-connect-source', receive);
  }, []);
  useEffect(() => { const abort = () => setRequest(undefined); request?.signal?.addEventListener('abort', abort); return () => request?.signal?.removeEventListener('abort', abort); }, [request]);
  const close = () => { request?.reject(new DOMException('Cancelled', 'AbortError')); setRequest(undefined); };
  useEscapeBack(!!request, escapeLayer.confirmation, close);
  if (!request) return null;
  const cloud = request.kind === 'cloud';
  return <div className="confirm-modal-backdrop" role="dialog" aria-modal="true" aria-label={cloud ? ui('使用云端') : ui('连接其他电脑')}>
    <div className="connected-entry">
      <PanelHeader icon={cloud ? <Cloud size={18} /> : <Monitor size={18} />} title={cloud ? ui('使用云端') : ui('连接其他电脑')} onClose={close} />
      {cloud ? <p>{ui('前往云端登录。桌面内容仍保存在原来的位置。')}</p> : <>
        <p>{ui('在运行 Worka 的电脑中打开“连接手机”，复制连接链接。在该电脑批准后即可进入。')}</p>
        <Label className="grid gap-2"><span>{ui('连接链接')}</span><Input autoFocus autoComplete="off" type="url" placeholder="https://…/pair#…" value={value} onChange={(event) => setValue(event.currentTarget.value)} /></Label>
        {!window.workaDesktop && <p>{ui('如需在这台电脑运行 Worka，需要电脑客户端。客户端尚未开放下载。')}</p>}
      </>}
      {error && <p role="alert">{error}</p>}
      <div className="connected-desktop-actions"><Button variant="ghost" onClick={close}>{ui('取消')}</Button><Button variant="default" disabled={!cloud && !value.trim()} onClick={() => { try { request.navigate(value); setRequest(undefined); } catch (cause) { setError(cause instanceof Error ? cause.message : ui('连接没有完成，请重试')); } }}>{cloud ? ui('前往云端') : ui('打开连接链接')}</Button></div>
    </div>
  </div>;
}
