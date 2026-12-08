import { LoaderCircle } from "lucide-react";
import { Button } from "@realiz3r/worka-ui";
import { NoteAuthoringPreview } from './NoteAuthoringPreview';
import { WorkspaceSectionNotice } from './WorkspaceSections';
import { ScheduleList } from './SchedulesPanel';
import type { NoteDetailModalProps } from './use-note-detail-controller';
import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { useWorkbenchClient, useWorkbenchRpc } from './connection-context';
import { RunTimelineList, type RunTimelineHandlers } from './RunTimeline';
import { useResourceValue } from './use-resource-value';
import type { Skill } from '../skills-library';
import { ResourceClientContext } from './runtime-contexts';
import { NoteSetupLink } from './NoteSetup';
import { NoteModelSettings } from './NoteModelSettings';
import { noteConversations } from './ConversationBubble';
import { fixedExpandedHeight } from '../widget-layout';
import { AlertCircle, Check, ChevronRight, Code2, ExternalLink, FileText, Layers3, MessageCircle, Pause, Play, Save, Settings2, Upload } from 'lucide-react';
import { memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useManagementDraftRecovery } from './use-management-draft-recovery';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { type ChangeRecord, type CodeFile, type CodeState, type JsonValue, type NoteDetail, type NoteId, type NoteSummary, type RpcOutput, type RunSummary, type ScheduleSummary, type TriggerSummary, type SessionSummary } from './api';
import { ExternalAnchor } from './ExternalAnchor';
import { cleanConnectionGoal } from './NoteRelations';
import { PanelEmpty, StatusBadge } from './PanelChrome';
import { noteViewSource } from './note-view-source';
import { NoteFrontendSlot } from './NoteFrontendHost';
import type { PendingMap, RuntimeSessionOpener } from './ui-types';
import { activityLabel, displayTime, errorMessage, formatValue, relativeTime, safeHref, type StatusTone } from './view-model';

/** A management page names its section; the navigation already says what the section is for. */
export function ManagementHeading({ title, description, action }: { title: string; description?: string; action?: ReactNode }) {
  useHostLocale();
  return <header className="management-heading"><div><h2>{title}</h2>{description && <p>{description}</p>}</div>{action}</header>;
}

export function activityTone(activity?: NoteSummary["activity"]): StatusTone {
  switch (activity) {
    case "running": return "accent";
    case "completed": return "success";
    case "needs-input": case "paused": return "warning";
    case "failed": return "danger";
    default: return "neutral";
  }
}

export const WidgetContent = memo(function WidgetContent({ note, detail, active = true, visible = true, onOpenSession, onOpenConversation, onClose, onUnsavedChange, onSavingChange, onInnerDialogChange }: { onUnsavedChange?: (dirty: boolean) => void; onSavingChange?: (saving: boolean) => void; onInnerDialogChange?: (open: boolean) => void; onClose?: () => void; active?: boolean; visible?: boolean; note: NoteSummary; detail: NoteDetail | null; onOpenSession: RuntimeSessionOpener; onOpenConversation?: (note: NoteSummary) => void }) {
  useHostLocale();
  // The live snapshot wins over the detail cached when the drawer opened.
  if (!note.codeVersion) return <NoteAuthoringPreview note={note} mode="expanded" onViewConversation={() => {
    const sessionId = note.sessionId;
    if (sessionId) void onOpenSession(sessionId);
    else onOpenConversation?.(note);
  }} />;
  const source = note.viewUrl ?? detail?.viewUrl;
  return source ? <NoteFrontendSlot presentationLocale={note.presentationLocale} paletteId={note.paletteId} color={note.color} name={note.title} icon={note.icon} onClose={onClose} onUnsavedChange={onUnsavedChange} onSavingChange={onSavingChange} onInnerDialogChange={onInnerDialogChange} active={active} visible={visible} noteId={note.id} mode="expanded" source={noteViewSource(source, "compact", note.codeVersion ?? detail?.code?.activeVersion)} data={note.storeRef ? undefined : note.state ?? note.content} stateRef={note.storeRef} title={ui("{p0}视图", { p0: note.title })} className="note-view-frame" height={fixedExpandedHeight(note.expandedHeight)} onOpenSession={onOpenSession} /> : <><BuiltInNoteView note={note} detail={detail} /></>;
});

/**
 * A note's conversations worth listing: bound threads that actually hold a
 * turn, plus the note's current direct conversation even while it is still
 * empty — otherwise the thread the note card reopens would be missing from its
 * own list.
 */


