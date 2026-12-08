import { LoaderCircle } from "lucide-react";
import { Button } from "@realiz3r/worka-ui";
import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { useWorkbenchRpc } from './connection-context';
import { AlertCircle, ChevronDown, ChevronLeft, ChevronRight, Download, FileText, History, MessageCircle, RotateCcw, Square } from 'lucide-react';
import { useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { isRunTerminal, RUN_STAGES, type RunEvidence, type RunStage } from '@dsh-workbench/runtime/internal';
import type { RunTimeline as RunTimelineData } from '../run-operations';
import { type RunDetailChunk, type RunListPage, type RunSummary } from './api';
import { PanelEmpty, StatusBadge } from './PanelChrome';
import { ExternalAnchor } from './ExternalAnchor';
import { ResourceClientContext } from './runtime-contexts';
import { errorMessage, relativeTime } from './view-model';

const DOWNLOAD_LIMIT = 1024 * 1024;

export const STAGE_LABELS: Record<RunStage, string> = { get trigger() { return ui("触发"); }, get read() { return ui("读取"); }, get decide() { return ui("决定"); }, get act() { return ui("执行"); }, get outcome() { return ui("结果"); }, get next() { return ui("下一步"); } };

/**
 * Split a narration sentence from a machine payload that older writers and
 * the history backfill appended to it. The payload stays readable as evidence.
 */
export function readableText(text: string): { text?: string; raw?: string } {
  const match = /^(.*?)[：:]?\s*([[{][\s\S]*)$/.exec(text);
  if (!match || !/^[[{]\s*["[{\]}]/.test(match[2]!)) return { text };
  const prefix = match[1]!.trim().replace(/[：:]$/, '');
  return { ...(prefix ? { text: prefix } : {}), raw: match[2] };
}

export interface TimelineRow {
  stage: RunStage;
  label: string;
  /** One sentence per event; a single derived sentence when the stage has none. */
  texts: string[];
  /** Nobody wrote this stage: the text is inferred and shown greyed. */
  derived: boolean;
  evidence: RunEvidence[];
  /** Machine payloads split off the sentences, shown only as evidence. */
  raw: string[];
  backfilled: boolean;
}

const RUNNING = new Set(['accepted', 'queued', 'started', 'running', 'stopping']);

export function runTone(status?: string, kind?: string): 'success' | 'danger' | 'warning' | 'running' | 'muted' {
  if (status === 'completed' && kind !== 'action' && kind !== 'command') return 'muted';
  if (status === 'completed' || status === 'succeeded') return 'success';
  if (status === 'failed') return 'danger';
  if (status === 'ambiguous' || status === 'unknown' || status === 'needs-input' || status === 'interrupted') return 'warning';
  if (status && RUNNING.has(status)) return 'running';
  return 'muted';
}

function triggerFallback(run: RunTimelineData['run']): string {
  if (run.connectionId) return ui("连线交接");
  if (run.kind === 'schedule') return ui("计划到点触发");
  if (run.kind === 'agent') return ui("对话发起了这一轮");
  if (run.kind === 'action' || run.kind === 'command') return ui("便笺动作被调用");
  return ui("没有记录触发原因");
}

function outcomeFallback(status: string, kind: string): string {
  switch (status) {
    case 'completed': return (kind === 'agent' || kind === 'subagent') ? ui("本轮结束") : kind === 'action' || kind === 'command' ? ui("已完成") : ui("运行结束，未记录结果");
    case 'failed': return ui("失败，没有记录原因");
    case 'cancelled': return ui("已取消");
    case 'needs-input': return ui("等你回复");
    default: return ui("结果不明，需要核对");
  }
}

/** Recorded events, with status fallbacks only for the trigger and final result. */
export function timelineRows(timeline: RunTimelineData): TimelineRow[] {
  const { run, events } = timeline;
  const terminal = isRunTerminal(run.status);
  const interruptedAt = run.interruptedAtStage && (RUN_STAGES as readonly string[]).includes(run.interruptedAtStage) ? run.interruptedAtStage as RunStage : undefined;
  const fallback = (stage: RunStage): string => {
    switch (stage) {
      case 'trigger': return triggerFallback(run);
      case 'outcome':
        if (interruptedAt) return ui("Worka 在第 {p0} 步（{p1}）中途停止", { p0: RUN_STAGES.indexOf(interruptedAt) + 1, p1: STAGE_LABELS[interruptedAt] });
        return terminal ? outcomeFallback(run.status, run.kind) : ui("运行中…");
      default: return '';
    }
  };
  return RUN_STAGES.filter(stage => stage === 'trigger' || stage === 'outcome' || events.some(event => event.stage === stage)).map(stage => {
    const own = events.filter(event => event.stage === stage);
    const parts = own.map(event => readableText(event.text));
    const texts = parts.flatMap(part => part.text ? [part.text] : []);
    return {
      stage, label: STAGE_LABELS[stage],
      texts: texts.length ? texts : [fallback(stage)],
      derived: !texts.length,
      raw: parts.flatMap(part => part.raw ? [part.raw] : []),
      evidence: own.flatMap(event => event.evidence ? [event.evidence] : []).filter(hasEvidence),
      backfilled: own.some(event => event.evidence?.backfilled === true),
    };
  });
}

function hasEvidence(evidence: RunEvidence) {
  return Boolean(evidence.state || evidence.session || evidence.execution || evidence.file || evidence.error || evidence.dryRun || evidence.connection);
}

/** Headline of a run: its trigger sentence, else the summary it was listed with. */
export function timelineTitle(timeline: RunTimelineData | undefined, fallback?: string) {
  const trigger = timeline?.events.find(event => event.stage === 'trigger');
  return (trigger && readableText(trigger.text).text) ?? fallback ?? (timeline ? triggerFallback(timeline.run) : ui("运行"));
}

export function sinceText(at?: number | string) {
  if (at === undefined) return '';
  return relativeTime(typeof at === 'number' ? new Date(at).toISOString() : at);
}

export type RunTimelineHandlers = {
  onOpenSession?: (sessionId: string) => void | Promise<void>;
  /** Open the note's state page at a path. */
  onOpenState?: (noteId: string, path?: string) => void;
};

type RunTimelineProps = RunTimelineHandlers & {
  runId: string;
  /** Shown before the timeline loads, and while the card is collapsed. */
  summary?: Pick<RunSummary, 'label' | 'status' | 'detail' | 'startedAt' | 'stoppable' | 'detailAvailable' | 'sessionId' | 'progress'>;
  defaultOpen?: boolean;
  /** `page`: the run is the whole view (a drilled-in detail), so nothing folds and evidence shows in place. */
  variant?: 'card' | 'page';
  /** Nested timelines (an execution in evidence) stop at one level. */
  depth?: number;
  className?: string;
};

export function useRunTimeline(runId: string, active = true) {
  useHostLocale();
  const host = useContext(ResourceClientContext);
  const [state, setState] = useState<{ value?: RunTimelineData; error?: string; loading: boolean }>({ loading: active });
  useEffect(() => {
    if (!host || !active) return;
    const resource = host.get<RunTimelineData>('run.timeline', { runId });
    return resource.subscribe(() => {
      const current = resource.get();
      setState({ value: current.value, error: current.error ? errorMessage(current.error) : undefined, loading: current.loading });
    });
  }, [host, runId, active]);
  return state;
}

export function runStatusLabel(status?: string, kind?: string): string {
  if (status === 'accepted') return ui("已受理");
  if (status === 'completed' && (kind === 'agent' || kind === 'subagent')) return ui("本轮结束");
  if (status === 'completed' && kind !== 'action' && kind !== 'command') return ui("运行结束");
  switch (runTone(status, kind)) {
    case 'success': return ui("已完成");
    case 'danger': return ui("失败");
    case 'running': return ui("运行中");
    case 'warning': return status === 'needs-input' ? ui("等你回复") : status === 'interrupted' ? ui("已中断") : ui("待核对");
    default: return status === 'cancelled' ? ui("已取消") : ui("状态未知");
  }
}

export function RunTimeline({ runId, summary, defaultOpen = true, variant = 'card', depth = 0, className, onOpenSession, onOpenState }: RunTimelineProps) {
  useHostLocale();
  const page = variant === 'page';
  const [expanded, setOpen] = useState(defaultOpen);
  const open = page || expanded;
  // A rendered card reads its timeline for the headline; the list pages keep this bounded.
  const rpc = useWorkbenchRpc();
  const { value, error, loading } = useRunTimeline(runId);
  const [busy, setBusy] = useState<'retry' | 'stop' | null>(null);
  const [actionError, setActionError] = useState('');
  const [retried, setRetried] = useState<string>();
  const status = value?.run.status ?? summary?.status;
  const tone = runTone(status, value?.run.kind);
  const rows = value ? timelineRows(value) : [];
  const backfilled = rows.some(row => row.backfilled);
  const title = timelineTitle(value, summary?.detail && !/^[[{]/.test(summary.detail) ? summary.detail : undefined);
  const at = value?.run.startedAt ?? summary?.startedAt;
  const sessionId = value?.run.sessionId ?? summary?.sessionId;
  const act = async (kind: 'retry' | 'stop') => {
    setBusy(kind); setActionError('');
    try {
      if (kind === 'retry') setRetried((await rpc('run.retry', { runId, ...(value?.run.recoveryTurn ? { failedTurn: value.run.recoveryTurn } : {}) })).runId);else
      await rpc('run.stop', { runId });
    } catch (cause) {setActionError(errorMessage(cause));} finally
    {setBusy(null);}
  };
  const handlers = { onOpenSession, onOpenState };
  const badges = <>
    {value?.run.dryRun && <StatusBadge>{ui.rich("试跑")}</StatusBadge>}
    {value?.run.retryOf && <StatusBadge>{ui.rich("重试")}</StatusBadge>}
    {backfilled && <StatusBadge title={ui("这次运行较早，过程是根据历史记录补全的")}>{ui.rich("补全")}</StatusBadge>}
    <time dateTime={typeof at === 'number' ? new Date(at).toISOString() : at}>{sinceText(at)}</time>
  </>;
  return <article className={`run-timeline is-${tone}${open ? ' is-open' : ''}${page ? ' is-page' : ''}${className ? ` ${className}` : ''}`}>
    {page ? <div className="run-timeline-head is-static">
      <span className={`run-status-dot is-${tone}`} aria-hidden="true" />
      <span className="run-timeline-status-label">{runStatusLabel(status, value?.run.kind)}</span>
      <span className="run-timeline-meta">{badges}</span>
    </div> : <button type="button" className="run-timeline-head" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <span className={`run-status-dot is-${tone}`} aria-hidden="true" />
      <span className="run-timeline-title">{title}</span>
      <span className="run-timeline-meta">{badges}<ChevronDown size={14} aria-hidden="true" /></span>
    </button>}
    {open && <div className="run-timeline-body">
      {loading && !value && <p className="run-timeline-status" role="status"><LoaderCircle size={16} className="animate-spin" />{ui.rich("正在读取这次运行…")}</p>}
      {error && !value && <p className="run-timeline-error" role="alert"><AlertCircle size={13} />{error}</p>}
      {value && <ol className="run-timeline-rows">{rows.map(row => <TimelineRowView key={row.stage} row={row} depth={depth} expanded={page} {...handlers} />)}</ol>}
      {summary?.progress && !isRunTerminal(value?.run.status ?? '') && <p className="run-timeline-note">{ui.rich("进度 {p0}/{p1}{p2}", { p0: summary.progress.current ?? 0, p1: summary.progress.total ?? '—', p2: summary.progress.label ? ` · ${summary.progress.label}` : '' })}</p>}
      {value && (value.run.retryable || summary?.stoppable || summary?.detailAvailable || summary?.detail || (sessionId && onOpenSession)) && <div className="run-timeline-actions">
        {sessionId && onOpenSession && <Button size="sm" variant="ghost" onClick={() => void onOpenSession(sessionId)}><MessageCircle size={13} />{ui.rich("查看对话")}</Button>}
        {value.run.retryable && !retried && <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => void act('retry')}>{ui.rich("{p0}重试", { p0: busy === 'retry' ? <LoaderCircle size={16} className="animate-spin" /> : <RotateCcw size={13} /> })}</Button>}
        {retried && <span className="run-timeline-note">{ui.rich("已重新提交，新的运行会出现在列表顶部。")}</span>}
        {summary?.stoppable && !isRunTerminal(value.run.status) && <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void act('stop')}>{ui.rich("{p0}停止", { p0: busy === 'stop' ? <LoaderCircle size={16} className="animate-spin" /> : <Square size={12} /> })}</Button>}
        {(summary?.detailAvailable || summary?.detail) && <RunOutput runId={runId} persistent={page} />}
      </div>}
      {actionError && <p className="run-timeline-error" role="alert"><AlertCircle size={13} />{actionError}</p>}
    </div>}
  </article>;
}

function TimelineRowView({ row, depth, expanded, onOpenSession, onOpenState }: RunTimelineHandlers & { row: TimelineRow; depth: number; expanded: boolean }) {
  useHostLocale();
  const [toggled, setOpen] = useState(false);
  const open = expanded || toggled;
  const hasDetail = row.evidence.length > 0 || row.raw.length > 0;
  return <li className={`run-timeline-row${row.derived ? ' is-derived' : ''}`} data-stage={row.stage}>
    <span className="run-timeline-label">{row.label}</span>
    <div className="run-timeline-text">
      <div className="inbox-markdown">
        {row.texts.map((text, index) => <ReactMarkdown key={index} remarkPlugins={[remarkGfm]} components={{ a: ExternalAnchor, img: ({ alt }) => alt }}>{text}</ReactMarkdown>)}
      </div>
      {open && hasDetail && <div className="run-evidence">{row.evidence.map((evidence, index) => <EvidenceView key={index} evidence={evidence} depth={depth} onOpenSession={onOpenSession} onOpenState={onOpenState} />)}{row.raw.map((raw, index) => <div key={`raw${index}`} className="run-evidence-item is-stacked"><span>{ui.rich("原始内容")}</span><div className="run-evidence-pre overflow-auto"><pre>{raw}</pre></div></div>)}</div>}
    </div>
    {hasDetail && !expanded ? <button type="button" className="run-evidence-toggle" aria-expanded={open} onClick={() => setOpen(value => !value)}>{open ? ui("收起") : ui("证据")}</button> : <span />}
  </li>;
}

function EvidenceView({ evidence, depth, onOpenSession, onOpenState }: RunTimelineHandlers & { evidence: RunEvidence; depth: number }) {
  useHostLocale();
  const [nested, setNested] = useState(false);
  const items: ReactNode[] = [];
  if (evidence.state) {
    const state = evidence.state;
    items.push(<div key="state" className="run-evidence-item">
      <span>{ui.rich("便笺状态{p0}", { p0: state.path ? <code>{state.path}</code> : null })}</span>
      {onOpenState && <Button size="sm" variant="ghost" onClick={() => onOpenState(state.noteId, state.path)}>{ui.rich("打开状态")}</Button>}
    </div>);
  }
  if (evidence.session && onOpenSession) {
    const session = evidence.session;
    items.push(<div key="session" className="run-evidence-item"><span><MessageCircle size={12} />{ui.rich("关联对话")}</span><Button size="sm" variant="ghost" onClick={() => void onOpenSession(session.id)}>{ui.rich("打开对话")}</Button></div>);
  }
  if (evidence.execution) {
    const execution = evidence.execution;
    items.push(<div key="execution" className="run-evidence-item is-stacked">
      <span><History size={12} />{ui.rich("相关的另一次运行")}</span>
      {depth < 1 ? <Button size="sm" variant="ghost" aria-expanded={nested} onClick={() => setNested((value) => !value)}>{nested ? ui("收起那次运行") : ui("查看那次运行")}</Button> : null}
      {nested && <RunTimeline runId={execution.id} depth={depth + 1} onOpenSession={onOpenSession} onOpenState={onOpenState} />}
    </div>);
  }
  if (evidence.file) items.push(<div key="file" className="run-evidence-item is-stacked"><span><FileText size={12} />{ui.rich("文件")}</span><code>{evidence.file.path}</code><small>sha256 {evidence.file.sha256}</small></div>);
  if (evidence.error) items.push(<div key="error" className="run-evidence-item is-stacked"><span><AlertCircle size={12} />{ui.rich("错误")}</span><div className="run-evidence-pre overflow-auto"><pre>{`${evidence.error.name}: ${evidence.error.message}${evidence.error.stage ? ui("\n阶段：{p0}", { p0: evidence.error.stage }) : ''}`}</pre></div></div>);
  if (evidence.dryRun) {
    const dry = evidence.dryRun;
    items.push(<div key="dry" className="run-evidence-item is-stacked">
      <span>{ui.rich("试跑记录（没有真正写入）")}</span>
      {dry.wouldWrite.length > 0 && <div className="run-evidence-list"><small>{ui.rich("会写")}</small><ul>{dry.wouldWrite.map((item, index) => <li key={index}><code>{item.stateRef}{item.path ? ` ${item.path}` : ''}</code></li>)}</ul></div>}
      {dry.wouldDeliver.length > 0 && <div className="run-evidence-list"><small>{ui.rich("会交给")}</small><ul>{dry.wouldDeliver.map((item, index) => <li key={index}><code>{item.action}</code> · <code>{item.connectionId}</code></li>)}</ul></div>}
      {!dry.wouldWrite.length && !dry.wouldDeliver.length && <small>{ui.rich("不会写入任何便笺，也不会交给其他便笺。")}</small>}
      {dry.stoppedAt && <small>{ui.rich("试跑停在：{p0}", { p0: dry.stoppedAt })}</small>}
    </div>);
  }
  if (evidence.connection) items.push(<div key="connection" className="run-evidence-item"><span>{ui.rich("连线版本")}</span><code>{evidence.connection.version}</code></div>);
  if (evidence.backfilled) items.push(<small key="backfilled" className="run-evidence-backfilled">{ui.rich("这一段是根据历史记录补全的。")}</small>);
  return <>{items}</>;
}

/** The run's full stored output, read in chunks on demand. */
function RunOutput({ runId, persistent = false }: { runId: string; persistent?: boolean }) {
  useHostLocale();
  const rpc = useWorkbenchRpc();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [next, setNext] = useState<number | undefined>(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [downloading, setDownloading] = useState(false);
  const read = async () => {
    if (next === undefined || loading) return;
    setLoading(true); setError('');
    try {
      const chunk = await rpc('run.detail', { runId, offset: next, limit: 16 * 1024 });
      if (chunk.expired) { setError(ui("完整输出已过期，只剩下上面的叙事。")); setNext(undefined); return; }
      setText(current => current + (chunk.detail ?? ''));
      setNext(chunk.done ? undefined : chunk.nextOffset);
    } catch (cause) {setError(errorMessage(cause));} finally
    {setLoading(false);}
  };
  const download = async () => {
    if (downloading) return;
    setDownloading(true); setError('');
    try {
      let cursor: number | undefined = 0, contents = '';
      while (cursor !== undefined && contents.length < DOWNLOAD_LIMIT) {
        const chunk: RunDetailChunk = await rpc('run.detail', { runId, offset: cursor, limit: 16 * 1024 });
        if (chunk.expired) throw new Error(ui("完整输出已过期"));
        contents += (chunk.detail ?? '').slice(0, DOWNLOAD_LIMIT - contents.length);
        cursor = chunk.done ? undefined : chunk.nextOffset;
      }
      const url = URL.createObjectURL(new Blob([contents], { type: 'text/plain;charset=utf-8' }));
      const anchor = document.createElement('a');
      anchor.href = url; anchor.download = `run-output-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.txt`; anchor.click();
      URL.revokeObjectURL(url);
      if (cursor !== undefined) setError(ui("只下载了前 1 MB。"));
    } catch (cause) {setError(errorMessage(cause, ui("无法下载输出")));} finally
    {setDownloading(false);}
  };
  return <div className="run-output">
    {persistent ? !open && <Button size="sm" variant="ghost" onClick={() => {setOpen(true);if (!text) void read();}}><FileText size={13} />{ui.rich("完整输出")}</Button> :
    <Button size="sm" variant="ghost" aria-expanded={open} onClick={() => {setOpen((value) => !value);if (!open && !text) void read();}}><FileText size={13} />{open ? ui("收起完整输出") : ui("完整输出")}</Button>}
    <Button size="sm" variant="ghost" disabled={downloading} onClick={() => void download()}>{ui.rich("{p0}下载", { p0: downloading ? <LoaderCircle size={16} className="animate-spin" /> : <Download size={13} /> })}</Button>
    {open && <>
      {text && <div className="run-evidence-pre overflow-auto"><pre>{text}</pre></div>}
      {loading && <p className="run-timeline-status" role="status"><LoaderCircle size={16} className="animate-spin" />{ui.rich("正在读取…")}</p>}
      {!loading && next !== undefined && text && <Button size="sm" variant="ghost" onClick={() => void read()}>{ui.rich("继续读取")}</Button>}
      {!loading && !text && !error && next === undefined && <small>{ui.rich("没有保存输出。")}</small>}
    </>}
    {error && <p className="run-timeline-error" role="alert"><AlertCircle size={13} />{error}</p>}
  </div>;
}

export type RunListSource = { method: 'run.list'; input: { noteId: string } };

/** One run in a list: status, its headline and when. It reads its own timeline for the headline, like a card did. */
function RunRow({ run, onOpen }: { run: RunSummary; onOpen: () => void }) {
  useHostLocale();
  const { value } = useRunTimeline(run.id);
  const status = value?.run.status ?? run.status;
  const tone = runTone(status, value?.run.kind);
  const title = timelineTitle(value, run.detail && !/^[[{]/.test(run.detail) ? run.detail : run.label);
  const at = value?.run.startedAt ?? run.startedAt;
  return <button type="button" className={`run-row is-${tone}`} onClick={onOpen}>
    <span className={`run-status-dot is-${tone}`} aria-hidden="true" />
    <span className="run-row-copy"><strong>{title}</strong><small>{runStatusLabel(status, value?.run.kind)}{value?.run.dryRun ? ` · ${ui("试跑")}` : ''}</small></span>
    <time dateTime={typeof at === 'number' ? new Date(at).toISOString() : at}>{sinceText(at)}</time>
    <ChevronRight size={14} aria-hidden="true" />
  </button>;
}

/**
 * Paged runs, twenty at a time, as flat rows. A row opens its run in place with a way back; nothing folds.
 * Each page stays subscribed so live runs append.
 */
export function RunTimelineList({ source, live = [], selectedRunId, emptyTitle, emptyBody, limit, onOpenSession, onOpenState

}: RunTimelineHandlers & {source: RunListSource;live?: RunSummary[];selectedRunId?: string;openCount?: number;emptyTitle: string;emptyBody: string;limit?: number;}) {
  useHostLocale();
  const host = useContext(ResourceClientContext);
  const sourceKey = `${source.method}:${JSON.stringify(source.input)}`;
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const [selected, setSelected] = useState<string | undefined>(selectedRunId);
  const [page, setPage] = useState<{ items: RunSummary[]; nextCursor?: string; loading: boolean; error?: string }>({ items: [], loading: true });
  useEffect(() => { setCursors([undefined]); }, [sourceKey]);
  useEffect(() => { setSelected(selectedRunId); }, [selectedRunId, sourceKey]);
  useEffect(() => {
    if (!host) return;
    const pageSize = limit ?? 20;
    const pages = cursors.map(cursor => host.get<RunListPage>(source.method, { ...source.input, limit: pageSize, ...(cursor ? { cursor } : {}) }));
    const update = () => {
      const states = pages.map(resource => resource.get());
      const failure = states.find(state => state.error)?.error;
      setPage({ items: states.flatMap(state => state.value?.items ?? []), nextCursor: limit ? undefined : states.at(-1)?.value?.nextCursor, loading: states.some(state => state.loading), error: failure ? errorMessage(failure) : undefined });
    };
    const stops = pages.map(resource => resource.subscribe(update));
    update();
    return () => stops.forEach(stop => stop());
  }, [host, sourceKey, cursors, limit]);
  const runs = useMemo(() => {
    const merged = new Map<string, RunSummary>();
    for (const run of [...page.items, ...live]) merged.set(run.id, { ...merged.get(run.id), ...run });
    const list = [...merged.values()].sort((a, b) => (Date.parse(b.startedAt ?? '') || 0) - (Date.parse(a.startedAt ?? '') || 0));
    return limit ? list.slice(0, limit) : list;
  }, [page.items, live, limit]);
  const current = selected ? runs.find(run => run.id === selected) ?? { id: selected } as RunSummary : undefined;
  if (current) return <div className="run-timeline-list is-page">
    <button type="button" className="run-page-back" onClick={() => setSelected(undefined)}><ChevronLeft size={14} aria-hidden="true" />{ui.rich("全部运行")}</button>
    <RunTimeline key={current.id} runId={current.id} summary={current} variant="page" onOpenSession={onOpenSession} onOpenState={onOpenState} />
  </div>;
  return <div className="run-timeline-list">
    {runs.map(run => <RunRow key={run.id} run={run} onOpen={() => setSelected(run.id)} />)}
    {!runs.length && !page.loading && !page.error && <PanelEmpty icon={<History size={20} />} title={emptyTitle} body={emptyBody} />}
    {page.loading && <p className="run-timeline-status" role="status"><LoaderCircle size={16} className="animate-spin" />{ui.rich("正在读取运行记录…")}</p>}
    {page.error && <p className="run-timeline-error" role="alert"><AlertCircle size={13} />{page.error}</p>}
    {page.nextCursor && <Button className="run-timeline-more" size="sm" variant="ghost" disabled={page.loading} onClick={() => setCursors((old) => old.includes(page.nextCursor) ? old : [...old, page.nextCursor])}>{ui.rich("加载更早的运行")}</Button>}
  </div>;
}
