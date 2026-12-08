import { Button } from "@realiz3r/worka-ui";
import { WorkspaceSectionBoundary, WorkspaceSectionNotice, useWorkspaceSection } from './WorkspaceSections';
import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { CalendarClock, Pause, Play, Plus, RotateCw, Trash2, X } from 'lucide-react';
import { memo } from 'react';
import { NoteIcon } from '../../sdk/react/src/note-icon';
import { noteTileStyle } from './note-palette';
import { type NoteSummary, type ScheduleSummary, type TriggerSummary } from './api';
import { PanelEmpty, PanelHeader, StatusBadge } from './PanelChrome';
import { type PendingMap } from './ui-types';
import { displayTime, formatScheduleRule, scheduleStatusView } from './view-model';

export type ScheduleListProps = {
  schedules: ScheduleSummary[];
  triggers?: TriggerSummary[];
  onCancelJob?: (noteId: string, jobId: string) => Promise<void>;
  notes: NoteSummary[];
  pending: PendingMap;
  onEdit: (schedule: ScheduleSummary) => void;
  onPause: (scheduleId: string) => Promise<void>;
  onResume: (scheduleId: string) => Promise<void>;
  onRetry: (scheduleId: string) => Promise<void>;
  onRun?: (scheduleId: string) => Promise<void>;
  onDelete: (scheduleId: string) => Promise<void>;
};

type Props = ScheduleListProps & { onClose: () => void; onCreate: () => void };

export function SchedulesPanel({ onClose, onCreate, ...list }: Props) {
  useHostLocale();
  const visibleTriggerCount = (list.triggers ?? []).filter(trigger => trigger.kind !== 'install').length;
  return <aside className="utility-panel schedules-panel" aria-label={ui("计划管理")}>
    <PanelHeader icon={<CalendarClock size={16} />} title={ui("计划")} count={list.schedules.filter(schedule => !schedule.internal).length + visibleTriggerCount || undefined}
      onClose={onClose}
      action={<Button size="sm" variant="ghost" aria-label={ui("新建计划")} onClick={onCreate}><Plus size={18} /></Button>} />
    <div className="panel-scroll overflow-auto"><ScheduleList {...list} /></div>
  </aside>;
}

/** The same user plans and controls appear globally and within their owning note. */
export function ScheduleList({ schedules, triggers = [], notes, pending, onEdit, onPause, onResume, onRetry, onRun, onDelete, onCancelJob }: ScheduleListProps) {
  useHostLocale();
  const scheduleState = useWorkspaceSection('schedules');
  const scheduleReady = !scheduleState || scheduleState.value !== undefined;
  const triggerState = useWorkspaceSection('triggers');
  const triggerReady = !triggerState || triggerState.value !== undefined;
  const notesById = new Map(notes.map(note => [note.id, note]));
  const plans = schedules.filter(schedule => !schedule.internal);
  const visibleTriggers = triggers.filter(trigger => trigger.kind !== 'install');
  const groups = [
    { label: ui("需要处理"), schedules: plans.filter(s => s.draft || s.status === 'failed' || s.status === 'unknown') },
    { label: ui("已启用"), schedules: plans.filter(s => s.status === 'active' && !s.draft) },
    { label: ui("已暂停"), schedules: plans.filter(s => s.status === 'paused' && !s.draft) },
    { label: ui("已完成"), schedules: plans.filter(s => s.status === 'completed' && !s.draft) },
  ];
  return <div className="schedule-list">
    <WorkspaceSectionBoundary section="schedules">
    {groups.filter(group => group.schedules.length).map(group => <section className="schedule-group" key={group.label} aria-label={group.label}>
      <h3>{group.label}<span>{group.schedules.length}</span></h3>
      {group.schedules.map(schedule => <ScheduleRow key={schedule.id} schedule={schedule}
        note={schedule.noteId ? notesById.get(schedule.noteId) : undefined} pending={pending}
        onEdit={() => onEdit(schedule)} onPause={() => void onPause(schedule.id)}
        onResume={() => void onResume(schedule.id)} onRetry={() => void onRetry(schedule.id)}
        onRun={onRun ? () => void onRun(schedule.id) : undefined} onDelete={() => void onDelete(schedule.id)} />)}
    </section>)}
    </WorkspaceSectionBoundary>
    <WorkspaceSectionNotice section="triggers" />
    {visibleTriggers.length > 0 && <section className="schedule-group" aria-label={ui("自动运行")}><h3>{ui("自动运行")}<span>{visibleTriggers.length}</span></h3>
      {visibleTriggers.map(trigger => <TriggerRow key={`${trigger.source}:${trigger.noteId}:${trigger.id}`} trigger={trigger} note={notesById.get(trigger.noteId)} pending={pending} onCancel={onCancelJob} />)}
    </section>}
    {scheduleReady && triggerReady && !plans.length && !visibleTriggers.length && <PanelEmpty icon={<CalendarClock size={20} />} title={ui("还没有计划")} body={ui("点击“新建计划”，在对话中告诉 AI 想定期做什么。")} />}
  </div>;
}

