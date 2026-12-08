import { Button } from '@realiz3r/worka-ui/components/ui/button';
import { useEffect, useRef, useState } from 'react';
import { Check, ChevronRight, Copy, FolderOpen } from 'lucide-react';
import { useWorkbenchClient } from './connection-context';
import type { DesktopStatus } from './desktop-api';
import { ui } from './ui-copy';
import { useHostLocale } from './locales';

/** A location belongs to the selected backend, never implicitly to the viewer. */
export function DesktopSourceLocation({ desktopId }: { desktopId: string }) {
  useHostLocale();
  const client = useWorkbenchClient();
  const bridge = client.transport.connectionId === 'local' ? window.workaDesktop : undefined;
  const identity = useRef({ client, desktopId });
  if (identity.current.client !== client || identity.current.desktopId !== desktopId) identity.current = { client, desktopId };
  const current = identity.current;
  const [result, setResult] = useState<{ identity: typeof current; directory: string | null; error?: boolean }>();
  const [capability, setCapability] = useState<{ identity: typeof current; supported: boolean }>();
  const [action, setAction] = useState<{ identity: typeof current; busy?: boolean; copied?: boolean; notice?: string; error?: boolean }>();
  useEffect(() => {
    let active = true;
    void client.rpc('desktop.source', { desktopId }).then(project => {
      if (active) setResult({ identity: current, directory: project?.directory ?? null });
    }, () => { if (active) setResult({ identity: current, directory: null, error: true }); });
    if (bridge) void bridge.call('status').then((status: DesktopStatus) => {
      if (active) setCapability({ identity: current, supported: status.capabilities?.openDesktopSource === true });
    }, () => { if (active) setCapability({ identity: current, supported: false }); });
    return () => { active = false; };
  }, [current, bridge]);
  const source = result?.identity === current ? result : undefined;
  const directory = source?.directory ?? undefined;
  // The host may use a different path format from the viewer's device.
  const separator = directory?.startsWith('/') ? '/' : /[/\\]/;
  const leaf = directory?.split(separator).filter(Boolean).at(-1);
  const folderName = leaf === desktopId ? ui('默认源文件夹') : (leaf ?? directory);
  const feedback = action?.identity === current ? action : undefined;
  const canOpen = !!bridge && capability?.identity === current && capability.supported;
  useEffect(() => {
    if (!feedback?.copied) return;
    const timer = window.setTimeout(() => setAction(prev => prev === feedback ? undefined : prev), 1800);
    return () => clearTimeout(timer);
  }, [feedback]);
  async function perform(open: boolean) {
    if (identity.current !== current || !directory) return;
    setAction({ identity: current, busy: true });
    try {
      if (open && canOpen) await bridge!.call('source.open', { desktopId });
      else if (!open) await navigator.clipboard.writeText(directory);
      if (identity.current === current) setAction({ identity: current, copied: !open, notice: ui(open ? '已在文件管理器中显示' : '已复制路径') });
    } catch {
      if (identity.current === current) setAction({ identity: current, error: true, notice: ui(open ? '没能打开源文件夹' : '没能复制路径，请展开后手动复制') });
    }
  }
  return <section className="desktop-source" aria-label={ui('桌面源文件夹')}>
    {directory ? <div className="desktop-source-card">
      <div className="desktop-source-head">
        <span>{ui('桌面源文件夹')}</span>
        <div className="desktop-source-actions">
          <Button type="button" size="sm" variant="ghost" disabled={feedback?.busy} onClick={() => void perform(false)}>
            {feedback?.copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}{ui('复制路径')}
          </Button>
          {canOpen && <Button type="button" size="sm" variant="ghost" disabled={feedback?.busy} onClick={() => void perform(true)}>
            <FolderOpen size={14} aria-hidden="true" />{ui('在文件管理器中显示')}
          </Button>}
        </div>
      </div>
      <details className="desktop-source-location">
        <summary>
          <span title={folderName}>{folderName}</span>
          <ChevronRight size={14} aria-hidden="true" />
        </summary>
        <code>{directory}</code>
      </details>
      <p className="desktop-source-note">{ui(bridge ? '这是此桌面实际使用的源文件夹。' : '路径位于运行此桌面的主机上，不一定在当前设备上。')}</p>
    </div> : <p className="desktop-source-empty" role="status">{ui(!source ? '正在读取源文件夹…' : source.error ? '暂时无法读取源文件夹' : '此桌面尚未绑定源文件夹，仍可正常使用。')}</p>}
    {feedback?.notice && <p className="desktop-source-feedback" role={feedback.error ? 'alert' : 'status'}>{feedback.notice}</p>}
  </section>;
}
