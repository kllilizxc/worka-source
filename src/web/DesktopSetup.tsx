import { Button } from '@realiz3r/worka-ui/components/ui/button';
import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { useContext, useEffect, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import type { NoteReadiness } from '@dsh-workbench/runtime/internal';
import { ResourceClientContext } from './runtime-contexts';
import { errorMessage } from './view-model';
import { initializationLabel, initializationState, needsNoteSetup } from './note-initialization-state';
import { useWorkbenchClient } from './connection-context';

export function DesktopSetup({ desktopId, onSetup }: { desktopId: string; onSetup: (noteId: string) => Promise<void> }) {
  const client = useWorkbenchClient();
  const owner = JSON.stringify([client.transport.connectionId, client.transport.profileKey, desktopId]);
  return <DesktopSetupList key={owner} desktopId={desktopId} onSetup={onSetup} />;
}

function DesktopSetupList({ desktopId, onSetup }: { desktopId: string; onSetup: (noteId: string) => Promise<void> }) {
  useHostLocale();
  const host = useContext(ResourceClientContext);
  const [state, setState] = useState<{ host: typeof host; id: string; rows?: NoteReadiness[]; error?: string }>({ host, id: desktopId });
  const [failure, setFailure] = useState('');
  useEffect(() => {
    if (!host) return;
    const resource = host.get<NoteReadiness[]>('desktop.readiness', { desktopId });
    return resource.subscribe(() => {
      const next = resource.get();
      setState({ host, id: desktopId, rows: next.value, error: next.error ? errorMessage(next.error, ui("没能检查便笺设置")) : undefined });
    });
  }, [desktopId, host]);
  const { rows, error } = state.id === desktopId && state.host === host ? state : {};
  // What still needs the person comes first.
  const ordered = rows && [...rows].sort((a, b) => Number(needsNoteSetup(b)) - Number(needsNoteSetup(a)));
  const missing = rows?.filter(needsNoteSetup).length ?? 0;
  return <div className="desktop-setup-list">
    {error && <p role="alert">{error}</p>}
    {!rows && !error && <p role="status">{ui.rich("正在检查便笺设置…")}</p>}
    {ordered && <>
      <p className="desktop-setup-summary">{!ordered.length ? ui("这张桌面上还没有便笺。") : missing ? ui("{p0} 张便笺还差设置", { p0: missing }) : ui("便笺可以打开；实际核验结果会单独显示。")}</p>
      {ordered.length > 0 && <div className="desktop-setup-items">{ordered.map(row => {
        const status = initializationState(row);
        return <Button key={row.noteId} type="button" variant="ghost" className="desktop-setup-row" onClick={() => void onSetup(row.noteId).catch(cause => setFailure(errorMessage(cause, ui("没能打开这张便笺"))))}>
          <span><strong>{row.name}</strong><small className={status.blocked ? 'is-config' : status.state === 'verified' ? 'is-ready' : ''}><i aria-hidden="true" />{initializationLabel(row)}{row.paused || row.desktopPaused ? ui(" · 后台已暂停") : ''}</small></span>
          <ChevronRight size={15} aria-hidden="true" />
        </Button>;
      })}</div>}
    </>}
    {failure && <p role="alert">{failure}</p>}
  </div>;
}