const PROVIDER_LABELS: Record<string, string> = { 'deepseek-official': 'DeepSeek', 'relay-codex': 'Codex', 'relay-claude': 'Claude' };
const providerLabel = (provider: string) => PROVIDER_LABELS[provider] ?? provider;

/** One flat row: what it is, where it belongs, when it runs, and its controls. Nothing folds. */
export const ScheduleRow = memo(function ScheduleRow({ schedule, note, pending, onEdit, onPause, onResume, onRetry, onRun, onDelete }: {
  schedule: ScheduleSummary; note?: NoteSummary; pending: PendingMap;
  onEdit: () => void; onPause: () => void; onResume: () => void; onRetry: () => void; onRun?: () => void; onDelete: () => void;
}) {
  useHostLocale();
  const busy = Boolean(pending[`schedule-pause:${schedule.id}`] || pending[`schedule-resume:${schedule.id}`] || pending[`schedule-retry:${schedule.id}`] || pending[`schedule-run:${schedule.id}`] || pending[`schedule-delete:${schedule.id}`]);
  const status = scheduleStatusView(schedule);
  const attention = schedule.draft || schedule.status === "failed" || schedule.status === "unknown";
  const linkedName = note?.title ?? (schedule.noteId ? ui("关联便笺不可用") : ui("工作台"));
  const frequency = formatScheduleRule(schedule.rule, schedule.timeZone);
  const pauseNote = schedule.pausedReason === 'note-paused' ? ui("便笺已暂停跟进") : undefined;
  const upcoming = schedule.nextRunAt && schedule.status === 'active' && !schedule.draft ? ui("下次 {p0}", { p0: displayTime(schedule.nextRunAt) }) : undefined;
  const model = schedule.modelSelection ? `${providerLabel(schedule.modelSelection.provider)} · ${schedule.modelSelection.model}` : undefined;
  const meta = [linkedName, frequency, pauseNote, upcoming, model].filter(Boolean).join(' · ');
  const outcome = schedule.executionStatus ? outcomeLabel(schedule.executionStatus) : schedule.lastResult ? undefined : schedule.lastRunAt ? ui("上次运行 {p0}", { p0: displayTime(schedule.lastRunAt) }) : ui("尚未记录运行结果");
  const result = [outcome, schedule.lastResult].filter(Boolean).join(" · ");
  return <article className={`schedule-row schedule-${schedule.draft ? "draft" : schedule.status}`} data-schedule-id={schedule.id}>
    <button type="button" className="schedule-main" aria-label={ui("编辑计划：{p0}", { p0: schedule.name })} title={ui("在对话中修改")} disabled={busy} onClick={onEdit}>
      <span className="schedule-tile ui-tile" style={note ? noteTileStyle(note) : undefined}>{note ? <NoteIcon icon={note.icon} size={16} /> : <CalendarClock size={16} />}</span>
      <span className="schedule-copy">
        <strong title={schedule.name}><span className="schedule-title">{schedule.name}</span><StatusBadge className="schedule-source-badge">{ui("用户")}</StatusBadge>{(attention || schedule.pausedReason === 'note-paused') && <StatusBadge tone={status.tone}>{status.label}</StatusBadge>}</strong>
        <small title={meta}>{meta}</small>
        {result && <span className="schedule-result"><p>{result}</p></span>}
      </span>
    </button>
    <div className="schedule-actions">
      {onRun && !schedule.draft && (schedule.status === 'failed' || schedule.status === 'active') && (
        <button type="button" className="icon-button" aria-label={schedule.status === 'failed' ? ui("重试") : ui("立即运行")} title={schedule.status === 'failed' ? ui("重试") : ui("立即运行")} disabled={busy} onClick={onRun}><RotateCw size={15} /></button>
      )}
      {schedule.status === 'active' ? <button type="button" className="icon-button" aria-label={ui("暂停")} title={ui("暂停")} disabled={busy} onClick={onPause}><Pause size={15} /></button>
        : schedule.status === 'paused' && schedule.pausedReason !== 'note-paused' ? <button type="button" className="icon-button" aria-label={schedule.draft ? ui("启用") : ui("恢复")} title={schedule.draft ? ui("启用") : ui("恢复")} disabled={busy} onClick={onResume}><Play size={15} /></button>
        : schedule.status === 'unknown' ? <button type="button" className="icon-button" aria-label={ui("重试")} title={ui("重试")} disabled={busy} onClick={onRetry}><RotateCw size={15} /></button>
        : null}
      <button type="button" className="icon-button danger-action" aria-label={ui("删除")} title={ui("删除")} disabled={busy} onClick={onDelete}><Trash2 size={15} /></button>
    </div>
  </article>;
});

