import { Button } from "@realiz3r/worka-ui";
import { uiLocale } from './ui-copy';
import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { useWorkbenchRpc } from './connection-context';
import { ChevronRight, GitBranch, MessageCircle } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { type NoteSummary, type RpcOutput, type SkillConnectionSummary } from './api';
import { useEscapeBack, escapeLayer } from './use-escape-back';
import { errorMessage, relativeTime } from './view-model';
import { FeedbackNotice } from './FeedbackNotice';
import { PanelHeader, StatusBadge } from './PanelChrome';
import { cleanConnectionGoal, relationState, relationTone } from './NoteRelations';
import { NoteIcon } from '../../sdk/react/src/note-icon';

type Activity = RpcOutput<'connection.events'>;
type Item = Activity['items'][number];

function EventTime({ at, className }: { at: number; className?: string }) {
  const date = new Date(at);
  return <time className={className} dateTime={date.toISOString()} title={date.toLocaleString(uiLocale())}>{relativeTime(date.toISOString())}</time>;
}

function ConnectionFailure({ error, sessionId, requestId, eventId }: {
  error: string; sessionId?: string; requestId?: string; eventId?: string;
}) {
  return <>
    <p className="skill-connection-error">{errorMessage(error)}</p>
    <details className="skill-connection-technical"><summary>{ui("技术详情")}</summary>
      <pre>{error}</pre>
      {sessionId && <p>{ui("对话 ID")}：<code>{sessionId}</code></p>}
      {requestId && <p>{ui("请求 ID")}：<code>{requestId}</code></p>}
      {eventId && <p>{ui("事件 ID")}：<code>{eventId}</code></p>}
    </details>
  </>;
}

function EventRow({ item, onOpenSession, onRetry }: { item: Item; onOpenSession: (sessionId: string) => void; onRetry: () => Promise<void> }) {
  useHostLocale();
  const rpc = useWorkbenchRpc();
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState('');
  const retry = async () => {
    if (retrying) return;
    setRetrying(true); setRetryError('');
    try {
      const { run } = await rpc('run.timeline', { runId: item.id, limit: 1 });
      if (run.recoveryTurn === undefined) { setRetryError(ui("无法确认安全重试，请打开原对话核对。")); return; }
      await rpc('run.retry', { runId: item.id, failedTurn: run.recoveryTurn });
      await onRetry();
    } catch (cause) { setRetryError(errorMessage(cause)); }
    finally { setRetrying(false); }
  };
  const label = item.status === 'waiting' || item.status === 'needs-input' ? (item.kind === 'native' ? ui("待回答") : ui("当时待答")) : item.status === 'failed' ? ui("失败") : item.status === 'unknown' ? ui("待核对") : item.status === 'running' ? ui("进行中") : ui("本轮结束");
  const title = item.script ? item.summary || item.title : item.title;
  const heading = <><span className="skill-connection-event-title">{title}</span><span className="skill-connection-event-status">{label}</span></>;
  const summary = <span className="skill-connection-event-main">{heading}<EventTime at={item.startedAt} className="skill-connection-event-time" /></span>;
  return <article className={`skill-connection-event is-${item.status}`}>
    {item.sessionId ? <Button className="skill-connection-event-open" variant="ghost"
    aria-label={ui("打开对话：{p0}", { p0: item.title })} onClick={() => onOpenSession(item.sessionId!)}>{summary}<MessageCircle size={15} aria-hidden="true" /></Button>
      : <div className="skill-connection-event-summary">{summary}</div>}
    {item.kind === 'native' && item.status === 'failed' && <Button size="sm" variant="secondary" disabled={retrying} onClick={() => void retry()}>{ui("检查并重试")}</Button>}
    {retryError && <FeedbackNotice tone="warning" message={retryError} onClose={() => setRetryError('')} />}
    {item.error && <div className="skill-connection-event-body"><ConnectionFailure error={item.error} sessionId={item.sessionId} requestId={item.requestId} /></div>}
  </article>;
}