export function OverviewTab({ note, detail, loading = false, sessions, onOpenSession, onToggleFollowUp, onSetup, onPublish, pending }: { onSetup?: () => void; onPublish?: () => void; note: NoteSummary; detail: NoteDetail | null; loading?: boolean; sessions: SessionSummary[]; refreshKey?: string; onOpenConversation?: (note: NoteSummary) => void; onOpenSession: RuntimeSessionOpener; onInvokeAction?: (action: string, input: JsonValue) => void; onToggleFollowUp: () => void; pending: PendingMap }) {
  useHostLocale();
  const source = detail?.source;
  const followUp = detail?.followUp ?? note.followUp ?? { enabled: note.activity !== "paused" };
  const [showAllConversations, setShowAllConversations] = useState(false);
  const host=useContext(ResourceClientContext);
  type NotePage={sessions:SessionSummary[];total:number;nextCursor?:string;removed?:string[]};
  const history=useResourceValue<NotePage>(host,'note.sessionHistory',{noteId:note.id});
  const [older,setOlder]=useState<{noteId:string;rows:SessionSummary[];cursor?:string;loaded:boolean}>({noteId:note.id,rows:[],loaded:false});
  const [loadingMore,setLoadingMore]=useState(false),[historyError,setHistoryError]=useState<string>();
  useEffect(()=>{setOlder({noteId:note.id,rows:[],loaded:false});setShowAllConversations(false);setHistoryError(undefined);},[note.id]);
  const nextCursor=older.noteId===note.id&&older.loaded?older.cursor:history.value?.nextCursor;
  const loadMore=async()=>{
    if(!host||!nextCursor||loadingMore)return;
    const id=note.id;setLoadingMore(true);setHistoryError(undefined);
    try {
      const page=await host.get<NotePage>('note.sessionHistory',{noteId:id,cursor:nextCursor}).read(true);
      if(page)setOlder(current=>current.noteId!==id?current:{noteId:id,rows:[...current.rows,...page.sessions].filter(row=>!page.removed?.includes(row.id)),cursor:page.nextCursor,loaded:true});
    } catch(error) {
      const message=errorMessage(error);
      if(message.includes('Session cursor expired')){setOlder({noteId:id,rows:[],loaded:false});void host.get<NotePage>('note.sessionHistory',{noteId:id}).read(true).catch(()=>{});}
      else setHistoryError(message);
    }
    finally {setLoadingMore(false);}
  };
  const conversations = useMemo(
    () => {const byId=new Map<string,SessionSummary>();for(const row of [...sessions,...(older.noteId===note.id?older.rows:[]),...(history.value?.sessions??[])])byId.set(row.id,row);
      return noteConversations([...byId.values()], note).sort((a, b) => (Date.parse(b.updatedAt ?? "") || 0) - (Date.parse(a.updatedAt ?? "") || 0));},
    [note, sessions,older,history.value],
  );
  const conversationCount=history.value?.total ?? conversations.length;
  const origin = source && [source.label, source.sessionId ? ui("来自一段对话") : undefined, source.runId ? ui("来自一次运行") : undefined, source.path ? `${source.path}${source.revision ? ` · ${source.revision}` : ""}` : undefined].filter(Boolean).join(" · ");
  return <div className="drawer-content overview-tab">
    <ManagementHeading title={note.title} action={<StatusBadge dot tone={activityTone(note.activity)} live={note.activity === "running"}>{ui("执行状态：{p0}", {p0: activityLabel(note.activity)})}</StatusBadge>} />
    {onSetup && <NoteSetupLink noteId={note.id} onOpen={onSetup} onlyWhenNeeded />}
    {onPublish && <div><Button size="sm" variant="secondary" onClick={onPublish}><Upload size={14} />{ui("发布或贡献")}</Button></div>}
    {note.progress && <p className="overview-progress">{note.progress.current ?? 0}/{note.progress.total ?? "—"} · {note.progress.label ?? ui("处理中")}</p>}
    {(detail?.purpose || note.summary) && <p className="purpose-copy">{detail?.purpose ?? note.summary}</p>}
    {conversationCount > 0 && <section className="drawer-section conversation-section"><div className="section-heading"><span className="section-label">{ui.rich("对话")}</span>{conversationCount > 1 && <small>{conversationCount}</small>}</div><div className="conversation-list">{(showAllConversations ? conversations : conversations.slice(0, 3)).map((session) => <button key={session.id} type="button" className="session-row conversation-row" onClick={() => void onOpenSession(session.id)}><div className="session-row-icon ui-tile" data-tone="neutral"><MessageCircle size={15} /></div><div className="session-row-copy"><div className="session-row-title"><strong>{session.title ?? ui("新对话")}</strong>{session.status === "running" && <StatusBadge tone="accent" dot live>{ui.rich("运行中")}</StatusBadge>}{session.status === "needs-input" && <StatusBadge tone="warning">{ui.rich("等你回复")}</StatusBadge>}</div><p>{session.preview || (session.hasMessages ? ui("尚无摘要") : ui("还没有发言"))}</p></div><small className="session-row-time">{relativeTime(session.updatedAt)}</small><ChevronRight size={15} /></button>)}</div>{historyError && <p role="status">{historyError}</p>}{showAllConversations && nextCursor && <Button variant="ghost" disabled={loadingMore} onClick={()=>void loadMore()}>{loadingMore?ui('正在加载'):ui('加载更多历史记录')}</Button>}{conversationCount > 3 && <button className="management-show-more" onClick={() => setShowAllConversations(!showAllConversations)}>{showAllConversations ? ui("只看最近 3 段") : ui("查看全部 {p0} 段对话", { p0: conversationCount })}</button>}</section>}
    {followUp && <section className="drawer-section follow-up-section"><div className="follow-up-copy"><span className="section-label">{ui.rich("持续跟进")}</span><StatusBadge dot tone={followUp.enabled ? "success" : "warning"}>{followUp.enabled ? ui("已启用") : ui("已暂停")}</StatusBadge><Button size="sm" variant="secondary" disabled={pending[`${followUp.enabled ? "note.pause" : "note.resume"}:${note.id}`]} onClick={onToggleFollowUp}>{followUp.enabled ? <Pause size={12} /> : <Play size={12} />}{followUp.enabled ? ui("暂停跟进") : ui("恢复跟进")}</Button></div><p>{[followUp.label ?? ui("后续触发由关联计划决定"), followUp.nextRunAt ? ui("下次 {p0}", { p0: displayTime(followUp.nextRunAt) }) : undefined].filter(Boolean).join(" · ")}</p></section>}
    {detail?.history && detail.history.length > 0 && <HistoryList records={detail.history} />}
    {origin && <details className="management-source"><summary>{ui("来源详情")}</summary><p>{origin}</p></details>}
    {!detail && (loading ? <div className="drawer-loading"><LoaderCircle size={16} className="animate-spin" />{ui.rich("正在读取详情…")}</div> : <div className="drawer-muted">{ui.rich("暂时没有更多详情。")}</div>)}
  </div>;
}

