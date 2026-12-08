import { useState } from 'react';
import { Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@realiz3r/worka-ui';
import { WorkspaceSectionBoundary } from './WorkspaceSections';
import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { ArrowUpRight, GitBranch, Plus } from 'lucide-react';
import { PanelEmpty, PanelHeader, StatusBadge } from './PanelChrome';
import { escapeLayer, useEscapeBack } from './use-escape-back';
import { useMediaQuery } from './use-media-query';
import type { StatusTone } from './view-model';
import { NoteIcon } from '../../sdk/react/src/note-icon';
import type { NoteId, NoteSummary, SkillConnectionSummary } from './api';

export function relationState(relation: SkillConnectionSummary) {
  return relation.status === 'needs-input' ? ui("等你回复") : relation.status === 'running' ? ui("进行中")
    : relation.status === 'failed' ? ui("失败") : relation.enabled ? ui("自动运行") : ui("已暂停");
}
/** The tone that goes with relationState, so every entry colours a relation the same way. */
export function relationTone(relation: SkillConnectionSummary): StatusTone {
  return relation.status === 'needs-input' ? 'warning' : relation.status === 'running' ? 'accent'
    : relation.status === 'failed' ? 'danger' : relation.enabled ? 'success' : 'neutral';
}
export function noteRelations(relations: SkillConnectionSummary[], noteId: string) {
  return relations.filter(relation => !relation.archived && relation.nodeIds.includes(noteId));
}
export function cleanConnectionGoal(goal?: string) {
  let text = (goal ?? '').replace(/\s*业务规则的唯一权威是本连线作者源码目录中的\s*SKILL\.md[；;][\s\S]*$/u, '').trim();
  const frontmatter = /^---\s*(?:\r?\n|\s+)([\s\S]*?)\s*---\s*/.exec(text);
  if (frontmatter) {
    const descMatch = /(?:^|\n|\s)description:\s*([^\n]+?)(?=\s+[a-zA-Z_-]+:|\s*$)/.exec(frontmatter[1]!);
    const rest = text.slice(frontmatter[0].length).trim();
    text = descMatch?.[1]?.trim() || rest;
  }
  return text
    .replace(/^#+\s*/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The same relationship facts and target actions in compact and expanded. */
export function NoteRelations({ noteId, notes, relations, onOpenConnection, onOpenNote, onCreateLink, onClose }: {
  noteId: NoteId; notes: NoteSummary[]; relations: SkillConnectionSummary[];
  onOpenConnection: (relation: SkillConnectionSummary) => void; onOpenNote: (noteId: NoteId) => void;
  onCreateLink?: (targetNoteId: NoteId) => void; onClose?: () => void;
}) {
  useHostLocale();
  const [pickerOpen, setPickerOpen] = useState(false);
  useEscapeBack(Boolean(onClose), escapeLayer.panel, () => onClose?.());
  useEscapeBack(pickerOpen, escapeLayer.panel + 0.2, () => setPickerOpen(false));
  const rows = noteRelations(relations, noteId);
  const linkTargets = onCreateLink ? notes.filter(item => item.id !== noteId && !item.archived) : [];
  // The drag handle only exists with a pointer that hovers and a wide canvas.
  const touch = useMediaQuery('(hover: none), (max-width: 768px)');
  return <section className="note-relations" aria-label={ui("便笺连线")} onPointerDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()}>
    <PanelHeader icon={<GitBranch size={16} />} title={ui("连线")} count={rows.length || undefined} closeLabel={ui("关闭便笺连线")} onClose={onClose} />
    <div className="note-relations-scroll overflow-auto"><WorkspaceSectionBoundary section="skillConnections">
      {rows.map(relation => <article key={relation.id}>
        <Button variant="ghost" className="note-relation-open" onClick={() => onOpenConnection(relation)} aria-label={ui("查看连线：{p0}", { p0: relation.name })}>
          <span><strong>{relation.name}</strong><StatusBadge tone={relationTone(relation)}>{relationState(relation)}</StatusBadge><p>{cleanConnectionGoal(relation.goal) || ui("查看连线约定")}</p></span><ArrowUpRight size={15} />
        </Button>
        <div className="note-relation-targets" aria-label={ui("连到的便笺")}>
          {relation.nodeIds.filter(id => id !== noteId).map(id => {
            const note = notes.find(item => item.id === id);
            return <Button key={id} size="sm" variant="secondary" disabled={!note || note.archived} onClick={() => onOpenNote(id)} aria-label={ui("打开相连的便笺：{p0}", { p0: note?.title ?? ui("不在当前桌面") })}>
              {note && <NoteIcon icon={note.icon} size={14} />}{note?.title ?? ui("不在当前桌面")}{note?.archived ? ui(" · 已收起") : ''}
            </Button>;
          })}
        </div>
      </article>)}
      {!rows.length && <PanelEmpty icon={<GitBranch size={20} />} title={ui("还没有连线")} body={touch ? ui("在对话里说要连到哪张便笺。") : ui("拖动便笺边上的圆点，连到另一张便笺。")} />}
      {linkTargets.length > 0 && <div className="note-relation-targets">
        <DropdownMenu open={pickerOpen} onOpenChange={setPickerOpen}>
          <DropdownMenuTrigger asChild>
            <Button size="sm" variant="secondary"><Plus size={14} />{ui("连接其他便笺")}</Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="note-relation-picker">
            {linkTargets.map(target => <DropdownMenuItem key={target.id} onSelect={() => { setPickerOpen(false); onCreateLink?.(target.id); }}>
              <NoteIcon icon={target.icon} size={14} /><span>{target.title}</span>
            </DropdownMenuItem>)}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>}
    </WorkspaceSectionBoundary></div>
  </section>;
}
