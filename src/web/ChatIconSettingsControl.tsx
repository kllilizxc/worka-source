import { Label } from '@realiz3r/worka-ui/components/ui/label';
import { Switch } from '@realiz3r/worka-ui/components/ui/switch';
import { MessageCircle } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import type { ChatIconSettings } from '../chat-icon-settings';
import { useWorkbenchClient } from './connection-context';
import { useHostLocale } from './locales';
import { ui } from './ui-copy';

export function ChatIconSettingsControl({ menuOpen }: { menuOpen: boolean }) {
  useHostLocale();
  const client = useWorkbenchClient();
  const id = useId();
  const [settings, setSettings] = useState<ChatIconSettings>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const generation = useRef(0);
  const pendingSave = useRef<{ client: typeof client; promise: Promise<ChatIconSettings> } | undefined>(undefined);
  useEffect(() => {
    generation.current++;
    const controller = new AbortController();
    setSettings(undefined); setBusy(false); setError('');
    if (menuOpen) void (async () => {
      const saving = pendingSave.current;
      if (saving?.client === client) await saving.promise.catch(() => undefined);
      if (controller.signal.aborted) return;
      const value = await client.rpc('chatIcons.settings.get', {}, { signal: controller.signal });
      if (!controller.signal.aborted) setSettings(value);
    })().catch(() => {
      if (!controller.signal.aborted) setError(ui('没能读取聊天图标设置'));
    });
    return () => { generation.current++; controller.abort(); };
  }, [client, menuOpen]);
  const change = async (enabled: boolean) => {
    if (!settings || busy || !menuOpen) return;
    const requestGeneration = generation.current;
    setBusy(true); setError('');
    const saving = { client, promise: client.rpc('chatIcons.settings.update', { enabled, baseRevision: settings.revision }) };
    pendingSave.current = saving;
    try {
      const saved = await saving.promise;
      if (requestGeneration === generation.current) setSettings(saved);
    } catch {
      if (requestGeneration !== generation.current) return;
      setError(ui('没能保存聊天图标设置'));
      const current = await client.rpc('chatIcons.settings.get', {}).catch(() => undefined);
      if (requestGeneration === generation.current && current) setSettings(current);
    } finally {
      if (pendingSave.current === saving) pendingSave.current = undefined;
      if (requestGeneration === generation.current) setBusy(false);
    }
  };
  const description = ui('24 小时未更新的空闲已读图标自动收起，历史仍在最近对话');
  return <>
    <div className="profile-preference-row profile-chat-icons-row" title={description}>
      <MessageCircle size={16} aria-hidden="true" />
      <Label htmlFor={id}>{ui('自动收起聊天图标')}</Label>
      <Switch id={id} aria-description={description} checked={settings?.enabled ?? false} disabled={!settings || busy} onCheckedChange={value => void change(value)} />
    </div>
    {error && <p role="alert">{error}</p>}
  </>;
}
