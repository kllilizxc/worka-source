import { sendUsageEvent, UsageVisitContext, useUsageVisit } from './usage-visit';
import { usePerfJankReporter } from './perf-jank';
import { WorkspaceSectionsContext, WorkspaceSectionBoundary, WorkspaceSectionNotice } from './WorkspaceSections';
import { RenderBoundary } from './RenderBoundary';
import { PanelHeader } from './PanelChrome';
import { hostLocale, useHostLocale } from './locales';
import { ui } from './ui-copy';
import { useConnectedShell } from './connected-shell-context';
import { ConnectionExitContext } from './connection-context';
import { connectionProfileKey } from './connection-directory';
import { openConnectionConversation as navigateConnectionConversation, unreadConnectionFailureNotices } from './connection-navigation';
import { useWorkbenchClient } from './connection-context';
import { useWorkbenchRpc } from './connection-context';
import { revealReferenceSource, type ReferenceSource } from './reference-source';
import { submitReference as sendReference } from './reference-submit';
import { isSupportedImageFile, pinToDesktop, type PinToDesktopRequest } from './pin-to-desktop';
import type { ReferenceSendRequest } from '../reference-send-contract';
import { saveConversationCreation, readConversationCreation, finishConversationCreation } from './conversation-creation';
import { canReturnToHome, canReuseEmptyConversation, canvasConversations, currentHomeSessionId, desktopConversations, desktopSelectionKey, homeDesktopSelection, isHomeConversation, surfaceConversationSelection, rememberedConversationTarget, selectedDesktopConversation } from './desktop-conversation-selection';
import { useHomeConversation } from './use-home-conversation';
import { noteNavigationOrigin } from './navigation-origin';
import { SurfaceNavigationBlocked, type SurfaceNavigationIntent } from './surface-navigation';
import { ensureDesktopModel, finishDesktopModelRequest, selectedDesktopModelReady, localDesktopBridge, shouldPromptForDesktopModel, readModelSettings, requestDesktopModel, type ModelSetupStatus } from './desktop-api';
import { useSuperAgentWelcome } from './use-super-agent-welcome';
import { MobileSessionLauncher } from './MobileSessionLauncher';
import { useWorkbenchResources } from './use-workbench-resources';
import { useWorkbenchOnline } from './use-workbench-availability';
import { finishOwnerOpening, ownerOpeningHomeEnabled, ownerOpeningModelReady } from './owner-opening';
import { prewarmNativeConversationAssets } from './native-conversation-prewarm';
import { seedOpeningNoteTickets } from './preview-access';
import { getStartupState, retryStartup, subscribeStartup } from './startup-state';
import { observeNativeReadable } from './native-readable';
import { buildNativeMiniWindowSnapshot, NativeMiniWindowRelay } from './native-mini-window';
import { NativeNotificationRelay } from './native-notification-relay';
import { getNativeMiniWindowState, nativeDeviceMenu, postNativeMiniWindowSync, postNativeNotificationSync, subscribeNativeMiniWindowState, toggleNativeMiniWindow } from './native-shell';
import { syncCornerStatusInset } from './corner-status-inset';
import { useEscapeBack, escapeLayer, stepBack, registerDesktopReturn } from "./use-escape-back";
import { installSheetSwipe } from "./sheet-swipe";
import { openNotificationDestination, openSystemNotificationDestination } from './notification-navigation';
import { isLiveInputNotification } from '../notification-semantics';
import { navigateToRecord } from './note-navigation';
import { noteHref, parseWorkbenchHref } from '@dsh-workbench/runtime';
import { useWorkbenchRouting } from './use-workbench-routing';
import { conversationParentPanel, hostPagePresentation } from './host-page-presentation';
import { groupNotes } from './canvas-groups';
import { freeBubblePosition } from './bubble-placement';
import { cameraForCommand, cameraShowsBox, createCameraCommands } from './canvas-camera';
import { PinFlightOverlay, type PinFlightSpec } from './PinFlightOverlay';
import { homeReadableSession, homeUnreadNoticeIds as unreadHomeNotices, homeUnreadProjection } from './home-unread';
import type { NotificationStackEntry } from './notification-stack';
import { activityCounts, inboxNotifications } from './PendingInteractions';
import { usePresenterFailure } from './use-presenter-failure';
import { FeedbackNotice, type ToastTone } from './FeedbackNotice';
import { Activity, lazy, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  type CanvasGroup,
  type HostInterruptedConversation,
  type NoteId,
  type NoteSummary,
  type NotificationSummary,
  type SessionId,
  type SessionInteraction,
  type SessionSummary,
  type SkillConnectionSummary,
} from './api';
import { createNoteFocusStore } from "./note-focus-store";
import { createNoteActivityStore } from './note-activity-store';
import { NoteFrontendProvider } from './NoteFrontendHost';
import { DesktopBoard, DesktopRendererProvider } from './desktop/DesktopRenderer';
import { OverlayPortal } from './desktop/context';
import { NoteSplitResizeHandle } from './NoteSplitResizeHandle';
import { DesktopAppearanceContext } from './desktop-appearance-context';
import { useDesktopAppearancePreference } from './use-desktop-appearance';
import { ConversationSelectionExit, needsConversationExit, type ConversationExitPresenter } from './conversation-selection-exit';
import { ConversationSwitchInput } from './conversation-switch-input';
import { conversationIdentityKey, conversationInputKey, inputKeyFromIdentity, resolveConversationNote } from './conversation-owner';
import type { BubblePlacement, NoteActivityEntry } from './ConversationBubble';
import { CanvasStatus } from './CanvasStatus';
import { NoteRelations } from './NoteRelations';
import { DesktopMenu } from './DesktopMenu';
import { openExternalUrl } from './external-link';
import { NOTE_RUNTIME_MOBILE_VIEWPORT, waitForInitialDesktopQuiet, warmNoteRuntimeBroker } from './note-runtime-broker';
import { ConversationSwitcher, type SwitcherAnchor } from './ConversationSwitcher';
import { agentStatus } from './conversation-surface/agent-status';
import { createNoteToolsSeat, NoteToolsSeatContext } from './note-tools-seat';
import { isNewWorkbench } from './workbench-age';
import type { LibraryFilter, ActivityDetail } from './Panels';
import { useResourceValue } from './use-resource-value';
import { useSessionHistory } from './use-session-history';
import type { FailureCard } from '../run-operations';
import { BackgroundHostContext, SurfaceNavigationContext, NoteNavigation, NoteActivityContext, ResourceClientContext } from './runtime-contexts';
import { ConfirmStowDialog, DesktopBrand, LoadingShell, Topbar } from './Shell';
import { ShortcutsSheet } from './ShortcutsSheet';
import { buildPaletteItems } from './palette-items';
import { useTheme } from './themes';
import { type Anchor, type ArchiveTarget, type ConversationTarget, type DetailSection, type PanelKind } from './ui-types';
import { bubbleOrigin, noteOrigin } from './conversation-origin';
import { linkPrefill } from './link-drag';
import { useDesktops } from './use-desktops';
import { useNoteSurfaces } from './use-note-surfaces';
import { useWorkbenchMutations } from './use-workbench-mutations';
import { useWorkspaceSnapshot } from './use-workspace-snapshot';
import { useConversationBubbles } from './use-conversation-bubbles';
import {
  projectAnnotationNotes,
  projectBoardNotes,
  projectConversationConnections,
  projectConversationInteractions,
  projectConversationNotes,
  projectConversationSessions,
  projectToastSessions,
} from './desktop-projections';
import { retainRecordListIdentity } from './snapshot-identity';
import {
  errorMessage,
  failureMessage,
  normalizeRun,
  normalizeSession,
  NOTE_DEFAULT_HEIGHT,
  NOTE_DEFAULT_WIDTH,
} from './view-model';
export type { ConversationTarget } from "./ui-types";

const WorkbenchComponents = lazy(() => import('./WorkbenchComponents').then(module => ({ default: module.WorkbenchComponents })));
const NotificationToasts = lazy(() => import('./NotificationToasts').then(module => ({ default: module.NotificationToasts })));
const ModelSwitchProgress = lazy(() => import('./ModelSwitchProgress').then(module => ({ default: module.ModelSwitchProgress })));
const UpdatesControl = lazy(() => import('./UpdatesControl').then(module => ({ default: module.UpdatesControl })));
const NoteDetailModal = lazy(() => import('./NoteDetailModal').then(exports => ({ default: exports.NoteDetailModal })));
const AnnotationLayer = lazy(() => import('./AnnotationLayer').then(exports => ({ default: exports.AnnotationLayer })));
const CommandPalette = lazy(() => import('./CommandPalette').then(exports => ({ default: exports.CommandPalette })));
const SchedulesPanel = lazy(() => import('./SchedulesPanel').then(exports => ({ default: exports.SchedulesPanel })));
const SkillConnectionEditor = lazy(() => import('./SkillConnectionEditor').then(exports => ({ default: exports.SkillConnectionEditor })));
const DeleteNoteDialog = lazy(() => import('./DeleteNoteDialog').then(exports => ({ default: exports.DeleteNoteDialog })));
const SuperAgentWelcome = lazy(() => import('./SuperAgentWelcome').then(exports => ({ default: exports.SuperAgentWelcome })));
const ActivityPanel = lazy(() => import('./Panels').then(exports => ({ default: exports.ActivityPanel })));
const LibraryPanel = lazy(() => import('./Panels').then(exports => ({ default: exports.LibraryPanel })));
const RecentPanel = lazy(() => import('./Panels').then(exports => ({ default: exports.RecentPanel })));
const loadNativeConversationPanel = () => import('./NativeConversationPanel').then(module => ({ default: module.NativeConversationPanel }));
const NativeConversationPanel = lazy(loadNativeConversationPanel);

const EMPTY_SESSIONS: SessionSummary[] = [];
const EMPTY_LIST: never[] = [];
const EMPTY_GROUPS: CanvasGroup[] = [];
const DESK_HAS_SESSIONS_SENTINEL: SessionSummary = { id: '__desk_has_sessions__' };

function retainElementList<T>(previous: readonly T[] | undefined, next: T[]): T[] {
  return previous && previous.length === next.length && next.every((item, index) => Object.is(item, previous[index])) ? previous as T[] : next;
}

