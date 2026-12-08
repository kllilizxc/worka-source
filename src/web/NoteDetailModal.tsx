import { LoaderCircle } from "lucide-react";
import { Button } from "@realiz3r/worka-ui";
import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { useDesktopRenderer, useOverlaySurface } from './desktop/context';
import { NoteToolsSeatContext, useNoteToolsSeat } from './note-tools-seat';
import { useTopRightCornerStatus } from './corner-status-inset';
import { useMediaQuery, useWideNoteLayout } from './use-media-query';
import {NoteShareControl} from './NoteShareControl';
import {useWorkbenchClient} from './connection-context';
import { NoteDetailToolbar, type NoteToolbarAction } from './NoteDetailToolbar';
import { MobileEdgeSwipe } from './MobileEdgeSwipe';
import { useExpandedNotePull } from './use-expanded-note-pull';
import { noteIdentityStyle } from './note-palette';
import { AlertCircle, Archive, ChevronLeft, GitBranch, Link2, RotateCcw, Settings2, Share2, Upload, X } from 'lucide-react';
import { NoteNavigation } from './runtime-contexts';
import { workbenchPageUrl } from '../workbench-page-link';
import { noteHref, parseWorkbenchHref } from '@dsh-workbench/runtime';

import { NoteSetup } from './NoteSetup';
import { NoteAdvancedTab, NoteManagementNavigation, managementCategory } from './NoteManagementNavigation';
import { useNoteDetailController, type NoteDetailModalProps } from './use-note-detail-controller';
import type { NoteSummary, RunSummary, ScheduleSummary, SessionSummary, TriggerSummary } from './api';
import { WidgetContent, BuiltInNoteView, OverviewTab, NoteConfigTab, SkillsTab, StateTab, CodeTab, NoteSchedulesTab, NoteRunsTab } from './NoteDetailPanels';
import { useColdRecovery } from './use-workbench-availability';
import { retryStartup } from './startup-state';
import { SavedNoteContent } from './SavedNoteContent';
export { noteConversations } from './ConversationBubble';
// Preserve imports used by existing integrations while panels live independently.
export { ManagementHeading, WidgetContent, OverviewTab, BuiltInNoteView, StateTab, CodeTab, codeStatusLabel, NoteSchedulesTab, NoteRunsTab, SkillsTab, HistoryList, LinkifiedText, statePathOffset, ExternalAnchor } from './NoteDetailPanels';

const EMPTY_NOTES: NoteSummary[] = [];
const EMPTY_SCHEDULES: ScheduleSummary[] = [];
const EMPTY_TRIGGERS: TriggerSummary[] = [];
const EMPTY_RUNS: RunSummary[] = [];
const EMPTY_SESSIONS: SessionSummary[] = [];

function retainFiltered<T>(ref: { current: T[] }, items: T[], empty: T[]): T[] {
  if (!items.length) return ref.current = empty;
  const previous = ref.current;
  if (previous.length === items.length && items.every((item, index) => Object.is(item, previous[index]))) return previous;
  return ref.current = items;
}

export const NoteDetailModal = memo(function NoteDetailModal(props: NoteDetailModalProps) {
  const renderer = useDesktopRenderer();
  const surface = useOverlaySurface(props.noteId, 'detail');
  const notesRef = useRef<NoteSummary[]>(EMPTY_NOTES);
  const schedulesRef = useRef<ScheduleSummary[]>(EMPTY_SCHEDULES);
  const triggersRef = useRef<TriggerSummary[]>(EMPTY_TRIGGERS);
  const runsRef = useRef<RunSummary[]>(EMPTY_RUNS);
  const sessionsRef = useRef<SessionSummary[]>(EMPTY_SESSIONS);
  if (renderer?.overlaySurface && !surface) return null;
  const matchedNote = props.notes.find(note => note.id === props.noteId);
  const notes = retainFiltered(notesRef, matchedNote ? [matchedNote] : EMPTY_NOTES, EMPTY_NOTES);
  const schedules = retainFiltered(schedulesRef, props.schedules.filter(schedule => !schedule.internal && schedule.noteId === props.noteId), EMPTY_SCHEDULES);
  const triggers = retainFiltered(triggersRef, (props.triggers ?? EMPTY_TRIGGERS).filter(trigger => trigger.noteId === props.noteId), EMPTY_TRIGGERS);
  const runs = retainFiltered(runsRef, props.runs.filter(run => run.noteId === props.noteId), EMPTY_RUNS);
  const sessions = retainFiltered(sessionsRef, props.sessions.filter(session => session.noteId === props.noteId
    || (matchedNote?.sessionId !== undefined && session.id === matchedNote.sessionId)
    || (matchedNote?.activeRun?.sessionId !== undefined && session.id === matchedNote.activeRun.sessionId)), EMPTY_SESSIONS);
  return <NoteDetailModalContent {...props} notes={notes} schedules={schedules} triggers={triggers} runs={runs} sessions={sessions} surface={surface} />;
});

