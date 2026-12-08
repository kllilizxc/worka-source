import { Button } from '@realiz3r/worka-ui/components/ui/button';
import { CircleAlert } from 'lucide-react';
import { useHostLocale } from './locales';
import { ui } from './ui-copy';

export function LoadingShell({ error, onRetry, onConnections }: { error: string | null; onRetry: () => void; onConnections?: () => void }) {
  useHostLocale();
  return (
    <div className="loading-shell">
      <div className="loading-center">
        <div className="loading-brand">
          <div className="loading-mark" aria-hidden="true">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
              <rect x="4.5" y="4.5" width="7" height="15" rx="2.5" transform="rotate(-15 8 12)" fill="currentColor" opacity="0.45" />
              <rect x="12.5" y="4.5" width="7.5" height="15" rx="2.5" transform="rotate(15 16.2 12)" fill="var(--primary)" />
              <circle cx="16.5" cy="15.5" r="1.3" fill="#ffffff" />
            </svg>
          </div>
          <h1>Worka</h1>
        </div>
        <div className="loading-content">
          {error ? (
            <div className="loading-error-zone">
              <p className="error-copy" role="alert"><CircleAlert size={15} aria-hidden="true" />{ui.known(error)}</p>
              <Button onClick={onRetry} size="sm" variant="default">{ui.rich("重新连接")}</Button>
              {onConnections && <Button onClick={onConnections} size="sm" variant="ghost">{ui.rich("管理连接或选择其他桌面")}</Button>}
            </div>
          ) : (
            <div className="loading-status" role="status">
              <span className="loading-track" aria-hidden="true"><span /></span>
              <p>{ui.rich("正在打开 Worka…")}</p>
              {onConnections && <Button onClick={onConnections} size="sm" variant="ghost">{ui.rich("选择其他桌面")}</Button>}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