export function BuiltInNoteView({ note, detail }: { note: NoteSummary; detail: NoteDetail | null }) {
  useHostLocale();
  const value = detail?.state ?? detail?.content ?? note.state ?? note.content;
  const preview = note.runtimePreview;
  const previewUrl = preview?.status === "ready" && preview.url ? safeHref(preview.url) : undefined;
  const text = detail?.body ?? (typeof detail?.content === "string" ? detail.content : undefined) ?? note.body ?? note.summary;
  const unavailable = note.viewUnavailable || detail?.viewUnavailable;
  return <div className="builtin-note-view">{unavailable && <p role="status">{ui.rich("界面需要重新构建")}</p>}{text ? <div className="builtin-note-text"><ReactMarkdown remarkPlugins={[remarkGfm]} components={{ a: ExternalAnchor, img: ({ alt }) => <span className="builtin-note-image">〔{alt || ui("原文图片")}〕</span> }}>{text}</ReactMarkdown></div> : !unavailable && <p>{ui.rich("这张便笺使用内置内容视图。")}</p>}{preview && <div className="builtin-preview-link">{previewUrl ? <a href={previewUrl} target="_blank" rel="noreferrer"><ExternalLink size={12} />{ui.rich("打开真实预览")}</a> : <span>{ui.rich("预览{p0}", { p0: preview.status === "stopped" ? ui("已停止") : preview.status === "failed" ? ui("启动失败") : preview.status === "starting" ? ui("启动中") : ui("待核对") })}</span>}{preview.revision && <small>{preview.revision}</small>}{preview.error && <p role="alert">{preview.error}</p>}</div>}{value !== undefined && <pre>{formatValue(value, 950)}</pre>}</div>;
}

/** Markdown links must open beside the canvas, never on top of it. */

export { ExternalAnchor };

export { LinkifiedText } from './LinkifiedText';

/** Offset of the key a run touched, found by the path's last segment in the formatted JSON. */
export function statePathOffset(json: string, path?: string) {
  const segment = path?.split(/[/.]/).filter(Boolean).at(-1)?.replace(/~1/g, "/").replace(/~0/g, "~");
  if (!segment) return -1;
  return /^\d+$/.test(segment) ? -1 : json.indexOf(JSON.stringify(segment) + ":");
}

