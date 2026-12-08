/** Shared Worka layout and content composites. Controls use the owned Radix UI package. */
import React, { useContext, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Button } from '@realiz3r/worka-ui/components/ui/button';
import { Badge } from '@realiz3r/worka-ui/components/ui/badge';
import { Input } from '@realiz3r/worka-ui/components/ui/input';
import { cn } from '@realiz3r/worka-ui/lib/utils';
import { LoaderCircle, RefreshCw, Search, X } from 'lucide-react';
import { useMessages } from './locale';
import { sdkMessages } from './messages';
import { NoteViewContext } from './note-view-context';
import { NoteIcon } from './note-icon';
import type { NoteIcon as NoteIconDefinition } from '@dsh-workbench/runtime/view';

export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger';

interface Styled { className?: string; style?: CSSProperties }
const cx = cn;

/**
 * The note's root: paper background, ink text, the right gutter for the mode.
 * `header` and `footer` stay fixed; children go in the body, which never
 * scrolls in compact and scrolls on its own in expanded.
 */
export function NoteSurface({ header, footer, children, className, style }: Styled & { header?: ReactNode; footer?: ReactNode; children?: ReactNode }) {
  const mode = useContext(NoteViewContext)?.mode;
  const surface = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const element = surface.current;
    if (!element) return;
    const update = () => {
      const computed = getComputedStyle(element);
      for (const [side, padding] of [['start', computed.paddingInlineStart], ['end', computed.paddingInlineEnd]] as const) {
        const bleed = `${Math.min(12, Math.max(0, parseFloat(padding) || 0))}px`;
        const property = `--ui-surface-bleed-${side}`;
        if (element.style.getPropertyValue(property) !== bleed) element.style.setProperty(property, bleed);
      }
    };
    update();
    const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(update);
    resize?.observe(element);
    window.addEventListener('resize', update);
    return () => {
      resize?.disconnect(); window.removeEventListener('resize', update);
    };
  }, [className, style]);
  return <main ref={surface} className={cx('ui-surface flex h-full min-h-0 flex-col gap-3 bg-background p-4 text-foreground', className)} data-mode={mode} style={style}>
    {header !== undefined && <header className="ui-surface-header shrink-0">{header}</header>}
    <div className={cn("ui-surface-body min-h-0 flex-1", mode === "expanded" ? "overflow-auto" : "overflow-visible")}>{children}</div>
    {footer !== undefined && <footer className="ui-surface-footer shrink-0">{footer}</footer>}
  </main>;
}

/** Note identity supplied by the host; user-authored names are never translated. */
export function NoteHeader({ name, icon }: { name?: string; icon?: NoteIconDefinition } = {}) {
  const metadata = useContext(NoteViewContext)?.metadata;
  const title = name ?? metadata?.name;
  if (!title) return null;
  return <Section title={<span className="ui-note-header flex items-center gap-2"><span className="text-muted-foreground" aria-hidden="true"><NoteIcon icon={icon ?? metadata?.icon} size={16} /></span><span className="ui-note-header-name min-w-0 break-words">{title}</span></span>} />;
}

/** A titled group: lead title, optional action at the right, then content. Groups separate by space, not borders. */
export function Section({ title, action, children, className, style }: Styled & { title?: ReactNode; action?: ReactNode; children?: ReactNode }) {
  return <section className={cx('ui-section min-w-0 space-y-3', className)} style={style}>
    {(title !== undefined || action !== undefined) && <header className="ui-section-header flex items-center justify-between gap-3">
      {title !== undefined && <h2 className="ui-section-title text-sm font-semibold">{title}</h2>}
      {action !== undefined && <div className="ui-section-action shrink-0">{action}</div>}
    </header>}
    {children}
  </section>;
}

