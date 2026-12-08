import { ui } from './ui-copy';
import { useContext, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type PointerEvent, type SetStateAction } from 'react';
import type { JsonValue, NoteId, NoteSummary, RpcInput, RpcMethod, RunSummary, ScheduleSummary, TriggerSummary, SessionSummary } from './api';
import type { DetailSection, PendingMap, RuntimeSessionOpener } from './ui-types';
import type { SurfaceLeaveCapability } from './surface-navigation';
import { useNoteFrontendFrame, useNoteFrontendLeaveCapability } from './NoteFrontendHost';
import { NoteNavigation, SurfaceNavigationContext } from './runtime-contexts';
import { useNoteDetailEditing } from './use-note-detail-editing';
import { initialDetailNavigation, detailNavigationReducer, transitionDetailNavigation, managementTab, type DetailNavigationEvent, type NavigationGuard, type ManagementTab } from './note-detail-navigation';
import { showNoteDetail, focusNoteManagement, restoreNoteDetailFocus } from './note-detail-focus';
import { NoteExpandMotion } from './note-expand-motion';
import { useDesktopRenderer, type DetailMotion } from './desktop/context';
import { shouldDismissMobilePull, type MobilePull, type MobilePullEnd } from './mobile-edge-gesture';
import { BackdropGesture } from './expanded-dismissal';
import { useEscapeBack, escapeLayer, hasEscapeLayerAbove } from './use-escape-back';
import { IFRAME_BRIDGE_VERSION } from '@dsh-workbench/runtime/internal';

export type NoteDetailModalProps = {
  noteId: NoteId;
  showState: boolean;
  open: boolean;
  initialSection?: DetailSection;
  selectedRunId?: string;
  statePath?: string;
  desktopId?: string;
  originLabel?: string;
  notes: NoteSummary[];
  schedules: ScheduleSummary[];
  triggers?: TriggerSummary[];
  runs: RunSummary[];
  sessions: SessionSummary[];
  onClose: (skipWithinNote?: boolean) => void;
  onExitExpanded?: () => void;
  onExited?: (noteId: string) => void;
  onShowRelations?: (noteId: NoteId) => void;
  onOpenConnection?: (id: string) => void;
  onOpenConversation: (note: NoteSummary) => void;
  onScheduleConversation: (prefill: string, noteId?: NoteId) => void;
  onOpenSession: RuntimeSessionOpener;
  onOpenState?: (noteId: NoteId, path?: string) => void;
  onPublish?: (noteId: NoteId) => void;
  onStow: (note: NoteSummary) => void;
  onToast: (message: string) => void;
  onMutation: <M extends RpcMethod>(method: M, input: RpcInput<M>, key?: string) => Promise<unknown>;
  pending: PendingMap;
};

/**
 * Where the card sits on the canvas. The card element itself rides inside its note's frontend shell, which moves to the
 * expanded geometry the moment the note opens, so its rectangle would already be the whole screen; the canvas anchor
 * never moves with the shell.
 */
