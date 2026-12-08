import { Check, MessageCircle, Plus } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import type { SessionSummary } from './api';
import { recentSessions, sessionTime } from './recent-session-rows';
import { ui } from './ui-copy';
import { escapeLayer, useEscapeBack } from './use-escape-back';
import { useHostLocale } from './locales';
import { conversationAccent, conversationIdentity } from './conversation-identity';
import { cleanSessionTitle } from './view-model';

export type SwitcherAnchor = { left: number; top: number; bottom: number };
export const SWITCHER_PAGE_SIZE = 5;
export const SWITCHER_ROW_HEIGHT = 38;

/** The compact menu uses the same global conversations as the full list, oldest above newest. */
export function switcherSessions(sessions: readonly SessionSummary[]) {
  return recentSessions([...sessions]).reverse();
}

/** Only materialize rows intersecting the viewport; the scrollbar still covers all history. */
export function switcherVisibleRange(total: number, scrollTop: number, viewportHeight: number) {
  const first = Math.min(total, Math.max(0, Math.floor(scrollTop / SWITCHER_ROW_HEIGHT)));
  const end = Math.min(total, Math.max(first, Math.ceil((Math.max(0, scrollTop) + Math.max(SWITCHER_ROW_HEIGHT, viewportHeight)) / SWITCHER_ROW_HEIGHT)));
  return { start: first, end };
}

