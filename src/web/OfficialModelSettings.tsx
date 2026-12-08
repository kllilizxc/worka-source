import { LoaderCircle } from "lucide-react";
import { Button } from "@realiz3r/worka-ui";
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Settings } from 'lucide-react';
import { MODEL_SETTINGS_BRIDGE, MODEL_SETTINGS_VERSION } from '../model-settings-contract';
import { nativeFrameName } from '../native-frame-contract';
import { useWorkbenchClient } from './connection-context';
import { useHostLocale } from './locales';
import { ui, uiLocale } from './ui-copy';
import { PanelHeader } from './PanelChrome';
import { escapeLayer, useEscapeBack, returnToDesktop } from './use-escape-back';
import './desktop-control.css';

export function OfficialModelSettings({ onClose, closeLabel = ui('关闭模型配置'), section = 'models', title = 'API Key', subtitle = ui('连接订阅或 API 服务，随时回来调整') }: { onClose(): void; closeLabel?: string; section?: string; title?: string; subtitle?: string }) {
  useHostLocale();
  const client = useWorkbenchClient();
  const dialog = useRef<HTMLDialogElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const dismiss = () => { dialog.current?.close(); onClose(); };
  const close = useRef(dismiss); close.current = dismiss;
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  useEscapeBack(true, escapeLayer.confirmation, dismiss, dialog);
  useEffect(() => { dialog.current?.showModal(); return () => dialog.current?.close(); }, []);
  useEffect(() => {
    setStatus('loading');
    const timer = setTimeout(() => setStatus('failed'), 30_000);
    const receive = (event: MessageEvent) => {
      const data = event.data;
      if (event.source !== frame.current?.contentWindow || event.origin !== location.origin
        || data?.bridge !== MODEL_SETTINGS_BRIDGE || data.version !== MODEL_SETTINGS_VERSION
        || data.connectionId !== client.transport.connectionId) return;
      if (data.type === 'ready') { clearTimeout(timer); setStatus('ready'); }
      if (data.type === 'close') close.current();
      if (data.type === 'desktop' && !frame.current?.hidden) returnToDesktop();
    };
    window.addEventListener('message', receive);
    return () => { clearTimeout(timer); window.removeEventListener('message', receive); };
  }, [attempt, client]);
  return createPortal(<dialog ref={dialog} className="desktop-settings official-model-settings" aria-labelledby="official-model-settings-title"
    onCancel={event => { event.preventDefault(); dismiss(); }}>
    <PanelHeader icon={<Settings size={17} />} title={<span id="official-model-settings-title">{title}</span>}
      subtitle={subtitle} closeLabel={closeLabel} onClose={dismiss} />
    <div className="official-model-frame">
      {status !== 'ready' && <div className="official-model-loading" role={status === 'failed' ? 'alert' : 'status'}>
        {status === 'loading' ? <><LoaderCircle size={16} className="animate-spin" />{ui('正在打开模型配置…')}</> : <>{ui('模型配置没有打开，请重试')}<Button size="sm" onClick={() => setAttempt(value => value + 1)}>{ui('重试')}</Button></>}
      </div>}
      <iframe key={attempt} ref={frame} data-worka-model-settings="" name={nativeFrameName(client.transport.connectionId, uiLocale(), true, section)} title={title} src={client.transport.nativeUrl}
        hidden={status === 'failed'} onError={() => setStatus('failed')} />
    </div>
  </dialog>, document.body);
}