export function useNoteDetailController({
  noteId, showState, open, initialSection, selectedRunId, statePath,
  notes, schedules, runs, onClose, onExitExpanded, onExited, onStow, onToast, onMutation,
}: NoteDetailModalProps) {
  const noteFromSnapshot = notes.find((note) => note.id === noteId);
  const surfaceNavigation = useContext(SurfaceNavigationContext);
  const noteNavigation = useContext(NoteNavigation);
  const readFocus = useCallback(() => noteNavigation?.focus.get(noteId), [noteNavigation, noteId]);
  const subscribeFocus = useCallback((listener: () => void) => noteNavigation?.focus.subscribe(listener) ?? (() => {}), [noteNavigation]);
  const focus = useSyncExternalStore(subscribeFocus, readFocus, readFocus);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const backdropGesture = useRef(new BackdropGesture());
  const previousFocus = useRef<HTMLElement | null>(null);
  // A non-modal dialog stays below workbench chrome. Only held surfaces survive
  // closing; the surface pool releases ordinary views.
  const [presented, setPresented] = useState(open);
  // The resident compact document first hands its paint to the flight shell.
  // Only then may the same iframe reflow at its expanded destination.
  const [frontendPresented, setFrontendPresented] = useState(false);
  const exited = useRef(onExited); exited.current = onExited;
  const motionRef = useRef<DetailMotion | undefined>(undefined);
  const renderer = useDesktopRenderer();
  const dismissRef = useRef<() => void>(() => {});
  const noteIdRef = useRef(noteId); noteIdRef.current = noteId;
  const openRef = useRef(open); openRef.current = open;
  const pullGuardFrame = useRef(0);
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const layer = dialog.parentElement!;
    const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? true;
    const motion = motionRef.current ??= renderer?.createDetailMotion?.(noteIdRef.current, layer, { reducedMotion, dismiss: () => dismissRef.current() })
      ?? new NoteExpandMotion(layer, reducedMotion);
    if (open) {
      layer.hidden = false;
      setPresented(true);
      if (!dialog.open) previousFocus.current = showNoteDetail(dialog);
      motion.go(true, undefined, () => setFrontendPresented(true));
      return;
    }
    if (dialog.open) {
      motion.go(false, () => {
        dialog.close();
        setPresented(false);
        setFrontendPresented(false);
        restoreNoteDetailFocus(dialog, previousFocus.current);
        exited.current?.(noteIdRef.current);
      });
    }
  }, [open]);
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    return () => {
      cancelAnimationFrame(pullGuardFrame.current); pullGuardFrame.current = 0;
      const motion = motionRef.current;
      motion?.dispose();
      if (!dialog) return;
      dialog.close();
      restoreNoteDetailFocus(dialog, previousFocus.current);
    };
  }, []);
  const [navigation, navigate] = useReducer(detailNavigationReducer, { showState, initialSection, restored: surfaceNavigation?.detailView(noteId)?.navigation }, initialDetailNavigation);
  const managing = navigation.screen.kind === 'management';
  // A direct navigation supersedes a drag/rebound before the resident iframe
  // measures its newly visible slot; never measure the old translated surface.
  useLayoutEffect(() => { motionRef.current?.resetPull(); }, [navigation.screen]);
  useLayoutEffect(() => { if (open && managing && dialogRef.current) focusNoteManagement(dialogRef.current); }, [open, managing]);
  const fullscreen = navigation.presentation === 'fullscreen';
  const returnBlocked = navigation.blocked !== undefined;
  const tab = managementTab(navigation);
  const navigationRef = useRef(navigation);
  navigationRef.current = navigation;
  const [innerDialogOpen, setInnerDialogOpen] = useState(false);
  const innerDialogRef = useRef(false);
  const setInnerDialog = useCallback((value: boolean) => { innerDialogRef.current = value; setInnerDialogOpen(value); }, []);
  useLayoutEffect(() => { navigate({ type: 'reset', showState, initialSection, restored: surfaceNavigation?.detailView(noteId)?.navigation }); setInnerDialog(false); backdropGesture.current.cancel(); }, [noteId]);
  useLayoutEffect(() => { surfaceNavigation?.rememberDetailView(noteId, navigation); }, [surfaceNavigation, noteId, navigation]);
  useEffect(() => { if (!open) { navigate({ type: 'hidden' }); setInnerDialog(false); } }, [open]);
  useEffect(() => { if (open && initialSection) navigate({ type: 'open-section', tab: initialSection }); }, [open, initialSection, selectedRunId, statePath]);
  const editing = useNoteDetailEditing({ noteId, open, managing, tab, noteFromSnapshot, onMutation, onToast });
  const { detail, loading, error, draftRecoveryError, retryDraftRecovery, configDirty, setConfigDirty, contentDirty, setContentDirty, setContentSaving, saving, hasUnsavedChanges,
    stateDraft, stateError, stateRevision, changeState, codeFiles, selectedFile, setSelectedFile, codeDirty, changeCode,
    load, cancelLoad, saveState, saveCode, activateCode } = editing;
  const lifetime = useRef(0);
  useLayoutEffect(() => { lifetime.current++; return () => { lifetime.current++; }; }, [noteId]);
  const managementScroll = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = managementScroll.current;
    if (!element || !managing || !open) return;
    const top = initialSection || showState ? 0 : surfaceNavigation?.detailView(noteId)?.scroll[tab] ?? 0;
    element.scrollTo({ top, behavior: 'instant' });
    let awaitingContent = element.scrollTop < top;
    const save = () => { if (!awaitingContent) surfaceNavigation?.rememberDetailScroll(noteId, tab, element.scrollTop); };
    const interact = () => { awaitingContent = false; };
    element.addEventListener('scroll', save);
    for (const event of ['pointerdown', 'wheel', 'keydown']) element.addEventListener(event, interact, { passive: true });
    return () => {
      element.removeEventListener('scroll', save);
      for (const event of ['pointerdown', 'wheel', 'keydown']) element.removeEventListener(event, interact);
    };
  }, [surfaceNavigation, noteId, tab, managing, open, loading, initialSection, showState]);
  const currentNote = useMemo<NoteSummary>(
    () => noteFromSnapshot ? (detail ? { ...detail, ...noteFromSnapshot } : noteFromSnapshot) : detail ?? { id: noteId, title: ui("便笺"), lifecycle: "building", x: 0, y: 0 },
    [detail, noteFromSnapshot, noteId],
  );
  const liveDetail = useMemo(() => detail ? { ...detail, ...currentNote } : null, [detail, currentNote]);
  const noteSchedules = useMemo(() => schedules.filter((schedule) => !schedule.internal && schedule.noteId === noteId), [schedules, noteId]);
  const noteRuns = useMemo(() => runs.filter((run) => run.noteId === noteId), [runs, noteId]);

  const invokeAction = async (action: string, input: JsonValue) => {
    try {
      await onMutation("action.invoke", { noteId, action, input }, `invoke-action:${noteId}:${action}`);
      onToast(ui("已开始运行"));
    } catch { /* parent has surfaced the concrete error */ }
  };

  const toggleFollowUp = async () => {
    const followUp = detail?.followUp ?? currentNote.followUp ?? { enabled: currentNote.activity !== "paused" };
    const enabled = followUp.enabled !== false;
    const method = enabled ? "note.pause" : "note.resume";
    try {
      await onMutation(method, { noteId }, `${method}:${noteId}`);
      onToast(enabled ? ui("持续跟进已暂停") : ui("持续跟进已恢复"));
    } catch { /* parent has surfaced the concrete error */ }
  };

  const archive = async () => {
    if (!currentNote.archived) {
      if (loading) cancelLoad();
      onStow(currentNote);
      return;
    }
    const scope = lifetime.current;
    try {
      await onMutation("note.restore", { noteId }, `archive-note:${noteId}`);
      if (scope === lifetime.current) onClose();
    }
    catch { /* parent has surfaced the concrete error */ }
  };

  const getFrontendFrame = useNoteFrontendFrame(noteId);
  const dismissInnerDialog = useCallback(() => {
    if (!innerDialogRef.current) return false;
    const frame = getFrontendFrame() ?? dialogRef.current?.querySelector('iframe');
    if (frame?.contentWindow) {
      const url = new URL(frame.src);
      frame.contentWindow.postMessage({ bridge: 'dsh-workbench-parent', version: IFRAME_BRIDGE_VERSION, kind: 'notification', token: url.searchParams.get('token'), method: 'ui.dismissInner' }, url.origin === 'null' ? '*' : url.origin);
    }
    return true;
  }, [getFrontendFrame]);
  const performNavigation = useCallback((event: DetailNavigationEvent) => {
    const result = transitionDetailNavigation(navigationRef.current, event);
    navigationRef.current = result.state;
    navigate(event);
    if (result.effect === 'dismiss-top') dismissInnerDialog();
    else if (result.effect === 'close') {
      if (event.type === 'dismiss') (onExitExpanded ?? onClose)();
      else onClose();
    }
    return result.effect;
  }, [dismissInnerDialog, onClose, onExitExpanded]);
  const readGuards = editing.readGuards;
  const readGuard = useCallback((): NavigationGuard => ({ innerDialog: innerDialogRef.current, ...readGuards() }), [readGuards]);
  const revealedFocus = useRef<typeof focus>(undefined);
  useLayoutEffect(() => {
    if (!open || !focus?.itemId || revealedFocus.current === focus) return;
    revealedFocus.current = focus;
    performNavigation({ type: 'show-content', guard: { innerDialog: innerDialogRef.current, ...readGuards() } });
  }, [focus, open, performNavigation, readGuards]);
  const requestDismiss = useCallback(() => performNavigation({ type: 'dismiss', guard: readGuard() }), [performNavigation, readGuard]);
  dismissRef.current = requestDismiss;
  const requestClose = useCallback(() => performNavigation({ type: 'back', guard: readGuard() }), [performNavigation, readGuard]);
  const requestReturnOrigin = useCallback(() => {
    const guard = readGuard();
    if (guard.dirty || guard.saving) return performNavigation({ type: 'report-blocked', reason: guard.saving ? 'saving' : 'dirty' });
    onClose(true);
    return 'close' as const;
  }, [onClose, performNavigation, readGuard]);
  const allowExitExpanded = useCallback(() => {
    const guard = readGuard();
    if (guard.dirty || guard.saving) {
      performNavigation({ type: 'report-blocked', reason: guard.saving ? 'saving' : 'dirty' });
      return false;
    }
    return true;
  }, [performNavigation, readGuard]);
  const requestExitExpanded = useCallback(() => {
    if (!allowExitExpanded()) return 'none' as const;
    (onExitExpanded ?? onClose)();
    return 'close' as const;
  }, [allowExitExpanded, onExitExpanded, onClose]);
  const requestEscape = requestClose;
  const setManaging = (value: SetStateAction<boolean>) => performNavigation({ type: (typeof value === 'function' ? value(managing) : value) ? 'open-management' : 'show-content', guard: readGuard() });
  const setFullscreen = (value: SetStateAction<boolean>) => performNavigation({ type: (typeof value === 'function' ? value(fullscreen) : value) ? 'enter-fullscreen' : 'exit-fullscreen' });
  const setReturnBlocked = (value: SetStateAction<boolean>) => performNavigation((typeof value === 'function' ? value(returnBlocked) : value) ? { type: 'report-blocked', reason: saving ? 'saving' : 'dirty' } : { type: 'clear-blocked' });
  const setTab = (tab: ManagementTab) => performNavigation({ type: 'select-tab', tab, guard: readGuard() });
  const leaveCapability = useRef<SurfaceLeaveCapability>({ requestLeave: () => true, protected: () => false });
  leaveCapability.current = {
    readEditing: editing.readGuards,
    interactionBlocked: () => innerDialogRef.current,
    protected: () => { const guard = editing.readGuards(); return guard.dirty || guard.saving; },
    requestLeave: () => {
      const event: DetailNavigationEvent = { type: 'dismiss', guard: readGuard() };
      const result = transitionDetailNavigation(navigationRef.current, event);
      if (result.effect === 'close') return true;
      navigationRef.current = result.state;
      navigate(event);
      if (result.effect === 'dismiss-top') dismissInnerDialog();
      return false;
    },
  };
  const sharedFrontend = useNoteFrontendLeaveCapability(noteId, leaveCapability);
  useLayoutEffect(() => sharedFrontend ? undefined : surfaceNavigation?.register(noteId, {
    readEditing: () => leaveCapability.current.readEditing!(),
    interactionBlocked: () => leaveCapability.current.interactionBlocked?.() ?? false,
    requestLeave: () => leaveCapability.current.requestLeave(),
    protected: () => leaveCapability.current.protected(),
  }), [noteId, surfaceNavigation, sharedFrontend]);
  useLayoutEffect(() => { surfaceNavigation?.changed(); }, [surfaceNavigation, hasUnsavedChanges, saving, contentDirty, configDirty, codeDirty, stateDraft]);
  useEscapeBack(open, escapeLayer.detail, requestClose, dialogRef, allowExitExpanded, managing || innerDialogOpen);

  const outside = (target: EventTarget | null, layer: HTMLElement) => target === layer || target === dialogRef.current;
  const blocked = () => hasEscapeLayerAbove(escapeLayer.detail) || Boolean(document.querySelector('dialog:modal, [popover]:popover-open'));
  const mobilePull = {
    onStart: () => {
      cancelAnimationFrame(pullGuardFrame.current); pullGuardFrame.current = 0;
      return open && !blocked() && Boolean(motionRef.current?.beginPull());
    },
    onMove: ({ distance, velocity, driftX, startX }: MobilePull) => motionRef.current?.movePull(distance, velocity, driftX, startX),
    onEnd: ({ velocity, cancelled }: MobilePullEnd) => {
      const motion = motionRef.current;
      if (!motion) return;
      if (cancelled || !open || blocked() || !shouldDismissMobilePull(motion.pullDistance, velocity, dialogRef.current?.clientHeight || window.innerHeight)) {
        motion.cancelPull(velocity); return;
      }
      // Pull-down exits the expanded note directly (rather than stepping back
      // through sub-pages, management tabs or origin history), while preserving
      // inner-dialog dismissal and dirty/saving leave guards.
      if (requestDismiss() !== 'close') { motion.cancelPull(velocity); return; }
      cancelAnimationFrame(pullGuardFrame.current);
      const scope = lifetime.current;
      pullGuardFrame.current = requestAnimationFrame(() => {
        pullGuardFrame.current = 0;
        if (lifetime.current === scope && openRef.current) motion.cancelPull(velocity);
      });
    },
  };
  const backdropHandlers = {
    onPointerDownCapture: (event: PointerEvent<HTMLDivElement>) => {
      backdropGesture.current.start(event, outside(event.target, event.currentTarget), blocked());
    },
    onPointerMoveCapture: (event: PointerEvent<HTMLDivElement>) => backdropGesture.current.move(event),
    onPointerCancel: () => backdropGesture.current.cancel(),
    onPointerUp: (event: PointerEvent<HTMLDivElement>) => {
      if (backdropGesture.current.finish(event, outside(event.target, event.currentTarget), blocked())) requestDismiss();
    },
  };
  return {
    dialogRef, managementScroll, backdropHandlers, mobilePull, presented, frontendPresented,
    detail, loading, error, draftRecoveryError, retryDraftRecovery, managing, setManaging, fullscreen, setFullscreen,
    configDirty, setConfigDirty, contentDirty, setContentDirty, setContentSaving, setInnerDialog,
    returnBlocked, setReturnBlocked, tab, setTab, saving, hasUnsavedChanges,
    noteFromSnapshot, currentNote, liveDetail, noteSchedules, noteRuns,
    stateDraft, stateError, stateRevision, changeState,
    codeFiles, selectedFile, setSelectedFile, codeDirty, changeCode,
    load, saveState, saveCode, activateCode, invokeAction,
    toggleFollowUp, archive, requestClose, requestReturnOrigin, requestDismiss, requestExitExpanded, requestEscape,
  };
}