/** The tag's conversation menu: five recent rows, older conversations on upward scroll, and actions at the bottom. */
export function ConversationSwitcher({ anchor, sessions, currentSessionId, homeSessionId, status, onRetry, onOpenSession, onCreate, onShowAll, onClose, hasMore, loadingMore, onLoadMore }: {
  anchor: SwitcherAnchor;
  sessions: readonly SessionSummary[];
  currentSessionId?: string;
  homeSessionId?: string;
  status?: string;
  onRetry?: () => void;
  onOpenSession: (session: SessionSummary) => void;
  onCreate: () => boolean | void;
  onShowAll: () => void;
  onClose: () => void;
  hasMore?:boolean; loadingMore?:boolean; onLoadMore?:()=>void;
}) {
  useHostLocale();
  const menu = useRef<HTMLDivElement>(null);
  const history = useRef<HTMLDivElement>(null);
  const items = useMemo(() => switcherSessions(sessions), [sessions]);
  const [visible, setVisible] = useState(() => ({ start: Math.max(0, items.length - SWITCHER_PAGE_SIZE), end: items.length }));
  const [loadedCount, setLoadedCount] = useState(SWITCHER_PAGE_SIZE);
  const scrollAnchor = useRef<{ id?: string; offset: number; bottom: boolean }>({ offset: 0, bottom: true });
  const pendingFocus = useRef<number | null>(null);
  useEscapeBack(true, escapeLayer.panel, onClose, menu);

  const readScroll = useCallback(() => {
    const node = history.current;
    if (!node) return;
    if (items.length && node.scrollHeight === 0) return;
    const top = Math.max(0, node.scrollTop);
    if(top<=1 && hasMore && !loadingMore)onLoadMore?.();
    const height = node.clientHeight || Math.max(1, Math.min(items.length, SWITCHER_PAGE_SIZE)) * SWITCHER_ROW_HEIGHT;
    const next = switcherVisibleRange(items.length, top, height);
    setVisible(previous => previous.start === next.start && previous.end === next.end ? previous : next);
    // Reveal older sessions in five-row batches; only the intersecting rows enter the DOM.
    setLoadedCount(previous => Math.max(previous, Math.min(items.length, Math.ceil((items.length - next.start) / SWITCHER_PAGE_SIZE) * SWITCHER_PAGE_SIZE)));
    const first = Math.floor(top / SWITCHER_ROW_HEIGHT);
    scrollAnchor.current = {
      id: items[first]?.id,
      offset: top % SWITCHER_ROW_HEIGHT,
      bottom: node.scrollHeight - node.clientHeight - top <= 1,
    };
  }, [items,hasMore,loadingMore,onLoadMore]);

  useLayoutEffect(() => {
    const node = history.current;
    if (!node) return;
    const previous = scrollAnchor.current;
    const bottom = Math.max(0, node.scrollHeight - node.clientHeight);
    if (previous.bottom || !previous.id) node.scrollTop = bottom;
    else {
      const index = items.findIndex(session => session.id === previous.id);
      node.scrollTop = Math.min(bottom, index >= 0 ? index * SWITCHER_ROW_HEIGHT + previous.offset : node.scrollTop);
    }
    readScroll();
  }, [items, readScroll]);

  useLayoutEffect(() => {
    // Place keyboard focus on the bottom action without moving the scroll position.
    menu.current?.querySelector<HTMLElement>('[data-switcher-action="create"]')?.focus({ preventScroll: true });
  }, []);

  useLayoutEffect(() => {
    const index = pendingFocus.current;
    if (index === null) return;
    const target = Array.from(menu.current?.querySelectorAll<HTMLElement>('[data-session-index]') ?? [])
      .find(element => Number(element.dataset.sessionIndex) === index);
    if (target) { pendingFocus.current = null; target.focus({ preventScroll: true }); }
  }, [visible, loadedCount]);

  useEffect(() => {
    const outside = (event: PointerEvent) => { if (!menu.current?.contains(event.target as Node)) onClose(); };
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('blur', onClose);
    window.addEventListener('resize', onClose);
    return () => { window.removeEventListener('pointerdown', outside, true); window.removeEventListener('blur', onClose); window.removeEventListener('resize', onClose); };
  }, [onClose]);

  const move = (event: KeyboardEvent) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const focused = document.activeElement as HTMLElement | null;
    const offset = status && onRetry ? 1 : 0;
    const total = items.length + offset + 2;
    const at = focused?.dataset.sessionIndex !== undefined ? Number(focused.dataset.sessionIndex) + offset
      : focused?.dataset.switcherAction === 'retry' ? 0
      : focused?.dataset.switcherAction === 'all' ? total - 1
      : items.length + offset;
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? total - 1
      : (at + (event.key === 'ArrowDown' ? 1 : -1) + total) % total;
    event.preventDefault();
    if (offset && next === 0) { menu.current?.querySelector<HTMLElement>('[data-switcher-action="retry"]')?.focus(); return; }
    if (next === total - 2) { menu.current?.querySelector<HTMLElement>('[data-switcher-action="create"]')?.focus(); return; }
    if (next === total - 1) { menu.current?.querySelector<HTMLElement>('[data-switcher-action="all"]')?.focus(); return; }

    const index = next - offset;
    const node = history.current;
    if (!node) return;
    const top = index * SWITCHER_ROW_HEIGHT;
    const height = node.clientHeight || SWITCHER_PAGE_SIZE * SWITCHER_ROW_HEIGHT;
    if (top < node.scrollTop) node.scrollTop = top;
    else if (top + SWITCHER_ROW_HEIGHT > node.scrollTop + height) node.scrollTop = top + SWITCHER_ROW_HEIGHT - height;
    pendingFocus.current = index;
    readScroll();
    const target = Array.from(menu.current?.querySelectorAll<HTMLElement>('[data-session-index]') ?? [])
      .find(element => Number(element.dataset.sessionIndex) === index);
    if (target) { pendingFocus.current = null; target.focus({ preventScroll: true }); }
  };

  const vv = window.visualViewport;
  const viewTop = vv?.offsetTop ?? 0;
  const viewBottom = vv ? vv.offsetTop + vv.height : window.innerHeight;
  const width = Math.min(300, window.innerWidth - 24);
  const left = Math.max(12, Math.min(anchor.left - 6, window.innerWidth - width - 12));
  // Position and size against the same visible edge when the keyboard covers the anchor.
  const menuBottom = Math.min(viewBottom - 8, Math.max(anchor.top - 8, viewTop + 12 + 120));
  const bottom = Math.max(12, window.innerHeight - menuBottom);
  const maxHeight = Math.max(0, Math.min(420, window.innerHeight - bottom - viewTop - 12));
  const label = ui('最近对话');
  const currentSession = sessions.find(session => session.id === currentSessionId);
  const accent = conversationAccent(conversationIdentity(currentSessionId, currentSession?.paletteId).palette);
  const firstRendered = Math.max(visible.start, items.length - loadedCount);

  return createPortal(<div ref={menu} className="conversation-switcher" role="menu" aria-label={label} onKeyDown={move}
    style={{ left, width, maxHeight, bottom, '--primary': accent } as CSSProperties}>
    <div className="conversation-switcher-label"><MessageCircle size={14} /><span>{label}</span></div>
    {status && <div className="panel-status" role="status">{status}{onRetry && <button type="button" role="menuitem" data-switcher-action="retry" className="conversation-switcher-item" onClick={onRetry}>{ui('重试')}</button>}</div>}
    {hasMore && onLoadMore && <button type="button" role="menuitem" className="conversation-switcher-item" disabled={loadingMore} onClick={onLoadMore}>{loadingMore?ui('正在加载'):ui('加载更多历史记录')}</button>}
    <div ref={history} className="conversation-switcher-history" role="group" aria-label={label} onScroll={readScroll}
      data-loaded-count={Math.min(loadedCount, items.length)}
      style={{ height: Math.min(items.length, SWITCHER_PAGE_SIZE) * SWITCHER_ROW_HEIGHT }}>
      <div className="conversation-switcher-history-rows" style={{ height: items.length * SWITCHER_ROW_HEIGHT }}>
        {items.slice(firstRendered, visible.end).map((session, relativeIndex) => {
          const index = firstRendered + relativeIndex;
          const current = session.id === currentSessionId;
          return <button key={session.id} type="button" role="menuitem" data-session-index={index}
            aria-posinset={index + 1} aria-setsize={items.length} aria-current={current || undefined}
            className={'conversation-switcher-item' + (current ? ' is-current' : '')}
            style={{ top: index * SWITCHER_ROW_HEIGHT }}
            onClick={() => { onClose(); if (!current) onOpenSession(session); }}>
            <span className="conversation-switcher-title">{cleanSessionTitle(session.title) || (session.id === homeSessionId ? 'Super Agent' : ui('新对话'))}</span>
            {session.status === 'needs-input' ? <span className="conversation-switcher-state is-waiting">{ui('等你回复')}</span>
              : session.status === 'running' ? <span className="conversation-switcher-state is-running" aria-label={ui('进行中')} />
              : <time>{sessionTime(session.updatedAt)}</time>}
            {current && <Check size={14} aria-hidden="true" />}
          </button>;
        })}
      </div>
    </div>
    {items.length > 0 && <hr />}
    <button type="button" role="menuitem" data-switcher-action="create" className="conversation-switcher-item is-create" onClick={() => { if (onCreate() !== false) onClose(); }}><Plus size={15} aria-hidden="true" /><span>{ui('新建对话')}</span></button>
    <button type="button" role="menuitem" data-switcher-action="all" className="conversation-switcher-item is-all" onClick={() => { onClose(); onShowAll(); }}><span>{ui('全部对话…')}</span></button>
  </div>, document.body);
}