function outcomeLabel(status: string): string {
  switch (status) {
    case 'completed': case 'succeeded': return ui('上次结果：完成');
    case 'failed': return ui('上次结果：失败');
    case 'cancelled': return ui('上次结果：已取消');
    case 'unknown': case 'ambiguous': case 'dispatching': return ui('上次结果：未知');
    case 'blocked': return ui('上次结果：受阻');
    case 'started': case 'accepted': case 'running': return ui('运行中');
    case 'needs-input': return ui('等你回复');
    case 'queued': return ui('等待运行');
    case 'settled': case 'completing': return ui('正在完成');
    default: return status;
  }
}

function TriggerRow({ trigger, note, pending, onCancel }: { trigger: TriggerSummary; note?: NoteSummary; pending: PendingMap; onCancel?: ScheduleListProps['onCancelJob'] }) {
  useHostLocale();
  const isManagedJob = trigger.source === 'managed-job';
  const source = isManagedJob ? ui('托管任务') : ui('便笺代码');
  const kind = trigger.kind === 'install' ? ui('安装') : trigger.kind === 'interval' ? ui('定时') : trigger.kind === 'event' ? ui('事件') : trigger.kind === 'infer' ? ui('AI 推理') : ui('AI 任务');
  const title = trigger.name || (isManagedJob ? kind : trigger.id);
  const meta = [note?.title ?? ui('关联便笺不可用'), isManagedJob && title === kind ? undefined : kind, trigger.paused ? ui('已暂停') : undefined, trigger.nextFireAt ? ui('下次 {p0}', { p0: displayTime(trigger.nextFireAt) }) : undefined].filter(Boolean).join(' · ');
  return <article className="schedule-row" data-trigger-id={trigger.id}>
    <div className="schedule-main">
      <span className="schedule-tile ui-tile" style={note ? noteTileStyle(note) : undefined}>{note ? <NoteIcon icon={note.icon} size={16} /> : <CalendarClock size={16} />}</span>
      <span className="schedule-copy"><strong title={title}><span className="schedule-title">{title}</span><StatusBadge className="schedule-source-badge" tone={isManagedJob ? 'accent' : 'neutral'}>{source}</StatusBadge></strong><small title={meta}>{meta}</small>
        <span className="schedule-result"><p>{[trigger.lastOutcome ? outcomeLabel(trigger.lastOutcome) : ui('尚未记录运行结果'), trigger.lastError].filter(Boolean).join(' · ')}</p></span>
      </span>
    </div>
    {trigger.canCancel && onCancel && <div className="schedule-actions"><button type="button" className="icon-button" aria-label={ui('取消任务')} title={ui('取消任务')} disabled={Boolean(pending[`trigger-cancel:${trigger.id}`])} onClick={() => void onCancel(trigger.noteId, trigger.id)}><X size={15} /></button></div>}
  </article>;
}