export function StateTab({ detail, baseRevision, stateDraft, stateError, onChange, onSave, pending, focusPath }: { detail: NoteDetail | null; baseRevision?: string; stateDraft: string; stateError: string | null; onChange: (value: string) => void; onSave: () => void; pending: boolean; focusPath?: string }) {
  useHostLocale();
  const original = useMemo(() => JSON.stringify(detail?.state ?? detail?.content ?? {}, null, 2), [detail?.state, detail?.content]);
  const editor = useRef<HTMLTextAreaElement>(null);
  const focusOffset = statePathOffset(stateDraft, focusPath);
  useEffect(() => {
    const element = editor.current;
    if (!element || focusOffset < 0) return;
    const key = JSON.stringify(focusPath!.split(/[/.]/).filter(Boolean).at(-1)!);
    element.focus({ preventScroll: true });
    element.setSelectionRange(focusOffset, focusOffset + key.length);
    const line = stateDraft.slice(0, focusOffset).split("\n").length;
    element.scrollTop = Math.max(0, (line - 4) * (parseFloat(getComputedStyle(element).lineHeight) || 18));
  }, [focusPath, focusOffset >= 0, detail?.stateRevision]);
  const dirty = original !== stateDraft;
  const [formatError, setFormatError] = useState<string | null>(null);
  const format = () => { try { onChange(JSON.stringify(JSON.parse(stateDraft), null, 2)); setFormatError(null); } catch { setFormatError(ui("暂时无法格式化，请检查 JSON 的引号、逗号和括号。")); } };
  return <div className="drawer-content state-tab">
    <ManagementHeading title={ui("状态")} action={dirty ? <StatusBadge tone="warning" dot>{ui("未提交")}</StatusBadge> : undefined} />
    <div className="management-editor-shell"><div className="management-editor-bar"><span><Layers3 size={15}/>{ui.rich("状态数据 ")}<small>JSON</small></span><div><button onClick={format}>{ui.rich("格式化")}</button><button disabled={!dirty || pending} onClick={() => { onChange(original); setFormatError(null); }}>{ui.rich("还原编辑")}</button></div></div>
    {focusPath && <p className="state-focus-note">{focusOffset >= 0 ? ui("已定位到这次运行写入的位置：") : ui("这次运行写入的位置：")}<code>{focusPath}</code></p>}
    <textarea ref={editor} className="json-editor" value={stateDraft} onChange={event => { onChange(event.target.value); setFormatError(null); }} spellCheck={false} aria-label={ui("便笺状态 JSON")} />
    <div className="management-editor-meta"><span>{ui.rich("{p0} 行", { p0: stateDraft.split("\n").length })}</span><span className="management-editor-ref" title={detail?.storeRef}>{detail?.storeRef ?? ui("未绑定可编辑状态")} · {ui.rich("修订 {p0}", { p0: baseRevision ?? detail?.stateRevision ?? ui("未提供") })}</span></div></div>
    {(stateError || formatError) && <div className="form-error" role="alert"><AlertCircle size={13} />{stateError || formatError}</div>}
    <div className="management-save-bar"><Button size="sm" variant="default" disabled={pending || !detail?.storeRef || !dirty} onClick={onSave}>{ui.rich("{p0}提交修改", { p0: pending ? <LoaderCircle size={16} className="animate-spin" /> : <Save size={13}/> })}</Button></div>
  </div>;
}

export function CodeTab({ noteId, code, files, selectedFile, dirty, onSelectFile, onChange, onSave, onActivate, onCancel, pendingSave, pendingActivate }: { noteId: NoteId; code?: CodeState; files: CodeFile[]; selectedFile: number; dirty: boolean; onSelectFile: (index: number) => void; onChange: (content: string) => void; onSave: () => void; onActivate: () => void; onCancel: () => void; pendingSave: boolean; pendingActivate: boolean; }) {
  useHostLocale();
  const selected = files[selectedFile];
  const status = <StatusBadge dot tone={codeStatusTone(code?.status)} live={code?.status === "building"}>{code?.progress ? ui("{p0} · {p1} 秒", { p0: code.progress.stage, p1: Math.floor(code.progress.elapsedMs / 1000) }) : code?.status === 'failed' && code.sourceReady ? ui('后台需要处理') : codeStatusLabel(code?.status)}</StatusBadge>;
  return <div className="drawer-content code-tab">
    <ManagementHeading title={ui("代码")} action={status} />
    <p className="code-version">{code?.activeVersion ? ui("当前版本 {p0}", { p0: code.activeVersion }) : ui("尚无激活版本")}</p>
    {code?.progress?.logTail && <div className="code-build-log overflow-auto"><pre>{code.progress.logTail}</pre></div>}
    {code?.diagnostics && code.diagnostics.length > 0 && <div className="diagnostic-list">{code.diagnostics.map((diagnostic, index) => <div className={`diagnostic-${diagnostic.level ?? "info"}`} key={`${diagnostic.file}-${diagnostic.line}-${index}`}><AlertCircle size={13} /><span>{diagnostic.file ? `${diagnostic.file}${diagnostic.line ? `:${diagnostic.line}` : ""} · ` : ""}{diagnostic.message}</span></div>)}</div>}
    {files.length > 0 ? <div className="code-editor-layout"><div className="file-list">{files.map((file, index) => <button key={file.path} className={selectedFile === index ? "active" : ""} title={file.path} onClick={() => onSelectFile(index)}><FileText size={13} /><span>{file.path}</span></button>)}</div><div className="code-editor-main"><div className="code-editor-toolbar"><span title={selected?.path}>{selected?.path ?? ui("选择文件")}</span>{dirty && <em>{ui.rich("未保存")}</em>}</div><textarea className="code-editor" value={selected?.content ?? ""} onChange={(event) => onChange(event.target.value)} spellCheck={false} aria-label={selected?.path ?? ui("代码")} /></div></div> : <PanelEmpty icon={<Code2 size={20} />} title={ui("还没有代码")} body={ui("这张便笺使用内置内容视图。")} />}
    <div className="editor-actions code-actions">{code?.status === "building" && <Button size="sm" variant="ghost" onClick={onCancel}>{ui.rich("取消构建")}</Button>}<Button size="sm" variant="secondary" disabled={!files.length || !dirty || pendingSave} onClick={onSave}>{ui.rich("{p0}保存并预览", { p0: pendingSave ? <LoaderCircle size={16} className="animate-spin" /> : <Save size={13} /> })}</Button><Button size="sm" variant="default" disabled={!code?.candidateVersion || dirty || pendingSave || pendingActivate || code?.status === "building"} onClick={onActivate}>{ui.rich("{p0}启用候选", { p0: pendingActivate ? <LoaderCircle size={16} className="animate-spin" /> : <Check size={13} /> })}</Button></div>
  </div>;
}

