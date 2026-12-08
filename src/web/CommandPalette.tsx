import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { CornerDownLeft, Search, X } from 'lucide-react';
import { Button } from '@realiz3r/worka-ui/components/ui/button';
import { useEscapeBack, escapeLayer } from './use-escape-back';

export type PaletteGroup = 'note' | 'conversation' | 'action' | 'desktop';
export interface PaletteItem {
  id: string;
  group: PaletteGroup;
  title: string;
  subtitle?: string;
  icon: ReactNode;
  /** Extra words that should find this item (English names, synonyms). */
  keywords?: string;
  /** Shown on the right, e.g. ⇧1. */
  shortcut?: string;
  run: () => void;
  /** ⇧↵ runs this instead, e.g. locate a note on the canvas rather than open it. */
  alternate?: { label: string; run: () => void };
}

const GROUP_LABEL: Record<PaletteGroup, string> = { get note() { return ui("便笺"); }, get conversation() { return ui("对话"); }, get action() { return ui("操作"); }, get desktop() { return ui("桌面"); } };
const GROUP_ORDER: PaletteGroup[] = ['note', 'conversation', 'action', 'desktop'];
/** With no query the palette is a launcher: a few of each kind, actions in full view. */
const IDLE_LIMIT: Record<PaletteGroup, number> = { note: 5, conversation: 3, action: 7, desktop: 4 };
const QUERY_LIMIT = 8;

/** Every term must match somewhere; a title that starts with or contains the query ranks first. */
export function rankPalette(items: PaletteItem[], query: string) {
  const needle = query.trim().toLocaleLowerCase();
  const terms = needle.split(/\s+/).filter(Boolean);
  const groups = new Map<PaletteGroup, PaletteItem[]>();
  for (const group of GROUP_ORDER) {
    const scored = items.filter(item => item.group === group).map((item, index) => {
      const title = item.title.toLocaleLowerCase();
      const haystack = `${title}\n${item.subtitle ?? ''}\n${item.keywords ?? ''}`.toLocaleLowerCase();
      if (!terms.every(term => haystack.includes(term))) return undefined;
      const score = !needle ? 0 : title.startsWith(needle) ? 3 : title.includes(needle) ? 2 : 1;
      return { item, score, index };
    }).filter(entry => entry !== undefined).sort((a, b) => b.score - a.score || a.index - b.index);
    const shown = scored.slice(0, needle ? QUERY_LIMIT : IDLE_LIMIT[group]).map(entry => entry.item);
    if (shown.length) groups.set(group, shown);
  }
  return groups;
}

export function CommandPalette({ items, query, onQueryChange, onClose, placeholder = ui("搜索便笺、对话，或输入要做的事…") }: {
  items: PaletteItem[];
  query: string;
  onQueryChange: (query: string) => void;
  onClose: () => void;
  placeholder?: string;
}) {
  useHostLocale();
  useEscapeBack(true, escapeLayer.search, onClose);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const groups = useMemo(() => rankPalette(items, query), [items, query]);
  const flat = useMemo(() => [...groups.values()].flat(), [groups]);
  const [active, setActive] = useState(0);
  useEffect(() => { setActive(0); }, [query]);
  useEffect(() => { input.current?.focus(); }, []);
  const current = flat[Math.min(active, flat.length - 1)];
  const optionId = (item: PaletteItem) => `${listId}-${item.group}-${item.id}`;
  useEffect(() => {
    if (current) document.getElementById(optionId(current))?.scrollIntoView({ block: 'nearest' });
  }, [current]);
  const run = (item: PaletteItem | undefined, alternate = false) => {
    if (!item) return;
    onClose();
    (alternate && item.alternate ? item.alternate.run : item.run)();
  };

  return <div className="search-modal-backdrop command-palette-backdrop" role="dialog" aria-modal="true" aria-label={ui("搜索与命令")}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="search-dialog command-palette" onClick={event => event.stopPropagation()}>
      <div className="command-palette-input">
        <Search size={18} aria-hidden="true" />
        <input ref={input} value={query} placeholder={placeholder} role="combobox" aria-expanded="true" aria-controls={listId}
          aria-activedescendant={current ? optionId(current) : undefined} aria-autocomplete="list" spellCheck={false}
          onChange={event => onQueryChange(event.target.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              if (!flat.length) return;
              const step = event.key === 'ArrowDown' ? 1 : -1;
              setActive(index => (Math.min(index, flat.length - 1) + step + flat.length) % flat.length);
            } else if (event.key === 'Enter') {
              event.preventDefault();
              run(current, event.shiftKey);
            }
          }} />
        {query.length > 0 && <Button type="button" variant="ghost" size="sm" onClick={() => {
          onQueryChange('');
          input.current?.focus();
        }}>{ui("清空搜索")}</Button>}
        <kbd className="search-kbd">Esc</kbd>
        <button type="button" className="icon-button search-close" aria-label={ui("关闭搜索")} onClick={onClose}><X size={16} aria-hidden="true" /></button>
      </div>
      <div className="command-palette-list" id={listId} role="listbox" aria-label={ui("结果")}>
        {[...groups.entries()].map(([group, entries]) => <section key={group} role="group" aria-label={GROUP_LABEL[group]}>
          <h4>{GROUP_LABEL[group]}</h4>
          {entries.map(item => {
            const selected = item === current;
            return <div key={item.id} id={optionId(item)} role="option" aria-selected={selected} className="command-palette-item"
              onPointerMove={() => { if (!selected) setActive(flat.indexOf(item)); }}
              onClick={event => run(item, event.shiftKey)}>
              <span className="command-palette-icon">{item.icon}</span>
              <span className="command-palette-copy"><strong>{item.title}</strong>{item.subtitle && <small>{item.subtitle}</small>}</span>
              {item.shortcut && <kbd className="ui-kbd">{item.shortcut}</kbd>}
              {selected && <span className="command-palette-enter" aria-hidden="true"><CornerDownLeft size={13} /></span>}
            </div>;
          })}
        </section>)}
        {!flat.length && <div className="search-empty-state" role="status">
          <p>{ui.rich("没有找到“{p0}”", { p0: query.trim() })}</p>
          <span>{ui.rich("试试更短的关键词，或按 Esc 回到桌面")}</span>
        </div>}
      </div>
      <footer className="command-palette-footer">
        <span><kbd className="ui-kbd">↑</kbd><kbd className="ui-kbd">↓</kbd>{ui.rich("选择")}</span>
        <span><kbd className="ui-kbd">↵</kbd>{current?.group === 'note' ? ui("打开") : ui("执行")}</span>
        {current?.alternate && <span><kbd className="ui-kbd">⇧</kbd><kbd className="ui-kbd">↵</kbd>{current.alternate.label}</span>}
      </footer>
    </div>
  </div>;
}
