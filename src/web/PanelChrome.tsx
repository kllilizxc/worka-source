import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { type ReactNode } from "react";
import { ArrowLeft, X } from "lucide-react";
import type { StatusTone } from "./view-model";
import { EmptyState, StatusBadge as KitStatusBadge } from "../../sdk/react/src/kit";

/** Shared header for every floating surface: icon tile, title with optional count, one-line subtitle, actions, close. */
export function PanelHeader({ icon, title, count, subtitle, onClose, closeLabel = ui("关闭"), onBack, backLabel = ui("返回"), action }: { icon: ReactNode; title: ReactNode; count?: number; subtitle?: ReactNode; onClose?: () => void; closeLabel?: string; onBack?: () => void; backLabel?: string; action?: ReactNode }) {
  useHostLocale();
  return <header className="panel-header">
    <div className="panel-title">
      {onBack ? <button type="button" className="icon-button panel-back" aria-label={backLabel} onClick={onBack}><ArrowLeft size={18} /></button> : <div className="panel-title-icon">{icon}</div>}
      <div className="panel-title-copy">
        <h2>{title}{count !== undefined && <span className="panel-title-count">{count}</span>}</h2>
        {subtitle && <p>{subtitle}</p>}
      </div>
    </div>
    {(action || onClose) && <div className="panel-header-actions">{action}{onClose && <button type="button" className="icon-button" aria-label={closeLabel} onClick={onClose}><X size={16} /></button>}</div>}
  </header>;
}

/** A surface's empty state: the kit's centred EmptyState, shared with notes. */
export function PanelEmpty({ icon, title, body }: { icon: ReactNode; title: string; body: string }) {
  useHostLocale();
  return <EmptyState className="panel-empty" align="center" icon={icon} title={title} description={body} />;
}

/** Short status words and counts (design/language.md 徽标), shared with notes. Colour always comes with the word. */
export function StatusBadge(props: { tone?: StatusTone; dot?: boolean; live?: boolean; solid?: boolean; title?: string; className?: string; children: ReactNode }) {
  useHostLocale();
  return <KitStatusBadge {...props} />;
}
