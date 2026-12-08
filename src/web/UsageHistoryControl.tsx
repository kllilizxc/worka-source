import { Button, Checkbox, Label, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@realiz3r/worka-ui";
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Download, FolderOpen } from 'lucide-react';
import { usageHistorySources, type UsageExportStatus, type UsageSource } from '../usage-history-contract';
import { useWorkbenchClient } from './connection-context';
import { localDesktopBridge } from './desktop-api';
import { PanelHeader } from './PanelChrome';
import { escapeLayer, useEscapeBack } from './use-escape-back';
import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { ProfileTile } from './ProfileTile';

type SavePicker = (options: { suggestedName: string }) => Promise<{ createWritable(): Promise<WritableStream<Uint8Array>> }>;

const sourceLabels = {
  observations: '正在整理操作记录',
  executions: '正在整理运行记录',
  conversations: '正在整理对话记录',
  frontend: '正在整理界面记录',
  host: '正在整理启动与连线记录',
  attention: '正在整理关注与简报记录',
} as const satisfies Record<UsageSource, string>;

export function UsageHistoryControl() {
  useHostLocale();
  const client = useWorkbenchClient();
  const { transport } = client;
  const desktop = localDesktopBridge(client);
  const dialog = useRef<HTMLDialogElement>(null);
  const active = useRef<AbortController | undefined>(undefined);
  const [open, setOpen] = useState(false);
  const [range, setRange] = useState<'week' | 'all'>('week');
  const [includeText, setIncludeText] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [message, setMessage] = useState('');
  const [progress, setProgress] = useState<UsageExportStatus | null>(null);
  const cancel = () => { active.current?.abort(); if (desktop && active.current) void desktop.call('usageHistory.cancel').catch(() => {}); };
  const close = () => { cancel(); setOpen(false); };
  useEscapeBack(open, escapeLayer.confirmation, close, dialog);
  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    if (open) { el.showModal(); el.focus(); }
    else el.close();
  }, [open]);
  useEffect(() => () => {
    if (active.current) { active.current.abort(); void desktop?.call('usageHistory.cancel').catch(() => {}); }
  }, [desktop, transport]);

  const save = async () => {
    if (active.current) return;
    const controller = new AbortController();
    const jobId = crypto.randomUUID();
    let interval: ReturnType<typeof setInterval> | undefined;
    active.current = controller; setBusy(true); setMessage(''); setProgress(null);
    const track = (token: string) => {
      let fetching = false;
      const poll = async () => {
        if (fetching || controller.signal.aborted) return;
        fetching = true;
        try {
          const response = await transport.fetch('usage-history/progress', {
            method: 'POST', headers: { 'x-workbench-token': token, 'content-type': 'application/json' },
            body: JSON.stringify({ jobId }), signal: controller.signal,
          });
          // An App save dialog may still be open; the export does not exist yet.
          if (!response.ok) return;
          const next = await response.json() as UsageExportStatus;
          if (active.current === controller && Number.isInteger(next.completedSources)
            && next.completedSources >= 0 && next.completedSources <= usageHistorySources.length
            && Number.isFinite(next.sourceEvents) && (next.source === null || usageHistorySources.includes(next.source))) {
            setProgress(next);
          }
        } catch { /* The export request itself reports transfer and save failures. */ }
        finally { fetching = false; }
      };
      void poll();
      interval = setInterval(() => { void poll(); }, 750);
    };
    try {
      const token = transport.token?.();
      if (!token) throw new Error();
      const options = { range, includeText, jobId };
      if (desktop) {
        track(token);
        const result = await desktop.call('usageHistory.save', { ...options, token });
        if (result.saved) setSaved(true);
      } else {
        const picker = (window as Window & { showSaveFilePicker?: SavePicker }).showSaveFilePicker;
        const file = picker ? await picker.call(window, { suggestedName: 'worka-usage-history.jsonl.gz' }) : undefined;
        controller.signal.throwIfAborted();
        track(token);
        const response = await transport.fetch('usage-history/export', { method: 'POST', headers: { 'x-workbench-token': token, 'content-type': 'application/json' },
          body: JSON.stringify(options), signal: controller.signal });
        if (!response.ok || !response.body || response.headers.get('content-type') !== 'application/gzip') throw new Error();
        if (file) {
          await response.body.pipeTo(await file.createWritable(), { signal: controller.signal });
        } else {
          const blob = await response.blob();
          controller.signal.throwIfAborted();
          const url = URL.createObjectURL(blob);
          const link = document.createElement('a');
          link.href = url; link.download = 'worka-usage-history.jsonl.gz';
          document.body.append(link); link.click(); link.remove();
          setTimeout(() => URL.revokeObjectURL(url), 60_000);
        }
        setSaved(true);
      }
    } catch (error) {
      if (!controller.signal.aborted && !(error instanceof DOMException && error.name === 'AbortError')) setMessage(ui('导出失败，请重试。'));
    } finally {
      if (interval !== undefined) clearInterval(interval);
      controller.abort(); active.current = undefined; setBusy(false);
    }
  };
  const completed = progress?.completedSources ?? 0;
  const currentSource = progress?.source;
  const progressLabel = currentSource ? ui(sourceLabels[currentSource])
    : completed === usageHistorySources.length ? ui('正在保存文件…') : ui('正在准备导出…');
  return <>
    <ProfileTile icon={<Download size={16} />} title={ui('导出使用历史')} detail={busy ? progressLabel : ui('本机所有桌面')} onClick={() => {
      if (active.current) return;
      setRange('week'); setIncludeText(false); setSaved(false); setMessage(''); setProgress(null); setOpen(true);
    }} />
    {createPortal(<dialog ref={dialog} tabIndex={-1} className="desktop-settings" aria-labelledby="usage-history-title" onClick={e => { if (e.target === e.currentTarget && !busy) close(); }} onCancel={e => { e.preventDefault(); close(); }}>
      <PanelHeader icon={<Download size={17}/>} title={<span id="usage-history-title">{ui('导出使用历史')}</span>} onClose={close}
        subtitle={ui('导出本机所有桌面的运行记录。')}/>
      <div className="desktop-settings-body overflow-auto"><div className="desktop-settings-content"><section className="desktop-settings-section">
        <Select value={range} disabled={busy} onValueChange={v => setRange(v === 'all' ? 'all' : 'week')}>
          <Label>{ui('时间范围')}</Label><SelectTrigger className="desktop-model-trigger desktop-model-select"><SelectValue /></SelectTrigger>
          <SelectContent className="desktop-model-popover" container={dialog.current ?? undefined}><span className="desktop-model-list">
            <SelectItem value="week" textValue={ui('最近 7 天')}>{ui('最近 7 天')}</SelectItem>
            <SelectItem value="all" textValue={ui('全部保留历史')}>{ui('全部保留历史')}</SelectItem>
          </span></SelectContent>
        </Select>
        <Label className="flex items-center gap-2"><Checkbox checked={includeText} disabled={busy} onCheckedChange={(checked) => setIncludeText(checked === true)} /><span><span>{ui('附带对话正文')}</span></span></Label>
        <p className="desktop-login-copy">{ui('对话正文可能包含私人工作内容。文件由你保存和分享。')}</p>
        {busy && <div className="mt-3 grid gap-2">
          <div className="flex items-center justify-between gap-3 text-sm">
            <span role="status">{progressLabel}</span>
            <span className="shrink-0 tabular-nums text-[var(--muted-foreground)]">{completed}/{usageHistorySources.length}</span>
          </div>
          <div className="flex h-1.5 gap-1" role="progressbar" aria-label={ui('导出进度')}
            aria-valuemin={0} aria-valuemax={usageHistorySources.length} aria-valuenow={completed}
            aria-valuetext={ui('已完成 {p0}/{p1} 类记录', { p0: completed, p1: usageHistorySources.length })}>
            {usageHistorySources.map((source, index) => <span key={source} className={`h-full min-w-0 flex-1 rounded-full ${
              index < completed ? 'bg-[var(--primary)]' : source === currentSource
                ? 'animate-pulse bg-[var(--accent)] motion-reduce:animate-none' : 'bg-[var(--hover)]'
            }`} />)}
          </div>
          {currentSource && <p className="m-0 text-xs tabular-nums text-[var(--muted-foreground)]">
            {ui('本阶段已整理 {p0} 条记录', { p0: progress?.sourceEvents ?? 0 })}
          </p>}
        </div>}
        <div className="desktop-actions">
          <Button size="sm" onClick={busy ? cancel : () => void save()}>{busy ? ui('取消导出') : saved ? ui('重新导出') : ui('导出使用历史')}</Button>
          {saved && desktop && <Button variant="secondary" size="sm" disabled={busy} onClick={() => {
            setMessage('');
            void desktop.call('usageHistory.reveal').catch(() => setMessage(ui('无法打开文件位置，请重试。')));
          }}><FolderOpen size={16}/>{ui('打开文件位置')}</Button>}
        </div>
        {message && <p role="status" className="desktop-login-copy">{message}</p>}
      </section></div></div>
    </dialog>, document.body)}
  </>;
}