/** Short status words and counts. Colour always comes with the word. */
export function StatusBadge({ tone = 'neutral', dot, live, solid, title, className, children }: { tone?: Tone; dot?: boolean; live?: boolean; solid?: boolean; title?: string; className?: string; children: ReactNode }) {
  return <Badge className={cx('font-medium', tone === 'success' ? 'bg-success text-success-foreground' : tone === 'warning' ? 'bg-warning text-warning-foreground' : tone === 'danger' ? 'bg-destructive text-destructive-foreground' : tone === 'accent' ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground', className)} data-tone={tone} data-dot={dot || undefined} data-live={live || undefined} data-solid={solid || undefined} title={title}>{dot && <span aria-hidden="true" className="size-1.5 rounded-full bg-current"/>}<span>{children}</span></Badge>;
}

/** Wraps ListRow items in a plain list with the kit's spacing. */
export function List({ children, className, style, 'aria-label': label }: Styled & { children?: ReactNode; 'aria-label'?: string }) {
  return <ul className={cx('ui-list m-0 list-none space-y-2 p-0', className)} style={style} aria-label={label}>{children}</ul>;
}

/**
 * One list row: leading (tile, checkbox), title, description, meta, trailing (badge, menu).
 * With `onPress` the title becomes a button with keyboard focus;
 * `leading`/`trailing` stay separately clickable. Use `href` for a plain link;
 * for router links render your own `Link` as `title`.
 */
export function ListRow({ leading, title, description, meta, trailing, onPress, href, selected, as = 'li', className, style }: Styled & {
  leading?: ReactNode; title: ReactNode; description?: ReactNode; meta?: ReactNode; trailing?: ReactNode;
  onPress?: () => void; href?: string; selected?: boolean; as?: 'li' | 'div';
}) {
  const Root = as;
  const heading = onPress
    ? <Button type="button" variant="ghost" className="ui-row-title h-auto justify-start whitespace-normal px-0 text-left" aria-current={selected || undefined} onClick={() => onPress()}>{title}</Button>
    : href !== undefined ? <a className="ui-row-title" href={href} aria-current={selected || undefined}>{title}</a>
    : isRowTitle(title) ? title : <span className="ui-row-title">{title}</span>;
  return <Root className={cx('ui-row relative flex min-w-0 items-center gap-3 rounded-md py-2', selected && 'bg-accent text-accent-foreground', className)} data-selected={selected || undefined} style={style}>
    {leading !== undefined && <span className="ui-row-leading shrink-0">{leading}</span>}
    <span className="ui-row-copy flex min-w-0 flex-1 flex-col gap-1">
      {heading}
      {description !== undefined && <span className="ui-row-description text-sm text-muted-foreground">{description}</span>}
    </span>
    {meta !== undefined && <span className="ui-row-meta text-xs text-muted-foreground">{meta}</span>}
    {trailing !== undefined && <span className="ui-row-trailing shrink-0">{trailing}</span>}
  </Root>;
}

function isRowTitle(node: ReactNode): boolean {
  return React.isValidElement<{ className?: unknown }>(node) && typeof node.props.className === 'string' && node.props.className.split(/\s+/).includes('ui-row-title');
}

type GuidanceAction = { label: string; onPress: () => void | Promise<unknown> };

/**
 * What is true now and the next step: not configured, not connected, failed
 * to read, or read fine but empty. At most one primary and one secondary action;
 * a failed action shows its message below. `align="center"` fills a surface
 * and shows `icon` in a neutral tile.
 */
export function EmptyState({ icon, title, description, action, secondary, align = 'start', children, className, style }: Styled & {
  icon?: ReactNode; title: ReactNode; description?: ReactNode; action?: GuidanceAction; secondary?: GuidanceAction; align?: 'start' | 'center'; children?: ReactNode;
}) {
  const m = useMessages(sdkMessages);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const run = async (fn: () => void | Promise<unknown>) => {
    setBusy(true); setError('');
    try { await fn(); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  return <div className={cx('ui-empty flex min-w-0 flex-col gap-3 py-4', align === 'center' && 'items-center justify-center text-center', className)} data-align={align} style={style}>
    {icon !== undefined && <span className="text-muted-foreground" aria-hidden="true">{icon}</span>}
    <strong className="ui-empty-title text-base font-semibold">{title}</strong>
    {description !== undefined && <p className="ui-empty-description text-sm text-muted-foreground">{description}</p>}
    {(action || secondary) && <div className="ui-empty-actions flex flex-wrap gap-2">
      {action && <Button size="sm" variant="secondary" disabled={busy} onClick={() => void run(action.onPress)}>{busy ? m.processing : action.label}</Button>}
      {secondary && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(secondary.onPress)}>{secondary.label}</Button>}
    </div>}
    {children}
    {error && <p role="alert" className="ui-empty-error text-sm text-destructive">{error}</p>}
  </div>;
}

export interface FilterTabItem<ID extends string = string> {
  id: ID;
  label: ReactNode;
  count?: number;
}

/** Shared accessible search + segmented filter bar for expanded note hubs. */
export function FilterToolbar<ID extends string = string>({
  search,
  onSearchChange,
  searchPlaceholder = '搜索…',
  searchLabel = '搜索',
  tabs,
  activeTab,
  onTabChange,
  trailing,
  className,
  style,
}: Styled & {
  search?: string;
  onSearchChange?: (value: string) => void;
  searchPlaceholder?: string;
  searchLabel?: string;
  tabs?: readonly FilterTabItem<ID>[];
  activeTab?: ID;
  onTabChange?: (tab: ID) => void;
  trailing?: ReactNode;
}) {
  return (
    <div className={cx('ui-filter-toolbar flex flex-wrap items-center justify-between gap-2.5 min-w-0', className)} style={style}>
      {tabs && tabs.length > 0 && (
        <div className="ui-filter-tabs inline-flex max-w-full items-center gap-1 overflow-x-auto rounded-lg bg-muted p-1" role="group">
          {tabs.map(tab => {
            const active = tab.id === activeTab;
            return (
              <Button
                key={tab.id}
                type="button"
                size="sm"
                variant={active ? 'secondary' : 'ghost'}
                aria-pressed={active}
                className={cx('h-7 shrink-0 gap-1.5 rounded-md px-2.5 text-xs', active && 'bg-background font-semibold shadow-xs')}
                onClick={() => onTabChange?.(tab.id)}
              >
                <span>{tab.label}</span>
                {tab.count !== undefined && <span className="text-muted-foreground tabular-nums">{tab.count}</span>}
              </Button>
            );
          })}
        </div>
      )}
      <div className="flex flex-1 items-center justify-end gap-2 min-w-[180px]">
        {onSearchChange && (
          <div className="relative flex w-full max-w-[260px] items-center">
            <Search className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground" aria-hidden="true" />
            <Input
              type="search"
              aria-label={searchLabel}
              placeholder={searchPlaceholder}
              value={search ?? ''}
              onChange={e => onSearchChange(e.currentTarget.value)}
              className="h-8 pl-8 pr-8 text-xs [&::-webkit-search-cancel-button]:appearance-none"
            />
            {search ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="清空搜索"
                className="absolute right-1.5"
                onClick={() => onSearchChange('')}
              >
                <X className="size-3.5" aria-hidden="true" />
              </Button>
            ) : null}
          </div>
        )}
        {trailing}
      </div>
    </div>
  );
}

/** Calm sync status indicator (`● 已同步 HH:mm` / live elapsed timer / 1-click refresh). */
export function SyncStatusBadge({
  syncing = false,
  startedAt,
  lastSyncedAt,
  error,
  onRefresh,
  refreshLabel = '刷新',
  className,
  style,
}: Styled & {
  syncing?: boolean;
  startedAt?: number | string | null;
  lastSyncedAt?: number | string | null;
  error?: string | Error | null;
  onRefresh?: () => void;
  refreshLabel?: string;
}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!syncing || !startedAt) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [syncing, startedAt]);

  const startMs = typeof startedAt === 'number' ? startedAt : startedAt ? Date.parse(startedAt) : NaN;
  const elapsedSec = syncing && Number.isFinite(startMs) ? Math.max(0, Math.floor((now - startMs) / 1000)) : null;
  const syncedMs = typeof lastSyncedAt === 'number' ? lastSyncedAt : lastSyncedAt ? Date.parse(lastSyncedAt) : NaN;
  const syncedClock = Number.isFinite(syncedMs)
    ? new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hour12: false }).format(syncedMs)
    : '';
  const errMsg = error ? (error instanceof Error ? error.message : String(error)) : '';

  return (
    <div className={cx('ui-sync-status inline-flex items-center gap-2 text-xs text-muted-foreground tabular-nums', className)} style={style}>
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap" title={errMsg || undefined}>
        <span
          aria-hidden="true"
          className={cx(
            'size-1.5 rounded-full',
            errMsg ? 'bg-destructive' : syncing ? 'bg-primary animate-pulse' : 'bg-success',
          )}
        />
        <span>
          {errMsg
            ? '同步异常'
            : syncing
              ? elapsedSec !== null
                ? `同步中 ${Math.floor(elapsedSec / 60)}:${String(elapsedSec % 60).padStart(2, '0')}`
                : '同步中…'
              : syncedClock
                ? `已同步 ${syncedClock}`
                : '已就绪'}
        </span>
      </span>
      {onRefresh && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={syncing}
          aria-label={refreshLabel}
          className="h-7 gap-1 px-2 text-xs"
          onClick={onRefresh}
        >
          {syncing ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : <RefreshCw className="size-3.5" aria-hidden="true" />}
          <span>{refreshLabel}</span>
        </Button>
      )}
    </div>
  );
}
