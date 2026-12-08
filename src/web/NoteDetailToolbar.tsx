import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from "@realiz3r/worka-ui";
import { ChevronLeft } from 'lucide-react';
import { Fragment, memo, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { NoteIcon } from '../../sdk/react/src/note-icon';
import type { NoteSummary } from './api';
import { ui } from './ui-copy';
import { useEscapeBack, escapeLayer } from './use-escape-back';
import { useTopRightCornerStatus } from './corner-status-inset';
import { useMediaQuery } from './use-media-query';

export type NoteToolbarAction = {
  id: string;
  label: string;
  icon: ReactNode;
  pressed?: boolean;
  onPress: () => void;
};

const LONG_PRESS_MS = 420;

/** On phones (<=480px), the single button beside the composer returns to the desktop
 * on short tap and opens the note's action menu on long press; no floating button covers the note.
 * Wider layouts render the floating `.widget-modal-toolbar` island directly. */
export const NoteDetailToolbar = memo(function NoteDetailToolbar({ note, actions, active, fullscreen, dock, onBack, onExitExpanded }: {
  note: Pick<NoteSummary, 'id' | 'title' | 'summary' | 'icon'>;
  actions: NoteToolbarAction[];
  active: boolean;
  fullscreen: boolean;
  dock?: HTMLElement;
  onBack?: () => void;
  onExitExpanded?: () => void;
}) {
  const topRightCorner = useTopRightCornerStatus();
  const collapsed = useMediaQuery('(max-width: 480px)') && fullscreen && !topRightCorner;
  const [open, setOpen] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const startPointRef = useRef<{ x: number; y: number } | undefined>(undefined);
  const longPressedRef = useRef(false);
  const label = ui('{p0}操作', { p0: note.title });
  const exitAction = onExitExpanded ?? onBack;
  const clearPressTimer = () => {
    if (timerRef.current !== undefined) {
      clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
    startPointRef.current = undefined;
  };
  useEffect(() => clearPressTimer, []);
  useLayoutEffect(() => { clearPressTimer(); longPressedRef.current = false; setOpen(false); }, [note.id, active, collapsed, dock]);
  useEscapeBack(active && collapsed && open, escapeLayer.panel, () => setOpen(false), menu);

  const handlePointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    clearPressTimer();
    longPressedRef.current = false;
    startPointRef.current = { x: event.clientX, y: event.clientY };
    timerRef.current = setTimeout(() => {
      timerRef.current = undefined;
      startPointRef.current = undefined;
      if (actions.length > 0) {
        longPressedRef.current = true;
        setOpen(true);
      }
    }, LONG_PRESS_MS);
  };
  const handlePointerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const start = startPointRef.current;
    if (!start) return;
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10) clearPressTimer();
  };

  const compactSeatControl = collapsed && (Boolean(exitAction) || actions.length > 0) && (
    <DropdownMenu open={active && open} onOpenChange={next => { if (!next) setOpen(false); }}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={`icon-button${dock ? '' : ' note-detail-mobile-back'}`}
          aria-label={exitAction ? ui('返回') : label}
          data-note-return={exitAction ? '' : undefined}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={clearPressTimer}
          onPointerCancel={clearPressTimer}
          onContextMenu={event => {
            if (!actions.length) return;
            event.preventDefault();
            clearPressTimer();
            longPressedRef.current = false;
            setOpen(true);
          }}
          onKeyDown={event => {
            if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && actions.length > 0) {
              event.preventDefault();
              setOpen(true);
            }
          }}
          onClick={event => {
            clearPressTimer();
            if (longPressedRef.current) {
              longPressedRef.current = false;
              event.preventDefault();
              return;
            }
            if (open) { setOpen(false); return; }
            if (exitAction) exitAction();
            else if (actions.length > 0) setOpen(true);
          }}
        >
          <ChevronLeft size={16} strokeWidth={1.75} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent className="note-tools-popover" style={{ zIndex: 'var(--z-panel)' }} side="top" align="end" sideOffset={12}>
        <div ref={menu} className="note-tools-menu" aria-label={label}>
          {actions.map(action => <DropdownMenuItem key={action.id} id={action.id} onSelect={() => {
            // Release the modal menu's inert/focus scope before a command moves focus.
            flushSync(() => setOpen(false));
            action.onPress();
          }}>{action.icon}<span>{action.label}</span></DropdownMenuItem>)}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const actionsRow = <div className="drawer-actions">{actions.map(action => <Fragment key={action.id}>
    {action.id === 'close' && <span className="drawer-actions-divider" aria-hidden="true" />}
    <button className="icon-button" aria-label={action.label} title={action.label} aria-pressed={action.pressed} data-note-return={action.id === 'close' ? '' : undefined} onClick={action.onPress}>{action.icon}</button>
  </Fragment>)}</div>;
  return <><header className={`widget-modal-toolbar${collapsed ? ' is-collapsed' : ''}`} role={collapsed ? undefined : 'toolbar'} aria-label={collapsed ? undefined : label} aria-hidden={collapsed || undefined}>
    <div className="widget-modal-name">
      <div className="widget-modal-title"><span className="widget-modal-icon"><NoteIcon icon={note.icon} size={20} /></span><h1>{note.title}</h1></div>
      {note.summary && <p>{note.summary}</p>}
    </div>
    {!collapsed && actionsRow}
  </header>{compactSeatControl && (dock ? createPortal(compactSeatControl, dock) : compactSeatControl)}</>;
});
