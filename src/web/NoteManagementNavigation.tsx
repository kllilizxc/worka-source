import { Activity, ChevronLeft, Code2, Layers3, LayoutDashboard, Sparkles, Wrench } from 'lucide-react';
import { useEffect, useRef } from 'react';
import type { NoteSummary } from './api';
import type { ManagementTab } from './note-detail-navigation';
import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { NoteIcon } from '../../sdk/react/src/note-icon';

export const advancedManagementTabs: readonly ManagementTab[] = ['advanced', 'skills', 'state', 'code'];
export function managementCategory(tab: ManagementTab): ManagementTab {
  if (advancedManagementTabs.includes(tab)) return 'advanced';
  if (tab === 'config' || tab === 'setup') return 'overview';
  if (tab === 'schedules') return 'runs';
  return tab;
}

export function NoteManagementNavigation({ note, tab, onSelect, onBack, scheduleCount, runCount }: {
  note: NoteSummary; tab: ManagementTab; onSelect: (tab: ManagementTab) => void; onBack: () => void;
  scheduleCount: number; runCount: number;
}) {
  useHostLocale();
  const list = useRef<HTMLDivElement>(null);
  const selected = managementCategory(tab);
  useEffect(() => { list.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }); }, [selected]);
  const tabs = [
    ['overview', ui('概览与设置'), LayoutDashboard],
    ['runs', ui('运行与计划'), Activity],
    ['advanced', ui('高级'), Wrench],
  ] as const;
  const totalOps = scheduleCount + runCount;
  return <aside className="management-nav">
    <div className="management-note-identity"><NoteIcon icon={note.icon} size={18} /><strong>{note.title}</strong></div>
    <div ref={list} className="management-tabs" role="tablist" aria-label={ui('管理页面')} onKeyDown={event => {
      const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
      const index = buttons.indexOf(event.target as HTMLButtonElement);
      const next = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? (index + 1) % buttons.length
        : event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? (index + buttons.length - 1) % buttons.length
        : event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : -1;
      if (next >= 0) { event.preventDefault(); buttons[next]?.click(); buttons[next]?.focus(); }
    }}>
      {tabs.map(([key, label, Icon]) => <button key={key} id={`manage-${note.id}-${key}`} role="tab" aria-controls={`manage-panel-${note.id}`}
        aria-selected={selected === key} tabIndex={selected === key ? 0 : -1} className={selected === key ? 'active' : ''} onClick={() => onSelect(key)}>
        <Icon size={16} /><span><strong>{label}</strong></span>
        {key === 'runs' && totalOps > 0 && <em>{totalOps}</em>}
      </button>)}
    </div>
    <button className="management-back" onClick={onBack}><ChevronLeft size={15} />{ui('返回内容')}</button>
  </aside>;
}

export function NoteAdvancedTab({ onSelect }: { onSelect: (tab: ManagementTab) => void }) {
  useHostLocale();
  return <section className="drawer-content">
    <header className="management-heading"><h2>{ui('高级')}</h2></header>
    <div className="management-tool-list">
      {([['skills', ui('能力与动作'), Sparkles], ['state', ui('原始状态'), Layers3], ['code', ui('代码'), Code2]] as const).map(([key, label, Icon]) =>
        <button type="button" key={key} onClick={() => onSelect(key)}><Icon size={16} /><span>{label}</span></button>)}
    </div>
  </section>;
}
