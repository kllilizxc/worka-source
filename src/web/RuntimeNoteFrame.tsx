import { Button } from "@realiz3r/worka-ui";
import { UsageVisitContext } from './usage-visit';
import { observeCompactViewport } from './usage-visibility';
import { NOTE_EXPANDED_PULL_EVENT, type ExpandedNotePullDetail, type ExpandedNotePullPhase } from '../expanded-note-pull';
import { NOTE_REORDER_EVENT } from '../note-reorder-gesture';
import { previewPresentation } from '../detail-preview-contract';
import { internalWorkbenchLink } from '../workbench-page-link';
import { noteHref, parseWorkbenchHref, type NoteRouteLocation, type NoteRouteNavigation } from '@dsh-workbench/runtime/internal';
import { NOTE_SURFACE_ACTIVITY, parseNoteSurfaceActivity, type NoteSurfaceActivity } from './note-surface-activity';
import { ui } from './ui-copy';
import { useWorkbenchClient } from './connection-context';
import { localDesktopBridge } from './desktop-api';
import { useWorkbenchRpc } from './connection-context';
import { annotationViewVersion } from './comment-delivery';
import { useArchiveConfirmation } from './TaskArchiveDialog';
import { IFRAME_BRIDGE_VERSION } from '@dsh-workbench/runtime/internal';
import { frameLayoutHeight } from './expanded-dismissal';
import { ReadLifetime } from './read-lifetime';
import { DEFAULT_COMPACT_HEIGHT, DEFAULT_EXPANDED_HEIGHT } from "../widget-layout";
import { registerAnnotationFrame, type AnnotationProbeResult, type AnnotationResolveResult, type AnnotationRevealReply, type AnnotationRevealResult } from './annotation-frame-registry';
import { annotationEnvelope, annotationGesture, validAnnotationReply, validAnnotationResolve } from './annotation-bridge-validation';
import type { CommentPoint, CommentRect } from '../comment-contract';
import { AlertCircle } from 'lucide-react';
import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react';
import { bridgeStoreRef, widgetResource } from '../runtime/widget-resource';
import { createParentRuntimeBridge, type MessageEndpoint, type ParentRuntimeBridge } from '../runtime/iframe-bridge';
import type { JsonValue as RuntimeJsonValue, StoreRef } from '../runtime/types';
import { defaultWorkbenchClient, type JsonValue, type NoteId } from './api';
import { externalHref, openExternalUrl } from './external-link';
import { NOTE_RUNTIME_RELAY_QUERY } from '../note-runtime-contract';
import { resolveNoteRuntimeRelay } from './note-runtime-broker';
import { connectionAssetUrl, discardFailedNoteTicket, needsRemotePreview, remoteNoteSource, resolvePreviewUrl } from './preview-access';
import { remoteViewMediaMessage } from './remote-view-media';
import { validCardPicture, type CardPicture } from '../card-picture-contract';
import { SurfaceNavigationContext, BackgroundHostContext, NoteActivityContext, NoteNavigation, ResourceClientContext } from './runtime-contexts';
import { useTheme } from './themes';
import { noteTheme } from '@dsh-workbench/runtime/internal';
import { useHostLocale } from './locales';
import { type RuntimeSessionOpener } from './ui-types';
import { errorMessage, isRecord } from './view-model';
import { noteScrollMemory } from './note-scroll-memory';
import { syncNoteExpandFrontend } from './note-expand-motion';
import { FrontendCapacity } from './FrontendCapacity';
import { useFrontendAdmission } from './use-frontend-admission';
import { frontendAdmission, type FrontendLease } from './frontend-admission';
import { frontendHealth, observeFrontendHealth } from './frontend-health';
import { frontendStartupJournal, frontendFingerprint, frontendReopenBudget, safeFrontendMessage, type FrontendFault, type FrontendFaultPhase } from './frontend-recovery';
import { NoteIcon } from '../../sdk/react/src/note-icon';
import { NoteSyncBadge, setNoteSyncing } from './NoteLoadingCard';
import { frontendDraftRecovery } from './frontend-draft-recovery';
import { persistentFrontendDrafts, type FrontendDraftScope } from './persistent-frontend-drafts';
import { sameContentIdentity } from './startup-context';
import { getStartupState } from './startup-state';
import { readNoteViewState, writeNoteViewState } from './note-view-state';
import { useMediaQuery } from './use-media-query';
import { noteReadScope, saveNoteRead } from './note-read-persistence';
import { useCardStatus, useDesktopRenderer } from './desktop/context';
import { hasNoteRequestGesture } from './note-request-gesture';
import { dispatchEscapeBack, returnToDesktop } from './use-escape-back';