export function codeStatusTone(status?: CodeState["status"]): StatusTone {
  switch (status) {
    case "building": return "accent";
    case "ready": return "success";
    case "failed": return "danger";
    default: return "neutral";
  }
}

export function codeStatusLabel(status?: CodeState["status"]) {
  switch (status) {

    case "building": return ui("构建中");
    case "ready": return ui("可激活");
    case "failed": return ui("构建失败");
    default: return ui("未配置代码");
  }
}

export function NoteSchedulesTab({ note, schedules, triggers = [], pending, onMutation, onScheduleConversation }: {
  note: NoteSummary;
  schedules: ScheduleSummary[];
  triggers?: TriggerSummary[];
} & Pick<NoteDetailModalProps, 'pending' | 'onMutation' | 'onScheduleConversation'>) {
  useHostLocale();
  const mutate = async (action: 'pause' | 'resume' | 'retry' | 'run' | 'delete', scheduleId: string) => {
    try {
      if (action === 'pause' || action === 'resume') await onMutation('schedule.upsert', { id: scheduleId, status: action === 'pause' ? 'paused' : 'active' }, `schedule-${action}:${scheduleId}`);
      else await onMutation(`schedule.${action}`, { scheduleId }, `schedule-${action}:${scheduleId}`);
    }
    catch { /* the shared mutation handler presents the failure */ }
  };
  return <div className="drawer-content note-list-tab">
    <ManagementHeading title={ui("触发器")} action={<Button size="sm" variant="secondary" aria-label={ui("新建计划")} onClick={() => onScheduleConversation(ui("请为这张便笺创建定时计划："), note.id)}>{ui("新建计划")}</Button>} />
    <ScheduleList schedules={schedules} triggers={triggers} onCancelJob={async (noteId, jobId) => { try { await onMutation("trigger.cancelJob", { noteId, jobId }, `trigger-cancel:${jobId}`); } catch { /* shared mutation handler reports errors */ } }} notes={[note]} pending={pending}
      onEdit={schedule => onScheduleConversation(ui("请帮我修改计划「{p0}」（ID：{p1}）。先读取当前配置，再根据我的要求修改。", { p0: schedule.name, p1: schedule.id }), note.id)}
      onPause={id => mutate('pause', id)} onResume={id => mutate('resume', id)} onRetry={id => mutate('retry', id)} onRun={id => mutate('run', id)} onDelete={id => mutate('delete', id)} />
  </div>;
}

export function NoteRunsTab({ noteId, runs, selectedRunId, onOpenSession, onOpenState }: RunTimelineHandlers & { noteId: NoteId; runs: RunSummary[]; selectedRunId?: string }) {
  useHostLocale();
  return <div className="drawer-content note-list-tab">
    <ManagementHeading title={ui("运行")} /><WorkspaceSectionNotice section="runs" />
    <RunTimelineList source={{ method: "run.list", input: { noteId } }} live={runs} selectedRunId={selectedRunId} emptyTitle={ui("等待第一次运行")} emptyBody={ui("执行动作、计划或对话后，经过会记在这里。")} onOpenSession={onOpenSession} onOpenState={onOpenState} />
  </div>;
}

