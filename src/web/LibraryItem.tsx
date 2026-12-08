import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@realiz3r/worka-ui";
import { Ellipsis } from 'lucide-react';
import { flushSync } from 'react-dom';
import { useRef, useState, type CSSProperties, type ReactNode, type Ref } from 'react';
import { ui } from './ui-copy';
import { escapeLayer, useEscapeBack } from './use-escape-back';

export type LibraryItemMenuAction = { key: string; label: string; icon: ReactNode; destructive?: boolean; disabled?: boolean; onSelect: () => void };

/** One object in the library or store: icon, name, one line of description, meta, and a single action on the right,
 * like a store lockup. Secondary actions sit behind one "more" menu so rows stay usable on touch. */
export function LibraryItem({ icon, tileStyle, title, description, meta, badge, action, menu, onOpen, openLabel, openRef, selected, muted, className }: {
  icon: ReactNode; tileStyle?: CSSProperties; title: string; description?: string; meta?: ReactNode; badge?: ReactNode; action?: ReactNode;
  menu?: LibraryItemMenuAction[]; onOpen?: () => void; openLabel?: string; openRef?: Ref<HTMLButtonElement>; selected?: boolean; muted?: boolean; className?: string;
}) {
  const body = <>
    <span className="library-item-icon ui-tile" style={tileStyle}>{icon}</span>
    <span className="library-item-copy">
      <span className="library-item-title"><strong>{title}</strong>{badge}</span>
      {description && <span className="library-item-desc">{description}</span>}
      {meta && <small className="library-item-meta">{meta}</small>}
    </span>
  </>;
  return <article className={`library-item${muted ? ' is-muted' : ''}${selected ? ' is-selected' : ''}${className ? ` ${className}` : ''}`}>
    {onOpen ? <button type="button" ref={openRef} className="library-item-open" aria-label={openLabel} aria-current={selected || undefined} onClick={onOpen}>{body}</button> : <div className="library-item-open">{body}</div>}
    {(action || menu?.length) && <div className="library-item-actions">
      {action}
      {!!menu?.length && <LibraryItemMenu title={title} actions={menu} />}
    </div>}
  </article>;
}

function LibraryItemMenu({ title, actions }: { title: string; actions: LibraryItemMenuAction[] }) {
  const [open, setOpen] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const label = ui('{p0}操作', { p0: title });
  useEscapeBack(open, escapeLayer.panel + 0.3, () => setOpen(false), menu);
  return <DropdownMenu open={open} onOpenChange={setOpen}>
    <DropdownMenuTrigger className="icon-button library-item-more" aria-label={label}><Ellipsis size={16} /></DropdownMenuTrigger>
    <DropdownMenuContent className="note-tools-popover" style={{ zIndex: 'var(--z-panel)' }} align="end" sideOffset={6}>
      <div ref={menu} className="note-tools-menu" aria-label={label}>
        {actions.map(action => <DropdownMenuItem key={action.key} variant={action.destructive ? 'destructive' : 'default'} disabled={action.disabled} onSelect={() => {
          // Release the modal menu's focus scope before the action opens a dialog or moves focus.
          flushSync(() => setOpen(false));
          action.onSelect();
        }}>{action.icon}<span>{action.label}</span></DropdownMenuItem>)}
      </div>
    </DropdownMenuContent>
  </DropdownMenu>;
}