export function SkillConnectionEditor({ relation, notes, onBack, onClose, onOpenNote, onOpenSession, onStartConversation, onEditAgreement, onRefresh, onArchived, routed = false }: {
  routed?: boolean;
  relation: SkillConnectionSummary;
  notes: NoteSummary[];
  onBack?: () => void;
  onClose: () => void;
  onOpenNote: (noteId: string) => void;
  onOpenSession: (sessionId: string) => void;
  onStartConversation: () => void;
  onEditAgreement: () => void;
  onRefresh: () => Promise<void>;
  onArchived?: (archived: { id: string; name: string; revision: string; wasEnabled: boolean }) => void;
}) {
  useHostLocale();
  const rpc = useWorkbenchRpc();
  const [detail, setDetail] = useState<RpcOutput<'connection.get'> | null>(null);
  const [activity, setActivity] = useState<Activity | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [history, setHistory] = useState<Item[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmingArchive, setConfirmingArchive] = useState(false);
  const acknowledgedPending = useRef<string | undefined>(undefined);
  useEscapeBack(true, routed ? escapeLayer.detail : escapeLayer.connection, onClose, undefined, routed ? () => {} : onClose);
  useEscapeBack(showHistory, escapeLayer.connection + 0.1, () => setShowHistory(false));
  const reload = async () => {
    const [nextDetail, nextActivity, nextHistory] = await Promise.all([rpc('connection.get', { id: relation.id }), rpc('connection.events', { id: relation.id, limit: 100 }),
      !showHistory ? Promise.resolve(null) : rpc('connection.history', { id: relation.id, limit: 100 })]);
    setDetail(nextDetail); setActivity(nextActivity); if (nextHistory && showHistory) setHistory(nextHistory); setError('');
  };
  useEffect(() => {
    let cancelled = false;
    void Promise.all([rpc('connection.get', { id: relation.id }), rpc('connection.events', { id: relation.id, limit: 100 }),
      !showHistory ? Promise.resolve(null) : rpc('connection.history', { id: relation.id, limit: 100 })])
      .then(([nextDetail, nextActivity, nextHistory]) => { if (!cancelled) { setDetail(nextDetail); setActivity(nextActivity); if (nextHistory && showHistory) setHistory(nextHistory); setError(''); } })
      .catch(cause => { if (!cancelled) setError(errorMessage(cause)); });
    return () => { cancelled = true; };
  }, [relation.id, relation.revision, relation.status, relation.latestTitle, showHistory]);
  useEffect(() => {
    // Details have actually loaded: this also covers a delivery refused before any Session exists.
    const failureKey = activity?.pendingFailureKey;
    if (!failureKey || activity?.pendingFailureRead || acknowledgedPending.current === failureKey) return;
    acknowledgedPending.current = failureKey;
    void rpc('connection.deliveryRead', { id: relation.id, failureKey })
      .then(async receipt => {
        if (!receipt.accepted) acknowledgedPending.current = undefined;
        await onRefresh();
        await reload();
      })
      .catch(cause => {
        acknowledgedPending.current = undefined;
        setError(errorMessage(cause));
      });
  }, [activity?.pendingFailureKey, activity?.pendingFailureRead, relation.id, rpc, onRefresh]);
  useEffect(() => {
    // Summary changes already arrive through the snapshot subscription; this
    // low-frequency pass only catches activity that leaves the summary unchanged.
    const timer = window.setInterval(() => { if (!document.hidden) void reload().catch(cause => setError(errorMessage(cause))); }, 30000);
    return () => window.clearInterval(timer);
  }, [relation.id, showHistory]);
  const toggleAutomatic = async () => {
    if (busy) return;
    setBusy(true); setError('');
    try {
      const current = detail ?? relation;
      await rpc('connection.update', { id: current.id, revision: current.revision, change: { enabled: !current.enabled } });
      await onRefresh(); await reload();
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  };
  const nodes = relation.nodeIds.map((id, index) => {
    const note = notes.find(item => item.id === id);
    const related = detail?.nodes.find(item => item.noteId === id);
    return { id, index, note, title: note?.title ?? related?.name ?? ui("不在当前桌面的便笺"),
      state: note?.archived ? 'stowed' : note ? 'visible' : 'missing',
      description: note?.archived ? ui("已收起 · 未放回画布") : note?.eyebrow ?? (note ? ui("视图") : ui("不在当前桌面")) };
  });
  const eventItems = activity?.items ?? [];
  const pending = activity?.pending ?? [];
  const blocked = pending.find(item => item.error);
  const batchIds = new Set(blocked?.delivery?.inboxIds ?? (blocked ? [blocked.id] : []));
  const batch = pending.filter(item => batchIds.has(item.id));
  const sourceName = (id: string) => notes.find(note => note.id === id)?.title ?? detail?.nodes.find(node => node.noteId === id)?.name ?? id;
  const shownRelation = { ...relation, status: activity?.status ?? relation.status };
  const visibleHistory = history;
  const historyContent = error ? null : visibleHistory === null ? <p className="skill-connection-empty">{ui.rich("正在读取处理过程…")}</p>
    : visibleHistory.length ? visibleHistory.map(item => <EventRow key={item.id} item={item} onOpenSession={onOpenSession} onRetry={async () => { await onRefresh(); await reload(); }} />)
      : <p className="skill-connection-empty">{ui.rich("还没有处理记录")}</p>;
  const feedback = error && <div className="workbench-feedback"><FeedbackNotice tone="warning" message={error} onClose={() => setError('')} /></div>;
  // Historical records remain available without a second business-status model.
  if (showHistory) return <aside className="connection-editor skill-connection-editor" role="dialog" aria-label={ui("连线详情")} aria-modal="false">
    <PanelHeader icon={null} onBack={() => setShowHistory(false)} backLabel={ui("返回连线")} title={ui("全部历史")} subtitle={relation.name} closeLabel={ui("关闭连线详情")} onClose={onClose} />
    <div className="connection-editor-scroll skill-connection-scroll overflow-auto">
      <div className="skill-connection-item-history" role="group" aria-label={ui("全部历史")}>{historyContent}</div>
    </div>
    {feedback}
  </aside>;
  const displayedGoal = cleanConnectionGoal(detail?.goal ?? relation.goal);
  return <aside className="connection-editor skill-connection-editor" role="dialog" aria-label={ui("连线详情")} aria-modal="false">
    <PanelHeader icon={onBack ? null : <GitBranch size={16} />} onBack={onBack} backLabel={onBack ? ui("返回连线") : undefined} title={relation.name} closeLabel={ui("关闭连线详情")} onClose={onClose}
      action={<StatusBadge dot tone={relationTone(shownRelation)}>{relationState(shownRelation)}</StatusBadge>} />
    <div className="connection-editor-scroll skill-connection-scroll overflow-auto">
      {blocked && <section className="skill-connection-delivery" aria-label={ui("投递受阻")}>
        <h3>{ui("投递受阻")}</h3>
        <ConnectionFailure error={blocked.error!} sessionId={blocked.sessionId} requestId={blocked.requestId} eventId={blocked.eventId} />
        <div className="skill-connection-delivery-events">
          <strong>{ui("本批事件（{p0}）", { p0: batch.length })}</strong>
          {batch.map(item => <div key={item.id}>
            <span>{item.name}{item.objectLabel ? ` · ${item.objectLabel}` : ''}</span>
            <small>{ui("来源：{p0}", { p0: sourceName(item.noteId) })} · <EventTime at={item.receivedAt} /></small>
          </div>)}
        </div>
        {blocked.sessionId && <Button size="sm" variant="ghost" onClick={() => onOpenSession(blocked.sessionId!)}>{ui("打开对话")}</Button>}
      </section>}
      <div className="connection-endpoints skill-connection-endpoints" aria-label={ui("连线参与节点")}>
        <div className="connection-endpoint-connector" aria-hidden="true" />
        {nodes.map(node => <div key={node.id} className={`connection-endpoint is-${node.state}`}>
          <div className="connection-endpoint-icon" aria-hidden="true">{node.note ? <NoteIcon icon={node.note.icon} size={20} /> : <GitBranch size={20} />}</div>
          <div className="connection-endpoint-copy">
            <span className="connection-endpoint-label">{ui.rich("第 {p0} 张便笺", { p0: node.index + 1 })}</span>
            {node.note ? <button type="button" className="connection-endpoint-link" title={ui("打开便笺：{p0}", { p0: node.title })} onClick={() => onOpenNote(node.id)}>{node.title}</button> : <strong>{node.title}</strong>}
            <small>{node.description}</small>
          </div>
        </div>)}
      </div>
      <Button size="sm" variant="secondary" disabled={busy} onClick={() => void toggleAutomatic()}>{(detail?.enabled ?? relation.enabled) ? ui("暂停自动运行") : ui("开启自动运行")}</Button>
      <p className="skill-connection-hint">{ui("首次开启后接收新事件；暂停只停止自动处理。")}</p>
      <section className="skill-connection-goal"><div className="skill-connection-goal-heading"><h3>{ui.rich("约定")}</h3><Button size="sm" variant="ghost" onClick={onEditAgreement}>{ui.rich("在对话中修改")}</Button></div>
        <p className="skill-connection-agreement">{displayedGoal || ui("查看连线约定")}</p>
        {detail?.constraints.map(value => <p key={value}>{ui.rich("限制：{p0}", { p0: value })}</p>)}
      </section>
      <section className="skill-connection-events" aria-label={ui("近期对话")}>
        <div className="skill-connection-goal-heading"><h3>{ui("近期对话")}</h3><Button size="sm" variant="ghost" onClick={() => setShowHistory(true)}>{ui("全部历史")}<ChevronRight size={14} aria-hidden="true" /></Button></div>
        {eventItems.length ? eventItems.map(item => <EventRow key={item.id} item={item} onOpenSession={onOpenSession} onRetry={async () => { await onRefresh(); await reload(); }} />) : <p className="skill-connection-empty">{ui("还没有处理记录")}</p>}
        {pending.filter(item => !batchIds.has(item.id)).map(item => item.error
          ? <div key={item.id}><ConnectionFailure error={item.error} sessionId={item.sessionId} requestId={item.requestId} eventId={item.eventId} /></div>
          : <p key={item.id} className="skill-connection-empty">{ui("事件等待投递：{p0}", { p0: item.objectLabel ?? item.name })}</p>)}
      </section>
    </div>
    {feedback}
    <div className="skill-connection-footer">
      {confirmingArchive ? <>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmingArchive(false)}>{ui("取消")}</Button>
        <Button size="sm" variant="destructive" disabled={busy} onClick={() => { void (async () => { setBusy(true); try { const wasEnabled = Boolean(detail?.enabled ?? relation.enabled); const archived = await rpc('connection.archive', { id: relation.id, revision: detail?.revision ?? relation.revision }); await onRefresh(); onArchived?.({ id: relation.id, name: relation.name, revision: archived.revision, wasEnabled }); onClose(); } catch (cause) { setError(errorMessage(cause)); } finally { setBusy(false); setConfirmingArchive(false); } })(); }}>{ui("确认移除")}</Button>
      </> : <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmingArchive(true)}>{ui.rich("移除连线")}</Button>}
      <Button size="sm" variant="default" onClick={() => onStartConversation()}><MessageCircle size={14} />{ui.rich("打开对话")}</Button>
    </div>
  </aside>;
}