/** What the note can do: its actions (runnable in place), its links, and the guide AI reads. Runs live in 运行. */
export function SkillsTab({ noteId, desktopId, actions, onInvokeAction, pending = {}, onOpenConnection }: RunTimelineHandlers & { noteId: NoteId; desktopId?: string; runs?: RunSummary[]; actions?: NoteDetail['actions']; onInvokeAction?: (action: string, input: JsonValue) => void; pending?: PendingMap; onOpenConnection?: (id: string) => void }) {
  useHostLocale();
  const rpc = useWorkbenchRpc();
  const client = useWorkbenchClient();
  const host = useContext(ResourceClientContext);
  const skills = useResourceValue<Skill[]>(host, "skills.list", desktopId ? { desktopId } : null);
  const skill = skills.value?.find(item => item.skillId === `note:${noteId}`);
  const [guide, setGuide] = useState<{ text?: string; missing?: boolean; error?: string }>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const values = useRef<Record<string, string>>({}), edited = useRef(new Set<string>());
  const owner = useMemo(() => ({}), [client, noteId]), currentOwner = useRef(owner); currentOwner.current = owner;
  const runnable = Boolean(actions?.length && onInvokeAction);
  const actionRows = actions?.length
    ? actions.map(action => ({ name: action.name, label: action.label, summary: action.description, input: action.inputHint }))
    : (skill?.actions ?? []).map(action => ({ name: action.name, label: undefined as string | undefined, summary: action.summary, input: action.inputSchema }));
  useLayoutEffect(() => { values.current = {}; edited.current = new Set(); setDrafts({}); setErrors({}); setGuide({}); }, [owner]);
  const recovery = useManagementDraftRecovery(noteId, actionRows.map(action => `action:${action.name}`), (key, checkpoint) => {
    const name = key.slice('action:'.length);
    if (typeof checkpoint.value !== 'string') throw new Error('Invalid saved action input');
    if (edited.current.has(name)) return false;
    values.current = { ...values.current, [name]: checkpoint.value };
    setDrafts(values.current); return true;
  });
  const checkpointInput = (name: string, value: string) => recovery.write(`action:${name}`, value ? {
    version: 1, key: `action:${name}`, value, baseline: '', uncertain: false,
  } : null);
  const changeInput = (name: string, value: string) => {
    edited.current.add(name); values.current = { ...values.current, [name]: value }; setDrafts(values.current);
    setErrors(current => ({ ...current, [name]: '' })); void checkpointInput(name, value);
  };
  useEffect(() => {
    let active = true;
    setGuide({});
    void rpc("note.contract.read", { noteId }).then(result => { if (active) setGuide({ text: result.content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "") }); }, cause => {
      if (!active) return;
      const message = errorMessage(cause);
      setGuide(/not in the current contract|No contract/i.test(message) ? { missing: true } : { error: message });
    });
    return () => { active = false; };
  }, [noteId, skill?.guidePath, rpc]);
  // Actions the controller can run; the library projection only knows what a published contract declares.
  const invoke = async (name: string) => {
    if (!await recovery.ready(`action:${name}`) || currentOwner.current !== owner) return;
    let input: JsonValue;
    const text = values.current[name] ?? '';
    try { input = JSON.parse(text.trim() || "{}") as JsonValue; }
    catch { setErrors(current => ({ ...current, [name]: ui("参数必须是有效的 JSON") })); return; }
    if (!await checkpointInput(name, text) || currentOwner.current !== owner) return;
    setErrors(current => ({ ...current, [name]: "" }));
    onInvokeAction?.(name, input);
  };
  return <div className="drawer-content skills-tab">
    <ManagementHeading title={ui("能力")} />
    {recovery.error && <div className="drawer-error" role="status"><AlertCircle size={15}/><span>{recovery.error}</span><Button size="sm" variant="secondary" onClick={() => void recovery.retry()}>{ui('重试')}</Button></div>}
    {skills.loading && !skills.value && <div className="drawer-loading"><LoaderCircle size={16} className="animate-spin" />{ui.rich("正在读取能力…")}</div>}
    {skills.error && <div className="form-error" role="alert"><AlertCircle size={13} />{skills.error}</div>}
    {skills.value && !skill && !actionRows.length && <p className="tab-footnote">{ui.rich("放回桌面后，这里会列出它的动作和连线。")}</p>}
    {actionRows.length > 0 && <section className="drawer-section"><div className="section-heading"><span className="section-label">{ui.rich("动作")}</span><small>{actionRows.length}</small></div>
      <div className="action-list">{actionRows.map(action => <div className="management-action" key={action.name}>
        <div className="management-action-copy">{action.label ? <strong>{action.label}</strong> : <code className="management-action-code">{action.name}</code>}{action.summary && <small>{action.summary}</small>}</div>
        {runnable ? <div className="management-action-run">
          <input className="action-input" aria-label={ui("{p0} 参数", { p0: action.label ?? action.name })} value={drafts[action.name] ?? ""} placeholder={action.input ?? "{}"} spellCheck={false} onChange={event => changeInput(action.name, event.target.value)} onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); void invoke(action.name); } }} />
          <Button size="sm" variant="secondary" disabled={pending[`invoke-action:${noteId}:${action.name}`]} onClick={() => { void invoke(action.name); }}>{ui.rich("{p0}运行", { p0: <Play size={12} /> })}</Button>
        </div> : action.input ? <code className="management-action-input">{action.input}</code> : null}
        {errors[action.name] && <small className="form-error">{errors[action.name]}</small>}
      </div>)}</div>
    </section>}
    {skill && <section className="drawer-section"><div className="section-heading"><span className="section-label">{ui.rich("连线")}</span>{skill.relations.length > 0 && <small>{skill.relations.length}</small>}</div>
      {skill.relations.length ? <ul className="skills-links">
        {skill.relations.map(relation => <li key={relation.id}><Button variant="ghost" className="note-relation-open" disabled={!onOpenConnection} onClick={() => onOpenConnection?.(relation.id)} aria-label={ui("查看连线：{p0}", { p0: relation.name })}><span><strong>{relation.name}</strong> · {relation.peers.map(peer=>peer.name).join('、')}{relation.enabled ? ui(" · 已启用") : ui(" · 已停用")}<small>{cleanConnectionGoal(relation.goal)}</small></span><ChevronRight size={15} /></Button></li>)}
      </ul> : <p className="muted-copy">{ui.rich("还没有和其他便笺相连。")}</p>}
    </section>}
    <section className="drawer-section"><div className="section-heading"><span className="section-label">{ui.rich("使用说明")}</span><small>{ui.rich("写给 AI 的说明")}</small></div>
      {guide.text !== undefined ? <div className="skills-guide-scroll overflow-auto"><div className="inbox-markdown skills-guide"><ReactMarkdown remarkPlugins={[remarkGfm]} components={{ a: ExternalAnchor }}>{guide.text}</ReactMarkdown></div></div>
        : guide.missing ? <p className="muted-copy">{ui.rich("这张便笺还没有写使用说明。")}</p>
        : guide.error ? <div className="form-error" role="alert"><AlertCircle size={13} />{guide.error}</div>
        : <div className="drawer-loading"><LoaderCircle size={16} className="animate-spin" />{ui.rich("正在读取…")}</div>}
    </section>
  </div>;
}