const NoteDetailModalContent = memo(function NoteDetailModalContent(props: NoteDetailModalProps & { surface?: HTMLElement }) {
  const { surface } = props;
  const locale = useHostLocale();
  const coldRecovery = useColdRecovery();
  const [sharing,setSharing]=useState(false);
  const client=useWorkbenchClient();
  const navigation = useContext(NoteNavigation);
  const { noteId, open, selectedRunId, statePath, desktopId, sessions, triggers = [], onClose, onShowRelations, onOpenConnection, onOpenConversation, onOpenSession, onOpenState, onPublish, onToast, onMutation, onScheduleConversation, pending } = props;
  const {
    dialogRef, managementScroll, backdropHandlers, mobilePull, presented, frontendPresented,
    detail, loading, error, draftRecoveryError, retryDraftRecovery, managing, setManaging, fullscreen,
    setConfigDirty, setContentDirty, setContentSaving, setInnerDialog, returnBlocked, setReturnBlocked,
    tab, setTab, saving, hasUnsavedChanges, noteFromSnapshot, currentNote, liveDetail, noteSchedules, noteRuns,
    stateDraft, stateError, stateRevision, changeState, codeFiles, selectedFile, setSelectedFile, codeDirty, changeCode,
    load, saveState, saveCode, activateCode, invokeAction, toggleFollowUp, archive, requestClose, requestReturnOrigin, requestDismiss, requestExitExpanded, requestEscape,
  } = useNoteDetailController(props);
  useEffect(()=>setSharing(false),[noteId,open]);
  // The phone's back button shares the composer's seat. It stays through the
  // closing motion; the composer reclaims the width as the note starts to close.
  const toolsSeat = useContext(NoteToolsSeatContext), seat = useNoteToolsSeat();
  const topRightCorner = useTopRightCornerStatus();
  const compactTools = useMediaQuery('(max-width: 480px)') && fullscreen && !topRightCorner;
  const splitLayout = useWideNoteLayout() && fullscreen;
  const dock = compactTools && presented && seat ? seat : undefined;
  const dockedLayout = Boolean(dock) || (compactTools && presented && !open);
  const docking = Boolean(dock) && open;
  const mobileEdges = useMediaQuery('(max-width: 768px), (pointer: coarse)') && !splitLayout && fullscreen;
  const modalSurfaceRef = useRef<HTMLDivElement>(null);
  useExpandedNotePull(noteId, open && fullscreen, modalSurfaceRef, mobilePull);
  useEffect(() => docking ? toolsSeat.dock() : undefined, [docking, toolsSeat]);
  const subscribeRoute = useCallback((listener: () => void) => navigation?.routes?.subscribe(noteId, listener) ?? (() => {}), [navigation?.routes, noteId]);
  const readRoute = useCallback(() => navigation?.routes?.get(noteId), [navigation?.routes, noteId]);
  const route = useSyncExternalStore(subscribeRoute, readRoute, readRoute);
  const isSubPage = Boolean(route && route.pathname !== noteHref(noteId, '/'));
  const toolbarHandlersRef = useRef({ noteId, navigation, onToast, managing, setManaging, hasUnsavedChanges, setReturnBlocked, onShowRelations, onPublish, archive, requestClose, requestExitExpanded });
  toolbarHandlersRef.current = { noteId, navigation, onToast, managing, setManaging, hasUnsavedChanges, setReturnBlocked, onShowRelations, onPublish, archive, requestClose, requestExitExpanded };
  const canShare = client.transport.connectionId === 'local' && window.workaOwner?.remoteConnectionsEnabled !== false;
  const canPublish = Boolean(onPublish && currentNote.codeVersion);
  const hasRelationsAction = Boolean(onShowRelations);
  const isArchived = Boolean(currentNote.archived);
  const toolbarActions = useMemo<NoteToolbarAction[]>(() => {
    const actions: NoteToolbarAction[] = [
      ...(!managing && isSubPage ? [{
        id: 'note-home',
        label: ui('返回便笺首页'),
        icon: <ChevronLeft size={16} strokeWidth={1.75} />,
        onPress: () => {
          const h = toolbarHandlersRef.current;
          if (h.hasUnsavedChanges) { h.setReturnBlocked(true); return; }
          if (h.navigation?.openHref) {
            void h.navigation.openHref(noteHref(h.noteId, '/'), { replace: true }).catch(() => {});
          } else {
            h.requestClose();
          }
        },
      }] : []),
      { id: 'copy-link', label: ui('复制页面链接'), icon: <Link2 size={16} />, onPress: () => {
        const { noteId, navigation, onToast } = toolbarHandlersRef.current;
        const text = (async () => {
          await navigation?.waitForNavigation?.();
          const current = parseWorkbenchHref(new URL(location.href).hash.slice(1) || '/');
          const saved = navigation?.routes?.get(noteId);
          const href = current?.noteId === noteId ? current.href : saved ? saved.pathname + saved.search : noteHref(noteId, '/');
          const url = workbenchPageUrl(href, location.href);
          if (!url) throw new Error(ui('复制失败'));
          return url;
        })();
        try {
          // Start the clipboard operation during the press; its promised text can
          // settle later without losing the browser's user-activation permission.
          const copied = typeof ClipboardItem !== 'undefined' && navigator.clipboard.write
            ? navigator.clipboard.write([new ClipboardItem({'text/plain':text.then(value => new Blob([value],{type:'text/plain'}))})])
            : text.then(value => navigator.clipboard.writeText(value));
          void copied.then(() => onToast(ui('已复制页面链接')), cause => onToast(cause instanceof Error ? cause.message : ui('复制失败')));
        } catch (cause) { void text.catch(() => {}); onToast(cause instanceof Error ? cause.message : ui('复制失败')); }
      } },
      ...(canShare ? [{id:'share',label:ui('共享此便笺'),icon:<Share2 size={16}/>,onPress:()=>setSharing(true)}] : []),
      ...(canPublish ? [{id:'publish',label:ui('发布或贡献便笺'),icon:<Upload size={16} strokeWidth={1.75}/>,onPress:()=>{const h=toolbarHandlersRef.current;if(h.hasUnsavedChanges)h.setReturnBlocked(true);else h.onPublish?.(h.noteId);}}] : []),
      { id: 'manage', label: managing ? ui("返回内容") : ui("管理便笺"), icon: <Settings2 size={16} strokeWidth={1.75} />, pressed: managing, onPress: () => { const h = toolbarHandlersRef.current; if (h.managing) h.setManaging(false); else if (h.hasUnsavedChanges) h.setReturnBlocked(true); else h.setManaging(true); } },
      ...(hasRelationsAction ? [{ id: 'relations', label: ui("查看连线"), icon: <GitBranch size={16} strokeWidth={1.75} />, onPress: () => { const h = toolbarHandlersRef.current; if (h.hasUnsavedChanges) h.setReturnBlocked(true); else h.onShowRelations?.(h.noteId); } }] : []),
      { id: 'stow', label: isArchived ? ui("放回桌面") : ui("收起便笺并暂停"), icon: isArchived ? <RotateCcw size={16} strokeWidth={1.75} /> : <Archive size={16} strokeWidth={1.75} />, onPress: () => void toolbarHandlersRef.current.archive() },
      { id: 'close', label: ui("关闭详情"), icon: <X size={16} strokeWidth={1.75} />, onPress: () => { toolbarHandlersRef.current.requestExitExpanded(); } },
    ];
    return coldRecovery ? actions.filter(action => action.id === 'note-home' || action.id === 'close' || action.id === 'copy-link') : actions;
  }, [canShare, canPublish, managing, isSubPage, hasRelationsAction, isArchived, coldRecovery, locale]);
  const layer = <><div className="note-detail-backdrop" hidden={!presented} {...backdropHandlers} /><div className="note-detail-layer" hidden={!presented} {...backdropHandlers}><dialog ref={dialogRef} data-comment-note-id={noteId} className={`note-detail-modal widget-modal ${managing ? "is-managing" : "is-content"}${fullscreen ? " is-fullscreen" : ""}${dockedLayout ? " has-docked-tools" : ""}`}  style={noteIdentityStyle(currentNote)} aria-label={ui("{p0}详情", { p0: currentNote.title })} onCancel={(event) => { event.preventDefault(); requestEscape(); }}>
    {mobileEdges && <MobileEdgeSwipe active={open} className="note-detail-edges" {...mobilePull} />}
    {props.originLabel && !coldRecovery && <button type="button" className="note-detail-origin" data-note-origin="" aria-label={ui("返回{p0}", { p0: props.originLabel })} title={ui("返回{p0}", { p0: props.originLabel })} onClick={requestReturnOrigin}><ChevronLeft size={16} strokeWidth={1.75} /><span>{props.originLabel}</span></button>}
    <NoteDetailToolbar note={currentNote} actions={toolbarActions} active={presented} fullscreen={fullscreen} dock={dock} onBack={requestClose} onExitExpanded={requestExitExpanded} />
    <div ref={modalSurfaceRef} className="widget-modal-surface">
    {returnBlocked && hasUnsavedChanges && <div className="drawer-error" role="alert"><AlertCircle size={15} /><span>{saving ? ui("正在保存，请等待保存完成后返回。") : ui("有未保存的修改，请保存或还原编辑后返回。")}</span></div>}
    {error && !coldRecovery && <div className="drawer-error" role="alert"><AlertCircle size={15} /><span>{error}</span><Button size="sm" variant="secondary" onClick={() => void load()}>{ui.rich("重试")}</Button></div>}
    {draftRecoveryError && managing && (tab === 'state' || tab === 'code') && <div className="drawer-error" role="status"><AlertCircle size={15} /><span>{draftRecoveryError}</span><Button size="sm" variant="secondary" onClick={() => void retryDraftRecovery()}>{ui.rich('重试')}</Button></div>}
    {managing && !coldRecovery && <NoteManagementNavigation note={currentNote} tab={tab} onSelect={setTab} onBack={() => setManaging(false)} scheduleCount={noteSchedules.filter(schedule => !schedule.internal).length + triggers.filter(trigger => trigger.noteId === noteId && trigger.kind !== 'install').length} runCount={noteRuns.length} />}
    <div ref={managementScroll} className="drawer-scroll" role={managing ? "tabpanel" : undefined} id={`manage-panel-${noteId}`} aria-labelledby={managing ? `manage-${noteId}-${managementCategory(tab)}` : undefined} tabIndex={managing ? 0 : undefined}>{coldRecovery ? <div className="drawer-content" data-note-offline-content>
      <SavedNoteContent noteId={noteId} source={currentNote.viewUrl} version={currentNote.codeVersion} fallback={<><BuiltInNoteView note={currentNote} detail={liveDetail} />
      <p className="drawer-muted" role="status">{ui('显示已保存的概览，完整详情需要连接电脑')}</p>
      </>} />
      <Button size="sm" variant="secondary" onClick={() => { void retryStartup(); }}>{ui('重新连接')}</Button>
    </div> : <>{managing && ["skills", "state", "code"].includes(tab) && <button type="button" className="management-parent" onClick={() => setTab("advanced")}><ChevronLeft size={15}/>{ui("返回高级")}</button>}{managing && (tab === "overview" || tab === "config") && <div className="library-filters" role="group" aria-label={ui("概览与设置")}><button type="button" aria-pressed={tab === "overview"} onClick={() => setTab("overview")}>{ui("概览")}</button><button type="button" aria-pressed={tab === "config"} onClick={() => setTab("config")}>{ui("设置")}</button></div>}{managing && (tab === "runs" || tab === "schedules") && <div className="library-filters" role="group" aria-label={ui("运行与计划")}><button type="button" aria-pressed={tab === "runs"} onClick={() => setTab("runs")}>{ui("记录")}{noteRuns.length > 0 && <span>{noteRuns.length}</span>}</button><button type="button" aria-pressed={tab === "schedules"} onClick={() => setTab("schedules")}>{ui("计划")}{(noteSchedules.filter(schedule => !schedule.internal).length + triggers.filter(trigger => trigger.noteId === noteId && trigger.kind !== 'install').length) > 0 && <span>{noteSchedules.filter(schedule => !schedule.internal).length + triggers.filter(trigger => trigger.noteId === noteId && trigger.kind !== 'install').length}</span>}</button></div>}<div className="note-content-slot" hidden={managing || (loading && !detail && !currentNote.viewUrl && Boolean(currentNote.codeVersion))}><WidgetContent onClose={requestDismiss} onUnsavedChange={setContentDirty} onSavingChange={setContentSaving} onInnerDialogChange={setInnerDialog} active={frontendPresented} visible={!managing} note={currentNote} detail={liveDetail} onOpenSession={onOpenSession} onOpenConversation={onOpenConversation} /></div>{loading && !detail && (managing ? ["state", "code"].includes(tab) : (!currentNote.viewUrl && Boolean(currentNote.codeVersion))) ? <div className="drawer-loading"><LoaderCircle size={16} className="animate-spin" />{ui.rich("正在读取详情…")}</div> : !managing ? null : tab === "setup" ? <NoteSetup noteId={noteId} onOpenSession={onOpenSession} onOpenContent={()=>setManaging(false)} onManage={()=>setTab("config")} /> : tab === "advanced" ? <NoteAdvancedTab onSelect={setTab} /> : tab === "overview" ? <OverviewTab note={currentNote} detail={liveDetail} loading={loading} sessions={sessions} refreshKey={noteFromSnapshot?.stateRevision ?? noteFromSnapshot?.revision ?? noteFromSnapshot?.updatedAt} onOpenConversation={onOpenConversation} onOpenSession={onOpenSession} onInvokeAction={invokeAction} onToggleFollowUp={toggleFollowUp} onSetup={() => setTab("setup")} onPublish={canPublish ? () => { if (hasUnsavedChanges) setReturnBlocked(true); else onPublish?.(noteId); } : undefined} pending={pending} /> : tab === "config" ? <NoteConfigTab key={noteId} noteId={noteId} onDirtyChange={setConfigDirty} onConfigure={() => onOpenConversation(currentNote)} onSetup={() => setTab("setup")} /> : tab === "skills" ? <SkillsTab onOpenConnection={onOpenConnection} actions={detail?.actions} onInvokeAction={invokeAction} pending={pending} noteId={noteId} desktopId={desktopId ?? currentNote.desktopId} runs={noteRuns} onOpenSession={onOpenSession} onOpenState={onOpenState} /> : tab === "state" ? <StateTab detail={detail} focusPath={statePath} baseRevision={stateRevision} stateDraft={stateDraft} stateError={stateError} onChange={changeState} onSave={saveState} pending={pending[`save-state:${noteId}`] ?? false} /> : tab === "code" ? <CodeTab noteId={noteId} code={detail?.code} files={codeFiles} selectedFile={selectedFile} dirty={codeDirty} onSelectFile={setSelectedFile} onChange={changeCode} onSave={saveCode} onActivate={activateCode} onCancel={() => { void onMutation("code.cancel", { noteId }, `cancel-code:${noteId}`).catch(() => {}); }} pendingSave={pending[`save-code:${noteId}`] ?? false} pendingActivate={pending[`activate-code:${noteId}`] ?? false} /> : tab === "schedules" ? <NoteSchedulesTab note={currentNote} schedules={noteSchedules} triggers={triggers.filter(trigger => trigger.noteId === noteId)} pending={pending} onMutation={onMutation} onScheduleConversation={onScheduleConversation} /> : <NoteRunsTab key={selectedRunId ?? "history"} selectedRunId={selectedRunId} noteId={noteId} runs={noteRuns} onOpenSession={onOpenSession} onOpenState={onOpenState} />}</>}</div>
    </div>
  </dialog></div></>;
  return <>{sharing&&<NoteShareControl key={noteId} noteId={noteId} open={sharing} onOpenChange={setSharing}/>}{surface ? createPortal(layer, surface) : layer}</>;
});
