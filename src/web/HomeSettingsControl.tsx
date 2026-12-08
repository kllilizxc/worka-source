import { Label } from '@realiz3r/worka-ui/components/ui/label';
import { Switch } from '@realiz3r/worka-ui/components/ui/switch';
import { House } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { useWorkbenchClient } from './connection-context';
import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { useWorkbenchOnline } from './use-workbench-availability';
import type { HomeSettings } from '../home-settings';
import './desktop-control.css';

export function HomeSettingsControl() {
  useHostLocale();
  const client = useWorkbenchClient();
  const online = useWorkbenchOnline();
  const id = useId();
  const [settings, setSettings] = useState<HomeSettings>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!online) return;
    const controller = new AbortController();
    setSettings(undefined); setError('');
    void client.rpc('home.settings.get', {}, { signal: controller.signal }).then(setSettings, () => {
      if (!controller.signal.aborted) setError(ui('没能读取 Super Agent 设置'));
    });
    return () => controller.abort();
  }, [client, online]);
  const change = async (enabled: boolean) => {
    if (!settings || busy) return;
    setBusy(true); setError('');
    try {
      const saved = await client.rpc('home.settings.update', { enabled, baseRevision: settings.revision });
      setSettings(saved);
      window.dispatchEvent(new CustomEvent('worka:home-setting-changed', { detail: { enabled: saved.enabled } }));
    } catch {
      setError(ui('没能保存 Super Agent 设置'));
      const current = await client.rpc('home.settings.get', {}).catch(() => undefined);
      if (current) setSettings(current);
    } finally { setBusy(false); }
  };
  return <>
    <div className="profile-preference-row"><House size={16} aria-hidden="true" /><Label htmlFor={id} aria-label={ui('Super Agent（实验性）')}><span>Super Agent</span><span className="ui-badge" data-tone="warning">{ui('实验')}</span></Label><Switch id={id} checked={settings?.enabled ?? false} disabled={!settings || busy} onCheckedChange={value => void change(value)} /></div>
    {error && <p role="alert">{error}</p>}
  </>;
}