export function createBridgeToken() {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return `note-bridge-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export function withBridgeParams(source: string, token: string) {
  const url = new URL(source, window.location.href);
  url.searchParams.set("token", token);
  url.searchParams.set("origin", window.location.origin);
  return url.toString();
}

export { noteViewSource } from './note-view-source';

let nextTouchPointerBase = 1;
const activeForwardedTouches = new Set<number>();
let hostTouchTrackingInstalled = false;
function ensureHostTouchTracking() {
  if (hostTouchTrackingInstalled || typeof window === 'undefined') return;
  hostTouchTrackingInstalled = true;
  window.addEventListener('pointerdown', event => { if (event.pointerType === 'touch') activeForwardedTouches.add(event.pointerId); }, true);
  const remove = (event: PointerEvent) => { if (event.pointerType === 'touch') activeForwardedTouches.delete(event.pointerId); };
  window.addEventListener('pointerup', remove, true);
  window.addEventListener('pointercancel', remove, true);
  const clear = () => activeForwardedTouches.clear();
  window.addEventListener('blur', clear);
  window.addEventListener('pagehide', clear);
  document.addEventListener('visibilitychange', () => { if (document.hidden) clear(); });
}

export const RuntimeNoteFrame = memo(function RuntimeNoteFrame({ noteId, mode, source, data, stateRef, title, name, icon, paletteId, color, presentationLocale, className, height, active = true, visible = true, loadingFallback, compactSnapshot, compactSnapshotSize, onOpenSession, onExpand, onClose, onActivate, onUnsavedChange, onSavingChange, onInnerDialogChange, onSurfaceBackground, viewportTarget, cardPictureScale, cardPictureAddress, onCardPicture, onDomSnapshot, route, onNavigate }: {
  noteId: NoteId;
  route?: NoteRouteLocation;
  onNavigate?: (request: NoteRouteNavigation) => Promise<void>;
  paletteId?: string;
  presentationLocale?: string;
  color?: string;
  mode: "compact" | "expanded";
  source: string;
  data?: JsonValue;
  stateRef?: string;
  title: string;
  name: string;
  icon?: import("@dsh-workbench/runtime/internal").NoteIcon;
  className: string;
  height?: number;
  active?: boolean;
  visible?: boolean;
  /** Saved content stays readable until this exact frontend becomes ready. */
  loadingFallback?: ReactNode; /** The compact view's last picture: shown instead of the saved content while
  * the view loads or is parked, so the card keeps its own look. */compactSnapshot?: ReactNode;
  /** Capture viewport in CSS pixels; a different layout needs the shared skeleton. */
  compactSnapshotSize?: { width: number; height: number };
  /** Canonical compact canvas box, independent of the current presentation. */
  viewportTarget?: HTMLElement;
  cardPictureScale?: number;
  cardPictureAddress?: string;
  onCardPicture?: (picture: CardPicture | null, cacheable?: boolean) => void;
  onDomSnapshot?: (snapshot: { image: Blob; width: number; height: number; bare: boolean }, capturedAt: number) => void;
  onOpenSession?: RuntimeSessionOpener;
  onClose?: () => void;
  onUnsavedChange?: (dirty: boolean) => void;
  onSavingChange?: (saving: boolean) => void;
  onInnerDialogChange?: (open: boolean) => void;
  onSurfaceBackground?: (color?: string) => void;
  onExpand?: (noteId: NoteId) => void;
  onActivate?: (noteId: NoteId) => void;
}) {
  const compactPicture = useRef<{ generation: string; recovery: boolean } | undefined>(undefined);
  const pictureReceiver = useRef(onCardPicture); pictureReceiver.current = onCardPicture;
  const routeRef = useRef(route); routeRef.current = route;
  const onNavigateRef = useRef(onNavigate); onNavigateRef.current = onNavigate;
  const rpc = useWorkbenchRpc();
  const client = useWorkbenchClient();
  const retainMobileFrontend = useMediaQuery('(max-width: 768px), (pointer: coarse)');
  const retainMobileFrontendRef = useRef(retainMobileFrontend); retainMobileFrontendRef.current = retainMobileFrontend;
  const modeRef = useRef(mode); modeRef.current = mode;
  const [restart, setRestart] = useState<{ retryOf?: symbol }>();
  const [inFlightCommands, setInFlightCommands] = useState(0);
  const [readSaveFailed, setReadSaveFailed] = useState(false);
  const owner = JSON.stringify([client.transport.connectionId, client.transport.profileKey, noteId]);
  // A held frame remains owned by its original desktop even while the outer
  // client selects another one. Connection IDs are never durable identity.
  const draftScope = useMemo<FrontendDraftScope | undefined>(() => {
    const identity = client.getContentIdentity(), desktopId = client.getDesktopId();
    return identity && desktopId ? { identity: { ...identity }, desktopId, noteId } : undefined;
  }, [client, noteId]);
  const publication = useMemo(() => Symbol('publication'), [owner, source]);
  const frontendGeneration = useMemo(() => createBridgeToken(), [publication, restart]);
  const generationRef = useRef(frontendGeneration); generationRef.current = frontendGeneration;
  const retiredGeneration = useRef<string | undefined>(undefined);
  const [fault, setFault] = useState<FrontendFault>();
  const [reopenedLight, setReopenedLight] = useState(false);
  const [repairError, setRepairError] = useState<string>();
  const recoveryAttempts = useRef(0);
  const pendingCommands = useRef(0);
  const pullOriginRectRef = useRef<DOMRect | undefined>(undefined);
  const unrepeatableGeneration = useRef<string | undefined>(undefined);
  const readyGeneration = useRef<string | undefined>(undefined);
  const startupJournal = frontendStartupJournal();
  const lightStartup = startupJournal.lightStartup && !reopenedLight
    && (!retainMobileFrontend || startupJournal.lightStartupCause === 'manual');
  const lightStartupCause = startupJournal.lightStartupCause;
  const viewVersion = annotationViewVersion(source) ?? 'unknown';
  const embeds = useRef(new Map<string, { lease: FrontendLease; target: string; url: string }>());
  const releaseEmbeds = useCallback(() => { for (const entry of embeds.current.values()) { entry.lease.release(); backgroundHostRef.current?.release(noteId, 'expanded', `__worka_embed__${entry.lease.id}`); } embeds.current.clear(); }, [noteId]);
  const [protectedDraft, setProtectedDraft] = useState(false);
  const [innerDialogOpen, setInnerDialogOpen] = useState(false);
  const archiveConfirmation = useArchiveConfirmation();
  const scrollKey = JSON.stringify([client.transport.connectionId, noteId, source]);
  const scrollGeneration = frontendGeneration;
  const archiveConfirmRef = useRef(archiveConfirmation.confirm);
  archiveConfirmRef.current = archiveConfirmation.confirm;
  const metadata = useMemo(() => ({ name, icon }), [name, icon]);
  const activityStore = useContext(NoteActivityContext);
  const subscribeActivity = useCallback((listener: () => void) => activityStore.subscribe(noteId, listener), [activityStore, noteId]);
  const readActivity = useCallback(() => activityStore.get(noteId), [activityStore, noteId]);
  const activity = useSyncExternalStore(subscribeActivity, readActivity, readActivity);
  const activityRef = useRef(activity);
  activityRef.current = activity;
  const navigation = useContext(NoteNavigation);
  const surfaceNavigation = useContext(SurfaceNavigationContext);
  const compactEditing = useRef({ dirty: false, saving: false });
  useEffect(() => {
    compactEditing.current = { dirty: false, saving: false };
    const unregister = surfaceNavigation?.registerEditing(noteId, () => compactEditing.current);
    return () => {
      unregister?.();
      backgroundHostRef.current?.release(noteId, 'compact', '__worka_editor__');
    };
  }, [surfaceNavigation, noteId, source]);
  const backgroundHost = useContext(BackgroundHostContext);
  const pictureMode = cardPictureScale !== undefined;
  const paintRequest = useRef(0);
  const [compactInFeed, setCompactInFeed] = useState(() => window.innerWidth <= 768);
  useEffect(() => {
    const resize = () => setCompactInFeed(window.innerWidth <= 768);
    window.addEventListener('resize', resize); return () => window.removeEventListener('resize', resize);
  }, []);
  const backgroundHostRef = useRef(backgroundHost);
  backgroundHostRef.current = backgroundHost;
  const navigationRef = useRef(navigation);navigationRef.current=navigation;
  const { theme: globalTheme } = useTheme();
  const theme = useMemo(() => globalTheme ? noteTheme(globalTheme, { id: noteId, paletteId, color }) : undefined, [globalTheme, noteId, paletteId, color]);
  const hostLocale = useHostLocale();
  const locale = presentationLocale ?? hostLocale;
  const localeRef = useRef(locale);
  localeRef.current = locale;
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const frameRef = useRef<HTMLIFrameElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => () => onSurfaceBackground?.(undefined), [frontendGeneration, onSurfaceBackground]);
  const annotationGeneration = useRef(crypto.randomUUID());
  const annotationPending = useRef(new Map<string, { generation: string; deadline: number; action: 'probe' | 'resolve' | 'reveal'; finish: (value: AnnotationProbeResult | AnnotationResolveResult | AnnotationRevealReply | undefined) => void; timer: ReturnType<typeof setTimeout> }>());
  const bridgeRef = useRef<ParentRuntimeBridge | null>(null);
  const tokenRef = useRef<string | undefined>(frontendGeneration);
  tokenRef.current = frontendGeneration;
  const touchPointerBaseRef = useRef(0);
  if (!touchPointerBaseRef.current) touchPointerBaseRef.current = nextTouchPointerBase++ * 1000;
  useEffect(() => { ensureHostTouchTracking(); }, []);
  const annotationRequest = useCallback((action: 'probe' | 'resolve' | 'reveal', payload: Record<string, unknown>, deadlineMs: number): Promise<AnnotationProbeResult | AnnotationResolveResult | AnnotationRevealReply | undefined> => {
    const frame = frameRef.current;
    if (!frame?.contentWindow || !frame.isConnected || frame.style.visibility === 'hidden') return Promise.resolve(undefined);
    const requestId = crypto.randomUUID();
    const generation = annotationGeneration.current;
    const deadline = Date.now() + deadlineMs;
    return new Promise(resolve => {
      const timer = setTimeout(() => { annotationPending.current.delete(requestId); resolve(undefined); }, deadlineMs);
      annotationPending.current.set(requestId, { generation, deadline, action, finish: resolve, timer });
      // A remote/LAN view can be sandboxed into an opaque origin by HTTP CSP.
      // Address this exact window, as the main runtime bridge already does.
      frame.contentWindow?.postMessage({ bridge: 'dsh-workbench-parent', version: IFRAME_BRIDGE_VERSION, kind: 'annotation', token: tokenRef.current,
        action, requestId, frameGeneration: generation, deadlineAt: deadline, ...payload }, '*');
    });
  }, []);
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    return registerAnnotationFrame({ host, frame: () => frameRef.current, noteId, mode, generation: () => annotationGeneration.current,
      viewVersion: () => annotationViewVersion(frameRef.current?.src ?? source),
      probe: (rects: CommentRect[], point?: CommentPoint, deadlineMs = 600) => annotationRequest('probe', { rects, ...(point ? { point } : {}) }, deadlineMs) as Promise<AnnotationProbeResult | undefined>,
      resolve: anchors => annotationRequest('resolve', { anchors }, 500) as Promise<AnnotationResolveResult | undefined>,
      reveal: (anchor, deadlineMs = 3000) => (annotationRequest('reveal', { anchor }, deadlineMs) as Promise<AnnotationRevealReply | undefined>)
        .then(reply => reply?.result as AnnotationRevealResult | undefined),
    });
  }, [noteId, mode, source, annotationRequest]);
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      const frame = frameRef.current;
      const message = annotationEnvelope(event, frame, tokenRef.current);
      if (!message) return;
      if (message.action === 'gesture' && frame) {
        const detail = annotationGesture(message, frame);
        if (detail) window.dispatchEvent(new CustomEvent('worka:annotation-gesture', { detail }));
        return;
      }
      if (message.action === 'outside-press') {
        if (frame && frame.getBoundingClientRect().width > 0 && frame.getBoundingClientRect().height > 0)
          window.dispatchEvent(new CustomEvent('worka:annotation-outside-press'));
        return;
      }
      if (message.action === 'content-change') {
        window.dispatchEvent(new CustomEvent('worka:annotation-frame-change', { detail: { noteId, mode } }));
        return;
      }
      if (message.action === 'anchors-moved') {
        // The frame re-resolves tracked anchors on its own scroll frames; apply
        // these positions directly instead of waiting for a resolve round trip.
        if (message.frameGeneration === annotationGeneration.current && validAnnotationResolve(message))
          window.dispatchEvent(new CustomEvent('worka:annotation-frame-change', { detail: { noteId, mode, moved: message.results } }));
        return;
      }
      if (typeof message.requestId !== 'string') return;
      const pending = annotationPending.current.get(message.requestId);
      if (!validAnnotationReply(message, pending, annotationGeneration.current)) return;
      annotationPending.current.delete(message.requestId);
      clearTimeout(pending!.timer);
      pending!.finish(message as unknown as AnnotationProbeResult | AnnotationResolveResult | AnnotationRevealReply);
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [noteId, mode]);
  const resetAnnotation = useCallback(() => {
    annotationGeneration.current = crypto.randomUUID();
    for (const pending of annotationPending.current.values()) { clearTimeout(pending.timer); pending.finish(undefined); }
    annotationPending.current.clear();
    window.dispatchEvent(new CustomEvent('worka:annotation-frame-change', { detail: { noteId, mode } }));
  }, [noteId, mode]);
  useEffect(() => () => resetAnnotation(), [resetAnnotation]);
  const [initialReads] = useState(() => new ReadLifetime());
  const subscriptionsRef = useRef(new Map<string, () => void>());
  const readableSubscriptions = useRef(new Map<string, boolean>());
  const readProjectionReady = useRef(false);
  const subscriptionCounter = useRef(0);
  const snapshotRetentions = useRef(new Map<string, () => void>());
  const resources = useContext(ResourceClientContext);
  const releaseSubscriptions = useCallback(() => {
    for (const unsubscribe of subscriptionsRef.current.values()) unsubscribe();
    subscriptionsRef.current.clear();
    readableSubscriptions.current.clear();
    readProjectionReady.current = false;
    for (const release of snapshotRetentions.current.values()) release(); snapshotRetentions.current.clear();
  }, []);
  const [compactSurface, setCompactSurface] = useState<"card" | "transparent">("card");
  const [bridgeReady, setBridgeReady] = useState(false);
  const [compactPending, setCompactPending] = useState(false);
  useEffect(() => { if (bridgeReady) bridgeRef.current?.publishActivity(activity as unknown as RuntimeJsonValue); }, [activity, bridgeReady]);
  const [bridgeError, setBridgeError] = useState<string | null>(null);
  const usageVisit = useContext(UsageVisitContext);
  const [contentGeneration, setContentGeneration] = useState<string>();
  const [loadedSource, setLoadedSource] = useState<string | null>(null);
  // Compact frames load lazily, so an off-screen note may never boot its view.
  // The loading state is confined to frames the user can actually see: no
  // skeleton shimmers (and no animation runs) for notes parked off-canvas.
  const [compactVisible, setFrameVisible] = useState(false);
  const [cardOnCamera, setCardOnCamera] = useState(false);
  const frameVisible = visible && (mode === "expanded" ? active : compactVisible);
  const contentHeight = height ?? (mode === "compact" ? DEFAULT_COMPACT_HEIGHT : DEFAULT_EXPANDED_HEIGHT);
  const [maxHeight, setMaxHeight] = useState(() => Math.max(32, window.innerHeight - 24));
  const maxHeightRef = useRef(maxHeight);
  const isRemoteOwner = typeof window !== 'undefined' && window.__WORKBENCH__?.remoteOwner === true;
  const [snapshotFits, setSnapshotFits] = useState(() => Boolean(compactSnapshotSize && mode === 'compact'
    && Math.abs(contentHeight - compactSnapshotSize.height) <= 16
    && (isRemoteOwner || (typeof window !== 'undefined' && window.innerWidth > 768) || compactSnapshotSize.width > 312)));
  const onOpenSessionRef = useRef(onOpenSession);
  onOpenSessionRef.current = onOpenSession;
  const publishLayout = useCallback(() => {
    const host = hostRef.current;
    const measuredW = host?.clientWidth ?? 0, measuredH = host?.clientHeight ?? 0;
    const nextFits = Boolean(compactSnapshotSize && (measuredW > 0 && measuredH > 0
      ? Math.abs(measuredH - compactSnapshotSize.height) <= 12
        && (Math.abs(measuredW - compactSnapshotSize.width) <= 36 || (isRemoteOwner && mode === 'compact' && measuredW > compactSnapshotSize.width))
      : mode === 'compact' && Math.abs(contentHeight - compactSnapshotSize.height) <= 16
        && (isRemoteOwner || (typeof window !== 'undefined' && window.innerWidth > 768) || compactSnapshotSize.width > 312)));
    setSnapshotFits(nextFits);
    const frame = frameRef.current;
    if (!frame) return;
    const limit = Math.max(32, window.visualViewport?.height ?? window.innerHeight);
    if (maxHeightRef.current !== limit) { maxHeightRef.current = limit; setMaxHeight(limit); }
    frame.contentWindow?.postMessage({ bridge: "dsh-workbench-parent", version: IFRAME_BRIDGE_VERSION, kind: "layout", token: tokenRef.current,
      mobileReorder: mode === 'compact' && window.innerWidth <= 768 && Boolean(frame.closest('.note-frontend-host') && document.querySelector('.canvas-board[data-mobile-sortable]')),
      layout: { width: frame.clientWidth, maxHeight: frameLayoutHeight(mode, contentHeight, frame.clientHeight, limit) } }, "*");
  }, [contentHeight, mode, compactSnapshotSize?.width, compactSnapshotSize?.height]);
  useLayoutEffect(publishLayout, [publishLayout]);
  if (!tokenRef.current) tokenRef.current = createBridgeToken();
  useEffect(() => {
    frameRef.current?.contentWindow?.postMessage({ bridge: "dsh-workbench-parent", version: IFRAME_BRIDGE_VERSION, kind: "theme", token: tokenRef.current, theme }, "*");
  }, [theme, bridgeReady]);
  const readFocus = useCallback(() => navigation?.focus.get(noteId), [navigation, noteId]);
  const subscribeFocus = useCallback((listener: () => void) => navigation?.focus.subscribe(listener) ?? (() => {}), [navigation]);
  const focus = useSyncExternalStore(subscribeFocus, readFocus, readFocus);
  const deliveredFocus = useRef<typeof focus>(undefined);
  const initializedIdentity = useRef<string | undefined>(undefined);
  useLayoutEffect(() => { deliveredFocus.current = undefined; }, [focus, scrollGeneration]);
  const takeFocus = useCallback(() => {
    // An item jump is one request, rather than a command to repeat whenever the
    // same browsing context changes modes, metadata or locale.
    if (modeRef.current !== 'expanded' || focus?.itemId === undefined || deliveredFocus.current === focus) return null;
    deliveredFocus.current = focus;
    return focus.itemId;
  }, [focus]);
  const identitySignature = JSON.stringify([noteId, mode, metadata.name, metadata.icon, locale, focus, route]);
  const [remoteSource, setRemoteSource] = useState<{ source: string; client: typeof client; value: string }>();
  const sourceReady = remoteSource?.source === source && remoteSource.client === client;
  const frameSource = useMemo(() => {
    const url = new URL(withBridgeParams(sourceReady ? remoteSource!.value : connectionAssetUrl(source, client), tokenRef.current!), location.href);
    url.searchParams.set('scrollGeneration', scrollGeneration);
    url.searchParams.set('frontendGeneration', frontendGeneration);
    if (client === defaultWorkbenchClient && window.__WORKBENCH__?.remoteOwner && window.__WORKBENCH__?.noteRuntimeVersion && url.pathname.startsWith('/remote/v1/view/')) {
      url.searchParams.set(NOTE_RUNTIME_RELAY_QUERY, '1');
    }
    return url.href;
  }, [source, client, remoteSource, sourceReady, scrollGeneration, frontendGeneration]);
  // The outer shell survives iframe replacement. A new element or URL must
  // prove its own readiness before the canvas reveals it.
  const bindFrame = useCallback((frame: HTMLIFrameElement | null) => {
    const carrier = (frame ?? frameRef.current)?.closest<HTMLElement>('.note-frontend-host');
    if (carrier) {
      delete carrier.dataset.contentReady;
      delete carrier.dataset.presentationReady;
    }
    // The host survives retries. Drop the old document's holds when its iframe detaches.
    if (!frame) {
      backgroundHostRef.current?.clearSurface(noteId, "compact");
      backgroundHostRef.current?.clearSurface(noteId, "expanded");
    }
    setContentGeneration(undefined);
    frameRef.current = frame;
  }, [frameSource, noteId]);
  const subscribeHeld = useCallback((listener: () => void) => (() => { const a = backgroundHost?.subscribeHeld(noteId, 'compact', listener); const b = backgroundHost?.subscribeHeld(noteId, 'expanded', listener); return () => { a?.(); b?.(); }; })(), [backgroundHost, noteId]);
  const readHeld = useCallback(() => Boolean(backgroundHost?.held(noteId, 'compact') || backgroundHost?.held(noteId, 'expanded')), [backgroundHost, noteId]);
  const keepAlive = useSyncExternalStore(subscribeHeld, readHeld, readHeld);
  // Compact admission preserves visible frames and bounds offscreen work.
  const subscribeBudget = useCallback((listener: () => void) =>
    backgroundHost ? backgroundHost.subscribeCompact(noteId, listener) : () => {}, [backgroundHost, noteId]);
  const readBudget = useCallback(() => (backgroundHost?.compactAwakeAllowed(noteId) ?? true), [backgroundHost, noteId]);
  const budgetAllows = useSyncExternalStore(subscribeBudget, readBudget, readBudget);
  const desktopRenderer = useDesktopRenderer();
  const previews = desktopRenderer?.detailPreviews;
  const presentation = useMemo(() => previews && previewPresentation(route, locale, theme),
    [previews, route?.pathname, route?.search, locale, theme]);
  useLayoutEffect(() => {
    if (!previews || !presentation) return;
    // The authored source/version outlives an iframe, a renewed ticket, and
    // the compact/expanded mode parameter added by noteViewSource.
    const url = new URL(source, window.location.href);
    url.searchParams.delete('mode');
    // An unversioned source can change in place. Reuse its pixels only within
    // the document that produced them.
    const revision = annotationViewVersion(source) ?? frontendGeneration;
    const release = previews.bind(noteId, JSON.stringify([owner, url.href, revision]), presentation);
    hostRef.current?.dispatchEvent(new Event('worka-detail-preview-change', { bubbles: true }));
    return release;
  }, [previews, noteId, owner, source, frontendGeneration, presentation]);
  const residency = desktopRenderer?.compactResidency;
  const cardPictures = desktopRenderer?.cardPictures;
  const traceStartup = cardPictures?.startup;
  const subscribeResidency = useCallback((listener: () => void) => residency?.subscribe(noteId, listener) ?? (() => {}), [residency, noteId]);
  const readResidency = useCallback(() => residency?.allowed(noteId) ?? true, [residency, noteId]);
  const resident = useSyncExternalStore(subscribeResidency, readResidency, readResidency);
  const expanded = mode === 'expanded' && active;
  const residenceProtected = protectedDraft || innerDialogOpen || keepAlive || inFlightCommands > 0 || expanded;
  const hasCompactSnapshot = compactSnapshot != null && (pictureMode || Boolean(compactSnapshotSize && snapshotFits));
  const parked = Boolean(residency && !resident && !residenceProtected && hasCompactSnapshot);
  // Dialog state is synchronous; expanded frames need no intersection gate.
  // Returning to the mobile overview cancels an untouched startup immediately.
  // A committed view, draft, accepted operation or explicit hold keeps its
  // browsing context. Viewport intersection alone never cancels a startup.
  const cancelHiddenStartup = !fault && !lightStartup && retainMobileFrontend && !visible && readyGeneration.current !== frontendGeneration
    && !protectedDraft && !keepAlive && pendingCommands.current === 0 && unrepeatableGeneration.current !== frontendGeneration;
  const frameRequested = !fault && !lightStartup && !cancelHiddenStartup && (protectedDraft || keepAlive || (mode === "expanded" ? active : budgetAllows));
  useLayoutEffect(() => {
    if (frameRequested && !parked) traceStartup?.(noteId, 'eligible', frontendGeneration);
  }, [frameRequested, parked, frontendGeneration, noteId, traceStartup]);
  // Queue automatic retries FIFO after fresh starts. Reusing the failed card's
  // reading position can starve every card below it.
  const automaticRetry = restart?.retryOf === publication;
  const admissionPosition = useCallback(() => {
    if (automaticRetry) return;
    const rect = viewportTarget?.getBoundingClientRect();
    return rect ? { top: rect.top, left: rect.left, visible: rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 && rect.top < window.innerHeight && rect.left < window.innerWidth } : undefined;
  }, [automaticRetry, viewportTarget]);
  const admission = useFrontendAdmission({ owner, generation: frontendGeneration, requested: frameRequested,
    enabled: !fault && !lightStartup && !cancelHiddenStartup && !parked,
    immediate: expanded, priority: automaticRetry ? 0 : frameVisible ? 2 : 1, position: residency && viewportTarget ? admissionPosition : undefined });
  const admissionRef = useRef(admission); admissionRef.current = admission;
  const frameActive = admission.admitted;
  const wasFrameActive = useRef(false);
  useLayoutEffect(() => {
    if (parked && wasFrameActive.current) {
      // A reloaded browsing context gets fresh bridge/readiness identity. Old
      // readiness must never reveal its blank first paint over the picture.
      setLoadedSource(null); setRemoteSource(undefined); setRestart({});
      readyGeneration.current = undefined;
    }
    wasFrameActive.current = frameActive;
  }, [parked, frameActive]);
  useLayoutEffect(() => { residency?.update(noteId, { loaded: frameActive, snapshot: hasCompactSnapshot, protected: residenceProtected }); }, [residency, noteId, frameActive, hasCompactSnapshot, residenceProtected]);
  // The phone feed is painted by the live DOM. Hiding its React Activity on an
  // asynchronous intersection report leaves blank cards while scrolling back.
  // Native clipping owns those pixels; viewport admission and health still pause
  // unseen work. The picture desktop can pause display behind its saved bitmap.
  const keepDomCardPainted = compactInFeed && !pictureMode && mode === 'compact';
  const displayActive = frameActive && (keepDomCardPainted ? visible : frameVisible);
  const pictureScale = mode === 'compact' && displayActive && cardOnCamera ? cardPictureScale : 0;
  const syncPictureScale = useCallback(() => {
    if (cardPictureScale === undefined) return;
    const target = bridgeRef.current && frameRef.current?.contentWindow;
    const scale = target && compactPicture.current?.generation === frontendGeneration ? pictureScale : 0;
    // A separate expanded slot has its own iframe. Only the compact producer
    // can pause the card's deadline or adopt the card's snapshot-address epoch.
    const epoch = mode === 'compact' && cardPictures ? cardPictures.expect(noteId, scale ? frontendGeneration : undefined) : 0;
    target?.postMessage({ bridge: 'dsh-workbench-parent', version: IFRAME_BRIDGE_VERSION,
      token: frontendGeneration, kind: 'card-picture', scale, epoch }, '*');
  }, [cardPictures, noteId, mode, cardPictureScale, pictureScale, frontendGeneration]);
  useEffect(() => {
    if (bridgeReady) syncPictureScale();
    else if (mode === 'compact') cardPictures?.expect(noteId, undefined);
  }, [bridgeReady, syncPictureScale, cardPictureAddress, cardPictures, noteId, mode]);
  const retirePicture = useCallback(() => {
    compactPicture.current = undefined;
    pictureReceiver.current?.(null);
  }, []);
  useLayoutEffect(() => {
    if (frameActive && mode === 'compact') return retirePicture;
  }, [frameActive, frameSource, mode, retirePicture]);
  useLayoutEffect(() => {
    if (cancelHiddenStartup) { setRemoteSource(undefined); setRestart({}); }
  }, [cancelHiddenStartup]);
  const healthActive = useRef(false); healthActive.current = frameActive && frameVisible;
  const canRestartFrontend = useCallback(() => {
    const { dirty, saving } = compactEditing.current;
    return !dirty && !saving && pendingCommands.current === 0 && unrepeatableGeneration.current !== frontendGeneration;
  }, [frontendGeneration]);
  const retireFrontend = useCallback((phase: FrontendFaultPhase, message: unknown) => {
    if (generationRef.current !== frontendGeneration || retiredGeneration.current === frontendGeneration) return;
    retiredGeneration.current = frontendGeneration;
    const frame = frameRef.current;
    if (frame && (phase === 'load' || phase === 'startup')) discardFailedNoteTicket(noteId, new URL(frame.src));
    // The first startup/unresponsive fault of this note + code version retries
    // silently once: a slow host looks identical to a stalled view. Recording the
    // fault closes this boot, so the silent retry never counts as an unfinished
    // boot toward light startup.
    const silent = (phase === 'startup' || phase === 'unresponsive') && canRestartFrontend() && frontendReopenBudget.spend(owner, viewVersion);
    // Evidence is best effort. Retire capability and reads even when persistence fails.
    startupJournal.record({ generation: frontendGeneration, note: frontendFingerprint(owner), version: viewVersion, phase: 'fault', fault: phase, attempts: recoveryAttempts.current });
    bridgeRef.current?.close(); bridgeRef.current = null;
    releaseSubscriptions(); initialReads.cancel(); resetAnnotation();
    // Let a queued note start before this note can request its one silent retry.
    admissionRef.current.release();
    setBridgeReady(false); setLoadedSource(null); setRemoteSource(undefined); setCompactSurface('card'); setBridgeError(null);
    // A silent retry also destroys the dialog that was blocking host navigation.
    setInnerDialogOpen(false); onInnerDialogChange?.(false);
    if (silent) { setRestart({ retryOf: publication }); return; }
    // Release live editor guards while keeping protectedDraft for the notice.
    compactEditing.current = { dirty: false, saving: false };
    onUnsavedChange?.(false); onSavingChange?.(false);
    backgroundHostRef.current?.release(noteId, 'compact', '__worka_editor__');
    surfaceNavigation?.changed();
    const clean = safeFrontendMessage(message);
    if (phase === 'render') noteScrollMemory.clear(scrollKey);
    const next: FrontendFault = { generation: frontendGeneration, occurrenceId: createBridgeToken(), fingerprint: frontendFingerprint(`${owner}:${phase}:${clean}`), phase, message: clean, version: viewVersion, at: Date.now() };
    setFault(next); setRepairError(undefined);
  }, [frontendGeneration, publication, owner, viewVersion, scrollKey, startupJournal, releaseSubscriptions, initialReads, resetAnnotation, noteId, surfaceNavigation, onUnsavedChange, onSavingChange, onInnerDialogChange, canRestartFrontend]);
  const reopenFrontend = useCallback((retryOf?: symbol) => {
    recoveryAttempts.current++;
    startupJournal.record({ generation: frontendGeneration, note: frontendFingerprint(owner), version: viewVersion, phase: 'reopen', attempts: recoveryAttempts.current });
    compactEditing.current = { dirty: false, saving: false };
    setProtectedDraft(false); setInnerDialogOpen(false); onUnsavedChange?.(false); onSavingChange?.(false); onInnerDialogChange?.(false);
    setFault(undefined); setBridgeError(null); setRepairError(undefined); setRemoteSource(undefined); setReopenedLight(true); setRestart({ retryOf });
  }, [startupJournal, frontendGeneration, owner, viewVersion, onUnsavedChange, onSavingChange, onInnerDialogChange]);
  const reopen = () => reopenFrontend();
  useEffect(() => {
    if (!fault || (fault.phase !== 'load' && fault.phase !== 'startup') || unrepeatableGeneration.current === fault.generation || protectedDraft || inFlightCommands > 0) return;
    let recovering = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const trigger = () => {
      if (recovering) return;
      recovering = true;
      clearTimeout(timer);
      reopenFrontend(publication);
    };
    const delays = [1_500, 3_000, 6_000, 12_000, 25_000];
    const retryAt = fault.at + delays[Math.min(recoveryAttempts.current, delays.length - 1)]!;
    const schedule = () => {
      clearTimeout(timer);
      if (recovering || document.visibilityState === 'hidden' || navigator.onLine === false) return;
      const remaining = retryAt - Date.now();
      if (remaining > 0) timer = setTimeout(schedule, remaining);
      else trigger();
    };
    schedule();
    const release = client.subscribeToConnection?.(undefined, reconnected => { if (reconnected) trigger(); });
    window.addEventListener('online', trigger);
    document.addEventListener('visibilitychange', schedule);
    return () => {
      clearTimeout(timer);
      release?.();
      window.removeEventListener('online', trigger);
      document.removeEventListener('visibilitychange', schedule);
    };
  }, [fault, protectedDraft, inFlightCommands, client, reopenFrontend, publication]);
  const retireRef = useRef(retireFrontend); retireRef.current = retireFrontend;
  useEffect(() => {
    if (!frameActive) return;
    startupJournal.record({ generation: frontendGeneration, note: frontendFingerprint(owner), version: viewVersion, phase: 'start', attempts: recoveryAttempts.current });
    return () => startupJournal.cancelStartup(frontendGeneration);
  }, [frameActive, frontendGeneration, owner, viewVersion, startupJournal]);
  useEffect(() => {
    if (!frameActive) return;
    return observeFrontendHealth({ generation: frontendGeneration,
      documentMs: isRemoteOwner ? 20_000 : undefined,
      active: () => healthActive.current || (admissionRef.current.admitted && readyGeneration.current !== frontendGeneration),
      allowAutomaticRecovery: () => !retainMobileFrontendRef.current && canRestartFrontend(),
      connected: () => navigator.onLine !== false && client.isResourceConnectionLive(),
      ping: probeId => frameRef.current?.contentWindow?.postMessage({ bridge: 'dsh-workbench-parent', version: IFRAME_BRIDGE_VERSION, kind: 'notification', token: frontendGeneration, method: 'ui.frontendPing', params: { generation: frontendGeneration, probeId } }, '*'),
      suspect: () => retireRef.current('unresponsive', ui("便笺连续未回应前台探测，已停止这个界面。原因尚未确认。")),
      startupExpired: () => {
        if (!canRestartFrontend()) {
          // It is no longer safe to restart this initialization. Stop occupying
          // the startup queue while retaining its draft/operation owner.
          admissionRef.current.ready();
          setBridgeError(ui("便笺尚未就绪，已保留当前界面与进行中的操作。"));
          return 'retained';
        }
        retireRef.current('startup', ui("尚未收到便笺界面就绪确认。请检查连接后重新打开。"));
      },
    });
  }, [frameActive, frontendGeneration, isRemoteOwner, client, canRestartFrontend]);
  useLayoutEffect(() => { if (!frameActive) releaseEmbeds(); }, [frameActive, releaseEmbeds]);
  useEffect(() => () => { releaseEmbeds(); if (!draftScope) frontendDraftRecovery.retire(owner, frontendGeneration); }, [frontendGeneration, owner, releaseEmbeds, draftScope]);
  useEffect(() => {
    if (!frameActive) return;
    const controller = new AbortController();
    let pending = true;
    traceStartup?.(noteId, 'source-start', frontendGeneration);
    void remoteNoteSource(source, client, controller.signal, modeRef.current === 'expanded' ? 'high' : undefined).then(value => {
      if (controller.signal.aborted) return;
      pending = false; traceStartup?.(noteId, 'source-ready', frontendGeneration);
      setRemoteSource({ source, client, value });
    }).catch(error => {
      if (controller.signal.aborted) return;
      pending = false; traceStartup?.(noteId, 'source-error', frontendGeneration);
      retireRef.current('load', errorMessage(error, ui("便笺界面没能加载")));
    });
    return () => { if (pending) traceStartup?.(noteId, 'source-cancelled', frontendGeneration); controller.abort(); };
    // Presentation changes retain the admitted document. retireFrontend also
    // follows annotation mode and must not restart ticket acquisition here.
  }, [source, client, frameActive, frontendGeneration, noteId, traceStartup]);
  useEffect(() => { if (mode === "expanded" && active) backgroundHostRef.current?.reportCompact({ type: "activate", noteId }); }, [mode, active, noteId]);

  useEffect(() => {
    const observer = new ResizeObserver(publishLayout);
    if (hostRef.current) observer.observe(hostRef.current);
    if (frameRef.current) observer.observe(frameRef.current);
    window.addEventListener("resize", publishLayout);
    window.visualViewport?.addEventListener("resize", publishLayout);
    publishLayout();
    return () => { observer.disconnect(); window.removeEventListener("resize", publishLayout); window.visualViewport?.removeEventListener("resize", publishLayout); };
  }, [publishLayout, frameActive]);

  const publishDisplayActive = useCallback(() => {
    // Let preloads finish their first commit before pausing display effects.
    if (readyGeneration.current !== frontendGeneration) return;
    frameRef.current?.contentWindow?.postMessage({ bridge: 'dsh-workbench-parent', version: IFRAME_BRIDGE_VERSION, kind: 'notification', token: tokenRef.current, method: 'ui.displayActive', params: { generation: frontendGeneration, active: displayActive } }, '*');
  }, [frontendGeneration, displayActive]);
  useEffect(() => { publishDisplayActive(); }, [publishDisplayActive]);
  const publishReadAvailability = useCallback(() => {
    const route = routeRef.current;
    frameRef.current?.contentWindow?.postMessage({ bridge: 'dsh-workbench-parent', version: IFRAME_BRIDGE_VERSION,
      kind: 'notification', token: tokenRef.current, method: 'ui.readProjectionAvailability', params: {
        generation: frontendGeneration, route: route ? route.pathname + route.search : noteHref(noteId), key: route?.key ?? 'root',
        ready: readProjectionReady.current && readyGeneration.current === frontendGeneration && retiredGeneration.current !== frontendGeneration
          && [...readableSubscriptions.current.values()].every(Boolean),
      } }, '*');
  }, [frontendGeneration, noteId]);
  useEffect(publishReadAvailability, [publishReadAvailability, route?.pathname, route?.search, route?.key, mode, active, visible]);

  const publishActive = useCallback(() => {
    frameRef.current?.contentWindow?.postMessage({ bridge: 'dsh-workbench-parent', version: IFRAME_BRIDGE_VERSION, kind: 'notification', token: tokenRef.current, method: 'ui.surfaceActive', params: { active: mode === 'expanded' && active && visible } }, '*');
  }, [mode, active, visible]);
  useEffect(publishActive, [publishActive]);

  const handleLayoutMessage = useCallback((event: MessageEvent) => {
    const frame = frameRef.current;
    if (!frame || retiredGeneration.current === frontendGeneration || event.source !== frame.contentWindow || !isRecord(event.data)) return;
    const message = event.data;
    if (message.kind === 'runtime-request') {
      if (message.bridge === 'dsh-workbench-iframe' && message.version === IFRAME_BRIDGE_VERSION
        && message.token === frontendGeneration && (event.origin === 'null' || event.origin === new URL(frame.src).origin)) {
        const specifiers = Array.isArray(message.runtimeSpecifiers)
          ? message.runtimeSpecifiers.filter((item): item is string => typeof item === 'string').slice(0, 64)
          : [];
        frame.contentWindow?.postMessage({
          bridge: 'dsh-workbench-parent', version: IFRAME_BRIDGE_VERSION,
          kind: 'runtime-pending', token: frontendGeneration,
        }, '*');
        void resolveNoteRuntimeRelay(window.__WORKBENCH__?.noteRuntimeVersion, specifiers).catch(() => ({ fallback: true })).then(payload => {
          if (generationRef.current !== frontendGeneration || retiredGeneration.current === frontendGeneration || frameRef.current !== frame) return;
          frame.contentWindow?.postMessage({
            bridge: 'dsh-workbench-parent',
            version: IFRAME_BRIDGE_VERSION,
            kind: 'runtime-pack',
            token: frontendGeneration,
            ...payload,
          }, '*');
        });
      }
      return;
    }
    if (message.kind === 'detail-preview') {
      if (modeRef.current === 'expanded' && message.bridge === 'dsh-workbench-iframe' && message.version === IFRAME_BRIDGE_VERSION
        && message.token === frontendGeneration && (event.origin === 'null' || event.origin === new URL(frame.src).origin)) {
        void previews?.receive(noteId, message);
      }
      return;
    }
    if (message.kind === 'card-picture' || message.kind === 'card-picture-error') {
      if (modeRef.current !== 'compact' || cardPictureScale === undefined || message.bridge !== 'dsh-workbench-iframe'
        || message.version !== IFRAME_BRIDGE_VERSION || message.token !== frontendGeneration || compactPicture.current?.generation !== frontendGeneration
        || (event.origin !== 'null' && event.origin !== new URL(frame.src).origin)) return;
      if (message.kind === 'card-picture-error') {
        if (message.reason === 'asset' || message.reason === 'capture') cardPictures?.failed(noteId, message.reason);
      } else if (validCardPicture(message.picture, frontendGeneration)) {
        pictureReceiver.current?.({ ...message.picture, bare: compactSurface === 'transparent' }, !compactPicture.current.recovery && message.transient !== true);
      } else {
        cardPictures?.failed(noteId, 'invalid');
      }
      return;
    }
    if (message.bridge !== "dsh-workbench-iframe" || message.version !== IFRAME_BRIDGE_VERSION || message.kind !== "notification" || message.token !== tokenRef.current || !isRecord(message.params)) return;
    if (message.method === 'ui.compactContent' && message.params.generation === frontendGeneration && modeRef.current === 'compact') {
      if (!pictureMode) setContentGeneration(message.params.present === true ? frontendGeneration : undefined);
      return;
    }
    const revealReady = (reading = true) => {
      readyGeneration.current = frontendGeneration;
      recoveryAttempts.current = 0;
      readProjectionReady.current = reading;
      admissionRef.current.ready(); frontendHealth().ready(frontendGeneration);
      setLoadedSource(frameSource); setBridgeError(null);
      publishDisplayActive();
      publishReadAvailability();
      startupJournal.record({ generation: frontendGeneration, note: frontendFingerprint(owner), version: viewVersion, phase: 'ready' });
    };
    const commitPresentation = (next: 'compact' | 'expanded') => {
      const carrier = frame.closest<HTMLElement>('.note-frontend-host');
      if (!carrier || carrier.dataset.contentReady === next) return;
      carrier.dataset.contentReady = next;
      if (pictureMode && next === 'expanded') frame.contentWindow?.postMessage({
        bridge: 'dsh-workbench-parent', version: IFRAME_BRIDGE_VERSION, token: tokenRef.current,
        kind: 'presentation-commit', paint: ++paintRequest.current,
      }, '*');
    };
    if (message.method === 'ui.frontendModeReady' && message.params.generation === frontendGeneration && message.params.mode === modeRef.current) {
      if (message.params.mode === 'compact') setCompactPending(message.params.pending === true);
      if (message.params.pending === true && (pictureMode || message.params.mode === 'compact')) {
        // Admit the bridge while retaining the readable compact overview.
        if (readyGeneration.current !== frontendGeneration) revealReady(false);
        return;
      }
      if (message.params.mode === 'compact') {
        if (compactPicture.current?.generation !== frontendGeneration || compactPicture.current.recovery) traceStartup?.(noteId, 'compact-ready', frontendGeneration);
        compactPicture.current = { generation: frontendGeneration, recovery: false };
        syncPictureScale();
      }
      commitPresentation(modeRef.current);
      readProjectionReady.current = true;
      if (readyGeneration.current !== frontendGeneration) revealReady();
      else publishReadAvailability();
      return;
    }
    if (message.method === 'ui.frontendPong' && message.params.generation === frontendGeneration && typeof message.params.probeId === 'string') {
      frontendHealth().pong(frontendGeneration, message.params.probeId); return;
    }
    if (message.method === 'ui.readProjection') {
      const current = routeRef.current;
      if (message.params.generation !== frontendGeneration || readyGeneration.current !== frontendGeneration || modeRef.current !== 'expanded'
        || !active || !visible || !readProjectionReady.current || ![...readableSubscriptions.current.values()].every(Boolean) || message.params.route !== (current ? current.pathname + current.search : noteHref(noteId))
        || current && message.params.key !== current.key) return;
      const scope = noteReadScope(client, noteId, viewVersion, current);
      if (scope) void saveNoteRead(scope, message.params).then(saved => {
        if (generationRef.current === frontendGeneration && retiredGeneration.current !== frontendGeneration) setReadSaveFailed(!saved);
      });
      return;
    }
    const branchFault = message.method === 'ui.frontendBranchError' && typeof message.params.message === 'string';
    if ((branchFault || message.method === 'ui.frontendBranchRecoveryReady') && message.params.generation === frontendGeneration
      && (message.params.mode === 'compact' || message.params.mode === 'expanded')) {
      // A fault is diagnostic even in a hidden Activity. Showing its retry
      // control again is presentation only. Older views send just the fault.
      if (branchFault) {
        noteScrollMemory.clear(scrollKey);
        startupJournal.record({ generation: frontendGeneration, note: frontendFingerprint(owner), version: viewVersion, phase: 'branch-fault', fault: 'render', mode: message.params.mode, fingerprint: frontendFingerprint(safeFrontendMessage(message.params.message)) });
      }
      // The SDK's local error boundary is readable and offers its own retry.
      if (message.params.mode === modeRef.current) {
        if (pictureMode) {
          // Show the SDK retry control on the card as well as in detail.
          if (modeRef.current === 'compact') {
            if (compactPicture.current?.generation !== frontendGeneration || !compactPicture.current.recovery) {
              compactPicture.current = { generation: frontendGeneration, recovery: true };
              syncPictureScale();
            }
          } else commitPresentation('expanded');
        }
        readProjectionReady.current = false;
        if (readyGeneration.current !== frontendGeneration) revealReady(false);
        else publishReadAvailability();
      }
      return;
    }
    if (message.method === 'ui.requestBranchRepair' && message.params.generation === frontendGeneration && modeRef.current === 'expanded' && active && visible) {
      const clean = safeFrontendMessage(message.params.message);
      navigationRef.current?.openConversation?.({ noteId, newSession: true, prefill: ui("便笺「{p0}」的界面已停止（阶段：{p1}，版本：{p2}）。错误：{p3}\n请读取并修复自身代码，用 code.save 保存候选，再用 code.activate 启用。确认页面已更新，在这段对话告知结果；无需重启 Worka。", { p0: name, p1: 'render', p2: viewVersion, p3: clean }) });
      return;
    }
    if (message.method === 'ui.frontendFatal' && message.params.generation === frontendGeneration && (message.params.phase === 'module' || message.params.phase === 'render')) {
      const failedDownload = message.params.phase === 'module' && typeof message.params.message === 'string'
        && /failed to fetch dynamically imported module|error loading dynamically imported module|importing a module script failed|loading chunk .+ failed|failed to load module script/i.test(message.params.message);
      retireFrontend(failedDownload ? 'load' : message.params.phase, failedDownload ? ui("暂时无法加载便笺，请检查连接后重试") : message.params.message); return;
    }
    if (message.method === 'ui.presentationPainted' && message.params.mode === modeRef.current) {
      const carrier = frame.closest<HTMLElement>('.note-frontend-host');
      // Only this expanded commit can retire its preview. Older injected
      // helpers without the paint field keep their original init receipt.
      if (pictureMode && modeRef.current === 'expanded' && message.params.paint !== undefined
        && (message.params.paint !== paintRequest.current || carrier?.dataset.contentReady !== 'expanded')) return;
      if (carrier) {
        carrier.dataset.presentationReady = String(message.params.mode);
        syncNoteExpandFrontend(noteId, carrier);
      }
      return;
    }
    if (message.method === 'ui.presentationMismatch') { retireFrontend('protocol', ui("这张便笺的版本较旧，还不能在这里展开。请在“代码与发布”里重新构建一次。")); return; }
    if (message.method === 'ui.protocolMismatch') { retireFrontend('protocol', ui("这张便笺的界面需要更新后才能显示。请让 Agent 帮它升级并重新构建。")); return; }
    if (message.method === 'ui.surfaceReady') { publishActive(); return; }
    if (message.method === 'ui.surfaceBackground') {
      if (message.params.mode !== undefined && message.params.mode !== modeRef.current) return;
      // Only a plain opaque rgb() is accepted; extend this note's backplane to
      // the composer band and the frame's otherwise transparent outer corners.
      const color = typeof message.params.color === 'string' && /^rgb\(\d{1,3},\d{1,3},\d{1,3}\)$/.test(message.params.color) ? message.params.color : undefined;
      if (modeRef.current === 'compact') {
        // The card's own colour travels with its anchor so the expand motion can start from it rather than from white paper.
        const anchor = document.querySelector<HTMLElement>(`.note-card-anchor[data-note-id="${noteId.replace(/["\\]/g, '\\$&')}"]`);
        if (color) anchor?.setAttribute('data-card-color', color); else anchor?.removeAttribute('data-card-color');
        return;
      }
      onSurfaceBackground?.(color);
      // One frontend serves every surface mode, so its frame is not inside the dialog it paints for.
      const modal = Array.from(document.querySelectorAll<HTMLElement>('.note-detail-layer .widget-modal')).find(node => node.dataset.commentNoteId === noteId);
      if (modeRef.current === 'expanded' && modal) {
        for (const element of [modal, hostRef.current]) {
          if (color) element?.style.setProperty('--note-surface-bg', color);
          else element?.style.removeProperty('--note-surface-bg');
        }
      }
      return;
    }
    if ((message.method === 'ui.scrollReady' || message.method === 'ui.scrollSnapshot') && message.params.generation === scrollGeneration) {
      const reportedMode = message.params.mode;
      // A carrier resize may clamp the old view before its init message arrives.
      // Keep that late snapshot from overwriting the last active reading position.
      if (reportedMode !== undefined && (reportedMode !== modeRef.current || !['compact', 'expanded'].includes(String(reportedMode)))) return;
      const key = reportedMode === undefined ? scrollKey : `${scrollKey}/${reportedMode}`;
      if (message.method === 'ui.scrollSnapshot') noteScrollMemory.write(key, message.params.positions);
      else frame.contentWindow?.postMessage({ bridge: 'dsh-workbench-parent', version: IFRAME_BRIDGE_VERSION, token: tokenRef.current, generation: scrollGeneration, kind: 'scroll-restore', ...(reportedMode === undefined ? {} : { mode: reportedMode }), positions: noteScrollMemory.read(key) }, event.origin === 'null' ? '*' : event.origin);
      return;
    }
    if (message.method === 'ui.expandedPull') {
      const { phase, pointerId, x, y } = message.params;
      if ((phase !== 'cancel' && (modeRef.current !== 'expanded' || !active || !visible))
        || !['start', 'move', 'end', 'cancel'].includes(String(phase))
        || typeof pointerId !== 'number' || !Number.isFinite(pointerId)
        || typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y)) return;
      if (phase === 'start' || !pullOriginRectRef.current) {
        pullOriginRectRef.current = frame.getBoundingClientRect();
      }
      const rect = pullOriginRectRef.current;
      if (phase === 'end' || phase === 'cancel') {
        pullOriginRectRef.current = undefined;
      }
      window.dispatchEvent(new CustomEvent<ExpandedNotePullDetail>(NOTE_EXPANDED_PULL_EVENT, { detail: {
        noteId,
        phase: phase as ExpandedNotePullPhase,
        pointerId,
        x: rect.left + x * rect.width / Math.max(1, frame.clientWidth),
        y: rect.top + y * rect.height / Math.max(1, frame.clientHeight),
        at: performance.now(),
      } }));
      return;
    }
    if (message.method === 'ui.mobileReorder') {
      const { phase, pointerId, x, y } = message.params;
      if (phase !== 'cancel' && (modeRef.current !== 'compact' || window.innerWidth > 768 || !visible)
        || !['arm', 'lift', 'start', 'move', 'end', 'cancel'].includes(String(phase))
        || typeof pointerId !== 'number' || !Number.isFinite(pointerId)
        || typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y)) return;
      const rect = frame.getBoundingClientRect();
      window.dispatchEvent(new CustomEvent(NOTE_REORDER_EVENT, { detail: {
        noteId, phase, pointerId,
        x: rect.left + x * rect.width / Math.max(1, frame.clientWidth),
        y: rect.top + y * rect.height / Math.max(1, frame.clientHeight),
      } }));
      return;
    }
    if (message.method === 'ui.canvasTouch') {
      const { type, pointerId, isPrimary, x, y } = message.params;
      if ((type !== 'pointercancel' && (modeRef.current !== 'compact' || window.innerWidth <= 768 || !visible))
        || !['pointerdown', 'pointermove', 'pointerup', 'pointercancel'].includes(String(type))
        || typeof pointerId !== 'number' || !Number.isFinite(pointerId)
        || typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y)) return;
      const host = frame.closest('.note-frontend-host');
      const target = (type === 'pointerdown'
        ? host?.querySelector<HTMLElement>('.note-card[data-note-id]') ?? document.querySelector<HTMLElement>('.canvas-board')
        : window) ?? window;
      const rect = frame.getBoundingClientRect();
      const mappedId = touchPointerBaseRef.current + (Math.abs(Math.trunc(pointerId)) % 997);
      if (type === 'pointerdown') activeForwardedTouches.add(mappedId);
      const primary = type === 'pointerdown' ? activeForwardedTouches.size === 1 : Boolean(isPrimary);
      if (type === 'pointerup' || type === 'pointercancel') activeForwardedTouches.delete(mappedId);
      target.dispatchEvent(new PointerEvent(String(type), {
        bubbles: true, cancelable: true, composed: true,
        pointerId: mappedId, pointerType: 'touch', isPrimary: primary, button: 0, buttons: type === 'pointerup' || type === 'pointercancel' ? 0 : 1,
        clientX: rect.left + x * rect.width / Math.max(1, frame.clientWidth),
        clientY: rect.top + y * rect.height / Math.max(1, frame.clientHeight),
      }));
      return;
    }
    if (message.method === "ui.activate" && mode === "compact") onActivate?.(noteId);
    if (message.method === "ui.expand") {
      if (mode === "compact") onExpand?.(noteId);
      return;
    }
    if (message.method === 'ui.surfaceActivity' && mode === 'expanded' && active && visible) {
      const activity = parseNoteSurfaceActivity(message.params);
      if (activity) window.dispatchEvent(new CustomEvent<NoteSurfaceActivity>(NOTE_SURFACE_ACTIVITY, { detail: activity }));
      return;
    }
    if (message.method === "ui.escape" && mode === "expanded" && active && visible) {
      if (message.params.desktop === true) returnToDesktop();
      else dispatchEscapeBack();
    }
    if (message.method === 'ui.unsavedChanges'
      && typeof message.params.dirty === 'boolean' && typeof message.params.saving === 'boolean') {
      compactEditing.current = { dirty: message.params.dirty, saving: message.params.saving };
      if (message.params.dirty || message.params.saving) backgroundHostRef.current?.hold(noteId, 'compact', '__worka_editor__', ui("便笺正在编辑"));
      else backgroundHostRef.current?.release(noteId, 'compact', '__worka_editor__');
      surfaceNavigation?.changed();
    }
    if (message.method === "ui.unsavedChanges") setProtectedDraft(message.params.dirty === true || message.params.saving === true);
    {
      if (message.method === "ui.unsavedChanges" && typeof message.params.dirty === "boolean") onUnsavedChange?.(message.params.dirty);
      if (message.method === "ui.unsavedChanges" && typeof message.params.saving === "boolean") onSavingChange?.(message.params.saving);
      if (message.method === "ui.innerDialog" && typeof message.params.open === "boolean") { setInnerDialogOpen(message.params.open); onInnerDialogChange?.(message.params.open); }
    }
    if (message.method === "ui.close" && mode === "expanded" && active && visible) onClose?.();
  }, [previews, cardPictures, traceStartup, compactSurface, pictureMode, cardPictureScale, syncPictureScale, surfaceNavigation, visible, mode, noteId, onExpand, active, onClose, onActivate, onUnsavedChange, onSavingChange, onInnerDialogChange, onSurfaceBackground, publishActive, publishDisplayActive, publishReadAvailability, scrollKey, scrollGeneration, frontendGeneration, frameSource, startupJournal, owner, viewVersion, retireFrontend, rpc, client]);

  const handleRequest = useCallback(async (method: string, params: RuntimeJsonValue | undefined) => {
    if (generationRef.current !== frontendGeneration || retiredGeneration.current === frontendGeneration) throw new Error(ui("这个便笺界面已停止，请重新打开"));
    // Restarting module code can repeat an on-mount write with a fresh command
    // id. Once the view attempts a business operation, stop automatic restarts;
    // unknown RPCs are deliberately not assumed to be read-only.
    if (!method.startsWith('resources.') && !method.startsWith('ui.') && !method.startsWith('background.')
      && method !== 'activity.get' && method !== 'files.info' && method !== 'files.read') unrepeatableGeneration.current = frontendGeneration;
    if (method === 'ui.draftCheckpoint' || method === 'ui.draftRecover' || method === 'ui.draftClear') {
      if (!isRecord(params) || typeof params.key !== 'string') throw new Error(ui("无效草稿恢复记录"));
      if (draftScope) {
        const active = () => generationRef.current === frontendGeneration && retiredGeneration.current !== frontendGeneration
          && sameContentIdentity(client.getContentIdentity(), draftScope.identity)
          && (client !== defaultWorkbenchClient || getStartupState().phase !== 'blocked');
        const recovery = persistentFrontendDrafts();
        if (method === 'ui.draftRecover') return await recovery.recover(draftScope, viewVersion, params.key, active) as unknown as RuntimeJsonValue;
        if (typeof params.sequence !== 'number') throw new Error(ui("无效草稿代际序列"));
        return method === 'ui.draftCheckpoint'
          ? recovery.save(draftScope, viewVersion, frontendGeneration, params.key, params.sequence, params.checkpoint, active)
          : recovery.clear(draftScope, viewVersion, frontendGeneration, params.key, params.sequence, active);
      }
      if (method === 'ui.draftRecover') return frontendDraftRecovery.recover(owner, viewVersion, params.key) as unknown as RuntimeJsonValue;
      if (typeof params.sequence !== 'number') throw new Error(ui("无效草稿代际序列"));
      return method === 'ui.draftCheckpoint'
        ? frontendDraftRecovery.save(owner, viewVersion, frontendGeneration, params.key, params.sequence, params.checkpoint)
        : frontendDraftRecovery.clear(owner, viewVersion, frontendGeneration, params.key, params.sequence);
    }
    if (method === 'ui.embedAcquire') {
      if (!isRecord(params) || typeof params.key !== 'string' || !params.key.trim() || params.key.length > 160 || typeof params.target !== 'string') throw new Error(ui("嵌入需要稳定 key 和有效目标"));
      const existing = embeds.current.get(params.key);
      if (existing) {
        if (existing.target !== params.target) throw new Error(ui("同一嵌入 key 的目标已改变，请先关闭"));
        return { leaseId: String(existing.lease.id), url: existing.url };
      }
      // Resolve through existing authenticated preview route before exposing a src.
      const url = await resolvePreviewUrl(noteId, params.target, client);
      if (generationRef.current !== frontendGeneration || retiredGeneration.current === frontendGeneration) throw new Error(ui("这个便笺界面已停止，请重新打开"));
      const raced = embeds.current.get(params.key);
      if (raced) { if (raced.target !== params.target) throw new Error(ui("同一嵌入 key 的目标已改变，请先关闭")); return { leaseId: String(raced.lease.id), url: raced.url }; }
      const lease = frontendAdmission.request({ owner, generation: frontendGeneration, kind: 'embed', key: params.key, queue: false });
      if (lease.state !== 'admitted') { lease.release(); return { waiting: true }; }
      embeds.current.set(params.key, { lease, target: params.target, url });
      backgroundHostRef.current?.hold(noteId, 'expanded', `__worka_embed__${lease.id}`, ui("嵌入内容保持运行"));
      return { leaseId: String(lease.id), url };
    }
    if (method === 'ui.embedReady' || method === 'ui.embedRelease') {
      const leaseId = isRecord(params) ? params.leaseId : undefined;
      if (typeof leaseId !== 'string') throw new Error(ui("无效嵌入引用"));
      for (const [key, entry] of embeds.current) if (String(entry.lease.id) === leaseId) {
        if (method === 'ui.embedReady') entry.lease.ready();
        else { entry.lease.release(); embeds.current.delete(key); backgroundHostRef.current?.release(noteId, 'expanded', `__worka_embed__${entry.lease.id}`); }
        break;
      }
      return { accepted: true };
    }
    if (method === 'files.nativeAvailable') {
      const bridge = localDesktopBridge(client);
      return Boolean(bridge && await bridge.call('noteFile.available').catch(() => false));
    }
    if (method === 'files.openNative') {
      const bridge = localDesktopBridge(client);
      if (!bridge || modeRef.current !== 'expanded' || !navigator.userActivation.isActive ||
          !isRecord(params) || !isRecord(params.ref) || typeof params.ref.id !== 'string' ||
          (params.operation !== 'open' && params.operation !== 'reveal'))
        throw new Error('Native file operations require a user gesture in an open local note');
      await bridge.call('noteFile.open', { noteId, ref: { id: params.ref.id }, operation: params.operation });
      return null;
    }
    if (method === 'files.put') {
      if (!isRecord(params) || !isRecord(params.input)) throw new Error('Invalid note file upload');
      return rpc('note.files.put', { noteId, input: params.input as unknown as import('@dsh-workbench/runtime/internal').NoteFilePutWire }) as unknown as Promise<RuntimeJsonValue>;
    }
    if (method === 'files.info' || method === 'files.read' || method === 'files.remove') {
      if (!isRecord(params) || !isRecord(params.ref) || typeof params.ref.id !== 'string') throw new Error('Invalid note file reference');
      const input = { noteId, ref: { id: params.ref.id } };
      if (method === 'files.info') return rpc('note.files.info', input) as unknown as Promise<RuntimeJsonValue>;
      if (method === 'files.read') return rpc('note.files.read', input) as unknown as Promise<RuntimeJsonValue>;
      return rpc('note.files.remove', input) as unknown as Promise<RuntimeJsonValue>;
    }
    if (method === 'ui.resolvePreviewUrl') {
      if (!isRecord(params) || typeof params.url !== 'string') throw new Error(ui("预览需要有效地址"));
      return resolvePreviewUrl(noteId, params.url, client);
    }
    if (method === "ui.setCompactSurface") {
      const surface = isRecord(params) ? params.surface : undefined;
      if (surface !== "card" && surface !== "transparent") throw new Error(ui("未知的便笺外壳类型"));
      setCompactSurface(surface);
      return { accepted: modeRef.current === "compact" };
    }
    if (method === 'ui.viewStateGet') return readNoteViewState(noteId) as unknown as RuntimeJsonValue;
    if (method === 'ui.viewStateSet') return writeNoteViewState(noteId, isRecord(params) ? params.values : undefined) as unknown as RuntimeJsonValue;
    if(method === "ui.copyText") {
      const input=isRecord(params)?params:{};
      if(typeof input.text!=="string")throw new Error(ui("复制需要文本"));
      return navigator.clipboard.writeText(input.text).then(()=>({accepted:true}));
    }
    if (method === 'ui.navigate') {
      const input = isRecord(params) ? params : {};
      if (!onNavigateRef.current) throw new Error(ui("页面导航入口还没准备好"));
      if (typeof input.delta === 'number' && Number.isInteger(input.delta)) {
        await onNavigateRef.current({ delta: input.delta }); return { accepted: true };
      }
      if (typeof input.href !== 'string' || !parseWorkbenchHref(input.href)) throw new Error(ui("页面地址无效"));
      await onNavigateRef.current({ href: input.href, replace: input.replace === true });
      return { accepted: true };
    }
    if (method === "ui.openExternal") {
      const input = isRecord(params) ? params : {};
      const href = externalHref(input.url);
      if (href && routeRef.current?.baseHref && internalWorkbenchLink(href, routeRef.current.baseHref) && onNavigateRef.current) {
        await onNavigateRef.current({ href }); return { accepted: true, url: href };
      }
      if (!href) throw new Error(ui("只能打开 http/https 外部链接"));
      const targetHref = needsRemotePreview(href, location.origin) ? await resolvePreviewUrl(noteId, href, client) : href;
      if (!openExternalUrl(targetHref, window)) throw new Error(ui("浏览器没有打开外部链接"));
      return { accepted: true, url: targetHref } as unknown as RuntimeJsonValue;
    }
    if (method === "ui.openSetup") {
      if (!navigationRef.current?.setup) throw new Error(ui("设置入口未连接"));
      await navigationRef.current.setup(noteId);
      return {accepted:true};
    }
    if (method === "ui.openNote") {
      const input=isRecord(params)?params:{};
      if(typeof input.noteId!=="string"||!navigationRef.current)throw new Error(ui("打开便笺需要有效入口"));
      return navigationRef.current.open(input.noteId,typeof input.itemId==="string"?input.itemId:undefined).then(()=>({accepted:true}));
    }
    if (method === "activity.get") return activityRef.current as unknown as RuntimeJsonValue;
    if (method === "ui.requestFromNote") {
      if (!hasNoteRequestGesture(navigator.userActivation, document.activeElement, frameRef.current)) throw new Error(ui("请点击按钮后再发送"));
      const input=isRecord(params)?params:{};
      if(typeof input.query!=="string" || typeof input.requestId!=="string")throw new Error(ui("操作已变化，请重新查看"));
      const activeSessionId = navigationRef.current?.activeSessionId?.(noteId);
      return rpc('session.requestFromNote',{sourceNoteId:noteId,query:input.query,queryInput:(input.input??{}) as JsonValue,requestId:input.requestId,...(activeSessionId ? {sessionId:activeSessionId} : {})});
    }
    if (method === "ui.openSession") {
      const record = isRecord(params) ? params : {};
      const sessionId = typeof record.sessionId === "string" ? record.sessionId : "";
      if (!sessionId) throw new Error(ui("这个对话无法打开"));
      const openSession = onOpenSessionRef.current;
      if (!openSession) throw new Error(ui("对话入口还没准备好"));
      return Promise.resolve(openSession(sessionId)).then(() => ({ sessionId } as unknown as RuntimeJsonValue));
    }
    if (method === "background.hold") {
      const record = isRecord(params) ? params : {};
      const key = typeof record.key === "string" ? record.key.trim() : "";
      if (!key) throw new Error(ui("后台保活需要一个稳定 key"));
      const reason = typeof record.reason === "string" ? record.reason : undefined;
      backgroundHostRef.current?.hold(noteId, "expanded", key, reason);
      return { accepted: true, key } as unknown as RuntimeJsonValue;
    }
    if (method === "background.release") {
      const record = isRecord(params) ? params : {};
      const key = typeof record.key === "string" ? record.key.trim() : "";
      if (!key) throw new Error(ui("释放后台保活需要 key"));
      backgroundHostRef.current?.release(noteId, "expanded", key);
      return { released: true, key } as unknown as RuntimeJsonValue;
    }
    if (method === "background.list") {
      return (backgroundHostRef.current?.list() ?? []) as unknown as RuntimeJsonValue;
    }
    if (method === 'notes.linkInterface') {
      const input = isRecord(params) ? params : {};
      const {recordId,linkId,...call} = input;
      if (typeof recordId !== 'string' || typeof linkId !== 'string') throw new Error(ui('无效执行引用'));
      if (generationRef.current !== frontendGeneration || retiredGeneration.current === frontendGeneration) throw new Error(ui('界面已停止，尚未提交的操作已取消'));
      pendingCommands.current++; setInFlightCommands(pendingCommands.current);
      try {
        return await rpc('note.linkInterface', {noteId,recordId,linkId,call} as import('../rpc-methods').RpcInput<'note.linkInterface'>) as RuntimeJsonValue;
      } finally { pendingCommands.current--; setInFlightCommands(pendingCommands.current); }
    }
    if (method === 'commands.invoke') {
      const input = isRecord(params) ? params : {};
      if (typeof input.name !== 'string' || typeof input.requestId !== 'string') throw new Error(ui("命令需要名称和请求 ID"));
      const lease = admissionRef.current.lease;
      const requireAdmission = () => {
        if (lease?.state !== 'admitted') throw new Error(ui("界面已停止，尚未提交的操作已取消"));
      };
      const plan = await rpc('task.archive.plan', {noteId,action:input.name,input:(input.input ?? null) as JsonValue});
      let sync = false;
      if (plan && plan.related.length > 1) {
        requireAdmission();
        const choice = await archiveConfirmRef.current(plan);
        if (choice === null) throw new Error(ui("已取消操作"));
        sync = choice;
      }
      requireAdmission();
      const confirmation = plan && { fingerprint: plan.fingerprint, sync };
      pendingCommands.current++; setInFlightCommands(pendingCommands.current);
      return (rpc('commands.invoke', { noteId, name: 'note.action', requestId: input.requestId, input: { name: input.name, ...(input.input === undefined ? {} : { input: input.input as import('../resources/types').ResourceValue }), ...(confirmation ? {archiveConfirmation:confirmation} : {}) } }) as unknown as Promise<RuntimeJsonValue>).finally(() => { pendingCommands.current--; setInFlightCommands(pendingCommands.current); });
    }
    if (method === 'commands.cancel') {
      const input = isRecord(params) ? params : {};
      if (typeof input.executionId !== 'string' || !resources) throw new Error(ui("无效执行引用"));
      const executionId = input.executionId;
      return resources.forNote(noteId).get('command.get', { noteId, executionId }).read().then(() => rpc('commands.cancel', { executionId })) as unknown as Promise<RuntimeJsonValue>;
    }
    if (method.startsWith('resources.')) {
      if (!resources) throw new Error(ui("资源宿主未就绪"));
      const record = isRecord(params) ? params : {};
      if (method === 'resources.release') {
        const id = String(record.retentionId ?? ''); snapshotRetentions.current.get(id)?.(); snapshotRetentions.current.delete(id); return { accepted: true };
      }
      if (method === 'resources.unsubscribe') {
        const id = String(record.subscriptionId ?? ''); subscriptionsRef.current.get(id)?.(); subscriptionsRef.current.delete(id);
        readableSubscriptions.current.delete(id); publishReadAvailability(); return { accepted: true };
      }
      // Older views of the same note ABI omit this marker. Admission belongs
      // to the parent: both forms below still acquire managed resources.
      if (record.displayContract !== undefined && record.displayContract !== 1) throw new Error('当前便笺资源需要 displayContract 1');
      const selected = widgetResource(noteId, stateRef, record.resource);
      const retentionId = isRecord(record.resource) && typeof record.resource.retentionId === 'string' ? record.resource.retentionId : undefined;
      if (method === 'resources.retain' && (!retentionId || retentionId.length > 128 || snapshotRetentions.current.has(retentionId))) throw new Error(ui("无效订阅 ID"));
      if (method !== 'resources.retain' && retentionId && !snapshotRetentions.current.has(retentionId)) throw new Error(ui("无效订阅 ID"));
      const resource = resources.forNote(noteId, { managed: true, retentionId }).get<import('../runtime/types').JsonValue>(selected.name, selected.input);
      if (method === 'resources.retain') {
        snapshotRetentions.current.set(retentionId!, resource.retain()); return { accepted: true };
      }
      if (method === 'resources.read' || method === 'resources.revalidate') {
        const key = `resource-read-${++subscriptionCounter.current}`;
        const signal = initialReads.start(key);
        return resource.read(method === 'resources.revalidate', signal).then(() => resource.currentSnapshot() as unknown as RuntimeJsonValue).finally(() => initialReads.cancel(key));
      }
      if (method !== 'resources.subscribe') throw new Error(ui("未知资源操作"));
      const id = record.subscriptionId;
      if (typeof id !== 'string' || subscriptionsRef.current.has(id)) throw new Error(ui("无效订阅 ID"));
      const bridge = bridgeRef.current;
      readableSubscriptions.current.set(id, false); publishReadAvailability();
      const release = resource.subscribe(() => {
        const snapshot = resource.currentSnapshot();
        if (snapshot) bridge?.publishResource(id, snapshot);
        if (readableSubscriptions.current.has(id)) {
          readableSubscriptions.current.set(id, snapshot?.data !== undefined && !snapshot.stale && !snapshot.error);
          publishReadAvailability();
        }
      });
      subscriptionsRef.current.set(id, release);
      return { accepted: true };
    }
    if (method === "store.update") {
      if (!resources) throw new Error(ui("状态资源未连接"));
      const record = isRecord(params) ? params : {};
      bridgeStoreRef(record.ref);
      return rpc("note.runtime", { noteId, method, params: params as JsonValue });
    }
    const request = params === undefined
      ? { noteId, method }
      : { noteId, method, params: params as unknown as JsonValue };
    return rpc("note.runtime", request);
  }, [noteId, resources, initialReads, stateRef, frontendGeneration, owner, viewVersion, client, rpc, draftScope, publishReadAvailability]);

  const initializeBridge = useCallback(() => {
    const frame = frameRef.current;
    if (generationRef.current !== frontendGeneration || retiredGeneration.current === frontendGeneration) return;
    if (!frame?.contentWindow || !tokenRef.current) {
      retireFrontend('startup', ui("视图窗口尚未准备好"));
      return;
    }
    releaseSubscriptions();
    initialReads.cancel();
    bridgeRef.current?.close();
    try {
      const bridge = createParentRuntimeBridge({
        parent: window as unknown as MessageEndpoint,
        frame: { postMessage(message, targetOrigin) {
          frame.contentWindow?.postMessage(remoteViewMediaMessage(message, frame.src, location.origin), targetOrigin ?? '*');
        } } as MessageEndpoint,
        frameSource: frame.contentWindow,
        token: tokenRef.current,
        getLocale: () => localeRef.current,
        handleRequest,
      });
      bridgeRef.current = bridge;
      setBridgeError(null);
      setBridgeReady(true);
      frame.contentWindow?.postMessage({ bridge: "dsh-workbench-parent", version: IFRAME_BRIDGE_VERSION, kind: "theme", token: tokenRef.current, theme: themeRef.current }, "*");
      bridge.init({
        locale: localeRef.current,
        noteId,
        metadata,
        mode: modeRef.current,
        focus: takeFocus(),
        route: routeRef.current,
        ...(data === undefined ? {} : { data: data as unknown as RuntimeJsonValue }),
        ...(stateRef ? { stateRef: stateRef as StoreRef } : {}),
      });
      initializedIdentity.current = identitySignature;
    } catch (cause) {
      setBridgeReady(false);
      retireFrontend('startup', errorMessage(cause, ui("便笺界面没能启动")));
    }
  }, [data, handleRequest, mode, noteId, stateRef, metadata, initialReads, releaseSubscriptions, takeFocus, identitySignature, frontendGeneration, retireFrontend]);

  useEffect(() => {
    if (!bridgeReady || initializedIdentity.current === identitySignature) return;
    initializedIdentity.current = identitySignature;
    bridgeRef.current?.init({ noteId, mode, metadata, locale, focus: takeFocus(), route: routeRef.current });
    // Init retires the injected helper's previous route admission. Re-admit
    // after it, including static/cached routes that need no new subscription.
    publishReadAvailability();
  }, [bridgeReady, identitySignature, takeFocus, publishReadAvailability]);

  useEffect(() => { setFault(undefined); setReopenedLight(false); }, [owner, source]);

  useEffect(() => {
    releaseSubscriptions();
    initialReads.cancel();
    bridgeRef.current?.close();
    bridgeRef.current = null;
    setCompactSurface("card");
    setBridgeReady(false);
    setBridgeError(null);
    setLoadedSource(null);
  }, [frameSource, noteId, initialReads, releaseSubscriptions]);

  // Parking removes the iframe from the DOM. Close its bridge at the same
  // lifecycle boundary so the parked note cannot keep polling or publishing
  // state; a background hold keeps this cleanup from running.
  useEffect(() => {
    if (frameActive) return;
    releaseSubscriptions();
    initialReads.cancel();
    bridgeRef.current?.close();
    bridgeRef.current = null;
    setBridgeReady(false);
    setBridgeError(null);
    setLoadedSource(null);
  }, [frameActive, mode, initialReads, releaseSubscriptions]);

  useEffect(() => {
    const host = viewportTarget ?? (modeRef.current === "compact" ? hostRef.current : null);
    if (!host) return;
    if (typeof IntersectionObserver === "undefined") {
      setFrameVisible(true);
      setCardOnCamera(true);
      residency?.update(noteId, { near: true, visible: true });
      backgroundHostRef.current?.reportCompact({ type: "near", noteId, value: true });
      backgroundHostRef.current?.reportCompact({ type: "visible", noteId, value: true });
      return;
    }
    // An implicit viewport root clips the expanded margin at the feed scroller.
    const root = compactInFeed && !pictureMode ? host.closest('.note-frontend-viewport') : null;
    const awake = new IntersectionObserver(entries => {
      const value = Boolean(entries.at(-1)?.isIntersecting);
      residency?.update(noteId, { near: value });
      backgroundHostRef.current?.reportCompact({ type: "near", noteId, value });
    }, { root, rootMargin: `${backgroundHost?.compactPolicy?.nearMarginPx ?? 600}px` });
    const visible = new IntersectionObserver(entries => setFrameVisible(Boolean(entries.at(-1)?.isIntersecting)), { root, rootMargin: "120px" });
    const actualVisible = new IntersectionObserver(entries => {
      const entry = entries.at(-1);
      const value = Boolean(entry?.isIntersecting);
      if (pictureMode) setCardOnCamera(Boolean(value && entry && entry.intersectionRect.width > 0 && entry.intersectionRect.height > 0));
      residency?.update(noteId, { visible: value });
      backgroundHostRef.current?.reportCompact({ type: "visible", noteId, value });
    }, { root });
    awake.observe(host); visible.observe(host); actualVisible.observe(host);
    return () => { awake.disconnect(); visible.disconnect(); actualVisible.disconnect(); };
  }, [viewportTarget, noteId, backgroundHost?.compactPolicy?.nearMarginPx, compactInFeed, pictureMode, residency]);

  // Changing the viewport policy reconnects observers, not the note's lifetime.
  useEffect(() => {
    const host = viewportTarget ?? (modeRef.current === "compact" ? hostRef.current : null);
    if (!host) return;
    return () => backgroundHostRef.current?.reportCompact({ type: "remove", noteId });
  }, [viewportTarget, noteId]);

  useEffect(() => {
    window.addEventListener("message", handleLayoutMessage);
    return () => window.removeEventListener("message", handleLayoutMessage);
  }, [handleLayoutMessage]);

  useEffect(() => () => {
    releaseSubscriptions();
    initialReads.cancel();
    bridgeRef.current?.close();
    bridgeRef.current = null;
  }, []);

  // A bare 502 document can also fire load. Only an authenticated SDK commit
  // reveals the browsing context; a failed document cannot leak raw relay HTML.
  // Compare sources during render so navigation cannot expose the previous view.
  const frameLoaded = frameActive && loadedSource === frameSource;
  const domSnapshotReceiver = useRef(onDomSnapshot); domSnapshotReceiver.current = onDomSnapshot;
  useEffect(() => {
    if (pictureMode || mode !== 'compact' || !frameLoaded || compactPending || !domSnapshotReceiver.current || fault || bridgeError || lightStartup) return;
    let cancelled = false;
    let cleanupMessage: (() => void) | undefined;
    const timer = window.setTimeout(() => {
      if (cancelled || document.hidden) return;
      const frame = frameRef.current, targetWindow = frame?.contentWindow;
      const w = frame?.clientWidth ?? 0, h = frame?.clientHeight ?? 0;
      if (!frame || !targetWindow || w <= 0 || h <= 0 || !tokenRef.current) return;
      const requestId = `dom-snap-${crypto.randomUUID()}`;
      const selectedAt = Date.now();
      const receive = (event: MessageEvent) => {
        const msg = event.data;
        if (event.source !== targetWindow || msg?.bridge !== 'dsh-workbench-iframe' || msg.version !== IFRAME_BRIDGE_VERSION
          || msg.kind !== 'snapshot' || msg.token !== tokenRef.current || msg.requestId !== requestId) return;
        cleanupMessage?.(); cleanupMessage = undefined;
        if (!cancelled && msg.png instanceof Blob && w > 0 && h > 0) {
          domSnapshotReceiver.current?.({ image: msg.png, width: w, height: h, bare: compactSurface === 'transparent' }, typeof msg.capturedAt === 'number' ? msg.capturedAt : Date.now());
        }
      };
      window.addEventListener('message', receive);
      const timeout = window.setTimeout(() => { cleanupMessage?.(); cleanupMessage = undefined; }, 9_000);
      cleanupMessage = () => { window.removeEventListener('message', receive); window.clearTimeout(timeout); };
      targetWindow.postMessage({
        bridge: 'dsh-workbench-parent', version: IFRAME_BRIDGE_VERSION, kind: 'snapshot', token: tokenRef.current,
        requestId, selectedAt, deadlineAt: selectedAt + 8_000, scale: Math.min(2, window.devicePixelRatio || 1),
        clip: { x: 0, y: 0, width: w, height: h },
      }, '*');
    }, 350);
    return () => { cancelled = true; window.clearTimeout(timer); cleanupMessage?.(); };
  }, [pictureMode, mode, frameLoaded, compactPending, fault, bridgeError, lightStartup, compactSurface, cardPictureAddress]);
  useEffect(() => {
    if (!usageVisit || desktopRenderer?.kind !== 'dom' || !frameLoaded || !active || !visible || mode !== 'compact'
      || contentGeneration !== frontendGeneration || bridgeError || fault || lightStartup) return;
    const target = viewportTarget ?? hostRef.current;
    if (target) return observeCompactViewport(target, shown => usageVisit.presented(noteId, shown));
  }, [usageVisit, desktopRenderer, frameLoaded, active, visible, mode, contentGeneration, frontendGeneration, bridgeError, fault, lightStartup, viewportTarget, noteId]);
  const autoRetryingCompactFault = Boolean(mode === 'compact' && hasCompactSnapshot && fault
    && (fault.phase === 'load' || fault.phase === 'startup')
    && unrepeatableGeneration.current !== fault.generation && !protectedDraft && inFlightCommands === 0);
  const showSnapshot = !pictureMode && mode === "compact" && hasCompactSnapshot && (!frameLoaded || compactPending) && (!fault || autoRetryingCompactFault) && !lightStartup;
  const showFallback = loadingFallback != null && !showSnapshot && (mode === 'compact'
    ? (!frameLoaded || compactPending) && !fault && !bridgeError && !lightStartup
    : !frameLoaded);
  const showLoading = frameActive && (mode === "expanded" ? active && visible : frameVisible) && !frameLoaded && !bridgeError && !fault;
  const visibleSyncing = frameVisible && (frameActive || admission.waiting || autoRetryingCompactFault) && (!frameLoaded || (mode === 'compact' && compactPending)) && (!fault || autoRetryingCompactFault) && !bridgeError && !lightStartup;
  const syncKey = `${owner}:${mode}`;
  useEffect(() => {
    setNoteSyncing(syncKey, visibleSyncing);
    return () => setNoteSyncing(syncKey, false);
  }, [syncKey, visibleSyncing]);
  const faultLabel = fault && (fault.phase === 'unresponsive' ? ui("界面疑似无响应")
    : fault.phase === 'load' || fault.phase === 'startup' ? ui("暂时无法打开便笺")
    : ui("这个便笺界面已停止"));
  const lightStartupLabel = lightStartup ? ui("轻量启动 · 点击打开") : undefined;
  // The card label describes the compact producer; an expanded slot's own
  // startup or fault must not mask the compact card's picture.
  useCardStatus(noteId, mode !== 'compact' ? undefined : !autoRetryingCompactFault && fault?.generation === frontendGeneration ? faultLabel : lightStartupLabel);
  // Repair is an ordinary conversation: the agent reads and saves this note's code itself.
  const requestRepair = () => {
    if (!fault) return;
    const open = navigationRef.current?.openConversation;
    if (!open) { setRepairError(ui("修复对话尚未打开，请重试")); return; }
    setRepairError(undefined);
    open({ noteId, newSession: true, prefill: ui("便笺「{p0}」的界面已停止（阶段：{p1}，版本：{p2}）。错误：{p3}\n请读取并修复自身代码，用 code.save 保存候选，再用 code.activate 启用。确认页面已更新，在这段对话告知结果；无需重启 Worka。", { p0: name, p1: fault.phase, p2: fault.version, p3: fault.message }) });
  };
  const faultOnSubRoute = Boolean(fault && mode === 'expanded' && onNavigate && route && (route.pathname !== noteHref(noteId, '/') || route.search !== ''));
  const reopenNoteHome = () => {
    void onNavigateRef.current?.({ href: noteHref(noteId, '/'), replace: true }).catch(() => {});
    reopen();
  };
  // A saved overview and recovery actions share one scrollable surface. The
  // existing full-surface error treatment must not cover the readable content.
  const feedbackStyle: CSSProperties | undefined = showFallback ? { position: 'relative', inset: 'auto', flexShrink: 0 } : undefined;
  const feedback = <>
    {!autoRetryingCompactFault && fault && <div className="runtime-note-fault runtime-note-error" role="alert" style={feedbackStyle}>
      <div className="runtime-note-fault-title"><NoteIcon icon={icon} size={20} /><strong>{name}</strong></div>
      <span><AlertCircle size={14} aria-hidden="true" />{faultLabel}</span>
      <p>{fault.message}</p>
      {(protectedDraft || inFlightCommands > 0) && <p>{ui("未保存的界面状态可能丢失。已受理的任务不会重发。")}</p>}
      <div className="runtime-note-fault-actions"><Button size="sm" variant="secondary" onClick={reopen}>{ui("重新打开")}</Button>{faultOnSubRoute && <Button size="sm" variant="secondary" onClick={reopenNoteHome}>{ui("返回便笺首页")}</Button>}{(fault.phase === 'module' || fault.phase === 'render' || fault.phase === 'protocol') && <Button size="sm" variant="default" onClick={requestRepair}>{ui("让 Agent 修复")}</Button>}</div>
      {repairError && <p>{repairError}</p>}
    </div>}
    {bridgeError && <div className="runtime-note-error" role="status" style={feedbackStyle}><AlertCircle size={13} />{bridgeError}</div>}
    {readSaveFailed && mode === 'expanded' && <p className="saved-note-status saved-note-save-error" role="status">{ui('此设备暂时无法保存详情，关闭后可能需要重新连接')}</p>}
  </>;
  const restingView = !fault && lightStartup ? <Button variant="ghost" className="runtime-note-sleep" onClick={reopen}><span>{name}</span><span>{lightStartupLabel}</span><span>{lightStartupCause === 'manual' ? ui("轻量启动原因：手动设置") : lightStartupCause === 'startup' ? ui("轻量启动原因：启动多次未完成") : ui("轻量启动原因：界面曾崩溃，启动多次未完成")}</span></Button> : !fault && admission.waiting ? <FrontendCapacity /> : !fault && mode === "compact" && !frameActive ? <Button variant="ghost" className="runtime-note-sleep" aria-label={ui("打开{p0}", { p0: name })} onClick={() => onExpand?.(noteId)}><span>{name}</span></Button> : !showFallback ? <div className="runtime-note-sleep" aria-hidden="true" /> : null;
  // Parking replaces the iframe with a placeholder, which destroys the browsing
  // context and everything the view embeds. A surface that holds a background
  // reason is kept alive instead; the interface releases it when the hold ends.
  return <div ref={hostRef} className={`runtime-note-frame runtime-note-frame-${mode}`} data-comment-note-id={noteId} data-comment-mode={mode} data-comment-state-ref={stateRef} data-compact-surface={mode === "compact" ? compactSurface : undefined} aria-busy={showLoading || undefined} style={{ "--runtime-note-height": `${mode === "expanded" ? Math.min(contentHeight, maxHeight) : contentHeight}px` } as CSSProperties}>
    {archiveConfirmation.dialog}
    {frameActive && sourceReady
      ? <iframe key={frontendGeneration} ref={bindFrame} tabIndex={cardPictureScale !== undefined && mode === 'compact' ? -1 : undefined} allowFullScreen allow="clipboard-write *; fullscreen *" title={title} src={frameSource} className={className} style={{ visibility: frameLoaded ? "visible" : "hidden" }} onLoad={() => {
        if (retiredGeneration.current === frontendGeneration || generationRef.current !== frontendGeneration) return;
        traceStartup?.(noteId, 'document-load', frontendGeneration);
        if (mode === 'compact') retirePicture();
        frontendHealth().documentLoaded(frontendGeneration);
        resetAnnotation(); initializeBridge(); publishLayout(); publishActive();
      }} onError={() => retireFrontend('load', ui("暂时无法加载便笺，请检查连接后重试"))} />
      : !showFallback && !showSnapshot && restingView}
    {showSnapshot && <>
      <Button variant="ghost" className="runtime-note-snapshot" aria-label={ui("打开{p0}", { p0: name })} onClick={() => onExpand?.(noteId)}>{compactSnapshot}</Button>
      {visibleSyncing && <NoteSyncBadge delayed />}
    </>}
    {showLoading && !showFallback && !showSnapshot && <div className="runtime-note-loading">
      <NoteSyncBadge />
    </div>}
    {showFallback ? <div data-runtime-loading-fallback style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', overflow: 'auto', background: 'var(--background)' }}>
      <div style={{ position: 'relative', flex: '1 0 auto', minHeight: '50%' }}>{loadingFallback}</div>
      {/* A loading card is the card's only loading screen: no name or "Loading" strip under it. */}
      {!(frameActive && sourceReady) && restingView && (mode !== 'compact' || lightStartup) && <div style={{ flexShrink: 0 }}>{restingView}</div>}
      {feedback}
    </div> : feedback}
  </div>;
});