export function App({ initialDesktopId }: { initialDesktopId?: string } = {}) {
  const locale = useHostLocale();
  const connectedShell = useConnectedShell();
  const connectionExit = useContext(ConnectionExitContext);
  const rpc = useWorkbenchRpc();
  const client = useWorkbenchClient();
  const resources = useWorkbenchResources();
  const online = useWorkbenchOnline();
  // Unknown is distinct from off: wait for the setting before choosing a desktop session.
  const workspaceInfoView = useMemo(() => resources.queries.get<{ homeEnabled?: boolean }>('workspace.info', {}), [resources.queries]);
  const workspaceInfo = useSyncExternalStore(workspaceInfoView.subscribe, workspaceInfoView.get, workspaceInfoView.get);
  const workspaceHomeEnabled = typeof workspaceInfo.value?.homeEnabled === 'boolean' ? workspaceInfo.value.homeEnabled : undefined;
  const [homeOverride, setHomeOverride] = useState<boolean | undefined>(() => ownerOpeningHomeEnabled());
  const homeEnabled = homeOverride ?? workspaceHomeEnabled;
  const [knownHome, setKnownHome] = useState<{ desktopId: string; sessionId: string }>();
  const [homeSelectionRevision, setHomeSelectionRevision] = useState(0);
  const [homeReminder, setHomeReminder] = useState<{ sessionId: string; requestId: string }>();
  const remindHome = useCallback((sessionId: string | undefined) => {
    setHomeReminder(sessionId ? { sessionId, requestId: crypto.randomUUID() } : undefined);
  }, []);
  useEffect(() => {
    if (workspaceHomeEnabled !== undefined && workspaceHomeEnabled === homeOverride) setHomeOverride(undefined);
  }, [workspaceHomeEnabled, homeOverride]);
  useEffect(() => {
    const changed = (event: Event) => setHomeOverride((event as CustomEvent<{ enabled: boolean }>).detail.enabled);
    window.addEventListener('worka:home-setting-changed', changed);
    return () => window.removeEventListener('worka:home-setting-changed', changed);
  }, []);
  useEffect(() => {
    if (!online || homeEnabled !== undefined || workspaceInfo.value === undefined) return;
    let live = true;
    void rpc('home.settings.get', {}).then(value => { if (live) setHomeOverride(value.enabled === true); }).catch(() => { if (live) setHomeOverride(false); });
    return () => { live = false; };
  }, [online, homeEnabled, workspaceInfo.value, rpc]);
  const startup = useSyncExternalStore(subscribeStartup, getStartupState, getStartupState);
  const reconnecting = resources.reconnecting;
  useEffect(() => {
    const viewport = window.visualViewport;
    const settleTimers: Array<ReturnType<typeof setTimeout>> = [];
    const clearSettleTimers = () => { while (settleTimers.length) clearTimeout(settleTimers.pop()!); };
    const clampRootScroll = () => {
      if (window.scrollX !== 0 || window.scrollY !== 0) window.scrollTo(0, 0);
      if (document.documentElement.scrollTop !== 0) document.documentElement.scrollTop = 0;
      if (document.body.scrollTop !== 0) document.body.scrollTop = 0;
    };
    let unoccludedHeight = window.innerHeight;
    let unoccludedWidth = window.innerWidth;
    let lastViewportHeight = "";
    let lastViewportTop = "";
    const updateViewport = () => {
      if (document.hidden) return;
      clampRootScroll();
      const root = document.documentElement;
      if (root.hasAttribute("data-worka-keyboard-moving")) return;
      const zoomed = Boolean(viewport && (viewport.scale ?? 1) > 1.01);
      const visibleHeight = viewport && !zoomed ? viewport.height : window.innerHeight;
      const nextHeight = `${visibleHeight}px`;
      const nextTop = `${viewport && !zoomed ? (viewport.offsetTop ?? 0) : 0}px`;
      if (nextHeight !== lastViewportHeight) {
        lastViewportHeight = nextHeight;
        root.style.setProperty("--worka-viewport-height", nextHeight);
      }
      if (nextTop !== lastViewportTop) {
        lastViewportTop = nextTop;
        root.style.setProperty("--worka-viewport-top", nextTop);
      }
      const widthChanged = Math.abs(window.innerWidth - unoccludedWidth) > 24;
      const keyboardOpen = root.hasAttribute("data-worka-keyboard-open") || window.innerHeight - visibleHeight > 80;
      if (!keyboardOpen || widthChanged) {
        unoccludedWidth = window.innerWidth;
        unoccludedHeight = window.innerHeight;
      }
      syncCornerStatusInset(
        root,
        Math.max(window.innerHeight, unoccludedHeight),
        Math.max(window.innerWidth, unoccludedWidth),
      );
    };
    const scheduleViewportSettle = () => {
      updateViewport();
      clearSettleTimers();
      // iOS standalone WebKit can finish keyboard dismissal or fold transitions ~300ms after the last resize/focusout event.
      for (const delay of [100, 340]) settleTimers.push(setTimeout(updateViewport, delay));
    };
    updateViewport();
    viewport?.addEventListener("resize", scheduleViewportSettle);
    viewport?.addEventListener("scroll", updateViewport);
    window.addEventListener("worka:keyboard-settled", updateViewport);
    window.addEventListener("scroll", clampRootScroll, { passive: true });
    window.addEventListener("focusin", scheduleViewportSettle);
    window.addEventListener("focusout", scheduleViewportSettle);
    window.addEventListener("resize", scheduleViewportSettle);
    window.addEventListener("pageshow", scheduleViewportSettle);
    window.addEventListener("orientationchange", scheduleViewportSettle);
    document.addEventListener("visibilitychange", scheduleViewportSettle);
    return () => {
      clearSettleTimers();
      viewport?.removeEventListener("resize", scheduleViewportSettle);
      viewport?.removeEventListener("scroll", updateViewport);
      window.removeEventListener("worka:keyboard-settled", updateViewport);
      window.removeEventListener("scroll", clampRootScroll);
      window.removeEventListener("focusin", scheduleViewportSettle);
      window.removeEventListener("focusout", scheduleViewportSettle);
      window.removeEventListener("resize", scheduleViewportSettle);
      window.removeEventListener("pageshow", scheduleViewportSettle);
      window.removeEventListener("orientationchange", scheduleViewportSettle);
      document.removeEventListener("visibilitychange", scheduleViewportSettle);
    };
  }, []);
  const [noteFocus] = useState(createNoteFocusStore);
  const routeActions = useRef<ReturnType<typeof useWorkbenchRouting> | undefined>(undefined);
  const routeSessionIntent = useRef<ConversationTarget | undefined>(undefined);
  const [noteToolsSeat] = useState(createNoteToolsSeat);
  const [cameraCommands] = useState(createCameraCommands);
  useEffect(() => {
    if (!online) return;
    if (typeof window !== 'undefined' && window.__WORKBENCH__?.remoteOwner === true) {
      void rpc('profile.get', {}).then(profile => {
        if (profile?.locale) hostLocale?.setHostFallback(profile.locale);
      }).catch(() => {});
      return;
    }
    // Background recommendations use the owner computer's resolved language and timezone.
    void rpc('profile.update', { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, locale }).catch(() => {});
  }, [online, rpc, locale]);

  const [panel, setPanel] = useState<PanelKind>(null);
  const [annotationSelecting, setAnnotationSelecting] = useState(false);
  const [libraryFilter, setLibraryFilter] = useState<LibraryFilter>('all');
  const [libraryPublishTarget, setLibraryPublishTarget] = useState<string>();
  const openPublishTarget = useCallback((target: string) => {
    setLibraryPublishTarget(target);
    setLibraryFilter('all');
    setPanel('library');
  }, []);
  useEffect(() => { if (panel !== 'library') { setLibraryFilter('all'); setLibraryPublishTarget(undefined); } }, [panel]);
  const [conversation, setConversation] = useState<ConversationTarget | null>(null);
  // User focus is transient: never persist or replay it with a restored target.
  const [composerFocusIntent, setComposerFocusIntent] = useState<{ target: ConversationTarget; requestId: string; text?: string }>();
  const [conversationExpandIntent, setConversationExpandIntent] = useState<{ target: ConversationTarget; requestId: string; anchor?: Anchor }>();
  const conversationRef = useRef(conversation);
  conversationRef.current = conversation;
  const switchInput = useRef<ConversationSwitchInput | null>(null);
  if (!switchInput.current) switchInput.current = new ConversationSwitchInput(document);
  const selectionExit = useRef<ConversationSelectionExit | null>(null);
  if (!selectionExit.current) selectionExit.current = new ConversationSelectionExit(owner =>
    switchInput.current?.select(inputKeyFromIdentity(owner), document.querySelector<HTMLIFrameElement>('.native-conversation-frame-wrap iframe'), false, owner));
  const pendingNoteGuard = useRef<{ noteId: string; release: () => void; abort: () => void; timer: ReturnType<typeof setTimeout> } | undefined>(undefined);
  const releaseNoteGuard = () => {
    const pending = pendingNoteGuard.current;
    pendingNoteGuard.current = undefined;
    if (pending) { clearTimeout(pending.timer); pending.release(); }
  };
  const registerConversationExit = useCallback((presenter?: ConversationExitPresenter) => {
    if (!presenter) switchInput.current?.park();
    selectionExit.current?.setPresenter(presenter);
  }, []);
  const conversationKey = conversationIdentityKey;
  const requestConversation = useCallback((target: ConversationTarget | null, commit: () => boolean | void) => {
    const currentTarget = conversationRef.current;
    const current = conversationKey(currentTarget), next = conversationKey(target);
    const currentInput = conversationInputKey(currentTarget), nextInput = conversationInputKey(target);
    const frame = document.querySelector<HTMLIFrameElement>('.native-conversation-frame-wrap iframe');
    switchInput.current!.rememberGesture(next, frame);
    // A sequential exit belongs to note entry/return only. Bubble changes and
    // same-conversation presentation changes keep their live composer in place.
    if (!needsConversationExit(selectionExit.current!.active, currentTarget, target)) {
      if (selectionExit.current!.available) switchInput.current!.commitDirect(currentInput, nextInput, frame, commit, next);
      else commit();
      return;
    }
    if (selectionExit.current!.available && current && (selectionExit.current!.active || current !== next)) {
      switchInput.current!.select(nextInput, frame, false, next);
    }
    selectionExit.current!.request(current, next, commit);
    // The real exit now owns the guard. Its hold is acquired before the
    // provisional hold is released, even for an immediately bound iframe.
    if (target?.noteId && pendingNoteGuard.current?.noteId === target.noteId) releaseNoteGuard();
  }, []);
  useEffect(() => () => { releaseNoteGuard(); selectionExit.current?.cancel(); switchInput.current?.park(); }, []);
  const expandConversation = useCallback((anchor?: Anchor) => {
    const target = conversationRef.current;
    if (target) setConversationExpandIntent({ target, requestId: crypto.randomUUID(), anchor });
  }, []);
  const surfaceConversations = useRef(new Map<string, ConversationTarget | null>());
  const selectionSurface = useRef<string | undefined>(undefined);
  const [, setSelectionSurfaceRevision] = useState(0);
  const requestedSelectionSurface = useRef<string | undefined>(undefined);
  const emptyConversation = useRef<{ target: ConversationTarget | null; sessionId: string; empty: boolean } | undefined>(undefined);
  const handleDraftState = useCallback((owner: ConversationTarget | null, state: { sessionId: string; empty: boolean }) => {
    if (conversationRef.current !== owner) return;
    emptyConversation.current = { ...state, target: owner };
  }, []);
  const pendingCreation = useRef<ConversationTarget | null>(null);
  const pendingBubbleSeat = useRef<{ target: ConversationTarget; position: Anchor } | undefined>(undefined);
  const repositionSessionBubbleRef = useRef<((sessionId: SessionId, position: Anchor) => void) | undefined>(undefined);
  const [composingBubbleTarget, setComposingBubbleTarget] = useState<ConversationTarget | null>(null);
  const [activeSessionId, setActiveSessionId] = useState<SessionId>();
  const [readingSession, setReadingSession] = useState<{ sessionId?: SessionId; receipt?: string }>({});
  // Opening a session can await a lookup. Check what is readable at admission.
  const readingSessionIdRef = useRef<SessionId | undefined>(undefined);
  const setReadableSessionId = useCallback((sessionId?: SessionId, receipt?: string) => {
    readingSessionIdRef.current = sessionId;
    setReadingSession(previous => previous.sessionId === sessionId && previous.receipt === receipt ? previous : { sessionId, receipt });
  }, []);
  const [phoneComposerIdle, setPhoneComposerIdle] = useState(false);
  const [boundSessionId, setBoundSessionId] = useState<SessionId>();
  const handleSessionOpened = useCallback((owner: ConversationTarget | null, id: SessionId) => {
    if (conversationRef.current !== owner) return;
    const seat = pendingBubbleSeat.current?.target === owner ? pendingBubbleSeat.current.position : undefined;
    if (pendingBubbleSeat.current?.target === owner) pendingBubbleSeat.current = undefined;
    setActiveSessionId(id); setBoundSessionId(id); pendingCreation.current = null;
    const opened = conversationRef.current;
    if (opened && routeSessionIntent.current === opened) routeActions.current?.sessionOpened(id);
    if (opened?.desktopId && opened.creationRequestId === `home:${opened.desktopId}`) {
      setKnownHome(previous => previous && previous.desktopId === opened.desktopId && previous.sessionId ? previous : { desktopId: opened.desktopId!, sessionId: id });
    }
    if (opened?.creationRequestId && opened.desktopId && !opened.noteId) {
      try {
        const profile = connectionProfileKey(client);
        localStorage.setItem(desktopSelectionKey(profile, opened.desktopId), id);
        finishConversationCreation(localStorage, profile, opened.desktopId, opened.creationRequestId);
      } catch { /* Keep the durable creation request for a future recovery attempt. */ }
    }
    // Resolve only the current presentation. Do not change the target object:
    // its identity owns the native handshake generation.
    if (selectionSurface.current && opened) surfaceConversations.current.set(selectionSurface.current, rememberedConversationTarget(seat ? { ...opened, canvasPosition: seat } : opened, id));
    if (seat) repositionSessionBubbleRef.current?.(id, seat);
  }, []);
  const [connectionFocusNoteId, setConnectionFocusNoteId] = useState<NoteId | null>(null);
  const [connectionListNoteId, setConnectionListNoteId] = useState<NoteId | null>(null);
  const [connectionEditorId, setConnectionEditorId] = useState<string | null>(null);
  /**
   * Detail-controller ownership. The shared frontend host keeps each note
   * iframe independent of this list: closing returns it to its compact slot.
   * Cross-desktop hidden details remain bounded by background holds/guards.
   */
  const [recentNoteIds, setRecentNoteIds] = useState<string[]>([]);
  const surfaceState = useNoteSurfaces(noteId => {
    setRecentNoteIds(prev => [noteId, ...prev.filter(id => id !== noteId)].slice(0, 16));
    if (!document.hidden) void sendUsageEvent(client, desktop.currentId(), 'note.opened', noteId, crypto.randomUUID());
  });
  const { surfaces, backgroundHost, openDetail, exitDetail, releaseDetail, forceReleaseDetail, setDetailNoteId, heldNotes, navigation: surfaceNavigation } = surfaceState;
  /**
   * Opening note details for a specific section (the conversation list in the
   * 便笺对话 panel) is a one-shot intent: it only applies to the surface it
   * opened and is dropped when that detail closes.
   */
  const [activityDetail, setActivityDetail] = useState<ActivityDetail>();
  useEffect(() => {
    if (panel !== 'activity' && conversationParentPanel(routeActions.current?.history.getSnapshot().href ?? '/') !== 'activity') setActivityDetail(undefined);
  }, [panel]);
  const [detailSection, setDetailSection] = useState<{ noteId: NoteId; tab: DetailSection; runId?: string; statePath?: string } | null>(null);
  const desktop = useDesktops({
    initialDesktopId,
    onRememberDesktop: id => routeActions.current?.rememberDesktop(id),
    flush: () => saves.flush(),
    save: (key, save) => saves.enqueue(key, save),
    navigation: surfaceNavigation,
    onSwitch: (id, intent) => {
    if (!surfaceState.switchDesktop(workspace.current()?.notes ?? [], intent)) return false;
    routeActions.current?.desktopSwitched(id);
    pendingCreation.current = null;
    pendingBubbleSeat.current = undefined;
    setComposingBubbleTarget(null);
    selectionExit.current?.cancel(); switchInput.current?.park(); requestedSelectionSurface.current = undefined;
    setConversation(null);setPanel(null);setSearchQuery('');setConnectionEditorId(null);setConnectionListNoteId(null);setConnectionFocusNoteId(null);setDrawMode(false);setDrawRect(null);
    workspace.reset(id);
    },
  }, resources.queries);
  const { desktops, desktopId, desktopReady, backgroundRuns, backgroundNotes, cameraStore, setCamera, reloadDesktops, switchDesktop, ensureDesktop, setDesktopError } = desktop;
  const currentDesktop = desktops.find(item => item.id === desktopId);
  const appearancePreference = useDesktopAppearancePreference(desktopId, currentDesktop, desktop.saveDesktopAppearance);
  const homeSessionId = homeEnabled ? currentHomeSessionId(desktopId, currentDesktop?.homeSessionId, knownHome) : undefined;
  useEffect(() => { if (desktopId) resources.persistence?.protectDesktop(desktopId); }, [desktopId, resources.persistence]);

  const connectionsStorageKey = `workbench:connections:${client.transport.connectionId === 'local' ? window.__WORKBENCH__?.cwd ?? location.pathname : connectionProfileKey(client)}:${desktopId}`;
  const [showAllConnections, setShowAllConnections] = useState(() => {
    try { return localStorage.getItem(connectionsStorageKey) === "all"; }
    catch { return false; }
  });
  useEffect(() => {
    try { localStorage.setItem(connectionsStorageKey, showAllConnections ? "all" : "focus"); }
    catch { /* Storage restrictions must not prevent toggling the connections. */ }
  }, [connectionsStorageKey, showAllConnections]);
  const [drawMode, setDrawMode] = useState(false);
  const [drawRect, setDrawRect] = useState<CanvasGroup | null>(null);
  const changeAnnotationSelecting = useCallback((value: boolean) => {
    if (value) { setDrawMode(false); setDrawRect(null); }
    setAnnotationSelecting(value);
  }, []);
  const [searchOpen, setSearchOpen] = useState(false);
  /** A full-screen note covers the canvas; camera shortcuts then do nothing. */
  const canvasCoveredRef = useRef(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const theme = useTheme();
  const [archiveTarget, setArchiveTarget] = useState<ArchiveTarget | null>(null);
  const [noteToDelete, setNoteToDelete] = useState<NoteSummary | null>(null);
  const presenterFailure = usePresenterFailure();
  const [toast, setToast] = useState<{ message: string; tone: ToastTone; undoLabel?: string; onUndo?: () => void } | null>(null);
  /** Section revisions of the held snapshot; the host answers with what moved. */
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const undoGroupDeleteRef = useRef<(() => void) | null>(null);

  const showToast = useCallback((message: string, options: { tone?: ToastTone; action?: { label: string; onUndo: () => void } } = {}) => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    const tone = options.tone ?? 'success';
    setToast({ message, tone, ...(options.action ? { undoLabel: options.action.label, onUndo: options.action.onUndo } : {}) });
    // A problem stays long enough to read twice; it can also be dismissed.
    toastTimer.current = setTimeout(() => {
      setToast(null);
      undoGroupDeleteRef.current = null;
    }, tone === 'warning' ? 9000 : 5500);
  }, []);
  /** A failure toast. With a lead, says what happened first and why second. */
  const showError = useCallback((cause: unknown, lead?: string) => {
    showToast(lead ? failureMessage(lead, cause) : errorMessage(cause), { tone: 'warning' });
  }, [showToast]);

  const bridge = localDesktopBridge(client);
  const [modelStatus, setModelStatus] = useState<{ status: ModelSetupStatus; ready: boolean; revision: number }>();
  const [modelSettingsRequest, setModelSettingsRequest] = useState(0);
  const modelStatusGeneration = useRef(0);
  useEffect(() => {
    setModelStatus(undefined);
    return () => finishDesktopModelRequest(false);
  }, [client, bridge]);
  const refreshModelSettings = useCallback(() => {
    if (!online) return;
    const revision = ++modelStatusGeneration.current;
    void readModelSettings(client).then(status => {
      if (revision !== modelStatusGeneration.current) return;
      setModelStatus({ status, ready: selectedDesktopModelReady(status), revision });
    }).catch(cause => {
      if (bridge && revision === modelStatusGeneration.current) showError(cause);
    });
  }, [bridge, client, online, showError]);
  useEffect(() => {
    if (desktopReady && desktopId) refreshModelSettings();
    return () => { modelStatusGeneration.current++; };
  }, [desktopReady, desktopId, refreshModelSettings]);
  const openModelSettings = useCallback(() => setModelSettingsRequest(value => value + 1), []);
  const modelSettingsClosed = useCallback(() => {
    if (bridge && modelStatus?.status.firstLocalModelSetupPending) {
      void bridge.call('entry.modelSetupFinished').catch(showError).finally(refreshModelSettings);
    } else refreshModelSettings();
  }, [bridge, modelStatus?.status.firstLocalModelSetupPending, refreshModelSettings, showError]);

  const workspace = useWorkspaceSnapshot(desktopId, desktopReady, showError, resources, activeSessionId);
  const { snapshot, refresh, retrySection, loading, loadError: snapshotError, setLoadError, queries, patchNoteLocal, patchGroupLocal, patchSessionsLocal, sessionLayouts, settleLayouts, noteLayouts, groupLayouts } = workspace;
  const previousHomeUnreadNoticeIdsRef = useRef<string[]>([]);
  const homeUnreadNoticeIds = useMemo(() => {
    const next = unreadHomeNotices(snapshot?.notifications, homeSessionId);
    const retained = retainElementList(previousHomeUnreadNoticeIdsRef.current, next);
    previousHomeUnreadNoticeIdsRef.current = retained;
    return retained;
  }, [snapshot?.notifications, homeSessionId]);
  const homeUnread = homeUnreadProjection(snapshot?.sessions?.find(session => session.id === homeSessionId), homeUnreadNoticeIds);
  const readableSessionId = homeReadableSession(readingSession, homeSessionId, homeUnread) as SessionId | undefined;
  useLayoutEffect(() => {
    const input = switchInput.current!;
    input.setBubbleOwnerResolver(sessionId => {
      const current = workspace.current();
      const session = current?.sessions?.find(item => item.id === sessionId);
      if (!session) return undefined;
      // Match openConversation's session-to-note resolution. The worker
      // remains responsible for accepting the tap; only input is staged here.
      const note = resolveConversationNote(current?.notes, undefined, session.noteId, sessionId);
      return conversationInputKey({ desktopId, sessionId, noteId: note?.id });
    });
    return () => input.setBubbleOwnerResolver();
  }, [desktopId, workspace.current]);
  const readableDesktop = snapshot?.desktopId;
  useLayoutEffect(() => {
    if (!readableDesktop) return;
    const seededTickets = seedOpeningNoteTickets() > 0;
    const finishedOpening = finishOwnerOpening();
    if (!finishedOpening && !seededTickets) return;
    const runtimeVersion = window.__WORKBENCH__?.noteRuntimeVersion;
    if (!runtimeVersion) return;
    if (window.matchMedia?.(NOTE_RUNTIME_MOBILE_VIEWPORT)?.matches) {
      let warmed = false;
      let timer: number | undefined;
      let idleId: number | undefined;
      const triggerWarm = () => {
        if (warmed) return;
        warmed = true;
        window.removeEventListener('pointerdown', onPointerDown, true);
        void warmNoteRuntimeBroker(runtimeVersion);
      };
      const onPointerDown = (event: PointerEvent) => {
        if ((event.target as Element | null)?.closest?.('.note-card, .desktop-picture-input')) triggerWarm();
      };
      window.addEventListener('pointerdown', onPointerDown, true);
      timer = window.setTimeout(() => {
        void waitForInitialDesktopQuiet(6_000).then(() => {
          if (warmed) return;
          if (typeof window.requestIdleCallback === 'function') {
            idleId = window.requestIdleCallback(triggerWarm, { timeout: 3_000 });
          } else {
            triggerWarm();
          }
        }, () => {});
      }, 8_000);
      return () => {
        warmed = true;
        window.removeEventListener('pointerdown', onPointerDown, true);
        if (timer !== undefined) window.clearTimeout(timer);
        if (idleId !== undefined && typeof window.cancelIdleCallback === 'function') window.cancelIdleCallback(idleId);
      };
    }
    void warmNoteRuntimeBroker(runtimeVersion);
  }, [readableDesktop]);
  const [noteActivityStore] = useState(createNoteActivityStore);
  useLayoutEffect(() => { noteActivityStore.publish(snapshot?.notes ?? []); }, [noteActivityStore, snapshot?.notes]);
  const loadError = snapshotError ?? desktop.desktopError;
  const { pending, callMutation, saveLayoutBatch, saves } = useWorkbenchMutations(showError);
  useEffect(() => connectedShell?.registerNavigation({ switchDesktop, cancel: () => surfaceNavigation.cancel(), currentDesktop: desktop.currentId, resume: () => connectionExit?.resume(),
    async beforeLeave() {
      const intent = surfaceNavigation.begin({ kind: 'desktop', id: 'connection-switch' });
      if (!surfaceNavigation.admit(intent) || surfaceNavigation.editingSnapshot().length) throw new SurfaceNavigationBlocked();
      await saves.flush();
      if (!surfaceNavigation.admit(intent)) throw new SurfaceNavigationBlocked();
      await connectionExit?.checkpoint();
      if (!surfaceNavigation.admit(intent) || surfaceNavigation.editingSnapshot().length) { if (surfaceNavigation.current(intent)) connectionExit?.resume(); throw new SurfaceNavigationBlocked(); }
    },
  }), [connectedShell, switchDesktop, connectionExit, surfaceNavigation, saves]);


  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const active = document.activeElement;
      const isInput = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement || (active as HTMLElement)?.isContentEditable;

      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z" && !event.shiftKey) {
        if (!isInput && undoGroupDeleteRef.current) {
          event.preventDefault();
          undoGroupDeleteRef.current();
          return;
        }
      }

      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && (event.key === "[" || event.key === "]")) {
        const delta = event.key === "[" ? -1 : 1;
        if (routeActions.current?.history.step(delta)) {
          event.preventDefault();
          return;
        }
        if (delta === -1 && !isInput) {
          event.preventDefault();
          stepBack();
          return;
        }
      }

      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setSearchOpen((prev) => !prev);
        return;
      }
      if (event.key === "?" && !isInput && !searchOpen) {
        event.preventDefault();
        setShortcutsOpen(open => !open);
        return;
      }
      if (event.key === "/" && !searchOpen) {
        if (!isInput) {
          event.preventDefault();
          setSearchOpen(true);
        }
      }
      // ⇧1 frames every note, as in most canvas tools; only while the canvas itself is in front.
      if (event.code === "Digit1" && event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey && !isInput && !searchOpen && !canvasCoveredRef.current) {
        event.preventDefault();
        cameraCommands.run({ kind: "fit" });
      }
    };
    window.addEventListener("keydown", handleKeyDown);

    // Cmd/Ctrl + '+', '-', '0' zoom the canvas instead of the browser page.
    const handleGlobalKeyZoom = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
      const zoom = event.key === "=" || event.key === "+" ? 1.2 : event.key === "-" || event.key === "_" ? 1 / 1.2 : event.key === "0" ? 0 : undefined;
      if (zoom === undefined) return;
      event.preventDefault();
      if (canvasCoveredRef.current) return;
      cameraCommands.run(zoom === 0 ? { kind: "actual-size" } : { kind: "zoom", factor: zoom });
    };
    window.addEventListener("keydown", handleGlobalKeyZoom);

    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keydown", handleGlobalKeyZoom);
    };
  }, [searchOpen]);

  const liveOriginState = useRef({ surfaces, panel, activityDetail, homeSessionId, backgroundNotes });
  liveOriginState.current = { surfaces, panel, activityDetail, homeSessionId, backgroundNotes };
  const snapshotOriginBeforeNote = useCallback((noteId: string, targetDesktopId?: string, userInitiated = true, sourceSessionId?: string) => noteNavigationOrigin({
    ...liveOriginState.current, desktopId: desktop.currentId(), notes: workspace.current()?.notes ?? [],
  }, { noteId, desktopId: targetDesktopId, userInitiated, sourceSessionId }), []);

  useEscapeBack(panel !== null, panel === 'activity' && activityDetail?.kind === 'run' ? escapeLayer.detail : escapeLayer.panel, () => {
    if (panel === 'activity' && activityDetail?.kind === 'run') void routeActions.current?.navigate('/').catch(showError);
    else setPanel(null);
  }, undefined, () => setPanel(null));
  // A swipe down puts a phone sheet away: one step back, like Escape and Back.
  useEffect(() => installSheetSwipe(stepBack, () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false), []);
  // A toolbar panel is a glance: touching the canvas puts it away, like any popover.
  useEffect(() => {
    if (!panel) return;
    const away = (event: PointerEvent) => { if (event.target instanceof Element && event.target.closest(".canvas-board")) setPanel(null); };
    document.addEventListener("pointerdown", away, true);
    return () => document.removeEventListener("pointerdown", away, true);
  }, [panel]);
  useEscapeBack(connectionFocusNoteId !== null, escapeLayer.canvas, () => setConnectionFocusNoteId(null));

  const locateDesktopNote=useCallback(async(id:string, existingIntent?:SurfaceNavigationIntent, commitRoute = true, sourceSessionId?:string)=>{
    const intent = existingIntent ?? surfaceNavigation.begin({ kind: "note", id });
    if (!surfaceNavigation.admit(intent)) throw new SurfaceNavigationBlocked();
    const note=liveOriginState.current.backgroundNotes.find(n=>n.id===id)??(await rpc('desktop.background',{})).notes.find(n=>n.id===id);
    if (!note) throw new Error(ui("找不到目标便笺"));
    const origin = commitRoute ? snapshotOriginBeforeNote(id, note.desktopId, true, sourceSessionId) : undefined;
    if(note?.desktopId&&note.desktopId!==desktop.currentId())await switchDesktop(note.desktopId, intent);
    if (!openDetail(id, false, intent)) throw new SurfaceNavigationBlocked();
    if (commitRoute) routeActions.current?.showNote(id, { origin });
  },[rpc,switchDesktop,openDetail,surfaceNavigation,snapshotOriginBeforeNote]);
  useEffect(()=>{
    const archived=new Set(desktops.filter(d=>d.archived).map(d=>d.id));
    for(const n of backgroundNotes)if(n.desktopId&&archived.has(n.desktopId))releaseDetail(n.id);
    if(archived.has(desktop.currentId()))void switchDesktop(desktops.find(d=>!d.archived)?.id??'').catch(e=>showError(e));
  },[desktops,backgroundNotes,releaseDetail,switchDesktop,showToast]);
  const backgroundMenuKey = useMemo(() => JSON.stringify(surfaces.filter(s => !s.open).map(surface => {
    const note = backgroundNotes.find(note => note.id === surface.noteId);
    return { noteId: surface.noteId, name: note?.name ?? surface.noteId, desktopName: desktops.find(desktop => desktop.id === note?.desktopId)?.name };
  })), [surfaces, backgroundNotes, desktops]);
  const runningMenuKey = useMemo(() => JSON.stringify(backgroundRuns.filter(r => r.noteId).map(r => ({
    id: r.id,
    noteId: r.noteId!,
    name: backgroundNotes.find(n => n.id === r.noteId)?.name ?? r.id,
  }))), [backgroundRuns, backgroundNotes]);
  const [setupDesktopId,setSetupDesktopId]=useState<string>();
  const [importSetup,setImportSetup]=useState<{desktopId:string;sessionId:string}>();
  const onDesktopImported=useCallback((result:import('../desktop-template').DesktopImportResult)=>{
    const ids=result.setupSessionIds??[];
    if(ids.length===1&&!result.warnings?.length&&!result.skipped?.length)
      setImportSetup({desktopId:result.id,sessionId:ids[0]!});
    else setSetupDesktopId(result.id);
  },[]);
  const [marketDesktopImport, setMarketDesktopImport] = useState<{id: string; url: string; review?: string; path?:string}>();
  const handleMarketImportStarted = useCallback(() => setMarketDesktopImport(undefined), []);
  const handleDesktopSetupShown = useCallback(() => setSetupDesktopId(undefined), []);
  const handleDesktopMenuSetup = useCallback(async (id: string) => {
    await locateDesktopNote(id);
    setDetailSection({ noteId: id, tab: "setup" });
  }, [locateDesktopNote]);
  const handlePublishDesktop = useCallback((id: string) => openPublishTarget('desktop:' + id), [openPublishTarget]);
  const handlePublishMascot = useCallback((packId: string) => openPublishTarget('mascot:' + packId), [openPublishTarget]);
  const backgroundMenuItems = useMemo(() => JSON.parse(backgroundMenuKey), [backgroundMenuKey]);
  const runningMenuItems = useMemo(() => JSON.parse(runningMenuKey), [runningMenuKey]);
  const desktopMenu = useMemo(() => <DesktopMenu importSource={marketDesktopImport} onImportStarted={handleMarketImportStarted} setupDesktopId={setupDesktopId} onImported={onDesktopImported} onSetupShown={handleDesktopSetupShown} onPublishDesktop={handlePublishDesktop} desktops={desktops} currentId={desktopId} onSelect={switchDesktop} onReload={reloadDesktops}
    background={backgroundMenuItems}
    running={runningMenuItems}
    onRelease={releaseDetail} onLocate={locateDesktopNote} onSetup={handleDesktopMenuSetup}/>, [marketDesktopImport, handleMarketImportStarted, setupDesktopId, onDesktopImported, handleDesktopSetupShown, handlePublishDesktop, desktops, desktopId, switchDesktop, reloadDesktops, backgroundMenuItems, runningMenuItems, releaseDetail, locateDesktopNote, handleDesktopMenuSetup]);


  const moveNote = useCallback(
    async (note: NoteSummary, x: number, y: number) => {
      const patch = { x, y, zIndex: Date.now() };
      noteLayouts.current.set(note.id, patch);
      patchNoteLocal(note.id, patch);
      try {
        await callMutation("note.updateLayout", { noteId: note.id, ...patch }, `move-note:${note.id}`);
      } catch {
        // The mutation reports the error.
      } finally {
        if (noteLayouts.current.get(note.id) === patch) {
          noteLayouts.current.delete(note.id);
          await refresh("event");
        }
      }
    },
    [callMutation, patchNoteLocal, refresh],
  );

  const stowNote = useCallback((note: NoteSummary) => {
    setArchiveTarget({kind: 'note', noteId: note.id, title: note.title});
  }, []);

  const confirmStow = useCallback(async (target: ArchiveTarget) => {
    await saves.flush();
    if (target.kind === 'note') {
      await callMutation('note.archive', {noteId: target.noteId}, `stow:${target.noteId}`);
      forceReleaseDetail(target.noteId);
    } else {
      await callMutation('component.settings', {componentId: target.componentId, enabled: false}, `stow-component:${target.componentId}`);
    }
    setArchiveTarget(null);
    showToast(ui('已收起，后台工作已暂停'));
  }, [callMutation, saves, showToast, forceReleaseDetail]);

  const confirmDeleteNote = async (note: NoteSummary) => {
    await saves.flush();
    await callMutation('note.delete', { noteId: note.id }, `delete:${note.id}`);
    forceReleaseDetail(note.id);
    heldNotes.current.delete(note.id);
    const pending = selectionExit.current?.destination;
    const pendingNote = pending ? (JSON.parse(pending) as [string | null, string | null])[1] : undefined;
    if (conversationRef.current?.noteId === note.id || pendingNote === note.id) {
      selectionExit.current?.cancel(); switchInput.current?.park(); requestedSelectionSurface.current = undefined;
    }
    setConversation(current => current?.noteId === note.id ? null : current);
    setConnectionFocusNoteId(current => current === note.id ? null : current);
    await refresh('event');
    showToast(ui("已删除“{p0}”", { p0: note.title }));
  };

  const moveGroup = useCallback(
    async (group: CanvasGroup, x: number, y: number, dx: number, dy: number, bubbles: BubblePlacement[]) => {
      const snapshotNotes = workspace.current()?.notes ?? [];
      const notes = groupNotes(group, snapshotNotes);
      const patch = { x, y, zIndex: Date.now() };
      groupLayouts.current.set(group.id, patch);
      patchGroupLocal(group.id, patch);
      const members = notes.map(note => ({ note, patch: { x: note.x + dx, y: note.y + dy } }));
      members.forEach(({ note, patch }) => {
        noteLayouts.current.set(note.id, patch);
        patchNoteLocal(note.id, patch);
      });
      const chats = bubbles.map(session => ({ session, patch: { canvasPosition: { x: session.canvasPosition!.x + dx, y: session.canvasPosition!.y + dy } } }));
      patchSessionsLocal(new Map(chats.map(({ session, patch }) => [session.id, patch])));
      try {
        await saveLayoutBatch([
          { kind: "group", input: { id: group.id, x, y } },
          ...chats.map(({ session, patch }) => ({ kind: "session" as const, input: { sessionId: session.id, ...patch } })),
          ...members.map(({ note, patch }) => ({ kind: "note" as const, input: { noteId: note.id, ...patch, groupId: group.id } })),
        ]);
      } catch { /* The mutation reports the error. */
      } finally {
        await Promise.all([refresh("event"), retrySection("groups"), retrySection("sessions")]);
        chats.forEach(({ session, patch }) => {
          if (sessionLayouts.current.get(session.id) === patch) sessionLayouts.current.delete(session.id);
        });
        if (groupLayouts.current.get(group.id) === patch) groupLayouts.current.delete(group.id);
        members.forEach(({ note, patch }) => {
          if (noteLayouts.current.get(note.id) === patch) noteLayouts.current.delete(note.id);
        });
        // Publish the freshly cached snapshot without issuing a second round of reads.
        settleLayouts.current();
      }
    },
    [saveLayoutBatch, patchGroupLocal, patchNoteLocal, patchSessionsLocal, sessionLayouts, settleLayouts, refresh, retrySection],
  );

  const resizeGroup = useCallback(async (group: CanvasGroup, width: number, height: number) => {
    const patch = { width, height };
    groupLayouts.current.set(group.id, patch);
    patchGroupLocal(group.id, patch);
    try {
      await callMutation("canvas.group.update", { id: group.id, width, height }, `resize-group:${group.id}`);
    } catch {
      // The mutation reports the error.
    } finally {
      if (groupLayouts.current.get(group.id) === patch) {
        groupLayouts.current.delete(group.id);
        await Promise.all([refresh("event"), retrySection("groups")]);
      }
    }
  }, [callMutation, patchGroupLocal, refresh, retrySection]);

  const closeRelations = useCallback(() => { setConnectionListNoteId(null); setConnectionFocusNoteId(null); }, []);
  const connectionListNoteIdRef = useRef(connectionListNoteId);
  connectionListNoteIdRef.current = connectionListNoteId;
  const selectConnections = useCallback((noteId: NoteId) => {
    const closing = connectionListNoteIdRef.current === noteId;
    setConnectionListNoteId(closing ? null : noteId);
    setConnectionFocusNoteId(closing ? null : noteId);
    setConnectionEditorId(null);
  }, []);

  /**
   * The one way to open the conversation window: blank canvas, note cards, note
   * details, drag-to-link, notifications, components, and the activity cards all
   * come through here. `context` says what the conversation is about and reaches
   * the agent through session.prepare; `prefill` waits in the input unsent.
   * Without an anchor the window opens at the right edge of the desk.
   */
  const openHomeCanonicalRef = useRef<((anchor?: Anchor, onAccepted?: () => void) => boolean) | undefined>(undefined);
  const updateSessionPresentation = useCallback(async (sessionId: SessionId, canvasPosition: Anchor | null) => {
    try {
      await callMutation('session.presentation', { sessionId, canvasPosition }, `move-bubble:${sessionId}`);
    } catch { /* callMutation reports the failure */ }
    await retrySection('sessions');
  }, [callMutation, retrySection]);
  const repositionSessionBubble = useCallback((sessionId: SessionId, position: Anchor) => {
    const patch = { canvasPosition: position };
    patchSessionsLocal(new Map([[sessionId, patch]]));
    void updateSessionPresentation(sessionId, position).finally(() => {
      if (sessionLayouts.current.get(sessionId) === patch) {
        sessionLayouts.current.delete(sessionId);
        settleLayouts.current();
      }
    });
  }, [patchSessionsLocal, sessionLayouts, settleLayouts, updateSessionPresentation]);
  repositionSessionBubbleRef.current = repositionSessionBubble;
  /** A new desktop conversation gets its bubble in the first free gap of what the user is looking at. */
  const bubbleSeat = useCallback((): Anchor => {
    const current = workspace.current();
    const rect = document.querySelector('.canvas-board')?.getBoundingClientRect();
    return freeBubblePosition({ width: rect?.width ?? window.innerWidth, height: rect?.height ?? window.innerHeight, camera: cameraStore.getSnapshot() },
      (current?.notes ?? []).map(note => ({ x: note.x, y: note.y, width: note.width ?? NOTE_DEFAULT_WIDTH, height: note.height ?? NOTE_DEFAULT_HEIGHT })), canvasConversations(current?.sessions ?? [], current?.notes ?? []).map(session => session.canvasPosition!));
  }, [workspace.current, cameraStore]);
  const openConversation = useCallback((request: Omit<ConversationTarget, "anchor"> & { anchor?: Anchor }, existingIntent?: SurfaceNavigationIntent, onAccepted?: () => void, recordRoute: boolean | 'opened' = true) => {
    const accepted = () => {
      setPanel(conversationParentPanel(routeActions.current?.history.getSnapshot().href ?? '/'));
      const selected = conversationRef.current;
      if (recordRoute === true) {
        const actual = selected?.sessionId ?? (selected === emptyConversation.current?.target ? emptyConversation.current?.sessionId : undefined);
        if (actual) routeActions.current?.sessionOpened(actual);
        routeSessionIntent.current = selected ?? undefined;
      } else if (recordRoute === 'opened') {
        routeSessionIntent.current = selected ?? undefined;
      } else {
        routeSessionIntent.current = undefined;
      }
      expandConversation(request.anchor); onAccepted?.();
    };
    // Read the desk live: the welcome sentence creates and switches to a desk
    // within one call, so a desk captured by this callback would still be empty.
    const desktopId = desktop.currentId();
    if (recordRoute === true && homeEnabled && homeSessionId && request.sessionId === homeSessionId
      && !request.newSession && !request.noteId && !request.prefill && !request.context && !request.parentSessionId && !request.childId
      && openHomeCanonicalRef.current) {
      return openHomeCanonicalRef.current(request.anchor, onAccepted);
    }
    if (!request.newSession && !request.sessionId && !request.noteId && !request.prefill && !request.context
      && pendingCreation.current && !pendingCreation.current.noteId && pendingCreation.current.desktopId === desktopId
      && conversationRef.current === pendingCreation.current) {
      const pending = pendingCreation.current;
      requestConversation(pending, () => {
        if (request.showBubble) setComposingBubbleTarget(pending);
        if (request.canvasPosition && pendingCreation.current === pending) {
          pendingBubbleSeat.current = { target: pending, position: request.canvasPosition };
          try { saveConversationCreation(localStorage, connectionProfileKey(client), { ...pending, canvasPosition: request.canvasPosition }); } catch {}
        }
        accepted();
      });
      return true;
    }
    if ((!homeEnabled || (conversationRef.current?.sessionId !== homeSessionId && conversationRef.current?.creationRequestId !== `home:${desktopId}`))
      && canReuseEmptyConversation(request, conversationRef.current, desktopId, emptyConversation.current)) {
      const emptyId = emptyConversation.current!.sessionId;
      const currentTarget = conversationRef.current!;
      const intent = existingIntent ?? surfaceNavigation.begin({ kind: 'conversation', id: emptyId });
      if (!surfaceNavigation.admitConversation(intent)) return false;
      requestConversation(currentTarget, () => {
        if (!surfaceNavigation.admitConversation(intent)) return false;
        if (request.showBubble) setComposingBubbleTarget(currentTarget);
        if (request.canvasPosition) {
          if (selectionSurface.current) surfaceConversations.current.set(selectionSurface.current, rememberedConversationTarget({ ...currentTarget, canvasPosition: request.canvasPosition }, emptyId));
          repositionSessionBubble(emptyId, request.canvasPosition);
        }
        accepted();
      });
      return true;
    }
    const intent = existingIntent ?? surfaceNavigation.begin({ kind: "conversation", id: request.sessionId ?? request.noteId });
    const target: ConversationTarget = { ...request, anchor: request.anchor ?? { x: window.innerWidth - 440, y: 120 }, flight: request.flight ?? request.anchor !== undefined };
    const current = workspace.current();
    const session = current?.sessions?.find(item => item.id === target.sessionId);
    const note = resolveConversationNote(current?.notes, target.noteId, session?.noteId, target.sessionId);
    // Opening a conversation from a list, note or link does not put it on the canvas.
    const canvasPosition = session?.canvasPosition ?? target.canvasPosition ?? (target.showBubble ? bubbleSeat() : undefined);
    const sessionId = target.newSession === true ? undefined : target.sessionId ?? note?.sessionId;
    const noteId = target.noteId ?? note?.id;
    if (!surfaceNavigation.admitConversation(intent)) return false;
    const selected = conversationRef.current;
    if (sessionId && selected?.sessionId === sessionId && selected.noteId === noteId && selected.desktopId === desktopId
      && !target.newSession && !target.prefill && !target.context && !selected.context) {
      requestConversation(selected, () => {
        if (!surfaceNavigation.admitConversation(intent)) return false;
        // A readable conversation may look unchanged after expanding it again.
        if (recordRoute !== 'opened' && readingSessionIdRef.current === sessionId) {
          showToast(ui("这段对话已打开"), { tone: 'info' });
        }
        accepted();
      });
      return true;
    }
    const creationRequestId = !sessionId && (!noteId || target.newSession) ? target.creationRequestId ?? crypto.randomUUID() : undefined;
    const open = () => {
      if (!surfaceNavigation.admitConversation(intent)) return false;
      const next = { ...target, desktopId: target.desktopId ?? desktopId, creationRequestId, noteId, sessionId, canvasPosition };
      requestConversation(next, () => {
        if (!surfaceNavigation.admitConversation(intent)) return false;
        if (!conversationRef.current?.noteId && !next.noteId && conversationKey(conversationRef.current) !== conversationKey(next))
          selectionExit.current?.preflight(conversationKey(next));
        const surface = requestedSelectionSurface.current ?? selectionSurface.current;
        if (requestedSelectionSurface.current) { selectionSurface.current = requestedSelectionSurface.current; requestedSelectionSurface.current = undefined; }
        setActiveSessionId(sessionId);
        setReadableSessionId(undefined); setBoundSessionId(undefined);
        if (creationRequestId) {
          pendingCreation.current = next;
          try { saveConversationCreation(localStorage, connectionProfileKey(client), next); }
          catch { showToast(ui("新对话的恢复信息没能保存。连接完成前请不要关闭这个页面"), { tone: 'warning' }); }
        }
        conversationRef.current = next;
        if (surface) surfaceConversations.current.set(surface, next);
        setConversation(next);
        accepted();
      });
      return true;
    };
    if (bridge && !sessionId && !target.childId) {
      void ensureDesktopModel(() => surfaceNavigation.current(intent)).then(connected => { if (connected) open(); }).catch(error => showError(error));
      return true;
    } else return open();
  }, [surfaceNavigation, desktopId, expandConversation, requestConversation, bridge, homeEnabled, homeSessionId, bubbleSeat, repositionSessionBubble, showToast]);

  const openListedSession = useCallback((session: SessionSummary) => {
    // Selecting a conversation changes the composer without leaving an open note.
    const noteOpen = liveOriginState.current.surfaces.some(surface => surface.open);
    return openConversation({
      sessionId: session.id, noteId: session.noteId, desktopId: session.desktopId,
      parentSessionId: session.parentId, childId: session.parentId ? session.id : undefined, childMode: session.mode,
    }, undefined, undefined, !noteOpen);
  }, [openConversation]);

  const resolveActiveSession = useCallback(async (sessionId: SessionId) => {
    const find = (id: string) => workspace.current()?.sessions?.find((item) => item.id === id);
    let session = find(sessionId);
    if (!session || session.continuedToSessionId) {
      const targetId = session?.continuedToSessionId && session.continuedToSessionId !== session.id ? session.continuedToSessionId : sessionId;
      const fetched = find(targetId) ?? normalizeSession(await rpc("session.get", { sessionId: targetId, limit: 1 }));
      session = fetched.continuedToSessionId && fetched.continuedToSessionId !== fetched.id
        ? find(fetched.continuedToSessionId) ?? normalizeSession(await rpc("session.get", { sessionId: fetched.continuedToSessionId, limit: 1 }))
        : fetched;
    }
    return session;
  }, [rpc, workspace.current]);

  const openExistingSession = useCallback(async (sessionId: SessionId, onAccepted?: () => void, request?: Partial<Pick<ConversationTarget, 'anchor' | 'context' | 'noteId'>>, existingIntent?: SurfaceNavigationIntent, recordRoute: boolean | 'opened' = true) => {
    const intent = existingIntent ?? surfaceNavigation.begin({ kind: "conversation", id: sessionId });
    if (!surfaceNavigation.current(intent)) throw new SurfaceNavigationBlocked();
    if (sessionId.startsWith("__note_conversation__:")) {
      if (recordRoute !== true) throw new Error(ui('找不到这个对话'));
      if (!openConversation(request ?? {}, intent, onAccepted, recordRoute)) throw new SurfaceNavigationBlocked();
      return;
    }
    let session: SessionSummary;
    try {
      session = await resolveActiveSession(sessionId);
    } catch (cause) {
      throw new Error(errorMessage(cause, ui("找不到这个对话")));
    }
    if (!session.id) throw new Error(ui("这个对话无法打开"));
    if (!openConversation({
      ...request,
      anchor: request?.anchor ?? (!session.noteId ? bubbleOrigin(session.id) : undefined),
      sessionId: session.id,
      noteId: session.noteId,
      desktopId: session.desktopId,
      parentSessionId: session.parentId,
      childId: session.parentId ? session.id : undefined,
      childMode: session.mode,
    }, intent, onAccepted, recordRoute)) throw new SurfaceNavigationBlocked();
  }, [openConversation, resolveActiveSession, surfaceNavigation]);

  const homeReturnAnchor = useRef<Anchor | undefined>(undefined);
  const selectHome = useCallback((reopen = false, anchor?: Anchor) => {
    const selection = homeDesktopSelection(Boolean(homeEnabled), desktopId, homeSessionId);
    if (!selection) return false;
    const key = JSON.stringify([desktopId, null]);
    const current = conversationRef.current;
    if (isHomeConversation(current, desktopId, homeSessionId)) {
      selectionSurface.current = key; requestedSelectionSurface.current = undefined;
      surfaceConversations.current.set(key, current!);
      if (reopen) expandConversation(anchor);
      return true;
    }
    const returnAnchor = !current?.noteId && current?.sessionId ? homeReturnAnchor.current ?? bubbleOrigin(current.sessionId) : undefined;
    homeReturnAnchor.current = undefined;
    const target: ConversationTarget = { ...selection, anchor: { x: window.innerWidth / 2, y: window.innerHeight / 2 }, flight: false, returnAnchor };
    requestConversation(target, () => {
      routeSessionIntent.current = undefined;
      selectionSurface.current = key; requestedSelectionSurface.current = undefined;
      pendingCreation.current = null;
      pendingBubbleSeat.current = undefined;
      setComposingBubbleTarget(null);
      setReadableSessionId(undefined); setBoundSessionId(undefined);
      surfaceConversations.current.set(key, target);
      conversationRef.current = target; setConversation(target); setActiveSessionId(target.sessionId);
      if (reopen) expandConversation(anchor);
    });
    return true;
  }, [homeEnabled, desktopId, homeSessionId, requestConversation, expandConversation]);
  useEffect(()=>{
    if(!importSetup||snapshot?.desktopId!==importSetup.desktopId||desktopId!==importSetup.desktopId)return;
    setImportSetup(undefined);
    if(homeEnabled&&homeSessionId&&importSetup.sessionId===homeSessionId&&selectHome(true))return;
    void openExistingSession(importSetup.sessionId).catch(cause=>{
      if(!(cause instanceof SurfaceNavigationBlocked))showError(cause);
    });
  },[importSetup,snapshot?.desktopId,desktopId,homeEnabled,homeSessionId,selectHome,openExistingSession,showError]);
  const clearRoutedConversation = useCallback((destination?: { pageHref: string; sessionId?: string }) => {
    routeSessionIntent.current = undefined;
    // A close to the desktop is one selection, not a transient null selection
    // followed by Home. Explicit session and note routes retain their owner.
    if (destination?.pageHref === '/' && !destination.sessionId && selectHome()) return;
    requestConversation(null, () => {
      pendingCreation.current = null;
      pendingBubbleSeat.current = undefined;
      setComposingBubbleTarget(null);
      conversationRef.current = null;
      if (selectionSurface.current) surfaceConversations.current.set(selectionSurface.current, null);
      if (homeEnabled) {
        // A route can close through browser history as well as the close button.
        // Re-select the destination surface after the route has committed.
        selectionSurface.current = undefined;
        requestedSelectionSurface.current = undefined;
        setHomeSelectionRevision(value => value + 1);
      }
      setConversation(null); setActiveSessionId(undefined);
    });
  }, [requestConversation, homeEnabled, selectHome]);
  const routing = useWorkbenchRouting({
    enabled: desktopReady && (online || snapshot?.desktopId === desktopId),
    sourceKey: connectionProfileKey(client),
    desktopId: desktop.currentId,
    navigation: surfaceNavigation,
    async resolveSessionNote(sessionId) {
      const current = workspace.current();
      const session = await resolveActiveSession(sessionId);
      return session.noteId ?? resolveConversationNote(current?.notes, undefined, undefined, session.id)?.id;
    },
    applyPage(route, intent, userInitiated, sourceSessionId) {
      if (route.noteId) {
        const current = workspace.current();
        const visibleNote = current && current.desktopId === desktop.currentId()
          ? current.notes?.find(note => note.id === route.noteId) : undefined;
        const commitNote = (note: { id: string; desktopId?: string }) => {
          const pendingOrigin = snapshotOriginBeforeNote(note.id, note.desktopId, userInitiated, sourceSessionId);
          const finish = () => {
            if (!surfaceNavigation.current(intent) || !openDetail(note.id, false, intent, userInitiated)) throw new SurfaceNavigationBlocked();
            setDetailSection(null); setConnectionEditorId(null); setConnectionListNoteId(null); setActivityDetail(undefined); setPanel(null);
            return pendingOrigin;
          };
          if (note.desktopId && note.desktopId !== desktop.currentId()) {
            return switchDesktop(note.desktopId, intent).then(finish);
          }
          return finish();
        };
        if (visibleNote) return commitNote(visibleNote);
        return (async () => {
          const note = online ? (await rpc('desktop.background', {})).notes.find(note => note.id === route.noteId) : undefined;
          if (!note) throw new Error(ui('找不到目标便笺'));
          return commitNote(note);
        })();
      }
      const hostPage = hostPagePresentation(route.pageHref);
      if (hostPage) {
        if (hostPage.kind === 'connection') {
          return (async () => {
            const id = hostPage.id;
            const relation = await rpc('connection.get', { id });
            if (relation.desktopId && relation.desktopId !== desktop.currentId()) await switchDesktop(relation.desktopId, intent);
            if (!surfaceNavigation.current(intent)) throw new SurfaceNavigationBlocked();
            setPanel(null); setActivityDetail(undefined); setConnectionEditorId(id);
            if (!surfaceState.closeDetail(intent)) throw new SurfaceNavigationBlocked();
          })();
        }
        if (hostPage.kind === 'execution') {
          return (async () => {
            const run = normalizeRun(await rpc('run.get', { runId: hostPage.id }));
            if (!surfaceNavigation.current(intent)) throw new SurfaceNavigationBlocked();
            setConnectionEditorId(null);
            setActivityDetail({ kind: 'run', key: run.id, runId: run.id, title: run.id }); setPanel('activity');
            if (!surfaceState.closeDetail(intent)) throw new SurfaceNavigationBlocked();
          })();
        }
        const poppedOrigin = !userInitiated ? routeActions.current?.history.getSnapshot().origin : undefined;
        if (!surfaceState.closeDetail(intent)) throw new SurfaceNavigationBlocked();
        setConnectionEditorId(null); setConnectionListNoteId(null);
        if (poppedOrigin?.kind === 'panel' && poppedOrigin.desktopId === desktop.currentId()) {
          setActivityDetail(poppedOrigin.activityDetail);
          setPanel(poppedOrigin.panel);
        } else {
          setActivityDetail(undefined); setPanel(null);
          if (poppedOrigin?.kind === 'home' && poppedOrigin.desktopId === desktop.currentId()) selectHome(true);
        }
        return;
      }
      throw new Error(ui('找不到这个页面'));
    },
    openSession: (id, intent, anchor) => openExistingSession(id, undefined, anchor ? { anchor } : undefined, intent, 'opened'),
    closeSession: clearRoutedConversation,
    pageFailed: intent => {
      if (!surfaceState.closeDetail(intent)) throw new SurfaceNavigationBlocked();
      setPanel(null); setConnectionEditorId(null); setConnectionListNoteId(null); clearRoutedConversation();
    },
  });
  routeActions.current = routing;
  const readOriginLabel = useCallback(() => routing.history.getSnapshot().origin?.label, [routing.history]);
  const routeOriginLabel = useSyncExternalStore(routing.history.subscribe, readOriginLabel, readOriginLabel);
  useEffect(() => {
    let hadSession = Boolean(parseWorkbenchHref(routing.history.getSnapshot().href)?.sessionId);
    return routing.history.subscribe(() => {
      const parsed = parseWorkbenchHref(routing.history.getSnapshot().href);
      const hasSession = Boolean(parsed?.sessionId);
      if (homeEnabled && hadSession && !hasSession
        && !(parsed?.pageHref === '/' && isHomeConversation(conversationRef.current, desktop.currentId(), liveOriginState.current.homeSessionId))) {
        selectionSurface.current = undefined;
        requestedSelectionSurface.current = undefined;
        setHomeSelectionRevision(value => value + 1);
      }
      hadSession = hasSession;
    });
  }, [routing.history, homeEnabled]);
  useEffect(() => {
    if (!desktopReady || !desktopId || readableDesktop !== desktopId || !routing.pageReady || routing.sessionLoading) return;
    return observeNativeReadable(window, desktopId, client.transport.connectionId);
  }, [desktopReady, desktopId, readableDesktop, client, routing.pageReady, routing.sessionLoading]);
  useEffect(() => {
    if (!desktopReady || !desktopId) return;
    const remember = () => {
      const href = routing.history.getSnapshot().href;
      window.dispatchEvent(new CustomEvent('worka-navigation-remembered', { detail: { desktopId: desktop.currentId(), hash: href === '/' ? '' : `#${href}` } }));
    };
    remember();
    return routing.history.subscribe(remember);
  }, [desktopReady, desktopId, routing.history]);
  const navigationRequest = useResourceValue<{ requestId: string; href: string; issuedAt: number; desktopId?: string } | null>(resources.queries, 'navigation.request', desktopReady ? {} : null);
  const navigationStartedAt = useRef(Date.now());
  const consumedNavigation = useRef<string | undefined>(undefined);
  useEffect(() => {
    const request = navigationRequest.value;
    if (!request || request.issuedAt < navigationStartedAt.current || consumedNavigation.current === request.requestId) return;
    if (request.desktopId && request.desktopId !== desktop.currentId()) return;
    consumedNavigation.current = request.requestId;
    void routing.navigate(request.href, 'push', false).catch(cause => { if (!(cause instanceof SurfaceNavigationBlocked)) showError(cause); });
  }, [navigationRequest.value, desktopId, routing.navigate, showError]);
  useEffect(() => {
    const click = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      const anchor = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null;
      if (!anchor || anchor.download || anchor.target && anchor.target !== '_self' || !routing.internal(anchor.getAttribute('href')!)) return;
      event.preventDefault();
      void routing.navigate(anchor.getAttribute('href')!).catch(cause => { if (!(cause instanceof SurfaceNavigationBlocked)) showError(cause); });
    };
    document.addEventListener('click', click);
    return () => document.removeEventListener('click', click);
  }, [routing.internal, routing.navigate, showError]);

  const [connectionReturnNoteId, setConnectionReturnNoteId] = useState<string | null>(null);
  const showConnectionDetails = useCallback((id: string) => {
    setConnectionReturnNoteId(connectionListNoteId);
    setConnectionListNoteId(null);
    setPanel(null); setActivityDetail(undefined);
    setConnectionEditorId(id);
    routing.commitPresented(`/connections/${encodeURIComponent(id)}`);
  }, [connectionListNoteId, routing.commitPresented]);

  const openConnectionConversation = useCallback(async (id: string, intent: SurfaceNavigationIntent) =>
    navigateConnectionConversation(id, {
      getActivity: id => rpc('connection.events', { id, limit: 100 }),
      prepare: id => rpc('connection.open', { id }),
      current: () => surfaceNavigation.current(intent),
      openSession: sessionId => openExistingSession(sessionId, () => {
        setPanel(null); setActivityDetail(undefined); closeRelations(); setConnectionEditorId(null);
      }, { context: { connectionId: id } }, intent),
      openDetails: id => { showConnectionDetails(id); },
      acknowledge: async (id, failure) => {
        await rpc('connection.failureRead', { id, ...failure });
        await refresh('event');
      },
    }), [openExistingSession, showConnectionDetails, surfaceNavigation, closeRelations, rpc, refresh]);

  const openConnection = useCallback((relation: SkillConnectionSummary) => {
    const intent = surfaceNavigation.begin({ kind: 'programmatic', id: relation.id });
    if (!surfaceNavigation.admit(intent)) return;
    if (relation.status === 'failed') {
      void openConnectionConversation(relation.id, intent).catch(cause => {
        if (!(cause instanceof SurfaceNavigationBlocked)) showError(cause);
      });
      return;
    }
    showConnectionDetails(relation.id);
  }, [showConnectionDetails, surfaceNavigation, openConnectionConversation, showError]);

  // The Chatbox's tag menu, opened from the tag.
  const [switcher, setSwitcher] = useState<SwitcherAnchor>();
  const [recentSearch,setRecentSearch]=useState('');
  useEffect(()=>{if(panel!=='recent')setRecentSearch('');},[panel]);
  const chatboxSessionId = boundSessionId ?? conversation?.sessionId;
  const needsGlobalSessionFallback = Boolean(
    conversation && snapshot?.sessions && (
      (activeSessionId && !snapshot.sessions.some(session => session.id === activeSessionId)) ||
      (chatboxSessionId && !snapshot.sessions.some(session => session.id === chatboxSessionId))
    ),
  );
  const globalSessions = useSessionHistory(resources.queries, Boolean(desktopReady && (panel === 'recent' || switcher || needsGlobalSessionFallback)), panel==='recent'?recentSearch:'');
  const paletteHistory = useSessionHistory(resources.queries, Boolean(desktopReady && searchOpen && searchQuery.trim()), searchQuery);
  // Load once on the landing desktop as well; the Recent entry must advertise recovery after restart.
  const interrupted = useResourceValue<HostInterruptedConversation[]>(resources.queries, 'session.interrupted.list', desktopReady ? {} : null);
  const [interruptionBusy, setInterruptionBusy] = useState(false);
  const refreshInterrupted = useCallback(() => { void resources.queries.get('session.interrupted.list', {}).read(true).catch(() => {}); }, [resources.queries]);
  const continueInterrupted = useCallback(async (items: readonly HostInterruptedConversation[]) => {
    if (interruptionBusy || !items.length) return;
    setInterruptionBusy(true);
    try {
      for (const item of items) {
        try {
          await callMutation('session.interrupted.continue', { sessionId: item.sessionId, runId: item.runId,
            turn: item.turn, endSeq: item.endSeq }, `continue-interrupted:${item.sessionId}:${item.endSeq}`);
        } catch { /* The mutation reports its error; continue with the remaining sessions. */ }
      }
    } finally {
      setInterruptionBusy(false);
      refreshInterrupted();
      void refresh('event');
    }
  }, [interruptionBusy, callMutation, refreshInterrupted, refresh]);
  const dismissInterrupted = useCallback(async (items: readonly HostInterruptedConversation[]) => {
    if (interruptionBusy || !items.length) return;
    setInterruptionBusy(true);
    try {
      for (const item of items) {
        try {
          await callMutation('session.interrupted.dismiss', { sessionId: item.sessionId, runId: item.runId,
            turn: item.turn, endSeq: item.endSeq }, `dismiss-interrupted:${item.sessionId}:${item.endSeq}`);
        } catch { /* Keep other items dismissible even if one request fails. */ }
      }
    } finally { setInterruptionBusy(false); refreshInterrupted(); }
  }, [interruptionBusy, callMutation, refreshInterrupted]);
  const globalSessionsStatus = globalSessions.error ?? (globalSessions.value === undefined || globalSessions.searchPending ? ui('正在读取…') : undefined);
  const retryGlobalSessions = globalSessions.retry;
  const snapshotActiveSession = snapshot?.sessions?.find(session => session.id === activeSessionId);
  const activeSession = snapshotActiveSession
    ?? globalSessions.value?.find(session => session.id === activeSessionId);
  const activeSessionStale = snapshotActiveSession
    ? workspace.sections.sessions?.stale !== false
    : activeSession ? globalSessions.stale !== false : false;
  const closeSwitcher = useCallback(() => setSwitcher(undefined), []);
  const toggleSwitcher = useCallback((anchor: SwitcherAnchor, open?: boolean) => setSwitcher(current => (open ?? !current) ? anchor : undefined), []);
  useEffect(() => { setSwitcher(undefined); }, [conversation]);
  const chatboxSession = snapshot?.sessions?.find(session => session.id === chatboxSessionId)
    ?? globalSessions.value?.find(session => session.id === chatboxSessionId);
  const previousChatboxStatusRef = useRef<ReturnType<typeof agentStatus>>(undefined);
  const chatboxStatus = useMemo(() => {
    const next = agentStatus(chatboxSession, snapshot?.interactions ?? EMPTY_LIST);
    const prev = previousChatboxStatusRef.current;
    if (prev && next && prev.state === next.state
      && ('key' in prev ? prev.key : undefined) === ('key' in next ? next.key : undefined)
      && ('text' in prev ? prev.text : undefined) === ('text' in next ? next.text : undefined)) {
      return prev;
    }
    previousChatboxStatusRef.current = next;
    return next;
  }, [chatboxSession, snapshot?.interactions]);
  const currentNoteSurface = surfaces.find(surface => surface.open)?.noteId;
  const usageVisit = useUsageVisit(client, desktopId, Boolean(currentNoteSurface || drawMode || drawRect || connectionEditorId),
    online && resources.eventState === 'live');
  usePerfJankReporter(client);
  // The selected surface owns the live panel; the presenter retains the
  // outgoing picture separately until its exit is displayed.
  const presentedNoteSurface = selectionSurface.current
    ? (JSON.parse(selectionSurface.current) as [string, string | null])[1]
    : currentNoteSurface;
  canvasCoveredRef.current = Boolean(currentNoteSurface);
  const profileKey = connectionProfileKey(client);
  const previousHomeEnabled = useRef(homeEnabled);
  useEffect(() => {
    const previous = previousHomeEnabled.current;
    previousHomeEnabled.current = homeEnabled;
    if (previous !== false || !homeEnabled || currentNoteSurface || parseWorkbenchHref(routing.history.getSnapshot().href)?.sessionId) return;
    selectionSurface.current = undefined;
    requestedSelectionSurface.current = undefined;
    surfaceConversations.current.delete(JSON.stringify([desktopId, null]));
    setHomeSelectionRevision(value => value + 1);
  }, [homeEnabled, currentNoteSurface, desktopId, routing.history]);
  useEffect(() => {
    if (!conversation || currentNoteSurface || !desktopId || !activeSession?.desktopConversation || activeSession.desktopId !== desktopId) return;
    try { localStorage.setItem(desktopSelectionKey(profileKey, desktopId), activeSession.id); }
    catch { /* A selected conversation remains usable when storage is unavailable. */ }
  }, [conversation, currentNoteSurface, desktopId, profileKey, activeSession?.id, activeSession?.desktopConversation]);
  useLayoutEffect(() => {
    // Select the note's conversation after its URL replaces the outgoing session route.
    if (!routing.pageReady || !online || !snapshot || !desktopId || homeEnabled === undefined) return;
    // The canvas no longer waits for the session catalog. Unknown is not an
    // empty history and must not create a replacement conversation; an enabled
    // Home already knows its deterministic target without the session catalog.
    if (!currentNoteSurface && !homeEnabled && workspace.sections.sessions?.value === undefined) return;
    const key = JSON.stringify([desktopId, currentNoteSurface ?? null]);
    if (selectionSurface.current === key) {
      // Returning to the displayed surface while an exit is pending restores
      // it instead of later committing the abandoned destination.
      if (requestedSelectionSurface.current && requestedSelectionSurface.current !== key) {
        requestedSelectionSurface.current = undefined;
        requestConversation(conversationRef.current, () => {});
      }
      return;
    }
    if (requestedSelectionSurface.current === key) return;
    requestedSelectionSurface.current = key;
    // An explicit URL owns the session identity, including an unavailable one.
    if (parseWorkbenchHref(routing.history.getSnapshot().href)?.sessionId) {
      // The routed conversation's own commit will assign the destination
      // surface; until then the outgoing callbacks still belong to its seat.
      if (!selectionExit.current?.active) {
        const changed = selectionSurface.current !== key;
        selectionSurface.current = key; requestedSelectionSurface.current = undefined;
        if (conversationRef.current) surfaceConversations.current.set(key, conversationRef.current);
        if (changed) setSelectionSurfaceRevision(value => value + 1);
      }
      return;
    }
    const present = (target: ConversationTarget, prepare?: () => void) => requestConversation(target, () => {
      if (requestedSelectionSurface.current !== key) return false;
      routeSessionIntent.current = undefined;
      selectionSurface.current = key; requestedSelectionSurface.current = undefined;
      setReadableSessionId(undefined); setBoundSessionId(undefined);
      prepare?.(); surfaceConversations.current.set(key, target);
      conversationRef.current = target; setConversation(target); setActiveSessionId(target.sessionId);
    });
    const selection = surfaceConversationSelection(surfaceConversations.current.get(key), Boolean(currentNoteSurface), homeEnabled, desktopId, homeSessionId);
    if (selection?.kind === 'home') {
      const target: ConversationTarget = { ...selection.target,
        anchor: { x: window.innerWidth / 2, y: homeSessionId ? 120 : window.innerHeight - 120 }, flight: false };
      present(target); return;
    }
    if (selection?.kind === 'remembered') {
      const saved = selection.target;
      // Coming back to a conversation, its tag returns from where its card or bubble is now, not from where it once opened.
      const origin = saved.noteId ? noteOrigin(saved.noteId) : saved.sessionId ? bubbleOrigin(saved.sessionId) : undefined;
      const next: ConversationTarget = origin ? { ...saved, anchor: origin, flight: true } : saved.flight === false ? saved : { ...saved, flight: false };
      present(next, () => { if (next !== saved && pendingCreation.current === saved) pendingCreation.current = next; }); return;
    }
    if (currentNoteSurface) {
      const note = snapshot.notes?.find(note => note.id === currentNoteSurface);
      // The note's tag flies out of its own card.
      const origin = noteOrigin(currentNoteSurface);
      const target = { noteId: currentNoteSurface, desktopId, sessionId: note?.sessionId, anchor: origin ?? { x: window.innerWidth / 2, y: 120 }, flight: Boolean(origin) };
      present(target); return;
    }
    let pending: ConversationTarget | undefined;
    try { pending = readConversationCreation(localStorage, profileKey, desktopId); } catch {}
    if (pending) { present(pending, () => { pendingCreation.current = pending!; }); return; }
    let stored: string | undefined;
    try { stored = localStorage.getItem(desktopSelectionKey(profileKey, desktopId)) ?? undefined; } catch {}
    const selected = selectedDesktopConversation(snapshot.sessions ?? [], desktopId, stored);
    if (selected) {
      const target = { sessionId: selected.id, desktopId, anchor: { x: window.innerWidth / 2, y: 120 }, flight: false };
      present(target);
    } else {
      const target: ConversationTarget = { desktopId, creationRequestId: crypto.randomUUID(), canvasPosition: bubbleSeat(),
        anchor: { x: window.innerWidth / 2, y: window.innerHeight - 120 }, flight: false };
      // Persist before prepare; refreshing a blank desktop must retry the same identity.
      present(target, () => {
        pendingCreation.current = target;
        try { saveConversationCreation(localStorage, profileKey, target); }
        catch { showToast(ui("新对话的恢复信息没能保存。连接完成前请不要关闭这个页面"), { tone: 'warning' }); }
      });
    }
  }, [routing.pageReady, online, desktopId, currentNoteSurface, profileKey, snapshot, bubbleSeat, requestConversation, homeEnabled, homeSessionId, homeSelectionRevision]);
  useEffect(() => {
    if (!conversation || !activeSession || readableSessionId !== activeSession.id || (activeSession.lastReplyAt ?? 0) <= (activeSession.seenReplyAt ?? 0)) return;
    void rpc('session.presentation', { sessionId: activeSession.id, readThrough: activeSession.lastReplyAt })
      .then(() => refresh('event')).catch(cause => showError(cause));
  }, [!!conversation, readableSessionId, activeSession?.id, activeSession?.lastReplyAt, activeSession?.seenReplyAt, refresh, showToast]);

  const pendingConnectionFailureReads = useRef(new Set<string>());
  useEffect(() => {
    if (!conversation || !readableSessionId || activeSession?.id !== readableSessionId) return;
    for (const notice of unreadConnectionFailureNotices(snapshot?.notifications ?? [], readableSessionId)) {
      const occurrence = `${notice.id}:${notice.occurrenceId ?? ''}`;
      if (pendingConnectionFailureReads.current.has(occurrence)) continue;
      pendingConnectionFailureReads.current.add(occurrence);
      void callMutation('notification.read', { notificationId: notice.id, occurrenceId: notice.occurrenceId }, `read-notification:${notice.id}`)
        .then(() => refresh('event')).catch(() => { /* Mutation already reports errors. */ })
        .finally(() => pendingConnectionFailureReads.current.delete(occurrence));
    }
  }, [conversation, activeSession?.id, readableSessionId, snapshot?.notifications, callMutation, refresh]);

  const readNotifications = useCallback(async (entry: Pick<NotificationStackEntry, 'members' | 'reply'>) => {
    // Capture every displayed occurrence. A newer event cannot be consumed by this request.
    const results = await Promise.allSettled([
      ...entry.members.filter(item => !item.readAt).map(item => callMutation('notification.read', { notificationId: item.id, occurrenceId: item.occurrenceId }, `read-notification:${item.id}`)),
      ...(entry.reply ? [callMutation('session.presentation', entry.reply, `read-reply:${entry.reply.sessionId}`)] : []),
    ]);
    const failed = results.find(result => result.status === 'rejected');
    if (failed?.status === 'rejected') { void refresh('event'); throw failed.reason; }
  }, [callMutation, refresh]);
  const openNotification = useCallback(
    async (notification: NotificationSummary, receipt: Pick<NotificationStackEntry, 'members' | 'reply'> = { members: [notification] }) => {
      const intent = surfaceNavigation.begin({ kind: "programmatic", id: notification.id });
      try {
        // A Home-off click may race the refreshed snapshot. Resolve the same
        // occurrence before opening, rather than following a cached Home target.
        const destination = homeEnabled === false && isLiveInputNotification(notification.id, notification)
          ? await rpc('notification.get', { notificationId: notification.id, occurrenceId: notification.occurrenceId })
          : notification;
        if (!surfaceNavigation.current(intent)) throw new SurfaceNavigationBlocked();
        await openNotificationDestination(destination, {
          acknowledge: () => readNotifications(receipt),
          locateNote: async id => { if (!workspace.current()?.notes?.some(note => note.id === id)) await locateDesktopNote(id, intent); },
          getRun: async id => normalizeRun(await rpc('run.get', { runId: id })),
          getSession: id => rpc('session.get', { sessionId: id, limit: 1 }),
          openSession: (sessionId, noteId) => openExistingSession(sessionId, () => {
            setPanel(null); setActivityDetail(undefined); setConnectionListNoteId(null); setConnectionEditorId(null);
          }, { noteId }, intent),
          openNote: (id, itemId) => {
            const pendingOrigin = snapshotOriginBeforeNote(id, desktop.currentId(), true);
            if (!setDetailNoteId(id, intent)) throw new SurfaceNavigationBlocked();
            setPanel(null); setDetailSection(null); setConnectionListNoteId(null); noteFocus.set({noteId:id,itemId});
            if (itemId && !surfaceNavigation.protected(id)) {
              routing.commitPresented(noteHref(id, '/') + routing.routes.get(id).search, { origin: pendingOrigin });
            } else {
              routing.showNote(id, { origin: pendingOrigin });
            }
          },
          openConnection: async id => { await openConnectionConversation(id, intent); },
          copyPath: async path => { await navigator.clipboard.writeText(path); showToast(ui("已复制文件路径")); },
          openHref: async href => {
            if (routing.internal(href)) await routing.navigate(href);
            else if (/^https?:\/\//i.test(href) && openExternalUrl(href, window)) return;
            else throw new Error(ui('链接不可打开'));
          },
          openRun: run => { if (!surfaceNavigation.admit(intent)) throw new SurfaceNavigationBlocked(); setConnectionEditorId(null); setActivityDetail({ kind: 'run', key: run.id, runId: run.id, title: notification.title }); setPanel('activity'); routing.commitPresented(`/executions/${encodeURIComponent(run.id)}`); },
          openInbox: () => { if (!surfaceNavigation.admit(intent)) throw new SurfaceNavigationBlocked(); setPanel('activity'); },
          openSchedules: () => { if (!surfaceNavigation.admit(intent)) throw new SurfaceNavigationBlocked(); setPanel('schedules'); },
        });
        return true;
      } catch (cause) {
        if (cause instanceof SurfaceNavigationBlocked || !surfaceNavigation.current(intent)) return false;
        setPanel('activity');
        showError(cause, ui("通知目标已不可用，请查看消息详情"));
        return false;
      }
    },
    [readNotifications, openExistingSession, openConnectionConversation, showToast, locateDesktopNote, desktopId, switchDesktop, surfaceNavigation, setDetailNoteId, snapshotOriginBeforeNote, routing.history, homeEnabled],
  );
  const openNotificationRef = useRef(openNotification); openNotificationRef.current = openNotification;
  useEffect(() => {
    let active = true;
    const receive = async (event: { notificationId: string; href?: string; entryUrl: string; connectionId: string; desktopId?: string }) => {
      try {
        await openSystemNotificationDestination(event, {
          currentConnectionId: client.transport.connectionId,
          remoteOwner: Boolean(window.__WORKBENCH__?.remoteOwner),
          ownerConnectionId: window.__WORKA_OWNER_CLIENT__?.connectionId,
          getNotification: notificationId => rpc('notification.get', { notificationId }),
          openNotification: item => active ? openNotificationRef.current(item) : Promise.resolve(false),
          openSource: async (connectionId, notificationId, targetDesktopId) => {
            if (!window.workaOwner) throw new Error(ui('请先连接通知所属的电脑'));
            const intent = surfaceNavigation.begin({ kind: 'desktop', id: connectionId });
            if (!surfaceNavigation.admit(intent)) throw new SurfaceNavigationBlocked();
            await saves.flush();
            if (!surfaceNavigation.admit(intent)) throw new SurfaceNavigationBlocked();
            await connectionExit?.checkpoint();
            if (!surfaceNavigation.admit(intent)) throw new SurfaceNavigationBlocked();
            const response = await window.workaOwner.request({ version: 1, requestId: crypto.randomUUID(), method: 'desktops.open',
              input: { connectionId, ...(targetDesktopId ? { desktopId: targetDesktopId } : {}), notificationId } });
            if (!response.ok) throw new Error(response.error?.message ?? ui('通知所属桌面无法打开'));
          },
        });
      } catch (cause) {
        connectionExit?.resume();
        if (!(cause instanceof SurfaceNavigationBlocked)) showError(cause);
      }
    };
    const source = window.workaOwner?.onNotification ? window.workaOwner : window.workaDesktop;
    const unsubscribe = source?.onNotification?.(event => { void receive(event); });
    return () => { active = false; unsubscribe?.(); };
  }, [client, rpc, surfaceNavigation, saves, connectionExit, showError]);
  useEffect(() => {
    if (!desktopReady) return;
    const id = routing.history.takeNotification();
    if (id) void rpc('notification.get', { notificationId: id }).then(item => openNotificationRef.current(item)).catch(showError);
  }, [desktopReady, routing.history, rpc, showError]);

  const nativeNotificationsRef = useRef<NativeNotificationRelay | null>(null);
  useEffect(() => {
    if (!nativeDeviceMenu) return;
    const relay = (nativeNotificationsRef.current ??= new NativeNotificationRelay());
    const batch = relay.sync({
      connectionId: client.transport.connectionId,
      desktopId,
      notifications: snapshot?.notifications,
      supportsReply: window.__WORKA_NATIVE_SHELL__?.notificationTextReply,
      homeEnabled: homeEnabled !== false,
      homeSessionId,
      hidden: typeof document !== 'undefined' && document.visibilityState === 'hidden',
      locale,
    });
    postNativeNotificationSync(batch);
  }, [client.transport.connectionId, desktopId, snapshot?.notifications, homeEnabled, homeSessionId, locale]);

  const [updateCount, setUpdateCount] = useState(0);
  const failures = useResourceValue<FailureCard[]>(resources.queries, 'desktop.failures', desktopId ? { desktopId } : null);
  const previousActivityRef = useRef<{ todo: number; badge: number }>({ todo: 0, badge: 0 });
  const activity = useMemo(() => {
    const next = activityCounts(snapshot?.interactions ?? [], failures.value ?? [], snapshot?.notifications ?? [], homeSessionId, homeEnabled);
    if (previousActivityRef.current.todo === next.todo && previousActivityRef.current.badge === next.badge) return previousActivityRef.current;
    previousActivityRef.current = next;
    return next;
  }, [snapshot?.interactions, failures.value, snapshot?.notifications, homeSessionId, homeEnabled]);
  const previousVisibleNotesRef = useRef<NoteSummary[]>([]);
  const visibleNotes = useMemo(() => {
    const next = (snapshot?.notes ?? []).filter((note) => !note.archived && !note.canvasHidden);
    const retained = retainElementList(previousVisibleNotesRef.current, next);
    previousVisibleNotesRef.current = retained;
    return retained;
  }, [snapshot?.notes]);
  const previousBoardNotesRef = useRef<NoteSummary[]>([]);
  const boardNotes = useMemo(() => {
    const retained = projectBoardNotes(previousBoardNotesRef.current, visibleNotes);
    previousBoardNotesRef.current = retained;
    return retained;
  }, [visibleNotes]);
  const emptyDesktop = Boolean(desktopId) && visibleNotes.length === 0;
  const miniWindowState = useSyncExternalStore(subscribeNativeMiniWindowState, getNativeMiniWindowState, getNativeMiniWindowState);
  const nativeMiniWindowRef = useRef<NativeMiniWindowRelay | null>(null);
  useEffect(() => {
    if (!nativeDeviceMenu || !desktopReady) return;
    const relay = (nativeMiniWindowRef.current ??= new NativeMiniWindowRelay());
    const next = relay.sync(buildNativeMiniWindowSnapshot({
      mascotWindow: window.__WORKA_NATIVE_SHELL__?.mascotMiniWindow,
      desktopId,
      desktopName: currentDesktop?.name,
      sessions: snapshot?.sessions,
      notifications: snapshot?.notifications,
      activeSessionId: chatboxSessionId ?? activeSessionId,
      homeSessionId,
      homeEnabled: homeEnabled !== false,
      visibleNoteCount: visibleNotes.length,
      todoCount: activity.todo,
      online,
      locale,
    }));
    if (next) postNativeMiniWindowSync(next);
  }, [desktopReady, desktopId, currentDesktop?.name, snapshot?.sessions, snapshot?.notifications, chatboxSessionId, activeSessionId, homeSessionId, homeEnabled, visibleNotes.length, activity.todo, online, locale]);
  useEffect(() => {
    if (!nativeDeviceMenu) return;
    const onRestore = (raw: Event) => {
      const detail = (raw as CustomEvent<{ notificationId?: string; targetHref?: string }>).detail;
      if (!detail) return;
      if (homeSessionId && (detail.targetHref === '/' || detail.targetHref === '/~/session/' + encodeURIComponent(homeSessionId)) && !detail.notificationId) {
        openHomeCanonicalRef.current?.();
        return;
      }
      if (conversationRef.current || currentNoteSurface) return;
      if (detail.notificationId) {
        void rpc('notification.get', { notificationId: detail.notificationId }).then(item => openNotificationRef.current(item)).catch(showError);
        return;
      }
      if (detail.targetHref && detail.targetHref.startsWith('/~/session/')) {
        const sessionId = decodeURIComponent(detail.targetHref.slice('/~/session/'.length));
        if (sessionId) void openExistingSession(sessionId).catch(showError);
      }
    };
    window.addEventListener('worka-mini-window-restore', onRestore);
    return () => window.removeEventListener('worka-mini-window-restore', onRestore);
  }, [currentNoteSurface, homeSessionId, openExistingSession, rpc, showError]);
  // Until some conversation on the desk has messages there is no conversation to tell the composer's from.
  const deskHasChats = useMemo(() => desktopConversations(snapshot?.sessions ?? EMPTY_SESSIONS, desktopId).some(session => session.hasMessages), [snapshot?.sessions, desktopId]);
  // Prompt on the first usable local desktop even before opening a conversation.
  // Restored desktops with a lost model still ask only when the user opens chat.
  const askedForModel = useRef(false);
  const welcome = useSuperAgentWelcome({
    enabled: homeEnabled === true,
    ready: online && desktopReady && routing.pageReady && Boolean(snapshot) && !currentNoteSurface
      && !parseWorkbenchHref(routing.history.getSnapshot().href)?.sessionId,
    desktopId, locale, modelStatus: modelStatus?.status, onModelsChanged: refreshModelSettings,
  });
  useEffect(() => { askedForModel.current = false; }, [client]);
  useEffect(() => {
    if (!online || !bridge || !desktopReady || !routing.pageReady || !snapshot || !modelStatus || homeEnabled === undefined || askedForModel.current
      || welcome.ownsModelSetup || welcome.handledModelInvitation) return;
    if (!shouldPromptForDesktopModel(modelStatus.status, Boolean(conversation), emptyDesktop)) return;
    askedForModel.current = true;
    void requestDesktopModel();
  }, [online, bridge, desktopReady, routing.pageReady, snapshot, conversation, modelStatus, emptyDesktop, homeEnabled, welcome.ownsModelSetup, welcome.handledModelInvitation]);
  const activeSkillConnection = useMemo(
    () => (snapshot?.skillConnections ?? []).find((relation) => relation.id === connectionEditorId),
    [connectionEditorId, snapshot?.skillConnections],
  );

  const handleOpenDetails = useCallback((noteId: NoteId, showState = false, runId?: string) => {
    const readiness = !showState && !runId
      ? resources.queries.get<import('@dsh-workbench/runtime/internal').NoteReadiness>('note.readiness', { noteId }).get().value
      : undefined;
    const setup = readiness?.initialization;
    if (setup?.state === 'required' && setup.sessionId
      && readiness?.prerequisites?.some(item => item.connection?.configured === false)) {
      void openExistingSession(setup.sessionId).catch(cause => {
        if (!(cause instanceof SurfaceNavigationBlocked)) showError(cause);
      });
      return;
    }
    const current = conversationRef.current;
    let protection: typeof pendingNoteGuard.current;
    if (current && current.noteId !== noteId && selectionExit.current?.available) {
      const frame = document.querySelector<HTMLIFrameElement>('.native-conversation-frame-wrap iframe');
      const previousFocus = document.activeElement === frame ? frame?.contentDocument?.activeElement as HTMLElement | null : document.activeElement as HTMLElement | null;
      const note = workspace.current()?.notes?.find(item => item.id === noteId);
      const target = { desktopId, noteId, sessionId: note?.sessionId };
      const release = selectionExit.current.protect();
      if (release) {
        switchInput.current?.select(conversationInputKey(target), frame, true, conversationKey(target));
        releaseNoteGuard();
        const abort = () => {
          if (pendingNoteGuard.current !== protection) return;
          releaseNoteGuard(); switchInput.current?.park();
          if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
        };
        pendingNoteGuard.current = protection = { noteId, release, abort, timer: setTimeout(abort, 2500) };
      }
    }
    if (showState || runId) {
      const pendingOrigin = snapshotOriginBeforeNote(noteId, desktopId, true);
      if (openDetail(noteId, showState)) {
        routing.commitPresented(noteHref(noteId, '/'), { origin: pendingOrigin });
        setDetailSection(runId ? {noteId, tab: 'runs', runId} : null);
      } else protection?.abort();
      return;
    }
    const previous = routing.routes.get(noteId);
    void routing.navigate(previous.pathname + previous.search).catch(cause => {
      protection?.abort();
      if (!(cause instanceof SurfaceNavigationBlocked)) showError(cause);
    });
  }, [openDetail, desktopId, workspace.current, resources.queries, openExistingSession, showError]);
  const focusConversationComposer = useCallback(() => {
    const target = conversationRef.current;
    if (target && window.matchMedia('(pointer: fine)').matches)
      setComposerFocusIntent({ target, requestId: crypto.randomUUID() });
  }, []);
  const completeWelcome = useCallback(async () => {
    const accepted = await welcome.complete();
    setKnownHome({ desktopId: accepted.desktopId, sessionId: accepted.sessionId });
  }, [welcome.complete]);
  const [welcomeHomeEntry, setWelcomeHomeEntry] = useState<{ desktopId: string; intent: SurfaceNavigationIntent }>();
  const enterWelcome = useCallback(() => {
    const accepted = welcome.enter();
    if (!accepted) return;
    if (accepted.desktopId === desktopId) {
      selectHome(true);
      focusConversationComposer();
    } else {
      // Another tab may have completed the same first visit on a different desk.
      const intent = surfaceNavigation.begin({ kind: 'conversation', id: accepted.sessionId });
      void switchDesktop(accepted.desktopId, intent).then(() => {
        if (surfaceNavigation.current(intent)) setWelcomeHomeEntry({ desktopId: accepted.desktopId, intent });
      }).catch(cause => { if (!(cause instanceof SurfaceNavigationBlocked)) showError(cause); });
    }
  }, [welcome.enter, desktopId, selectHome, focusConversationComposer, surfaceNavigation, switchDesktop, showError]);
  useEffect(() => {
    if (!welcomeHomeEntry) return;
    if (!surfaceNavigation.current(welcomeHomeEntry.intent) || !homeEnabled) { setWelcomeHomeEntry(undefined); return; }
    if (desktopId !== welcomeHomeEntry.desktopId || snapshot?.desktopId !== welcomeHomeEntry.desktopId || !routing.pageReady) return;
    // Let the destination's normal Home selection settle before issuing its focus/expand intent.
    setWelcomeHomeEntry(undefined);
    selectHome(true);
    focusConversationComposer();
  }, [welcomeHomeEntry, surfaceNavigation, homeEnabled, desktopId, snapshot?.desktopId, routing.pageReady, selectHome, focusConversationComposer]);
  const welcomeComposerTarget = useCallback(() => {
    if (knownHome && knownHome.desktopId !== desktopId) return null;
    const surface = document.querySelector<HTMLElement>('.native-conversation-popover[data-mascot]:not([hidden]) .native-mascot-surface');
    const rect = surface?.getBoundingClientRect();
    return rect && rect.width > 0 && rect.height > 0 ? rect : null;
  }, [knownHome, desktopId]);
  const openScheduleConversation = useCallback((prefill: string, noteId?: NoteId) => {
    openConversation({ newSession: true, prefill, ...(noteId ? { noteId } : {}) }, undefined, () => {
      const target = conversationRef.current;
      if (target) setComposerFocusIntent({ target, requestId: crypto.randomUUID() });
    });
  }, [openConversation]);
  const handleOpenBlank = useCallback((anchor: Anchor, canvasPosition?: Anchor) => openConversation({ anchor, showBubble: true, ...(canvasPosition ? { canvasPosition } : {}) }, undefined, focusConversationComposer), [openConversation, focusConversationComposer]);
  const handleOpenLink = useCallback((linkFrom: NoteId, linkTo: NoteId, anchor: Anchor) => {
    openConversation({ anchor: noteOrigin(linkFrom) ?? anchor, newSession: true, prefill: linkPrefill(), context: { linkFrom, linkTo } });
  }, [openConversation]);
  const openNoteConversation = useCallback((note: NoteSummary, anchor?: Anchor, activity?: NoteActivityEntry) => {
    const request = { noteId: note.id, anchor, ...(activity?.runId ? { context: { runId: activity.runId } } : {}) };
    if (activity?.sessionId) {
      void openExistingSession(activity.sessionId, undefined, request).catch(cause => { if (!(cause instanceof SurfaceNavigationBlocked)) showError(cause); });
    } else openConversation(request);
  }, [openConversation, openExistingSession, showError]);
  const handleRenameGroup = useCallback(async (group: CanvasGroup, name: string) => {
    patchGroupLocal(group.id, { name });
    try { await callMutation("canvas.group.update", { id: group.id, name }, `rename-group:${group.id}`); }
    catch { patchGroupLocal(group.id, { name: group.name }); }
    finally { await Promise.all([refresh("mutation"), retrySection("groups")]); }
  }, [callMutation, patchGroupLocal, refresh, retrySection]);
  const handleDrawStart = useCallback(() => { setDrawMode(true); setDrawRect(null); }, []);
  const handleDrawCancel = useCallback(() => { setDrawMode(false); setDrawRect(null); }, []);
  const handleDrawComplete = useCallback((rect: CanvasGroup) => setDrawRect(rect), []);
  const drawRectRef = useRef(drawRect); drawRectRef.current = drawRect;
  const handleCreateGroup = useCallback(async (name: string) => {
    const rect = drawRectRef.current;
    if (!rect) return;
    try {
      await callMutation("canvas.group.create", { name, x: rect.x, y: rect.y, width: rect.width, height: rect.height }, "create-group");
      setDrawMode(false);
      setDrawRect(null);
    } catch {
      // callMutation reports the server error; keep the form open for correction.
    }
  }, [callMutation]);
  const handleDeleteGroup = useCallback(async (group: CanvasGroup) => {
    const deletedGroup = { ...group };
    const deletedDesktopId = desktopId;
    try {
      await callMutation("canvas.group.delete", { groupId: group.id }, `delete-group:${group.id}`);
      const restoreAction = async () => {
        undoGroupDeleteRef.current = null;
        setToast(null);
        try {
          await callMutation("canvas.group.create", {
            desktopId: deletedDesktopId,
            id: deletedGroup.id,
            name: deletedGroup.name,
            x: deletedGroup.x,
            y: deletedGroup.y,
            width: deletedGroup.width,
            height: deletedGroup.height,
          }, "restore-group");
          showToast(ui("已恢复范围“{p0}”", { p0: deletedGroup.name }));
        } catch (e) {
          showError(e, ui("恢复范围失败"));
        }
      };
      undoGroupDeleteRef.current = restoreAction;
      showToast(ui("已删除范围“{p0}”", { p0: deletedGroup.name }), {
        action: { label: ui("撤销"), onUndo: () => { void restoreAction(); } },
      });
    } catch { /* callMutation reports the server error */ }
  }, [callMutation, showToast, desktopId]);

  const navigateToNote = useCallback(async (noteId: string, itemId?: string) => {
      const intent = surfaceNavigation.begin({ kind: "note", id: noteId });
      if (!surfaceNavigation.admit(intent)) throw new SurfaceNavigationBlocked();
      const pendingOrigin = snapshotOriginBeforeNote(noteId, undefined, true);
      await navigateToRecord({noteId, ...(itemId ? {recordId:itemId} : {})}, {
        find: id => workspace.current()?.notes?.find(note => note.id === id),
        reveal: async id => { await locateDesktopNote(id, intent, false); await refresh("mutation"); },
        deliver: () => {
          if (!setDetailNoteId(noteId, intent)) throw new SurfaceNavigationBlocked();
          setPanel(null); setDetailSection(null); setConnectionListNoteId(null);
          noteFocus.set({noteId,itemId});setConnectionFocusNoteId(noteId);
          if (itemId && !surfaceNavigation.protected(noteId)) {
            routing.commitPresented(noteHref(noteId, '/') + routing.routes.get(noteId).search, { origin: pendingOrigin });
          } else {
            routing.showNote(noteId, { origin: pendingOrigin });
          }
        },
      });
  }, [refresh, locateDesktopNote, setDetailNoteId, noteFocus, surfaceNavigation, snapshotOriginBeforeNote, routing.showNote, routing.commitPresented, routing.routes]);
  const navigateToSetup = useCallback(async (noteId: string) => {
    await navigateToNote(noteId);
    setDetailSection({noteId, tab:"setup"});
  }, [navigateToNote]);
  // Note views keep one navigation identity; the conversation opener follows the current desk.
  const openConversationRef = useRef(openConversation); openConversationRef.current = openConversation;
  const activeNoteSessionRef = useRef<{ noteSurface?: string | null; sessionId?: string }>({});
  activeNoteSessionRef.current = { noteSurface: currentNoteSurface, sessionId: boundSessionId ?? conversation?.sessionId };
  const navigation = useMemo(() => ({ focus: noteFocus, open: navigateToNote, setup:navigateToSetup,
    routes: routing.routes, navigate: routing.request, waitForNavigation: routing.waitForNavigation,
    openHref: async (href: string, options?: {replace?:boolean;sourceSessionId?:string;anchor?:Anchor}) => { await routing.navigate(href, options?.replace ? 'replace' : 'push', true, options?.sourceSessionId, options?.anchor); },
    openConversation: (request: Omit<ConversationTarget, 'anchor'>) => openConversationRef.current(request),
    activeSessionId: (noteId: string) => activeNoteSessionRef.current.noteSurface === noteId ? activeNoteSessionRef.current.sessionId : undefined }), [noteFocus, navigateToNote, navigateToSetup, routing.routes, routing.request, routing.waitForNavigation, routing.navigate]);
  const openTemplates = useCallback(() => { setLibraryFilter('template'); setPanel("library"); }, []);
  const toggleConnections = useCallback(() => setShowAllConnections(value => !value), []);
  const openExistingSessionRef = useRef(openExistingSession); openExistingSessionRef.current = openExistingSession;
  const boardOpenSession = useCallback((sessionId: SessionId) => openExistingSessionRef.current(sessionId), []);
  const openBubble = useCallback((session: BubblePlacement, anchor: Anchor) => {
    void openExistingSessionRef.current(session.id, undefined, { anchor: bubbleOrigin(session.id) ?? anchor })
      .catch(cause => { if (!(cause instanceof SurfaceNavigationBlocked)) showError(cause); });
  }, [showError]);
  const showComposingBubble = Boolean(conversation?.showBubble || (conversation && composingBubbleTarget === conversation));
  const placedConversations = useMemo(() => {
    const sessions = snapshot?.sessions ?? EMPTY_SESSIONS;
    const ordinary = canvasConversations(sessions, boardNotes, currentNoteSurface || !showComposingBubble ? undefined : activeSessionId);
    return homeSessionId ? ordinary.filter(session => session.id !== homeSessionId) : ordinary;
  }, [boardNotes, snapshot?.sessions, activeSessionId, currentNoteSurface, showComposingBubble, homeSessionId]);
  const { bubbles, placedBubbles, recentBubbleId, getBubbleActivityTime } = useConversationBubbles(
    placedConversations, snapshot?.workspace?.autoHideChatIcons === true, conversation ? activeSessionId : undefined);
  const selectedCanvasSessionId = conversation && activeSessionId && bubbles.some(session => session.id === activeSessionId) ? activeSessionId : undefined;

  const closeConversation = useCallback(() => {
    if (homeEnabled) {
      if (!currentNoteSurface && parseWorkbenchHref(routing.history.getSnapshot().href)?.pageHref === '/' && routing.closeSession()) return;
      if (currentNoteSurface && routing.closeSession()) return;
      if (!currentNoteSurface) {
        void routing.navigate('/', 'replace').then(() => {
          selectHome();
        }).catch(showError);
        return;
      }
    }
    if (routing.closeSession()) return;
    surfaceNavigation.cancel(); clearRoutedConversation();
  }, [surfaceNavigation, routing.closeSession, routing.navigate, routing.history, clearRoutedConversation, homeEnabled, currentNoteSurface, selectHome, showError]);
  const removeBubbleStateRef = useRef({ homeEnabled, homeSessionId, chatboxSessionId, updateSessionPresentation, closeConversation });
  removeBubbleStateRef.current = { homeEnabled, homeSessionId, chatboxSessionId, updateSessionPresentation, closeConversation };
  const removeBubble = useCallback((sessionId: SessionId) => {
    const { homeEnabled, homeSessionId, chatboxSessionId, updateSessionPresentation, closeConversation } = removeBubbleStateRef.current;
    if (sessionId === homeSessionId) return;
    if (homeEnabled && sessionId === chatboxSessionId) homeReturnAnchor.current = bubbleOrigin(sessionId);
    void updateSessionPresentation(sessionId, null);
    if (homeEnabled && sessionId === chatboxSessionId) closeConversation();
  }, []);
  const openInbox = useCallback(() => setPanel("activity"), []);
  const previousToastNotificationsRef = useRef<NotificationSummary[]>([]);
  const toastNotifications = useMemo(() => {
    if (!snapshot?.notifications) return undefined;
    const next = retainRecordListIdentity(previousToastNotificationsRef.current, inboxNotifications(snapshot.notifications, snapshot.interactions ?? [], true)) as NotificationSummary[];
    previousToastNotificationsRef.current = next;
    return next;
  }, [snapshot?.notifications, snapshot?.interactions]);
  const openToastNotification = useCallback((entry: NotificationStackEntry) => openNotificationRef.current(entry.item, entry), []);
  const toggleSearch = useCallback(() => setSearchOpen(open => !open), []);
  const refreshEvent = useCallback(() => { void refresh("event"); }, [refresh]);
  const refreshComponents = useCallback(() => refresh("event"), [refresh]);
  const flushSaves = useCallback(() => saves.flush(), [saves]);
  const openSessionConversation = useCallback((sessionId: SessionId) => openConversationRef.current({ sessionId }), []);
  const submitReference = useCallback((request: ReferenceSendRequest, signal: AbortSignal) => sendReference(request, signal, rpc), [rpc]);
  const openReferenceSource = useCallback((id: string, source?: ReferenceSource, sourceSessionId?: string) => {
    const intent = surfaceNavigation.begin({ kind: 'note', id });
    void locateDesktopNote(id, intent, true, sourceSessionId).then(async () => {
      if (!source || !surfaceNavigation.current(intent)) return;
      const result = await revealReferenceSource(source, () => surfaceNavigation.current(intent) && !surfaceNavigation.protected(id));
      if (result === 'missing') showToast(ui("已打开来源便笺，但批注的位置已经变了"), { tone: 'info' });
      else if (result === 'fallback') showToast(ui("找到了相近的位置，请对照截图确认"), { tone: 'info' });
    }).catch(error => { if (surfaceNavigation.current(intent)) showError(error); });
  }, [locateDesktopNote, surfaceNavigation, showToast]);
  const openComponentNote = useCallback((id: string) => { void locateDesktopNote(id).catch(e => showError(e)); }, [locateDesktopNote, showToast]);
  const [desktopImageDropActive, setDesktopImageDropActive] = useState(false);
  const [pinFlight, setPinFlight] = useState<PinFlightSpec | null>(null);
  const handlePinToDesktop = useCallback(async (request: PinToDesktopRequest) => {
    const activeDesktopId = desktop.currentId();
    if (!activeDesktopId) return;
    if (!online) {
      showToast(ui('当前离线，连线后才能固定到桌面'), { tone: 'warning' });
      return;
    }
    try {
      const pinned = await pinToDesktop({
        rpc,
        desktopId: activeDesktopId,
        locale,
        viewport: cameraCommands.viewportRect(),
        request,
      });
      void refresh('event');
      if (activeDesktopId === desktop.currentId()) {
        const box = { x: pinned.x, y: pinned.y, width: pinned.width, height: pinned.height };
        const viewport = { width: window.innerWidth, height: window.innerHeight };
        const currentCam = cameraStore.getSnapshot();
        const visible = cameraShowsBox(currentCam, box, viewport);
        const targetCam = visible ? currentCam : cameraForCommand({ kind: 'focus', box }, currentCam, [box], viewport);
        if (!visible) cameraCommands.run({ kind: 'focus', box });
        const targetRect = {
          left: Math.round(targetCam.x + pinned.x * targetCam.scale),
          top: Math.round(targetCam.y + pinned.y * targetCam.scale),
          width: Math.max(48, Math.round(pinned.width * targetCam.scale)),
          height: Math.max(48, Math.round(pinned.height * targetCam.scale)),
        };
        const fromRect = request.originRect ?? {
          left: Math.round((viewport.width - Math.min(240, targetRect.width)) / 2),
          top: Math.round(Math.max(48, viewport.height - 180)),
          width: Math.min(240, targetRect.width),
          height: Math.min(160, targetRect.height),
        };
        const leadImage = request.images?.[0];
        let imageSrc: string | undefined;
        let revokeImageSrc = false;
        if (pinned.kind === 'image' && leadImage) {
          if ('src' in leadImage) {
            imageSrc = leadImage.src;
          } else if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
            imageSrc = URL.createObjectURL(leadImage.file);
            revokeImageSrc = true;
          }
        }
        setPinFlight({
          id: `${pinned.noteId}:${Date.now()}`,
          kind: pinned.kind,
          title: pinned.name,
          ...(pinned.snippet ? { snippet: pinned.snippet } : {}),
          ...(imageSrc ? { imageSrc, revokeImageSrc } : {}),
          from: fromRect,
          to: targetRect,
        });
      }
      showToast(ui('已固定到桌面'), {
        action: {
          label: ui('查看'),
          onUndo: () => {
            if (activeDesktopId === desktop.currentId()) {
              cameraCommands.run({ kind: 'focus', box: { x: pinned.x, y: pinned.y, width: pinned.width, height: pinned.height } });
            }
            void locateDesktopNote(pinned.noteId).catch(cause => showError(cause));
          },
        },
      });
    } catch (cause) {
      showError(cause, ui('固定到桌面失败'));
      throw cause;
    }
  }, [cameraCommands, cameraStore, desktop, locale, locateDesktopNote, online, refresh, rpc, showError, showToast]);
  useEffect(() => {
    if (!online || !desktopId) {
      setDesktopImageDropActive(false);
      return;
    }
    let dragDepth = 0;
    const desktopSurfaceReady = (target: EventTarget | null) => {
      if (currentNoteSurface || panel || searchOpen || drawMode || annotationSelecting || archiveTarget || noteToDelete || welcome.visible) return false;
      if (target instanceof Element && target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="dialog"], iframe')) return false;
      return true;
    };
    const hasFileDrag = (event: DragEvent) => Boolean(event.dataTransfer?.types && Array.from(event.dataTransfer.types).includes('Files'));
    const onDragEnter = (event: DragEvent) => {
      if (!hasFileDrag(event) || !desktopSurfaceReady(event.target)) return;
      dragDepth++;
      setDesktopImageDropActive(true);
    };
    const onDragOver = (event: DragEvent) => {
      if (!hasFileDrag(event) || !desktopSurfaceReady(event.target)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      setDesktopImageDropActive(true);
    };
    const onDragLeave = (event: DragEvent) => {
      if (!hasFileDrag(event)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0 || !event.relatedTarget) {
        dragDepth = 0;
        setDesktopImageDropActive(false);
      }
    };
    const onDrop = (event: DragEvent) => {
      dragDepth = 0;
      setDesktopImageDropActive(false);
      if (!hasFileDrag(event) || !desktopSurfaceReady(event.target)) return;
      const files = Array.from(event.dataTransfer?.files ?? []).filter(isSupportedImageFile);
      if (files.length === 0) return;
      event.preventDefault();
      void handlePinToDesktop({
        kind: 'image',
        images: files.slice(0, 12).map(file => ({ file, name: file.name })),
        originRect: { left: Math.round(event.clientX - 60), top: Math.round(event.clientY - 45), width: 120, height: 90 },
      }).catch(() => {});
    };
    const onPaste = (event: ClipboardEvent) => {
      const active = document.activeElement;
      if (!desktopSurfaceReady(active) || !desktopSurfaceReady(event.target)) return;
      const items = Array.from(event.clipboardData?.items ?? []);
      const files = items
        .filter(item => item.kind === 'file')
        .map(item => item.getAsFile())
        .filter((file): file is File => Boolean(file && isSupportedImageFile(file)));
      if (files.length === 0) return;
      event.preventDefault();
      void handlePinToDesktop({
        kind: 'image',
        images: files.slice(0, 12).map(file => ({ file, name: file.name })),
      }).catch(() => {});
    };
    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    window.addEventListener('paste', onPaste);
    return () => {
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
      window.removeEventListener('paste', onPaste);
      setDesktopImageDropActive(false);
    };
  }, [annotationSelecting, archiveTarget, currentNoteSurface, desktopId, drawMode, handlePinToDesktop, noteToDelete, online, panel, searchOpen, welcome.visible]);
  const exitExpanded = useCallback((homeView?: 'expanded', anchor?: Anchor) => {
    if (!exitDetail()) return false;
    setDetailSection(null);
    if (!homeEnabled) requestConversation(null, () => { conversationRef.current = null; setConversation(null); });
    selectHome(homeView === 'expanded', anchor);
    routing.commitPresented('/', { replace: true });
    return true;
  }, [exitDetail, requestConversation, homeEnabled, selectHome, routing]);
  useLayoutEffect(() => registerDesktopReturn(() => {
    if (!exitExpanded()) return false;
    setPanel(null); setActivityDetail(undefined); setSearchOpen(false); setSearchQuery('');
    setConnectionEditorId(null); setConnectionListNoteId(null); setConnectionFocusNoteId(null);
    setDrawMode(false); setDrawRect(null); setAnnotationSelecting(false);
    return true;
  }), [exitExpanded]);
  const openHomeCanonical = useCallback((anchor?: Anchor, onAccepted?: () => void) => {
    const snap = routing.history.getSnapshot();
    if (snap.pageHref !== '/') {
      if (!exitExpanded('expanded', anchor)) return false;
    } else {
      if (parseWorkbenchHref(snap.href)?.sessionId) routing.commitPresented('/', { replace: true });
      if (!selectHome(true, anchor)) return false;
    }
    setPanel(null);
    onAccepted?.();
    return true;
  }, [routing, exitExpanded, selectHome]);
  openHomeCanonicalRef.current = openHomeCanonical;
  const closeNoteDetails = useCallback((skipWithinNote = false) => {
    const route = parseWorkbenchHref(routing.history.getSnapshot().href);
    const rootHref = route?.noteId ? noteHref(route.noteId, '/') : undefined;
    // A session suffix can share the note subpage without covering it in the split view.
    if (!homeEnabled && route?.sessionId && (skipWithinNote || !rootHref || route.pathname === rootHref)) { routing.closeSession(); return; }
    // A Back action within a note stays in that note. Clicking the explicit
    // origin breadcrumb skips sub-routes and returns to that origin directly.
    if (!skipWithinNote && route?.noteId) {
      if (routing.history.backWithinNote(route.noteId)) return;
      if (rootHref && route.pathname !== rootHref) {
        void routing.navigate(rootHref + route.search, 'replace').catch(cause => {
          if (!(cause instanceof SurfaceNavigationBlocked)) showError(cause);
        });
        return;
      }
    }
    const origin = routing.history.getSnapshot().origin;
    if (origin) {
      const exists = origin.kind !== 'note' || (workspace.current()?.notes ?? []).some(note => note.id === origin.noteId && !note.archived);
      const matchesOrigin = (entry: { href: string; pageHref: string }) => origin.kind === 'note'
        ? parseWorkbenchHref(entry.href)?.noteId === origin.noteId
        : entry.pageHref === '/';
      if (exists && origin.desktopId === desktop.currentId()) {
        if (skipWithinNote && route?.noteId && routing.history.stepOutOfNote(route.noteId, matchesOrigin)) return;
        const atOriginPage = origin.kind === 'note'
          ? routing.history.previousNoteId() === origin.noteId
          : routing.history.previousPageHref() === '/';
        if (atOriginPage && routing.history.step(-1)) return;
      }
      if (origin.kind === 'note') {
        void locateDesktopNote(origin.noteId, undefined, false).then(() => {
          setDetailSection(null);
          routing.showNote(origin.noteId);
        }).catch(cause => {
          if (cause instanceof SurfaceNavigationBlocked) return;
          if (exitExpanded()) showToast(ui("来源便笺已经不在了，已回到桌面"), { tone: 'info' });
        });
        return;
      }
      if (!exitExpanded(origin.kind === 'home' ? 'expanded' : undefined)) return;
      if (origin.kind === 'panel') { setActivityDetail(origin.activityDetail); setPanel(origin.panel); }
      return;
    }
    exitExpanded();
  }, [exitExpanded, locateDesktopNote, showToast, homeEnabled, routing]);
  /** Evidence of a run: the note's state page, positioned at the path the run touched. */
  const openStateAt = useCallback((noteId: NoteId, path?: string) => {
    const pendingOrigin = snapshotOriginBeforeNote(noteId, desktopId, true);
    if (!openDetail(noteId, true)) return;
    setPanel(null);
    setDetailSection({ noteId, tab: "state", statePath: path });
    routing.showNote(noteId, { origin: pendingOrigin });
  }, [openDetail, desktopId, snapshotOriginBeforeNote, routing.showNote]);
  const createConversationAtCenter = useCallback((noteId?: NoteId) => {
    const anchor = { x: window.innerWidth / 2, y: window.innerHeight / 2 };
    return noteId
      ? openConversation({ noteId, newSession: true, anchor: noteOrigin(noteId) ?? anchor }, undefined, focusConversationComposer)
      : openConversation({ newSession: true, showBubble: true, anchor }, undefined, focusConversationComposer);
  }, [openConversation, focusConversationComposer]);
  const createComposerConversation = useCallback((noteId?: NoteId) => {
    const accepted = createConversationAtCenter(presentedNoteSurface ?? noteId);
    if (!accepted) showToast(new SurfaceNavigationBlocked().message, { tone: 'warning' });
    return accepted;
  }, [createConversationAtCenter, presentedNoteSurface, showToast]);
  const openRecentPanel = useCallback(() => setPanel("recent"), []);
  const toggleAnnotating = useCallback(() => { setDrawMode(false); setAnnotationSelecting(value => !value); }, []);
  const panelCallbacks = useMemo(() => ({
    draft: (state: { sessionId: string; empty: boolean }) => handleDraftState(conversation, state),
    opened: (id: SessionId) => handleSessionOpened(conversation, id),
    reading: (id: SessionId | undefined, receipt?: string) => { if (conversationRef.current === conversation) setReadableSessionId(id, receipt); },
    starter: (text: string) => {
      if (conversation && conversationRef.current === conversation) setComposerFocusIntent({ target: conversation, requestId: crypto.randomUUID(), text });
    },
  }), [conversation, handleDraftState, handleSessionOpened]);
  const switchInputError = useCallback((retry: () => void, deferred?: { text: string; files: File[] }, clearText?: () => void, clearFiles?: () => void, uncertain?: boolean) => {
    if (deferred?.text) {
      showToast(ui('Tab 后的输入已保留，可复制后粘贴到当前控件。'), { tone: 'warning', action: { label: ui('复制'), onUndo: () => {
        void Promise.resolve().then(() => navigator.clipboard.writeText(deferred.text)).then(() => { clearText?.(); retry(); }).catch(() => showToast(ui('复制失败，请重试'), { tone: 'warning' }));
      } } });
    } else if (deferred?.files.length) {
      showToast(uncertain ? ui('附件是否已添加尚未确认，请检查对话后再取回。') : ui('切换时的附件已保留，可取回后手动添加。'), { tone: 'warning', action: { label: ui('取回附件'), onUndo: () => {
        try { for (const file of deferred.files) {
          const url = URL.createObjectURL(file), link = document.createElement('a'); link.href = url; link.download = file.name; link.click();
          setTimeout(() => URL.revokeObjectURL(url), 60_000);
        } } catch { showToast(ui('附件取回失败，输入仍保留，请重试。'), { tone: 'warning' }); return; }
        showToast(ui('确认附件已保存后继续。'), { tone: 'warning', action: { label: ui('继续'), onUndo: () => { clearFiles?.(); retry(); } } });
      } } });
    } else showToast(ui('输入仍保留在切换中的草稿里，暂时无法写入对话。'), { tone: 'warning', action: { label: ui('重试'), onUndo: retry } });
  }, [showToast]);
  const openConnectionById = useCallback((id: string) => {
    const relation = workspace.current()?.skillConnections?.find(item => item.id === id);
    if (relation) openConnection(relation);
    else { void routing.navigate(`/connections/${encodeURIComponent(id)}`).catch(showError); }
  }, [workspace.current, openConnection, routing.navigate, showError]);
  const showNoteRelations = useCallback((noteId: NoteId) => { setConnectionEditorId(null); setConnectionListNoteId(noteId); setConnectionFocusNoteId(noteId); }, []);
  const oldestNoteAt = useMemo(() => Math.min(Infinity, ...(snapshot?.notes ?? []).map(note => Date.parse(note.createdAt ?? '') || Infinity)), [snapshot?.notes]);
  const quietUpdates = useMemo(() => isNewWorkbench(Number.isFinite(oldestNoteAt) ? oldestNoteAt : undefined, 3, Date.now(), client.transport.connectionId === 'local' ? undefined : connectionProfileKey(client)), [oldestNoteAt]);
  const detailNotes = useMemo(() => heldNotes.current.size ? [...heldNotes.current.values(), ...(snapshot?.notes ?? [])] : (snapshot?.notes ?? EMPTY_LIST), [snapshot?.notes, desktopId]);
  const workspaceSections = useMemo(() => ({ sections: workspace.sections, retrySection }), [workspace.sections, retrySection]);
  const handleManualBackendUpdate = useCallback((prefill: string) => openConversationRef.current({ newSession: true, prefill }, undefined, focusConversationComposer), [focusConversationComposer]);
  const updateControl = useMemo(
    () => <UpdatesControl queries={resources.queries} desktopId={desktopId} quiet={quietUpdates} onOpenSession={openSessionConversation} onManualBackendUpdate={handleManualBackendUpdate} onUpdateCountChange={setUpdateCount} />,
    [resources.queries, desktopId, quietUpdates, openSessionConversation, handleManualBackendUpdate],
  );
  const phoneBusyStateRef = useRef<() => boolean>(() => true);
  phoneBusyStateRef.current = () => !phoneComposerIdle || loading || !!loadError || !!panel || searchOpen || shortcutsOpen || annotationSelecting || drawMode
    || !!currentNoteSurface || !!archiveTarget || !!noteToDelete || !!connectionEditorId || !!connectionListNoteId
    || Object.values(pending).some(Boolean) || saves.busy || surfaceNavigation.editingSnapshot().length > 0
    || (snapshot?.interactions?.length ?? 0) > 0 || (snapshot?.sessions ?? []).some(session => session.status === 'running' || session.status === 'needs-input');
  const isPhoneBusy = useCallback(() => phoneBusyStateRef.current(), []);
  const rawBoundPhoneSession = boundSessionId ? snapshot?.sessions?.find(session => session.id === boundSessionId) : undefined;
  const previousBoundPhoneSessionRef = useRef<SessionSummary | undefined>(undefined);
  const boundPhoneSession = useMemo(() => {
    if (!rawBoundPhoneSession) {
      previousBoundPhoneSessionRef.current = undefined;
      return undefined;
    }
    const prev = previousBoundPhoneSessionRef.current;
    if (prev && prev.id === rawBoundPhoneSession.id && prev.desktopId === rawBoundPhoneSession.desktopId
      && prev.status === rawBoundPhoneSession.status && (prev.lastReplyAt ?? 0) === (rawBoundPhoneSession.lastReplyAt ?? 0)) {
      return prev;
    }
    const projected: SessionSummary = {
      id: rawBoundPhoneSession.id,
      desktopId: rawBoundPhoneSession.desktopId,
      status: rawBoundPhoneSession.status,
      lastReplyAt: rawBoundPhoneSession.lastReplyAt,
    };
    previousBoundPhoneSessionRef.current = projected;
    return projected;
  }, [rawBoundPhoneSession]);
  const phoneContinuation = useMemo(
    () => ({ desktopId, sessions: boundPhoneSession ? [boundPhoneSession] : snapshot?.sessions ? EMPTY_SESSIONS : undefined, activeSessionId: boundSessionId, busy: isPhoneBusy }),
    [desktopId, boundPhoneSession, snapshot?.sessions !== undefined, boundSessionId, isPhoneBusy],
  );
  const interruptedCount = interrupted.value?.length ?? 0;
  const [auxiliaryReady, setAuxiliaryReady] = useState(() =>
    !window.__WORKBENCH__?.remoteOwner || !window.matchMedia?.(NOTE_RUNTIME_MOBILE_VIEWPORT)?.matches);
  const allowAuxiliary = auxiliaryReady || (Boolean(readableDesktop) && !boardNotes.length);
  useEffect(() => {
    if (!readableDesktop || allowAuxiliary) return;
    const controller = new AbortController();
    void waitForInitialDesktopQuiet(9000, controller.signal).then(() => setAuxiliaryReady(true), () => {});
    return () => controller.abort();
  }, [readableDesktop, allowAuxiliary]);
  const shellSyncing = !online || reconnecting || loading;
  const topbarElement = useMemo(() => <Topbar
    deferSettings={!allowAuxiliary}
    syncing={shellSyncing}
    openModelSettingsRequest={modelSettingsRequest} onModelSettingsClosed={modelSettingsClosed}
    updateControl={updateControl}
    desktopMenu={desktopMenu}
    panel={panel}
    onPanelChange={setPanel}
    onSearch={toggleSearch}
    onPublishMascot={handlePublishMascot}
    activityCounts={activity}
    interruptedCount={interruptedCount}
    updateCount={updateCount}
    phoneContinuation={phoneContinuation}
  />, [shellSyncing, modelSettingsRequest, modelSettingsClosed, updateControl, desktopMenu, panel, toggleSearch, handlePublishMascot, activity, interruptedCount, updateCount, phoneContinuation, allowAuxiliary]);
  const desktopBrandElement = useMemo(() => <DesktopBrand workspaceName="" />, []);
  const boardHandlersRef = useRef({ handleOpenBlank, handleOpenLink, openNoteConversation, handleOpenDetails, openConnection });
  boardHandlersRef.current = { handleOpenBlank, handleOpenLink, openNoteConversation, handleOpenDetails, openConnection };
  const boardOpenBlank = useCallback((anchor: Anchor, canvasPosition?: Anchor) => { boardHandlersRef.current.handleOpenBlank(anchor, canvasPosition); }, []);
  const boardOpenLink = useCallback((fromId: NoteId, toId: NoteId, anchor: Anchor) => { boardHandlersRef.current.handleOpenLink(fromId, toId, anchor); }, []);
  const boardOpenNote = useCallback((note: NoteSummary, anchor: Anchor, activity?: NoteActivityEntry) => { boardHandlersRef.current.openNoteConversation(note, anchor, activity); }, []);
  const boardOpenDetails = useCallback((noteId: NoteId, showState?: boolean, runId?: string) => { boardHandlersRef.current.handleOpenDetails(noteId, showState, runId); }, []);
  const boardSelectConnection = useCallback((relation: SkillConnectionSummary) => { boardHandlersRef.current.openConnection(relation); }, []);
  const previousBoardSessionsByIdRef = useRef(new Map<string, SessionSummary>());
  const previousBoardSessionsRef = useRef<SessionSummary[]>(EMPTY_SESSIONS);
  const boardSessions = useMemo(() => {
    const allSessions = snapshot?.sessions;
    if (!allSessions?.length) return EMPTY_SESSIONS;
    const noteIds = new Set(boardNotes.map(note => note.id));
    const referencedIds = new Set<string>();
    for (const note of boardNotes) {
      if (note.sessionId) referencedIds.add(note.sessionId);
      if (note.activeRun?.sessionId) referencedIds.add(note.activeRun.sessionId);
      if (note.latestRun?.sessionId) referencedIds.add(note.latestRun.sessionId);
    }
    const nextById = new Map<string, SessionSummary>();
    const projected: SessionSummary[] = [];
    for (const session of allSessions) {
      if (!((session.noteId && noteIds.has(session.noteId)) || referencedIds.has(session.id))) continue;
      const unread = (session.lastReplyAt ?? 0) > (session.seenReplyAt ?? 0);
      const prior = previousBoardSessionsByIdRef.current.get(session.id);
      const priorUnread = prior ? (prior.lastReplyAt ?? 0) > (prior.seenReplyAt ?? 0) : false;
      const value = prior && prior.id === session.id && prior.noteId === session.noteId
        && prior.status === session.status && prior.hasMessages === session.hasMessages && priorUnread === unread
        ? prior
        : session;
      nextById.set(session.id, value);
      projected.push(value);
    }
    previousBoardSessionsByIdRef.current = nextById;
    const finalList = projected.length > 0 ? projected : [DESK_HAS_SESSIONS_SENTINEL];
    const retained = retainElementList(previousBoardSessionsRef.current, finalList);
    previousBoardSessionsRef.current = retained;
    return retained;
  }, [snapshot?.sessions, boardNotes]);
  const previousBoardInteractionsRef = useRef<SessionInteraction[]>(EMPTY_LIST);
  const boardInteractions = useMemo(() => {
    const allInteractions = snapshot?.interactions;
    if (!allInteractions?.length) return EMPTY_LIST;
    const boardSessionIds = new Set(boardSessions.map(session => session.id));
    const referencedIds = new Set<string>();
    for (const note of boardNotes) {
      if (note.sessionId) referencedIds.add(note.sessionId);
      if (note.activeRun?.sessionId) referencedIds.add(note.activeRun.sessionId);
      if (note.latestRun?.sessionId) referencedIds.add(note.latestRun.sessionId);
    }
    const pendingList = allInteractions.filter(item =>
      (!item.status || item.status === 'pending') && item.sessionId !== undefined
      && (boardSessionIds.has(item.sessionId) || referencedIds.has(item.sessionId)),
    );
    if (!pendingList.length) return EMPTY_LIST;
    const retained = retainElementList(previousBoardInteractionsRef.current, pendingList);
    previousBoardInteractionsRef.current = retained;
    return retained;
  }, [snapshot?.interactions, boardSessions, boardNotes]);
  const previousConversationNotesRef = useRef<NoteSummary[]>(EMPTY_LIST);
  const conversationNotes = useMemo(() => {
    if (!snapshot?.notes) return undefined;
    if (!snapshot.notes.length) return EMPTY_LIST;
    const retained = projectConversationNotes(previousConversationNotesRef.current, snapshot.notes);
    previousConversationNotesRef.current = retained;
    return retained;
  }, [snapshot?.notes]);
  const previousConversationConnectionsRef = useRef<SkillConnectionSummary[]>(EMPTY_LIST);
  const conversationConnections = useMemo(() => {
    if (!snapshot?.skillConnections) return undefined;
    if (!snapshot.skillConnections.length) return EMPTY_LIST;
    const retained = projectConversationConnections(previousConversationConnectionsRef.current, snapshot.skillConnections);
    previousConversationConnectionsRef.current = retained;
    return retained;
  }, [snapshot?.skillConnections]);
  const previousConversationSessionsRef = useRef<SessionSummary[]>(EMPTY_SESSIONS);
  const conversationSessions = useMemo(() => {
    if (!snapshot?.sessions) return undefined;
    if (!snapshot.sessions.length) return EMPTY_SESSIONS;
    const retained = projectConversationSessions(previousConversationSessionsRef.current, snapshot.sessions);
    previousConversationSessionsRef.current = retained;
    return retained;
  }, [snapshot?.sessions]);
  const previousConversationInteractionsRef = useRef<SessionInteraction[]>(EMPTY_LIST);
  const conversationInteractions = useMemo(() => {
    if (!snapshot?.interactions) return undefined;
    if (!snapshot.interactions.length) return EMPTY_LIST;
    const retained = projectConversationInteractions(previousConversationInteractionsRef.current, snapshot.interactions);
    previousConversationInteractionsRef.current = retained;
    return retained;
  }, [snapshot?.interactions]);
  const previousToastSessionsRef = useRef<SessionSummary[]>(EMPTY_SESSIONS);
  const toastSessions = useMemo(() => {
    if (!snapshot?.sessions) return undefined;
    if (!snapshot.sessions.length) return EMPTY_SESSIONS;
    const retained = projectToastSessions(previousToastSessionsRef.current, snapshot.sessions, homeSessionId);
    previousToastSessionsRef.current = retained;
    return retained;
  }, [snapshot?.sessions, homeSessionId]);
  const previousAnnotationNotesRef = useRef<NoteSummary[]>(EMPTY_LIST);
  const annotationNotes = useMemo(() => {
    const allNotes = snapshot?.notes;
    if (!allNotes?.length) return EMPTY_LIST;
    const retained = projectAnnotationNotes(previousAnnotationNotesRef.current, allNotes);
    previousAnnotationNotesRef.current = retained;
    return retained;
  }, [snapshot?.notes]);
  const getWorkspaceNotes = useCallback(() => workspace.current()?.notes, [workspace.current]);
  const previousAnnotationSessionsByIdRef = useRef(new Map<string, SessionSummary>());
  const previousAnnotationSessionsRef = useRef<SessionSummary[]>(EMPTY_SESSIONS);
  const annotationSessions = useMemo(() => {
    const allSessions = snapshot?.sessions;
    if (!allSessions?.length) return EMPTY_SESSIONS;
    const nextById = new Map<string, SessionSummary>();
    const projected: SessionSummary[] = [];
    for (const session of allSessions) {
      const prior = previousAnnotationSessionsByIdRef.current.get(session.id);
      const value = prior && prior.id === session.id && prior.noteId === session.noteId && prior.title === session.title
        ? prior
        : session;
      nextById.set(session.id, value);
      projected.push(value);
    }
    previousAnnotationSessionsByIdRef.current = nextById;
    const retained = retainElementList(previousAnnotationSessionsRef.current, projected);
    previousAnnotationSessionsRef.current = retained;
    return retained;
  }, [snapshot?.sessions]);
  const currentDesktopMobileOrder = useMemo(() => desktops.find(item => item.id === desktopId)?.mobileNoteOrder, [desktops, desktopId]);
  const handleReorderNote = useCallback(
    async (noteId: string, beforeId: string | null) => (await callMutation("desktop.reorderNote", { desktopId, noteId, beforeId })).mobileNoteOrder ?? [],
    [callMutation, desktopId],
  );
  const referenceOwner = useMemo(
    () => conversation && boundSessionId ? { desktopId, sessionId: boundSessionId } : undefined,
    [Boolean(conversation), desktopId, boundSessionId],
  );

  const conversationNoteSubject = detailSection?.noteId === currentNoteSurface;
  const conversationExpandRequestId = conversationExpandIntent?.target === conversation ? conversationExpandIntent.requestId : undefined;
  const conversationExpandAnchor = conversationExpandIntent?.target === conversation ? conversationExpandIntent.anchor : undefined;
  const conversationFocusRequestId = composerFocusIntent?.target === conversation ? composerFocusIntent.requestId : undefined;
  const conversationFocusText = composerFocusIntent?.target === conversation ? composerFocusIntent.text : undefined;
  const conversationHomeReminder = homeEnabled ? homeReminder : undefined;
  const conversationHomeUnread = Boolean(homeEnabled && homeReminder);
  const conversationIsHome = useHomeConversation(conversation, desktopId, homeSessionId, homeEnabled);
  const conversationReturnToHome = !conversationIsHome && canReturnToHome({ homeEnabled, homeSessionId, desktopId, target: conversation, sessionId: chatboxSessionId, desktopConversation: chatboxSession?.desktopConversation, noteSurface: currentNoteSurface, noteId: conversation?.noteId });
  const conversationSessionTitle = conversationIsHome
    ? undefined
    : chatboxSession?.title ?? ((conversation?.context?.connectionId ?? chatboxSession?.skillConnectionId) ? conversationConnections?.find(relation => relation.id === (conversation?.context?.connectionId ?? chatboxSession?.skillConnectionId))?.name : undefined);
  const conversationSessionPaletteId = chatboxSession?.paletteId;
  const conversationEmptyDesktop = emptyDesktop && !presentedNoteSurface && !panel;
  const conversationSurfaceNoteId = presentedNoteSurface ?? undefined;
  const conversationBoundNote = conversation?.noteId ? conversationNotes?.find(note => note.id === conversation.noteId) : undefined;
  const conversationSwitcherOpen = Boolean(switcher);
  const seededModelReady = useMemo(() => ownerOpeningModelReady(), []);
  const effectiveModelReady = modelStatus?.ready ?? seededModelReady;
  const conversationAssetsNeeded = allowAuxiliary || Boolean(conversation
    || conversationExpandRequestId || conversationFocusRequestId || conversationSwitcherOpen || annotationSelecting);
  useEffect(() => {
    if (homeEnabled || conversationAssetsNeeded) void loadNativeConversationPanel().catch(() => {});
  }, [homeEnabled, conversationAssetsNeeded]);
  const hasConversationTarget = Boolean(conversation);
  useEffect(() => {
    if (!allowAuxiliary || !online || hasConversationTarget || typeof window === 'undefined' || window.__WORKBENCH__?.remoteOwner !== true) return;
    const controller = new AbortController();
    void prewarmNativeConversationAssets(client.transport.nativeUrl, controller.signal);
    return () => controller.abort();
  }, [allowAuxiliary, online, hasConversationTarget, client.transport.nativeUrl]);
  const conversationPanelElement = useMemo(() => <NativeConversationPanel
    routeNoteId={currentNoteSurface}
    routeNoteSubject={conversationNoteSubject}
    modelReady={effectiveModelReady}
    modelStatusRevision={modelStatus?.revision}
    onConnectModel={openModelSettings}
    registerConversationExit={registerConversationExit}
    switchInput={switchInput.current}
    onSwitchInputError={switchInputError}
    onIdleChange={setPhoneComposerIdle}
    expandRequestId={conversationExpandRequestId}
    expandAnchor={conversationExpandAnchor}
    focusRequestId={conversationFocusRequestId}
    focusText={conversationFocusText}
    onStarter={panelCallbacks.starter}
    onOpenTemplates={openTemplates}
    deskHasChats={deskHasChats}
    reminderRequest={conversationHomeReminder}
    homeUnread={conversationHomeUnread}
    homeUnreadNoticeIds={homeUnreadNoticeIds}
    home={conversationIsHome}
    returnToHome={conversationReturnToHome}
    sessionTitle={conversationSessionTitle}
    sessionPaletteId={conversationSessionPaletteId}
    onReadingSessionChange={panelCallbacks.reading}
    onCreateConversation={createComposerConversation}
    onOpenRecent={openRecentPanel}
    annotating={annotationSelecting}
    onAnnotate={toggleAnnotating}
    emptyDesktop={conversationEmptyDesktop}
    surfaceNoteId={conversationSurfaceNoteId}
    onDraftState={panelCallbacks.draft}
    onReferenceSubmit={submitReference}
    notes={conversationNotes}
    connections={conversationConnections}
    sessions={conversationSessions}
    interactions={conversationInteractions}
    onOpenReferenceNote={openReferenceSource}
    onPinToDesktop={handlePinToDesktop}
    note={conversationBoundNote}
    onSessionChange={panelCallbacks.opened}
    onOpenTargetSession={openSessionConversation}
    target={conversation}
    onOpenSwitcher={toggleSwitcher}
    switcherOpen={conversationSwitcherOpen}
    agentStatus={chatboxStatus}
    onClose={closeConversation}
    onRefresh={refreshEvent}
  />, [
    currentNoteSurface, conversationNoteSubject, effectiveModelReady, modelStatus?.revision, openModelSettings,
    registerConversationExit, switchInputError, conversationExpandRequestId, conversationExpandAnchor,
    conversationFocusRequestId, conversationFocusText, panelCallbacks, openTemplates, deskHasChats,
    conversationHomeReminder, conversationHomeUnread, homeUnreadNoticeIds, conversationIsHome,
    conversationReturnToHome, conversationSessionTitle, conversationSessionPaletteId, createComposerConversation,
    openRecentPanel, annotationSelecting, toggleAnnotating, conversationEmptyDesktop, conversationSurfaceNoteId,
    submitReference, conversationNotes, conversationConnections, conversationSessions, conversationInteractions,
    openReferenceSource, handlePinToDesktop, conversationBoundNote, openSessionConversation, conversation, toggleSwitcher,
    conversationSwitcherOpen, chatboxStatus, closeConversation, refreshEvent,
  ]);

  // A desk always exists. Archiving the last one leaves no desk for a moment; a fresh blank desk replaces it.
  useEffect(() => {
    if (desktopReady && !desktopId) void ensureDesktop().catch(cause => setDesktopError(errorMessage(cause)));
  }, [desktopReady, desktopId, ensureDesktop, setDesktopError]);
  if ((!desktopReady && !snapshot) || !desktopId) return <LoadingShell error={loadError} onRetry={() => desktop.retry()} onConnections={connectedShell?.openConnections} />;

  return (
    <DesktopAppearanceContext.Provider value={appearancePreference}><WorkspaceSectionsContext.Provider value={workspaceSections}><NoteActivityContext.Provider value={noteActivityStore}><NoteToolsSeatContext.Provider value={noteToolsSeat}>
    <ResourceClientContext.Provider value={queries}>
    <SurfaceNavigationContext.Provider value={surfaceNavigation}>
    <BackgroundHostContext.Provider value={backgroundHost}>
    <NoteNavigation.Provider value={navigation}><UsageVisitContext.Provider value={usageVisit}><DesktopRendererProvider cameraStore={cameraStore} onError={presenterFailure.report}><NoteFrontendProvider><div className="workbench-app">
      {routing.error && <FeedbackNotice message={routing.error.message} tone="warning" action={{ label: ui('重试'), onPress: routing.retry }} onClose={() => {
        const parent = routing.error?.kind === 'session' ? parseWorkbenchHref(routing.error.href)?.pageHref ?? '/' : '/';
        void routing.navigate(parent, 'replace').catch(showError);
      }} />}
      {routing.sessionLoading && !routing.error && <FeedbackNotice message={ui('正在打开对话…')} tone="info" />}
      <OverlayPortal id="shell" role="chrome">{topbarElement}</OverlayPortal>
      {snapshot && !conversation && !panel && !searchOpen && <MobileSessionLauncher key={`launcher:${desktopId}`}
        sessions={snapshot.sessions ?? EMPTY_SESSIONS}
        annotating={annotationSelecting}
        onAnnotate={() => { setDrawMode(false); setAnnotationSelecting(value => !value); }}
        onCreate={() => handleOpenBlank({ x: window.innerWidth / 2, y: window.innerHeight / 2 })}
        onOpenSession={session => openConversation({ sessionId: session.id, noteId: session.noteId, anchor: { x: window.innerWidth / 2, y: window.innerHeight / 2 } })}
      />}
      <OverlayPortal id="shell" role="chrome">{desktopBrandElement}</OverlayPortal>
      <RenderBoundary resetKey={desktopId} onError={showError}><Suspense fallback={null}>{allowAuxiliary && <NotificationToasts key={`notifications:${profileKey}:${desktopId}`} baseline={workspace.notificationBaseline} onInbox={openInbox}
        notifications={homeEnabled !== undefined && workspace.notificationsReady ? toastNotifications : undefined} homeSessionId={homeSessionId} homeEnabled={homeEnabled} onHomeReminder={remindHome} sessions={toastSessions} notes={conversationNotes} connections={conversationConnections}
        readableSessionId={readableSessionId} activeSessionId={boundSessionId} onRead={readNotifications} onOpen={openToastNotification} />}</Suspense></RenderBoundary>
      <Suspense fallback={null}>{searchOpen && <CommandPalette query={searchQuery} onQueryChange={setSearchQuery}
        onClose={() => { setSearchOpen(false); setSearchQuery(""); }}
        items={buildPaletteItems({
          notes: visibleNotes, recentNoteIds, activeNoteId: currentNoteSurface, sessions: searchQuery.trim() ? paletteHistory.searchPending ? EMPTY_SESSIONS : paletteHistory.value ?? EMPTY_SESSIONS : snapshot?.sessions ?? EMPTY_SESSIONS,
          homeEnabled: Boolean(homeEnabled), homeSessionId, desktops, currentDesktopId: desktopId,
          themes: [{ id: 'system', name: ui("跟随系统") }, ...(theme.catalog?.themes ?? []).map(item => ({ id: item.id, name: item.name, paper: item.tokens.background }))],
          currentTheme: theme.preference, showAllConnections, activityTodo: activity.todo,
          handlers: {
            openNote: note => handleOpenDetails(note.id),
            locateNote: note => cameraCommands.run({ kind: "focus", box: { x: note.x, y: note.y, width: note.width ?? NOTE_DEFAULT_WIDTH, height: note.height ?? NOTE_DEFAULT_HEIGHT } }),
            openSession: openListedSession,
            openHome: () => { openHomeCanonical(undefined, focusConversationComposer); },
            switchDesktop: id => { void switchDesktop(id).catch(cause => showError(cause)); },
            newConversation: () => handleOpenBlank({ x: window.innerWidth / 2, y: window.innerHeight / 2 }),
            openLibrary: section => { setLibraryFilter(section ?? 'all'); setPanel("library"); },
            openPanel: setPanel,
            fit: () => cameraCommands.run({ kind: "fit" }),
            actualSize: () => cameraCommands.run({ kind: "actual-size" }),
            toggleConnections,
            startScope: handleDrawStart,
            setTheme: id => { void appearancePreference.update({ theme: id }).then(saved => { if (!saved) showError(new Error(ui('外观没能保存，请再试一次。'))); }); },
            showShortcuts: () => setShortcutsOpen(true),
            ...(nativeDeviceMenu && miniWindowState.supported ? {
              toggleMiniWindow: () => { void toggleNativeMiniWindow().catch(cause => showError(cause)); },
              miniWindowActive: miniWindowState.active || miniWindowState.pinned,
            } : {}),
          },
        }).map(item=>item.group==='conversation' && searchQuery.trim() ? {...item,keywords:`${item.keywords ?? ''} ${searchQuery}`} : item)} />}</Suspense>
      {shortcutsOpen && <ShortcutsSheet onClose={() => setShortcutsOpen(false)} />}
      {snapshot ? <DesktopBoard key={`canvas:${desktopId}`} cameraCommands={cameraCommands} notificationBaseline={workspace.sceneBaseline}
        notes={boardNotes}
        mobileOrder={currentDesktopMobileOrder}
        onReorderNote={handleReorderNote}
        sessions={boardSessions}
        interactions={boardInteractions}
        bubbles={bubbles}
        placedBubbles={placedBubbles}
        recentBubbleId={recentBubbleId}
        getBubbleActivityTime={getBubbleActivityTime}
        selectedSessionId={selectedCanvasSessionId}
        onOpenBubble={openBubble}
        onOpenRecent={openRecentPanel}
        onOpenSession={boardOpenSession}
        onMoveBubble={updateSessionPresentation}
        onRemoveBubble={removeBubble}
        groups={snapshot?.groups ?? EMPTY_GROUPS}
        skillConnections={snapshot?.skillConnections ?? EMPTY_LIST}
        showAllConnections={showAllConnections}
        onToggleConnections={toggleConnections}
        connectionFocusNoteId={connectionFocusNoteId}
        selectedConnectionId={connectionEditorId}
        onSelectConnections={selectConnections}
        onSelectConnection={boardSelectConnection}
        cameraStore={cameraStore}
        drawMode={drawMode}
        drawRect={drawRect}
        onCameraChange={setCamera}
        onOpenBlank={boardOpenBlank}
        onOpenLink={boardOpenLink}
        onOpenNote={boardOpenNote}
        onOpenDetails={boardOpenDetails}
        onMoveNote={moveNote}
        onMoveGroup={moveGroup}
        onResizeGroup={resizeGroup}
        onRenameGroup={handleRenameGroup}
        onDrawStart={handleDrawStart}
        onDrawCancel={handleDrawCancel}
        onDrawComplete={handleDrawComplete}
        onCreateGroup={handleCreateGroup}
        onDeleteGroup={handleDeleteGroup}
      /> : <main className="canvas-board" aria-busy={loading || !loadError}>
        {loadError && !loading
          ? <CanvasStatus state="error" error={loadError} onRetry={() => void refresh("initial")} />
          : <CanvasStatus state="loading" />}
      </main>}
      {/* Full-screen phone panels retain the veil for their entrance and swipe dismissal. */}
      {panel && <div className="utility-sheet-scrim" aria-hidden="true" onClick={() => setPanel(null)} />}
      <RenderBoundary resetKey={panel} onError={error => { setPanel(null); showError(error); }}>
        <Suspense fallback={<CanvasStatus state="loading" />}>
        {panel === "recent" && <RecentPanel sessions={globalSessions.value ?? EMPTY_SESSIONS} notes={snapshot?.notes ?? []}
          status={globalSessionsStatus} loading={!globalSessions.error && (globalSessions.value === undefined || globalSessions.searchPending)} onRetry={globalSessions.error ? retryGlobalSessions : undefined}
          counts={globalSessions.counts} hasMore={globalSessions.hasMore} loadingMore={globalSessions.loading} onLoadMore={globalSessions.loadMore} onQueryChange={setRecentSearch} serverSearch
          interrupted={interrupted.value ?? []} continuing={interruptionBusy}
          onContinueAll={() => { void continueInterrupted(interrupted.value ?? []); }}
          onContinueOne={item => { void continueInterrupted([item]); }}
          onDismissInterrupted={() => { void dismissInterrupted(interrupted.value ?? []); }}
          onClose={() => setPanel(null)} onOpenSession={openListedSession} onCreate={() => { setPanel(null); void createConversationAtCenter(); }} />}
        {panel === "library" && <LibraryPanel placementViewport={() => cameraCommands.viewportRect()} onCreated={note => {
          if (note.desktopId === desktop.currentId()) cameraCommands.reveal({ x: note.x, y: note.y, width: note.width ?? NOTE_DEFAULT_WIDTH, height: note.height ?? NOTE_DEFAULT_HEIGHT });
        }} onImportDesktop={(url, review, path) => {setMarketDesktopImport({id: crypto.randomUUID(), url, review, path}); setPanel(null);}} key={`${libraryFilter}:${libraryPublishTarget ?? ''}`} initialFilter={libraryFilter} initialPublish={libraryPublishTarget} desktopId={desktopId} notes={snapshot?.notes ?? []} onClose={() => setPanel(null)} onOpen={id => { void locateDesktopNote(id).then(() => setPanel(null)).catch(e => showError(e)); }} onOpenSetup={id => { void locateDesktopNote(id).then(() => { setPanel(null); setDetailSection({ noteId: id, tab: "setup" }); }).catch(e => showError(e)); }} onToast={(message, tone) => showToast(message, { tone })} onArchive={setArchiveTarget} onDelete={setNoteToDelete} onRestore={async (id) => { await callMutation("note.restore", { noteId: id }, `restore:${id}`); showToast(ui("已放回桌面，恢复后续运行")); }} />}
        {panel === "schedules" && <SchedulesPanel triggers={snapshot?.triggers ?? []} onCancelJob={async (noteId, jobId) => { await callMutation("trigger.cancelJob", { noteId, jobId }, `trigger-cancel:${jobId}`); }} schedules={snapshot?.schedules ?? []} notes={snapshot?.notes ?? []} onClose={() => setPanel(null)} pending={pending}
          onCreate={() => openScheduleConversation(ui("请帮我创建定时计划："))}
          onEdit={schedule => openScheduleConversation(ui("请帮我修改计划「{p0}」（ID：{p1}）。先读取当前配置，再根据我的要求修改。", { p0: schedule.name, p1: schedule.id }), schedule.noteId)}
          onPause={async (scheduleId) => { await callMutation("schedule.upsert", { id: scheduleId, status: "paused" }, `schedule-pause:${scheduleId}`); }} onResume={async (scheduleId) => { await callMutation("schedule.upsert", { id: scheduleId, status: "active" }, `schedule-resume:${scheduleId}`); }} onRetry={async (scheduleId) => { await callMutation("schedule.retry", { scheduleId }, `schedule-retry:${scheduleId}`); }} onRun={async (scheduleId) => { await callMutation("schedule.run", { scheduleId }, `schedule-run:${scheduleId}`); }} onDelete={async (scheduleId) => { await callMutation("schedule.delete", { scheduleId }, `schedule-delete:${scheduleId}`); }} />}
        {panel === "activity" && <ActivityPanel initialDetail={activityDetail}
          desktopId={desktopId}
          notes={snapshot?.notes ?? []}
          failures={failures.value ?? EMPTY_LIST}
          loadError={failures.error}
          interactions={snapshot?.interactions ?? []}
          sessions={snapshot?.sessions ?? EMPTY_SESSIONS}
          notifications={snapshot?.notifications ?? []}
          routed={activityDetail?.kind === 'run'}
          onOpenSession={sessionId => { openConversation({ sessionId }); }}
          onOpenConversation={target => openConversation(target)}
          onOpenState={openStateAt}
          onClose={() => { if (activityDetail?.kind === 'run') void routing.navigate('/').catch(showError); else setPanel(null); }}
          onOpenNotification={openNotification}
          onRead={item => { void readNotifications({ members: [item] }).catch(() => {}); }}
        />}
        </Suspense>
      </RenderBoundary>
      <Suspense fallback={null}>{conversation && activeSessionId && (activeSession?.modelSwitch || !activeSession) && <ModelSwitchProgress key={activeSessionId} operation={conversation ? activeSession?.modelSwitch : undefined}
        stale={activeSessionStale}
        awaitingContinuation={!!conversation && !!activeSessionId && !activeSession}
        onChoose={(operation, choice) => rpc('session.modelSwitch.choose', {sessionId:activeSessionId!, operationId:operation.id, choice})} />}</Suspense>
      <NoteSplitResizeHandle openNoteId={conversationSurfaceNoteId} retainedNoteId={surfaces[surfaces.length - 1]?.noteId} annotating={annotationSelecting} />
      <OverlayPortal id="conversation" role="chat"><Suspense fallback={null}>{conversationAssetsNeeded && conversationPanelElement}</Suspense></OverlayPortal>
      {switcher && conversation && <ConversationSwitcher anchor={switcher} sessions={globalSessions.value ?? EMPTY_SESSIONS}
        status={globalSessionsStatus} onRetry={globalSessions.error ? retryGlobalSessions : undefined}
        hasMore={globalSessions.hasMore} loadingMore={globalSessions.loading} onLoadMore={globalSessions.loadMore}
        currentSessionId={boundSessionId ?? conversation.sessionId} homeSessionId={homeSessionId} onClose={closeSwitcher}
        onOpenSession={openListedSession}
        onCreate={() => createComposerConversation(conversation.noteId)}
        onShowAll={openRecentPanel} />}
      {/* A toolbar panel takes the sidebar and suspends the connection's Escape handlers while preserving its subpage. */}
      <Activity mode={panel ? 'hidden' : 'visible'}>
        {connectionListNoteId && snapshot && <><div className="utility-sheet-scrim" aria-hidden="true" onClick={closeRelations} /><aside className="note-relations-sheet" role="dialog" aria-label={ui("便笺连线详情")} aria-modal="false"><NoteRelations noteId={connectionListNoteId} notes={snapshot.notes ?? []} relations={snapshot.skillConnections ?? []} onClose={closeRelations} onOpenConnection={openConnection} onCreateLink={targetId => { const fromId = connectionListNoteId; closeRelations(); handleOpenLink(fromId, targetId, { x: Math.round(window.innerWidth / 2), y: Math.round(window.innerHeight / 2) }); }} onOpenNote={id => { const pendingOrigin = snapshotOriginBeforeNote(id, desktopId, true); if (openDetail(id)) { routing.showNote(id, { origin: pendingOrigin }); closeRelations(); } }} /></aside></>}
        {connectionEditorId && !activeSkillConnection && <><div className="utility-sheet-scrim" aria-hidden="true" onClick={() => { setConnectionEditorId(null); setConnectionReturnNoteId(null); if (currentNoteSurface) routing.commitPresented(noteHref(currentNoteSurface, '/')); else void routing.navigate('/').catch(showError); }} /><aside className="note-relations-sheet" role="dialog" aria-label={ui("连线")}>
          <PanelHeader icon={null} title={ui("连线")} onClose={() => { setConnectionEditorId(null); setConnectionReturnNoteId(null); if (currentNoteSurface) routing.commitPresented(noteHref(currentNoteSurface, '/')); else void routing.navigate('/').catch(showError); }} />
          <WorkspaceSectionBoundary section="skillConnections"><p className="panel-status">{ui("这条连线不在当前桌面")}</p></WorkspaceSectionBoundary>
        </aside></>}
        {activeSkillConnection && <RenderBoundary resetKey={activeSkillConnection.id} onError={error => { void routing.navigate('/').catch(() => {}); showError(error); }}><Suspense fallback={<CanvasStatus state="loading" />}><div className="utility-sheet-scrim connection-sheet-scrim" aria-hidden="true" onClick={() => { setConnectionEditorId(null); setConnectionReturnNoteId(null); if (currentNoteSurface) routing.commitPresented(noteHref(currentNoteSurface, '/')); else void routing.navigate('/').catch(showError); }} /><SkillConnectionEditor key={activeSkillConnection.id} routed relation={activeSkillConnection} notes={snapshot?.notes ?? []}
          onBack={connectionReturnNoteId ? () => { const targetNoteId = connectionReturnNoteId; setConnectionEditorId(null); setConnectionReturnNoteId(null); setConnectionListNoteId(targetNoteId); if (currentNoteSurface) routing.commitPresented(noteHref(currentNoteSurface, '/')); } : undefined}
          onClose={() => { setConnectionEditorId(null); setConnectionReturnNoteId(null); if (currentNoteSurface) routing.commitPresented(noteHref(currentNoteSurface, '/')); else void routing.navigate('/').catch(showError); }}
          onArchived={archived => { showToast(ui("已移除连线「{p0}」", { p0: archived.name }), { action: { label: ui("撤销"), onUndo: () => { void rpc('connection.restore', { id: archived.id, revision: archived.revision, enabled: archived.wasEnabled }).then(async () => { await refresh('event'); showToast(ui("连线已恢复")); }).catch(showError); } } }); }}
          onOpenNote={id => { const pendingOrigin = snapshotOriginBeforeNote(id, desktopId, true); if (openDetail(id)) { setConnectionEditorId(null); setConnectionReturnNoteId(null); setDetailSection(null); routing.showNote(id, { origin: pendingOrigin }); } }}
          onOpenSession={sessionId => { void openExistingSession(sessionId).catch(cause => { if (!(cause instanceof SurfaceNavigationBlocked)) showError(cause); }); }}
          onEditAgreement={() => { void rpc('connection.open', { id: activeSkillConnection.id }).then(({ sessionId }) => openExistingSession(sessionId, () => { setConnectionEditorId(null); setConnectionReturnNoteId(null); }, { context: { connectionId: activeSkillConnection.id } })).catch(showError); }}
          onStartConversation={() => { void rpc('connection.open', { id: activeSkillConnection.id }).then(({ sessionId }) => openExistingSession(sessionId, () => { setConnectionEditorId(null); setConnectionReturnNoteId(null); }, { context: { connectionId: activeSkillConnection.id } })).catch(showError); }}
          onRefresh={() => refresh('event')} /></Suspense></RenderBoundary>}
      </Activity>
      {surfaces.map((surface) => <RenderBoundary key={surface.noteId} resetKey={`${surface.noteId}:${surface.open}`} onError={error => { exitExpanded(); surfaceState.finishDetailExit(surface.noteId); showError(error); }}><Suspense fallback={<CanvasStatus state="loading" />}><NoteDetailModal open={surface.open} originLabel={surface.open ? routeOriginLabel : undefined} showState={surface.showState} selectedRunId={detailSection?.noteId === surface.noteId ? detailSection.runId : undefined} statePath={detailSection?.noteId === surface.noteId ? detailSection.statePath : undefined} desktopId={desktopId} initialSection={detailSection?.noteId === surface.noteId ? detailSection.tab : undefined} noteId={surface.noteId} notes={detailNotes} schedules={snapshot?.schedules ?? EMPTY_LIST} triggers={snapshot?.triggers ?? EMPTY_LIST} runs={snapshot?.runs ?? EMPTY_LIST} sessions={snapshot?.sessions ?? EMPTY_SESSIONS} onClose={closeNoteDetails} onExitExpanded={exitExpanded} onExited={surfaceState.finishDetailExit} onShowRelations={showNoteRelations} onOpenConnection={openConnectionById} onOpenConversation={openNoteConversation} onScheduleConversation={openScheduleConversation} onOpenSession={sessionId => openExistingSession(sessionId, undefined, undefined, surfaceNavigation.begin({ kind: 'conversation', id: sessionId, sourceNoteId: surface.noteId }))} onOpenState={openStateAt} onPublish={id => { exitExpanded(); openPublishTarget('note:' + id); }} onStow={stowNote} onToast={showToast} onMutation={callMutation} pending={pending} /></Suspense></RenderBoundary>)}
      <RenderBoundary resetKey={desktopId} onError={showError}><Suspense fallback={null}>{desktopId && snapshot && (allowAuxiliary || annotationSelecting || currentNoteSurface) && <AnnotationLayer referenceOwner={referenceOwner} desktopId={desktopId} notes={annotationNotes} getNotes={getWorkspaceNotes} sessions={annotationSessions} cameraStore={cameraStore} connectionState={resources.eventState}
        selecting={annotationSelecting} onSelectingChange={changeAnnotationSelecting}
        expandedNoteId={currentNoteSurface} homeSessionId={homeSessionId} />}</Suspense></RenderBoundary>
      {archiveTarget && (
        <ConfirmStowDialog
          title={archiveTarget.title}
          onConfirm={() => confirmStow(archiveTarget)}
          onClose={() => setArchiveTarget(null)}
        />
      )}
      <Suspense fallback={null}>{noteToDelete && <DeleteNoteDialog note={noteToDelete} onDelete={confirmDeleteNote} onClose={() => setNoteToDelete(null)} />}</Suspense>
      {desktopImageDropActive && (
        <div className="desktop-pin-drop-hint" role="status" aria-live="polite">
          <span>{ui("松开即可将图片固定到桌面")}</span>
        </div>
      )}
      <PinFlightOverlay flight={pinFlight} onComplete={id => setPinFlight(current => current?.id === id ? null : current)} />
      <div className="workbench-feedback">
        {welcome.error !== undefined && <FeedbackNotice tone="warning" message={errorMessage(welcome.error)}
          action={{ label: ui('重试'), onPress: welcome.retry }} />}
        {snapshot && (startup.phase === 'offline' || startup.phase === 'blocked') && <FeedbackNotice tone="info" message={startup.message ? ui.known(startup.message) : ui("显示此设备保存的内容，连接后自动更新")} action={{ label: ui("重新连接"), onPress: () => { void retryStartup(); } }} />}
        {snapshot && online && !loadError && !reconnecting && workspace.syncError && <FeedbackNotice tone="warning" message={`${workspace.syncError} · ${ui("显示上次读取的内容")}`}
          action={{ label: ui("重试"), onPress: () => void refresh("initial") }} />}
        {snapshot && online && !loadError && reconnecting && <FeedbackNotice tone="info" message={ui("正在重新连接，桌面内容保持不变")} />}
        {snapshot && !loadError && !reconnecting && !workspace.syncError && !workspace.stale && resources.persistenceFailed && <FeedbackNotice tone="warning" message={ui("最近内容尚未保存在此设备，重新打开时可能需要连接电脑")} />}
        {snapshot && online && <WorkspaceSectionNotice section="skillConnections" floating />}
        {loadError && snapshot && online && <FeedbackNotice tone="warning" message={loadError}
          action={{ label: ui("重试"), onPress: () => void refresh("initial") }}
          onClose={() => { setLoadError(null); desktop.setDesktopError(null); }} />}
        {presenterFailure.notice}
        {toast && <FeedbackNotice message={toast.message} tone={toast.tone}
          action={toast.onUndo ? { label: toast.undoLabel ?? ui("撤销"), onPress: toast.onUndo } : undefined}
          onClose={toast.tone === 'warning' ? () => setToast(null) : undefined} />}
      </div>
      <Suspense fallback={null}>{welcome.visible && <SuperAgentWelcome key={desktopId} onComplete={completeWelcome} onEnter={enterWelcome}
        onBackToModels={welcome.backToModels} getComposerTarget={welcomeComposerTarget} />}</Suspense>
      <RenderBoundary resetKey={desktopId} onError={showError}><Suspense fallback={null}>{allowAuxiliary && <WorkbenchComponents notes={boardNotes} desktopId={desktopId} blocked={Boolean(conversation || panel || drawMode || searchOpen || archiveTarget)} onOpenSession={openSessionConversation} onOpenNote={openComponentNote} onArchive={setArchiveTarget} flush={flushSaves} refresh={refreshComponents} />}</Suspense></RenderBoundary>
    </div></NoteFrontendProvider></DesktopRendererProvider></UsageVisitContext.Provider></NoteNavigation.Provider>
    </BackgroundHostContext.Provider>
    </SurfaceNavigationContext.Provider>
    </ResourceClientContext.Provider>
    </NoteToolsSeatContext.Provider></NoteActivityContext.Provider></WorkspaceSectionsContext.Provider></DesktopAppearanceContext.Provider>
  );
}

