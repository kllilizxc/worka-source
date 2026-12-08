import { Button } from '@realiz3r/worka-ui/components/ui/button';
import { AlertCircle } from 'lucide-react';
import type { DesktopImportFailure } from '../desktop-template';
import { ui } from './ui-copy';

export function DesktopImportFailureActions({ failure, busy, onResolve }: {
  failure: DesktopImportFailure;
  busy: boolean;
  onResolve: (decision: 'retry' | 'skip') => void;
}) {
  return <div className="desktop-import-failure" role="alert">
    <div className="desktop-import-failure-item">
      <span className="ui-tile" data-tone="danger" aria-hidden="true"><AlertCircle size={15} /></span>
      <span><strong>{failure.name}</strong><small>{failure.message}</small></span>
    </div>
    <p>{failure.affectedRelations.length
      ? ui('跳过此便笺时，也会跳过这些连线：{p0}', { p0: failure.affectedRelations.join('、') })
      : ui('已经导入的内容会保留。')}</p>
    <div className="desktop-import-actions">
      <Button type="button" size="sm" variant="default" disabled={busy} onClick={() => onResolve('retry')}>{ui('重试这一项')}</Button>
      <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => onResolve('skip')}>{failure.kind === 'note' ? ui('跳过此便笺') : ui('跳过此连线')}</Button>
    </div>
  </div>;
}