export function HistoryList({ records }: { records: ChangeRecord[] }) {
  useHostLocale();
  return <section className="drawer-section history-section"><div className="section-heading"><span className="section-label">{ui.rich("最近变更")}</span></div><div className="history-list">{records.slice(0, 8).map((record, index) => <div className="history-row" key={record.id ?? `${record.field}-${index}`}><span className="history-marker" /><div><strong>{record.label ?? record.field ?? ui("资料更新")}</strong><p>{record.before !== undefined ? `${formatValue(record.before)} → ${formatValue(record.after)}` : formatValue(record.after)}</p><small>{record.source ?? ui("工作台")} · {displayTime(record.createdAt)}</small></div></div>)}</div></section>;
}

export function NoteConfigTab({noteId, onDirtyChange, onConfigure, onSetup}: {noteId: string; onDirtyChange: (dirty: boolean) => void; onConfigure?: () => void; onSetup?: () => void}) {
  useHostLocale();
  const rpc = useWorkbenchRpc();
  const client = useWorkbenchClient();
  const owner = useMemo(() => ({}), [client, noteId]), currentOwner = useRef(owner); currentOwner.current = owner;
  const [modelDirty, setModelDirty] = useState(false);
  const [draft, setDraft] = useState('');
  const [original, setOriginal] = useState('');
  const [revision, setRevision] = useState<string>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [rawOpen, setRawOpen] = useState(false);
  const [required, setRequired] = useState<readonly string[]>([]);
  const resourceHost=useContext(ResourceClientContext);
  const source = useRef<RpcOutput<'note.config.get'> | undefined>(undefined);
  const editor = useRef<{ draft: string; original: string; revision?: string; edits: number; busy: boolean }>({ draft: '', original: '', edits: 0, busy: false });
  const apply = (value: string, baseline: string, revision?: string) => {
    Object.assign(editor.current, { draft: value, original: baseline, revision });
    setDraft(value); setOriginal(baseline); setRevision(revision);
  };
  useLayoutEffect(() => {
    editor.current = { draft: '', original: '', edits: 0, busy: false }; source.current = undefined;
    setDraft(''); setOriginal(''); setRevision(undefined); setError(''); setSaved(false); setBusy(false); setModelDirty(false); setRequired([]); setRawOpen(false);
  }, [owner]);
  const recovery = useManagementDraftRecovery(noteId, ['config'], (_key, checkpoint) => {
    if (typeof checkpoint.value !== 'string' || typeof checkpoint.baseline !== 'string' || typeof checkpoint.revision !== 'string') throw new Error('Invalid saved configuration input');
    if (editor.current.edits) return false;
    apply(checkpoint.value, checkpoint.baseline, checkpoint.revision); setSaved(false); return true;
  });
  const persist = (value = { ...editor.current }) => recovery.write('config', value.draft === value.original ? null : {
    version: 1, key: 'config', value: value.draft, baseline: value.original,
    ...(value.revision ? { revision: value.revision } : {}), uncertain: false,
  });
  const change = (value: string) => {
    editor.current.edits++; apply(value, editor.current.original, editor.current.revision); setSaved(false); setError(''); void persist();
  };
  const reset = () => {
    const latest = source.current;
    const value = latest ? JSON.stringify(latest.value, null, 2) : editor.current.original;
    editor.current.edits++; apply(value, value, latest?.revision ?? editor.current.revision); setSaved(false); setError(''); void persist();
  };
  useEffect(() => {
    if(!resourceHost)return;
    const resource=resourceHost.get<RpcOutput<'note.config.get'>>('note.config',{noteId});
    let active = true;
    const release = resource.subscribe(()=>{
      if (!active || currentOwner.current !== owner) return;
      const state=resource.get();
      if(state.error)setError(errorMessage(state.error));
      const row=state.value;
      if (row) source.current = row;
      if(row&&editor.current.draft===editor.current.original&&!editor.current.busy){
        const value=JSON.stringify(row.value,null,2);
        apply(value,value,row.revision);setRequired(row.required);
      }
    });
    return () => { active = false; release(); };
  }, [noteId,resourceHost,owner]);
  let validation = '';
  try { const value = JSON.parse(draft); if (!value || typeof value !== 'object' || Array.isArray(value)) validation = ui("配置必须是 JSON 对象。"); }
  catch { validation = ui("JSON 格式有误，请检查引号、逗号和括号。"); }
  const dirty = draft !== original;
  useEffect(() => { if (dirty || busy) setRawOpen(true); }, [dirty, busy]);
  useEffect(() => { onDirtyChange(dirty || modelDirty || busy); }, [dirty, modelDirty, busy, onDirtyChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);
  const save = async () => {
    if (!await recovery.ready('config') || currentOwner.current !== owner) return;
    const submitted = { ...editor.current };
    if (!submitted.revision || submitted.busy || submitted.draft === submitted.original) return;
    let input: JsonValue;
    try { input = JSON.parse(submitted.draft); if (!input || typeof input !== 'object' || Array.isArray(input)) return; } catch { return; }
    editor.current.busy = true;
    setBusy(true); setError(''); setSaved(false);
    try {
      if (!await persist(submitted) || currentOwner.current !== owner) return;
      const row = await rpc('note.config.update', {noteId, value: input as Record<string, JsonValue>, baseRevision: submitted.revision});
      if (currentOwner.current !== owner) return;
      source.current = { ...row, required: source.current?.required ?? [] };
      const value = JSON.stringify(row.value, null, 2), latest = editor.current;
      apply(latest.edits === submitted.edits ? value : latest.draft, value, row.revision); setSaved(true);
      await persist();
      if (currentOwner.current === owner && row.runtimeError) setError(row.runtimeError);
    } catch (e) { if (currentOwner.current === owner) setError(errorMessage(e)); }
    finally { if (currentOwner.current === owner) { editor.current.busy = false; setBusy(false); } }
  };
  return <section className="drawer-content management-config">
    <ManagementHeading title={ui("设置")}/>
    {onConfigure && <section className="management-config-block"><div className="management-config-heading"><div className="management-config-heading-copy"><h3>{ui("便笺设置")}</h3><p>{ui("在这张便笺的对话中修改城市、目录和工作规则。")}</p></div><Button size="sm" variant="secondary" onClick={onConfigure}>{ui("打开便笺对话")}</Button></div></section>}
    {onSetup && <NoteSetupLink noteId={noteId} onOpen={onSetup} />}
    {recovery.error && <div className="drawer-error" role="status"><AlertCircle size={15}/><span>{recovery.error}</span><Button size="sm" variant="secondary" onClick={() => void recovery.retry()}>{ui('重试')}</Button></div>}
    <NoteModelSettings key={noteId} noteId={noteId} onDirtyChange={setModelDirty}/>
    <details className="management-config-block management-local-settings" open={rawOpen} onToggle={event => setRawOpen(event.currentTarget.open)}><summary>{ui("高级：原始配置")}</summary>
      <div className="management-config-heading"><div className="management-config-icon" aria-hidden="true"><Settings2 size={16} /></div><div className="management-config-heading-copy"><div className="management-config-heading-row"><h3>{ui.rich("本机设置")}</h3>{dirty && <StatusBadge dot tone="warning">{ui("未保存")}</StatusBadge>}</div><p>{ui.rich("便笺读取的城市、目录等设置；账号和密钥不放在这里。")}</p></div></div>
      {required.length > 0 && <div className="management-required-list"><span>{ui.rich("必填")}</span>{required.map(field => <code key={field}>{field}</code>)}</div>}
      {!revision ? <p role="status">{error || ui("正在读取配置…")}</p> : <>
        <div className="management-editor-shell"><div className="management-editor-bar"><span><Settings2 size={15}/>{ui.rich("配置内容 ")}<small>JSON</small></span><div><button disabled={busy || Boolean(validation)} onClick={() => change(JSON.stringify(JSON.parse(draft), null, 2))}>{ui.rich("格式化")}</button><button disabled={busy || !dirty} onClick={reset}>{ui.rich("还原编辑")}</button></div></div>
          <textarea className="json-editor" aria-label={ui("本地配置 JSON")} spellCheck={false} value={draft} disabled={busy} placeholder="{}" onChange={e => change(e.target.value)}/>
          {validation && <div className="management-editor-meta"><span className="is-invalid">{validation}</span></div>}
        </div>
        {(dirty || busy) && <div className="management-save-bar"><p>{ui.rich("保存后，运行中的便笺会重新读取配置。")}</p><Button size="sm" disabled={busy || !dirty || Boolean(validation)} onClick={() => void save()}>{busy ? ui("保存中…") : ui("保存配置")}</Button></div>}
      </>}
      {saved && <p role="status">{ui.rich("配置已保存。")}</p>}{revision && error && <p role="alert">{error}</p>}
    </details>
  </section>;
}
