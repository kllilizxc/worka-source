import { Button } from '@realiz3r/worka-ui/components/ui/button';
import { forwardRef } from 'react';
import { LoaderCircle } from 'lucide-react';
import type { DesktopImportProgress } from '../desktop-template';
import { DesktopIcon } from './DesktopIdentity';
import { DesktopImportAuthorization } from './DesktopImportAuthorization';
import { DesktopImportFailureActions } from './DesktopImportFailureActions';
import { DesktopImportSelection } from './DesktopImportSelection';
import { useHostLocale } from './locales';
import { ui } from './ui-copy';

/** The floating card that follows a desktop import: GitHub sign-in, note choice, a failed item, or progress. */
export const DesktopImportCard = forwardRef<HTMLElement, {
  archive?: boolean; official: boolean; progress: DesktopImportProgress | null; elapsed: number; error: string; busy: boolean; cancelling: boolean;
  onCancel: () => void; onSelect: (keys: string[]) => void; onResolve: (decision: 'retry' | 'skip') => void;
}>(function DesktopImportCard({ archive, official, progress, elapsed, error, busy, cancelling, onCancel, onSelect, onResolve }, ref) {
  useHostLocale();
  const selecting = Boolean(progress?.selection);
  const failed = Boolean(progress?.failure);
  const title = progress?.authorizations?.length ? ui("在浏览器中连接 GitHub") : selecting ? ui("导入便笺") : failed ? ui("有一项需要处理") : ui("正在准备你的桌面");
  return <section ref={ref} tabIndex={-1} className="desktop-install-float" role={selecting ? 'dialog' : 'status'} aria-label={selecting ? ui("导入便笺") : undefined} aria-live="polite">
    <header className="desktop-install-head">
      <span className="ui-tile desktop-install-tile" data-tone={failed ? 'warning' : selecting ? 'neutral' : undefined} aria-hidden="true">
        {selecting || failed ? <DesktopIcon size={18} /> : <LoaderCircle size={18} className="desktop-trigger-spinner" />}
      </span>
      <div className="desktop-install-titles">
        <span className="desktop-install-eyebrow">{archive ? ui("ZIP 导入") : official ? ui("开发者工作台") : ui("GitHub 导入")}</span>
        <h2>{title}</h2>
      </div>
    </header>
    <div className={`desktop-install-content${selecting ? ' is-selecting' : ''}`}>
      {progress?.authorizations?.length ? <DesktopImportAuthorization heading={false} authorizations={progress.authorizations} />
        : progress?.selection ? <DesktopImportSelection key={progress.selection.id} selection={progress.selection} busy={busy} onConfirm={onSelect} />
        : progress?.failure ? <DesktopImportFailureActions failure={progress.failure} busy={busy} onResolve={onResolve} />
        : <>
          <p className="desktop-install-stage">{progress?.noteName && `${progress.noteName} · `}{progress ? ui.known(progress.stage) : archive ? ui("正在导入桌面 ZIP…") : ui("正在读取桌面模板")}</p>
          <div className="desktop-install-track" aria-hidden="true" data-determinate={progress?.total ? '' : undefined}><i style={progress?.total ? { width: `${Math.max(6, Math.round(progress.completed / progress.total * 100))}%` } : undefined} /></div>
        </>}
      {error && <p className="desktop-import-error" role="alert">{error}</p>}
    </div>
    <footer className={`desktop-import-footer${selecting ? ' is-selecting' : ' ui-separated-top'}`}>
      {!selecting && <small>{elapsed < 60 ? ui("已等待 {p0} 秒", { p0: elapsed }) : ui("已等待 {p0} 分 {p1} 秒", { p0: Math.floor(elapsed / 60), p1: elapsed % 60 })}{progress?.total ? ` · ${ui("已处理 {p0} / {p1} 个便笺", { p0: progress.completed, p1: progress.total })}` : ''}</small>}
      <Button type="button" size="sm" variant="ghost" disabled={cancelling} onClick={onCancel}>{cancelling ? ui("正在取消并清理…") : ui("取消导入")}</Button>
    </footer>
  </section>;
});
