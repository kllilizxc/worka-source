import { LoaderCircle } from "lucide-react";
import { Button } from "@realiz3r/worka-ui";
import { useHostLocale } from './locales';
import { useWorkbenchOnline } from './use-workbench-availability';
import { SavedConversationPanel } from './SavedConversationPanel';
import { RenderBoundary } from './RenderBoundary';
import { bindConversationRecovery, refreshConversationRecovery } from './conversation-recovery';
import { registerNativeHandoffParticipant } from './native-handoff';
import { ui } from './ui-copy';
import { uiLocale } from './ui-copy';
import { markOwnerPage } from '../browser/owner-page-diagnostics';
import { setHomeConversationPending } from './note-runtime-broker';
import { ConnectionExitContext, useWorkbenchClient } from './connection-context';
import { parseComposerNextStep, type ComposerNextStep } from '../next-step-contract';
import { RecommendationExposureTracker } from './recommendation-exposure';
import { useResourceValue } from './use-resource-value';
import { NoteNavigation, ResourceClientContext } from './runtime-contexts';
import { NativeConversationMaterial, NativeConversationBackdrop } from './NativeConversationMaterial';
import { useTheme } from './themes';
import { isNotePalette, NOTE_PALETTES, resolveNotePalette, selectMessages, type NotePaletteId } from '@dsh-workbench/runtime/internal';
import { nativeMessages } from '../native-client/messages';
import { homePlaceholder } from '../native-client/home-presentation';
import { createdNoteEntries, homeHandoffTagResolver, markdownLinkCatalog, readNotePaletteTheme } from './created-note-entries';
import { equal } from './snapshot-identity';
import { homeHandoffStatus } from '../created-note-contract';
import { frameReplyOrigin, registerReplyOriginResolver } from './note-reply-origin';
import type { ReferenceSource } from './reference-source';
import { COMPOSER_WIDTH, MASCOT_COMPOSER_WIDTH, MASCOT_FACE_HEIGHT, NATIVE_ENVELOPE, NATIVE_PRESENTATION_HANDLER, mascotUnreadReceipt, nativeVersionMismatch, validNativeMessage, type MascotUnreadProjection, type NativePresentationFrame, type NativeSheetGesture } from '../native-conversation-contract';
import { CONVERSATION_PEEK_HEIGHT, previewHeight, type ConversationView } from './conversation-surface/controller';
import { openedConversationAction } from './conversation-surface/opened-presentation';
import { NOTE_SURFACE_ACTIVITY, type NoteSurfaceActivity } from './note-surface-activity';
import { MobileEdgeSwipe, shouldDismissMobilePull, type MobilePullEnd } from './MobileEdgeSwipe';
import { MobileGestureHint, acknowledgeMobileGesture } from './MobileGestureHint';
import { ConversationSheetDrag } from './conversation-surface/sheet-drag';
import { ConversationIdentityExit } from './conversation-surface/identity-exit';
import { motionTime, springTrajectory, trajectoryAt, type MotionTrajectory } from './surface-motion';
import { ConversationIdentityMotion, dipHome } from './conversation-surface/motion';
import { ComposerTintMotion } from './conversation-surface/composer-tint';
import type { AgentStatus } from './conversation-surface/agent-status';
import type { SwitcherAnchor } from './ConversationSwitcher';
import { ComposerButtonTint } from './conversation-surface/composer-button-tint';
import { ConversationRevealMotion } from './conversation-reveal-motion';
import { ComposerSeatMotion, columnSeat, composerSeat, type ColumnSeat, type Rect, type SeatMascotSpec } from './conversation-surface/seat-motion';
import type { ConversationExitPresenter } from './conversation-selection-exit';
import type { ConversationSwitchInput } from './conversation-switch-input';
import { ignoreOutgoingChatInput } from './desktop/canvas/outgoing-chat-input';
import type { BufferedNavigationAction } from '../native-client/buffered-navigation';
import { conversationOrigin } from './conversation-origin';
import { GATEWAY_FAILURE_ATTRIBUTE } from '../worka-source-contract';
import { NoteToolsSeatContext, useNoteToolsDocked } from './note-tools-seat';
import { useTopRightCornerStatus } from './corner-status-inset';
import { noteTagLaunch } from './note-expand-motion';
import { useNoteSurfaceBackground } from './NoteFrontendHost';
import { useDesktopRenderer, type IdentityMotion } from './desktop/context';
import { conversationInputKey } from './conversation-owner';
import { holdNativeTag, releaseNativeTag } from './native-tag-hold';
import { unfoldIdentityTag } from './conversation-surface/tag-arrival';
import { ReferenceSendCoordinator } from './reference-submit';
import type { PendingReference, ReferenceChipView, ReferenceSendRequest, ReferenceSendResult } from '../reference-send-contract';
import type { ConversationReferenceOwner } from '../conversation-reference-contract';
import { validateRpcCall } from '../rpc-methods';
import { REFERENCES_CHANGED } from './reference-delivery';
import { ConversationReferences } from './ConversationReferences';
import { SessionInputs } from './SessionInputs';
import { HomeSessionInputs } from './HomeSessionInputs';
import { FeedbackNotice } from './FeedbackNotice';
import { ImagePreviewLayer } from './ImagePreviewLayer';
import type { PinToDesktopRequest } from './pin-to-desktop';
import { NoteIcon } from '../../sdk/react/src/note-icon';
import { noteIdentityStyle, noteTileStyle } from './note-palette';
import { ConversationIcon } from './ConversationIcon';
import { conversationFaceColor, conversationTailPath } from './conversation-glyph';
import { WorkaMark } from './WorkaMark';
import { conversationAccent, conversationIdentity } from './conversation-identity';
import type { NoteSummary } from './api';
import { useEscapeBack, escapeLayer, hasEscapeLayerAbove, dispatchEscapeBack, returnToDesktop } from "./use-escape-back";
import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState, useLayoutEffect, useSyncExternalStore, type CSSProperties } from "react";
import { flushSync } from "react-dom";
import { AlertCircle, ChevronDown, GitBranch, RefreshCw, X } from "lucide-react";
import { cleanConnectionGoal } from './NoteRelations';
import { nativeFrameName } from '../native-frame-contract';
import { HINT_EVERY_MS, HINTS } from "./conversation-start";
import { ConversationStarters } from './ConversationStarters';
import { isWideNoteLayout, useMediaQuery, useWideNoteLayout } from "./use-media-query";
import { useRotation } from "./use-rotation";
import { ConversationSkeleton } from '../shared/ConversationSkeleton';
import type { ConversationTarget } from "./App";
import type { SessionId, SessionPrepareInput, SessionPrepareResult } from "./api";
import type { SessionSummary, SkillConnectionSummary } from '../protocol';
import type { SessionInteraction } from './api';
import { WorkbenchApiError, defaultWorkbenchClient, deviceId } from "./api";
import { consumeOwnerOpeningHomeSession } from './owner-opening';
import { WORKA_PROTOCOL_VERSION } from '../protocol';
import { ConversationRunContext } from "./ConversationRunContext";
import "./native-conversation.css";
import { useMascotAppearance } from './mascot-preference';
import { mascotChrome, useMascotCatalog } from './mascot-packs';
import { MascotComposerSurface } from './MascotComposerSurface';
import { homeSessionActivityTargets } from '../native-client/home-session-links';

const STALE_PAGE = "工作台刚刚更新，请刷新页面";
const RECOVERY_DELAYS = [750, 2_000, 5_000];
type OpenFailure = { message: string; retryable: boolean; historyTimeout?: boolean };

function preparationFailure(cause: unknown): OpenFailure {
  return {
    message: cause instanceof WorkbenchApiError && cause.status === 426 ? STALE_PAGE : describeError(cause),
    retryable: cause instanceof WorkbenchApiError
      && (cause.status === undefined && cause.code === undefined || [408, 429, 502, 503, 504].includes(cause.status ?? 0)),
  };
}

type NativeMessage = {
  bridge?: unknown;
  type?: unknown;
  token?: unknown;
  sessionId?: unknown;
  desktopId?: unknown;
  reload?: unknown;
  retryable?: unknown;
  boot?: unknown;
  connectionId?: unknown;
  accepted?: unknown;
  handled?: unknown;
  message?: unknown;
  href?: unknown;
  sourceCollapsed?: unknown;
  anchor?: unknown;
  view?: unknown;
  expandSource?: unknown;
  reminder?: unknown;
  hasMessages?: unknown;
  canScrollToBottom?: unknown;
  historySessionId?: unknown;
  composerHeight?: unknown;
  composerFocused?: unknown;
  composerCardHeight?: unknown;
  composerCardBottom?: unknown;
  mascotCandidateWidth?: unknown;
  composerOverlayHeight?: unknown;
  mascotStackHeight?: unknown;
  mascotStackWidth?: unknown;
  mascotPileOpen?: unknown;
  mascotMessagesReady?: unknown;
  mascotMessagesOpen?: unknown;
  mascotMessagesReceipt?: unknown;
  mascotQuestionPending?: unknown;
  mascotQuestionAnswerReceipt?: unknown;
  empty?: unknown;
  idle?: unknown;
  src?: unknown;
  alt?: unknown;
  images?: unknown;
  index?: unknown;
  kind?: unknown;
  text?: unknown;
  caption?: unknown;
  messageId?: unknown;
  role?: unknown;
  originRect?: unknown;
  shown?: unknown;
  width?: unknown;
  referenceId?: unknown;
  request?: unknown;
  requestId?: unknown;
  position?: unknown;
  completed?: unknown;
  fileIds?: unknown;
  filePending?: unknown;
  noteId?: unknown;
  callId?: unknown;
  action?: unknown;
  open?: unknown;
  observation?: unknown;
  candidateId?: unknown;
  candidateToken?: unknown;
};

type NativeConversationPanelProps = {
  target: ConversationTarget | null;
  routeNoteId?:string;
  routeNoteSubject?:boolean;
  /** Shared host model status; undefined means the status has not been read. */
  modelReady?: boolean;
  /** Changes after each successful host status refresh, even if the boolean is unchanged. */
  modelStatusRevision?: number;
  onConnectModel?: () => void;
  /** Lets the owner defer changing the conversation until the visible one exits. */
  registerConversationExit?: (presenter?: ConversationExitPresenter) => void;
  switchInput?: ConversationSwitchInput | null;
  onSwitchInputError?: (retry: () => void, deferred?: { text: string; files: File[] }, clearText?: () => void, clearFiles?: () => void, uncertain?: boolean) => void;
  /** One accepted Open action; expand without moving focus or replaying on restore. */
  expandRequestId?: string;
  /** Source of this gesture; separate from the retained session binding. */
  expandAnchor?: ConversationTarget['anchor'];
  /** One accepted New action; absent for restored/history targets. */
  focusRequestId?: string;
  /** Text to place in the composer with that focus request (an empty-desktop starter). */
  focusText?: string;
  /** Empty desktop: open the library on templates or on the market. */
  onOpenTemplates?: () => void;
  /** Whether some desktop conversation already has messages; before that the composer has no conversation tag to show. */
  deskHasChats?: boolean;
  /** Empty desktop: a starter sentence was picked. */
  onStarter?: (text: string) => void;
  sessionTitle?: string;
  home?: boolean;
  /** Passive, occurrence-scoped Home reminder; never selects another conversation. */
  reminderRequest?: { sessionId: string; requestId: string };
  /** True while the desktop Home conversation has unread occurrences awaiting review. */
  homeUnread?: boolean;
  /** Exact durable Home notice message IDs; ownership and read state stay in App. */
  homeUnreadNoticeIds?: readonly string[];
  /** Offer a narrow-screen return to the desktop Home conversation. */
  returnToHome?: boolean;
  /** A revision can update the session without triggering recommendation refresh. */
  sessionPaletteId?: NotePaletteId;
  emptyDesktop?: boolean;
  /** The visible note, retained through its exit, also owns the split column background. */
  surfaceNoteId?: string;
  onCreateConversation?: (noteId?: string) => void;
  onOpenRecent?: () => void;
  onAnnotate?: () => void;
  annotating?: boolean;
  onReferenceSubmit?: (request: ReferenceSendRequest, signal: AbortSignal) => Promise<ReferenceSendResult>;
  note?: NoteSummary;
  notes?: readonly NoteSummary[];
  connections?: readonly SkillConnectionSummary[];
  sessions?: readonly SessionSummary[];
  interactions?: readonly SessionInteraction[];
  onOpenReferenceNote?: (noteId: string, source?: ReferenceSource, sourceSessionId?: string) => void;
  onPinToDesktop?: (request: PinToDesktopRequest) => Promise<void> | void;
  onClose: () => void;
  onSessionChange: (sessionId: SessionId) => void;
  onOpenTargetSession?: (sessionId: SessionId) => void;
  onRecoveryReadable?: (sessionId: string) => void;
  onRecoveryBlocked?: () => void;
  onReadingSessionChange?: (sessionId: SessionId | undefined, receipt?: string) => void;
  onDraftState?: (state: { sessionId: string; empty: boolean }) => void;
  /** True only for a settled, collapsed conversation with an empty idle composer. */
  onIdleChange?: (idle: boolean) => void;
  onRefresh?: () => void;
  /** The tag opens a conversation menu anchored to the tag (viewport coordinates); without it, the full list. */
  onOpenSwitcher?: (anchor: SwitcherAnchor, open?: boolean) => void;
  switcherOpen?: boolean;
  /** Shown on the closed box: working, a finished reply not yet read, or a question waiting for the person. */
  agentStatus?: AgentStatus;
};

/** The native tag's box in this window, where the conversation menu opens. */
function switcherAnchor(frame: HTMLIFrameElement | null): SwitcherAnchor | undefined {
  try {
    const tag = frame?.contentDocument?.querySelector<HTMLElement>('[data-worka-identity-tag]');
    if (!frame || !tag?.offsetWidth) return undefined;
    const origin = frame.getBoundingClientRect(), box = tag.getBoundingClientRect();
    return { left: origin.left + box.left, top: origin.top + box.top, bottom: origin.top + box.bottom };
  } catch { return undefined; }
}

/** How long the closed box keeps showing a finished reply nobody has opened. */
const AGENT_DONE_MS = 20_000;
/** Text on the warning colour: dark in both themes, since the amber stays light in both. */
const NEEDS_YOU_FOREGROUND = '#2b1d00';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function asSessionId(value: unknown): SessionId | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function randomToken() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `native-panel-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function describeError(cause: unknown) {
  if (cause instanceof WorkbenchApiError || cause instanceof Error) return cause.message;
  return ui("对话没有打开");
}

/** The native card's minimum height (InputBar `.embedded .card`): a cold loading row takes the seat the card will. */
const NATIVE_CARD_HEIGHT = 56;
/** A docked note tools button (44px) and the gap before the composer. */
const NOTE_TOOLS_RESERVE = 52;

/** Where an element rests in its own viewport. Offsets ignore transforms, so the reveal clip, the composer stretch and
 * native row motion read as their resting layout rather than wherever an animation has them this frame. */
function layoutBox(element: HTMLElement) {
  let left = 0, top = 0;
  for (let node: HTMLElement | null = element; node; node = node.offsetParent as HTMLElement | null) { left += node.offsetLeft; top += node.offsetTop; }
  for (let node = element.parentElement; node; node = node.parentElement) { left -= node.scrollLeft; top -= node.scrollTop; }
  return { left, top, width: element.offsetWidth, height: element.offsetHeight };
}

export function prepareInput(target: Pick<ConversationTarget, "creationRequestId" | "desktopId" | "noteId" | "sessionId" | "parentSessionId" | "childId" | "canvasPosition" | "context" | "newSession">, cwd?: string): SessionPrepareInput {
  return {
    ...(target.desktopId ? { desktopId: target.desktopId } : {}),
    ...(target.creationRequestId && !target.sessionId ? { creationRequestId: target.creationRequestId } : {}),
    ...(target.noteId ? { noteId: target.noteId } : {}),
    ...(target.sessionId ? { sessionId: target.sessionId } : {}),
    ...(target.parentSessionId ? { parentSessionId: target.parentSessionId } : {}),
    ...(target.childId ? { childId: target.childId } : {}),
    ...(cwd ? { cwd } : {}),
    ...(target.canvasPosition ? { canvasPosition: target.canvasPosition } : {}),
    ...(target.context ? { context: target.context } : {}),
    ...(target.newSession === true && !target.sessionId ? { newSession: true } : {}),
  };
}

async function prepareSession(rpc: import("./api").WorkbenchRpc, input: SessionPrepareInput, signal?: AbortSignal): Promise<SessionPrepareResult> {
  const result = await rpc("session.prepare", input, { signal });
  const sessionId = isRecord(result) ? asSessionId(result.sessionId) : undefined;
  if (!sessionId) throw new Error(ui("对话没有正确打开"));
  return { sessionId, desktopId: typeof result.desktopId === 'string' && result.desktopId ? result.desktopId : undefined, paletteId: isNotePalette(result.paletteId) ? result.paletteId : undefined, historyUnavailable: result.historyUnavailable === true };
}

/**
 * The native conversation runs in a same-origin iframe, but owns its own
 * document and theme presenter. Keep its DSH dark-mode attribute in sync with
 * the Workbench theme so tool cards use the dark palette too. The shared
 * floating material also reaches native Todo strips and portalled menus.
 */
function readFrameBleedBottom(panel: HTMLElement | null, wrapper?: HTMLElement | null): number {
  if (!panel) return 0;
  const target = wrapper ?? panel.querySelector<HTMLElement>('.native-conversation-frame-wrap');
  if (target) {
    const margin = -parseFloat(getComputedStyle(target).marginBottom);
    if (Number.isFinite(margin) && margin > 0) return margin;
  }
  return parseFloat(getComputedStyle(panel).getPropertyValue('--native-frame-bleed-bottom')) || 0;
}

function readFrameBleedInline(panel: HTMLElement | null, wrapper?: HTMLElement | null): number {
  if (!panel) return 0;
  const target = wrapper ?? panel.querySelector<HTMLElement>('.native-conversation-frame-wrap');
  if (target) {
    const margin = -parseFloat(getComputedStyle(target).marginLeft);
    if (Number.isFinite(margin) && margin > 0) return margin;
  }
  return parseFloat(getComputedStyle(panel).getPropertyValue('--native-frame-bleed-inline')) || 0;
}

export function syncNativeFrameTheme(frame: HTMLIFrameElement | null, theme?: "light" | "dark"): void {
  if (!frame || (theme === undefined && typeof document === "undefined")) return;
  try {
    const frameDocument = frame.contentDocument;
    if (!frameDocument?.body) return;
    const dark = (theme ?? document.documentElement.dataset.theme) === "dark";
    frameDocument.body.toggleAttribute("data-ds-dark-theme", dark);
    const scheme = dark ? "dark" : "light";
    for (const element of [frameDocument.documentElement, frameDocument.body])
      if (element.style.colorScheme !== scheme) element.style.colorScheme = scheme;
    const set = (name: string, value: string) => {
      if (frameDocument.body.style.getPropertyValue(name).trim() !== value.trim()) frameDocument.body.style.setProperty(name, value.trim());
    };
    const material = getComputedStyle(document.documentElement);
    const background = material.getPropertyValue('--ui-material-float');
    const blur = material.getPropertyValue('--ui-material-blur');
    const composerBlur = material.getPropertyValue('--ui-composer-blur');
    set('--ui-material-float', background);
    set('--ui-material-blur', blur);
    if (composerBlur) set('--ui-composer-blur', composerBlur);
    for (const name of [
      '--background', '--foreground', '--primary', '--primary-foreground', '--success', '--destructive', '--warning', '--warning-muted', '--ui-text-composer', '--ui-ring-focus',
      '--ui-user-message-fill', '--ui-user-message-text',
      ...NOTE_PALETTES.map(id => `--palette-${id}-primary`),
      '--ui-conversation-blur', '--ui-veil-blur', '--ui-conversation-sheet-blur-soft', '--ui-conversation-sheet-blur-strong',
      '--ui-composer-halo-blur-soft', '--ui-composer-halo-blur-medium', '--ui-composer-halo-blur-strong',
      '--ui-composer-glass', '--ui-composer-tint-strength',
      '--ui-shadow-composer', '--ui-shadow-composer-tint', '--ui-shadow-composer-focus', '--ui-shadow-composer-tint-focus',
      '--ui-duration-fast', '--ui-duration', '--ui-duration-slow', '--ui-ease-out', '--ui-ease-composer-tint',
      '--shadow-sm', '--shadow-md', '--shadow-card', '--shadow-card-hover', '--shadow-popover',
    ]) {
      const val = material.getPropertyValue(name);
      if (val) set(name, val);
      else if (frameDocument.body.style.getPropertyValue(name)) frameDocument.body.style.removeProperty(name);
    }
    frameDocument.body.toggleAttribute('data-worka-user-message-color', Boolean(document.documentElement.dataset.userMessageColor));
    set('--dsw-specific-menu', background);
    set('--dsw-menu-surface-fill', background);
    set('--dsw-menu-backdrop-filter', blur);
    // Message content gives side rails room on mobile; the editor retains its current width.
    const gutter = (parseFloat(material.getPropertyValue('--ui-touch')) || 44) / 2;
    const narrow = (window.innerWidth || 1024) <= 768;
    const panel = frame.closest<HTMLElement>('.native-conversation-popover');
    const cornerStatus = document.documentElement.getAttribute('data-corner-status');
    const cornerRail = narrow && cornerStatus === 'top-right' && !panel?.hasAttribute('data-split') && panel?.dataset.layout !== 'window';
    frameDocument.documentElement.toggleAttribute?.('data-worka-corner-rail', cornerRail);
    const bleedInline = readFrameBleedInline(panel);
    set('--worka-frame-bleed-inline', `${bleedInline}px`);
    set('--worka-message-inset', narrow ? `${Math.max(0, gutter - (frame.getBoundingClientRect().left + bleedInline))}px` : '0px');
    set('--worka-composer-bottom-gap', `${readFrameBleedBottom(panel)}px`);
    const viewportCeiling = (window.innerHeight || 678) / 3;
    const candidateTopBar = document.querySelector<HTMLElement>('.widget-modal-toolbar, .shell-desktop-entry')?.getBoundingClientRect();
    const fallbackTopBar = candidateTopBar && candidateTopBar.top < viewportCeiling && candidateTopBar.bottom < (window.innerHeight || 678) / 2
      ? candidateTopBar
      : document.querySelector<HTMLElement>('.shell-desktop-entry')?.getBoundingClientRect();
    const topBarRect = fallbackTopBar && fallbackTopBar.top < viewportCeiling && !cornerRail ? fallbackTopBar : undefined;
    const envSafeTop = parseFloat(material.getPropertyValue('--worka-env-safe-top')) || 0;
    const topChrome = topBarRect?.bottom ?? envSafeTop;
    set('--worka-host-top-clearance', `${Math.max(cornerRail ? 20 : 44, Math.ceil(topChrome + 12))}px`);
    const controlsTop = parseFloat(material.getPropertyValue('--worka-shell-controls-top')) || 12;
    const safeTop = narrow && topBarRect ? Math.min(68, Math.max(0, Math.round(topBarRect.top - controlsTop))) : Math.min(68, Math.max(0, Math.round(envSafeTop)));
    set('--worka-safe-top', `${safeTop}px`);
  } catch {
    // A host may provide a native URL on another origin. In that case the
    // native page remains responsible for its own theme and cannot be styled
    // from the Workbench document.
  }
}

function gatewayFailure(frame: HTMLIFrameElement | null) {
  try {
    const page = frame?.contentDocument;
    return Boolean(page && (page.documentElement.hasAttribute(GATEWAY_FAILURE_ATTRIBUTE) || page.contentType === 'text/plain'));
  } catch { return false; }
}

function messageFromEvent(event: MessageEvent<unknown>, frame: HTMLIFrameElement | null, origin: string): NativeMessage | undefined {
  if (!frame || event.source !== frame.contentWindow || event.origin !== origin || !isRecord(event.data)) return undefined;
  if (nativeVersionMismatch(event.data)) return { type: "protocol-mismatch", message: STALE_PAGE, connectionId: event.data.connectionId };
  if (!validNativeMessage(event.data, "native-to-host")) return undefined;
  return event.data as NativeMessage;
}

/** Flush native text/files before releasing a live browsing context. */
function checkpointNativeDraft(frame: HTMLIFrameElement, sessionId: string, token: string, connectionId: string) {
  const requestId = crypto.randomUUID();
  return new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => { clearTimeout(timer); window.removeEventListener('message', receive); error ? reject(error) : resolve(); };
    const receive = (event: MessageEvent) => {
      const message = messageFromEvent(event, frame, location.origin);
      if (!message || message.type !== 'checkpoint-result' || message.token !== token || message.requestId !== requestId
        || message.sessionId !== sessionId || message.connectionId !== connectionId) return;
      finish(message.accepted === true ? undefined : new Error(typeof message.message === 'string' ? message.message : ui("草稿尚未保存，请稍后再切换")));
    };
    const timer = setTimeout(() => finish(new Error(ui("草稿保存没有得到确认，当前桌面已保留，请重试"))), 10_000);
    window.addEventListener('message', receive);
    frame.contentWindow?.postMessage({ ...NATIVE_ENVELOPE, type: 'checkpoint', token, sessionId, requestId, connectionId }, location.origin);
  });
}

export const NativeConversationPanel = memo(function NativeConversationPanel(props: NativeConversationPanelProps) {
  useHostLocale();
  const online = useWorkbenchOnline();
  const renderer = useDesktopRenderer();
  const motionPreflight = useRef<((key: string) => void) | undefined>(undefined);
  const outgoingInput = useRef<{ owner: string; release: () => void } | undefined>(undefined);
  const releaseOutgoing = (owner?: string) => {
    const guard = outgoingInput.current;
    if (!guard || (owner && guard.owner !== owner)) return;
    outgoingInput.current = undefined; guard.release();
  };
  useLayoutEffect(() => {
    if (!props.registerConversationExit || !renderer?.beginConversationExit || !renderer.restoreConversationExit || !renderer.discardConversationExit) return;
    const protect = () => {
      const resume = props.switchInput?.holdTransfer();
      const panel = document.querySelector<HTMLElement>('.native-conversation-popover');
      const surface = panel?.closest<HTMLElement>('.desktop-chat-surface[data-id="conversation"]') ?? panel;
      if (!surface) { resume?.(); return; }
      try {
        const unguard = ignoreOutgoingChatInput(surface, () => props.switchInput?.focusAfterIgnoredClick());
        return () => { unguard(); resume?.(); };
      } catch (error) { resume?.(); throw error; }
    };
    const presenter: ConversationExitPresenter = {
      protect,
      begin: (owner, exited) => {
        // Acquire the new hold before releasing an interrupted guard, so a
        // replacement cannot briefly send its buffer into the old iframe.
        const guard = protect();
        releaseOutgoing();
        if (guard) outgoingInput.current = { owner, release: guard };
        try {
          // The worker acknowledges only after the old picture is offscreen.
          // Release the guard before handing buffered focus to B.
          const cancel = renderer.beginConversationExit!(owner, () => { releaseOutgoing(owner); exited(); });
          if (!cancel) { releaseOutgoing(owner); return; }
          return () => { releaseOutgoing(owner); cancel(); };
        } catch (error) { releaseOutgoing(owner); throw error; }
      },
      restore: owner => { releaseOutgoing(owner); renderer.restoreConversationExit!(owner); },
      discard: owner => { releaseOutgoing(owner); renderer.discardConversationExit!(owner); },
      preflight: key => motionPreflight.current?.(key),
    };
    props.registerConversationExit(presenter);
    const canvas = document.querySelector('.desktop-canvas');
    const unwatch = canvas && props.switchInput?.watchPointer(() => document.querySelector<HTMLIFrameElement>('.native-conversation-frame-wrap iframe'), canvas);
    return () => { unwatch?.(); props.registerConversationExit?.(); releaseOutgoing(); };
  }, [renderer, props.registerConversationExit, props.switchInput]);
  const started = useRef(false);
  const targetKey = props.target ? `${props.target.desktopId}:${props.target.sessionId}` : undefined;
  const lastLive = useRef<string | undefined>(undefined), coldTarget = useRef<string | undefined>(undefined);
  const [readable, setReadable] = useState<string>();
  const [prepared, setPrepared] = useState<string>();
  const [blocked, setBlocked] = useState<string>();
  if (targetKey && !online && targetKey !== lastLive.current && coldTarget.current !== targetKey) {
    coldTarget.current = targetKey;
    if (readable !== undefined) setReadable(undefined);
    if (prepared !== undefined) setPrepared(undefined);
  }
  const prepareLive = useCallback(() => setPrepared(targetKey), [targetKey]);
  const blockRecovery = useCallback(() => { started.current = false; setPrepared(undefined); setBlocked(targetKey); }, [targetKey]);
  const retryRecovery = useCallback(() => { setPrepared(undefined); setBlocked(undefined); }, []);
  const recovered = useCallback(() => setReadable(targetKey), [targetKey]);
  useEffect(() => { if (!online) setBlocked(undefined); }, [online]);
  // An existing native editor stays mounted during outages. A cold page has no
  // editor or history to retain and must not navigate an iframe into a gateway error.
  const savedTarget = props.target && coldTarget.current === targetKey && readable !== targetKey ? props.target : undefined;
  const live = savedTarget ? online && prepared === targetKey && blocked !== targetKey : online || started.current;
  if (live && props.target) { started.current = true; lastLive.current = targetKey; }
  if (savedTarget && !live) { started.current = false; lastLive.current = undefined; }
  return <>{live && <LiveNativeConversationPanel {...props} motionPreflight={motionPreflight} onRecoveryReadable={recovered} onRecoveryBlocked={savedTarget ? blockRecovery : undefined} />}
    {savedTarget && <SavedConversationPanel key={`${savedTarget.desktopId}:${savedTarget.sessionId}`} desktopId={savedTarget.desktopId!}
      sessionId={savedTarget.sessionId} title={props.note?.title ?? props.sessionTitle ?? ui('对话')} reconnecting={online && blocked !== targetKey} onPrepared={prepareLive} onRetry={retryRecovery} onClose={props.onClose} />}</>;
});

const LiveNativeConversationPanel = memo(function LiveNativeConversationPanel({ target, routeNoteId, routeNoteSubject, switchInput, motionPreflight, onSwitchInputError, modelReady, modelStatusRevision, onConnectModel, expandRequestId, expandAnchor, focusRequestId, focusText, onOpenTemplates, deskHasChats, onStarter, sessionTitle, home, reminderRequest, homeUnread, homeUnreadNoticeIds, returnToHome, sessionPaletteId, emptyDesktop, surfaceNoteId, onCreateConversation, onOpenRecent, onAnnotate, annotating, note, notes, connections, sessions, interactions, onReferenceSubmit, onOpenReferenceNote, onPinToDesktop, onClose, onRefresh, onSessionChange, onOpenTargetSession, onReadingSessionChange, onRecoveryReadable, onRecoveryBlocked, onDraftState, onIdleChange, onOpenSwitcher, switcherOpen, agentStatus }: NativeConversationPanelProps & { motionPreflight: React.MutableRefObject<((key: string) => void) | undefined> }) {
  const onPinToDesktopRef = useRef(onPinToDesktop);
  onPinToDesktopRef.current = onPinToDesktop;
  const pinSourceLabelRef = useRef<string | undefined>(undefined);
  pinSourceLabelRef.current = note?.title ?? sessionTitle ?? undefined;
  const locale = useHostLocale();
  const composerCopy = selectMessages(nativeMessages, locale);
  const client = useWorkbenchClient();
  const needsModel = modelReady === false;
  const [missingCredential, setMissingCredential] = useState(false);
  useEffect(() => { if (modelReady) setMissingCredential(false); }, [modelReady, modelStatusRevision]);
  useEffect(() => { setMissingCredential(false); }, [target?.desktopId, target?.sessionId, target?.noteId]);
  const connectModel = () => onConnectModel?.();
  const [frameSrc] = useState(() => client.transport.nativeUrl);
  const connectionExit = useContext(ConnectionExitContext);
  const { theme } = useTheme();
  const mascotAppearance = useMascotAppearance();
  const mascotCatalog = useMascotCatalog();
  const mascotScheme = theme?.colorScheme === 'dark' ? 'dark' : 'light';
  const mascotLook = useMemo(() => mascotChrome(mascotAppearance, mascotScheme, mascotCatalog.resolver), [mascotAppearance, mascotScheme, mascotCatalog.resolver]);
  const resourceHost = useContext(ResourceClientContext);
  const noteNavigation = useContext(NoteNavigation);
  const readRoute = useCallback(() => routeNoteId ? noteNavigation?.routes?.get(routeNoteId) : undefined, [noteNavigation, routeNoteId]);
  const subscribeRoute = useCallback((listener: () => void) => routeNoteId ? noteNavigation?.routes?.subscribe(routeNoteId, listener) ?? (() => {}) : () => {}, [noteNavigation, routeNoteId]);
  const routeLocation = useSyncExternalStore(subscribeRoute, readRoute, readRoute);
  const desktopRenderer = useDesktopRenderer();
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [nativeFrame, setNativeFrame] = useState<HTMLIFrameElement | null>(null);
  const presentationReceiverRef = useRef<(data: Record<string, unknown>) => boolean>(() => false);
  const flushingPresentationRef = useRef(false);
  const bindNativeFrame = useCallback((frame: HTMLIFrameElement | null) => {
    if (frameRef.current) delete (frameRef.current as NativePresentationFrame)[NATIVE_PRESENTATION_HANDLER];
    frameRef.current = frame;
    if (frame) (frame as NativePresentationFrame)[NATIVE_PRESENTATION_HANDLER] = data => presentationReceiverRef.current(data);
    setNativeFrame(frame);
  }, []);
  const frameWrapRef = useRef<HTMLDivElement>(null);
  const [windowLayoutMode, setWindowLayout] = useState(false);
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const wideViewport = useWideNoteLayout();
  const coarsePointer = useMediaQuery('(pointer: coarse)');
  const topRightCorner = useTopRightCornerStatus();
  const noteOpen = Boolean(surfaceNoteId);
  const wideNote = wideViewport && noteOpen;
  const surfaceBackground = useNoteSurfaceBackground(surfaceNoteId);
  const conversationPaper = (wideNote ? surfaceBackground : undefined) ?? theme?.tokens.background;
  const windowLayout = windowLayoutMode && !wideNote;
  const windowLayoutRef = useRef(false);
  const identityRef = useRef<HTMLDivElement>(null);
  const identityLabelRef = useRef<HTMLDivElement>(null);
  const loadingLabelRef = useRef<HTMLSpanElement>(null);
  const loadingArrival = useRef<Animation[] | undefined>(undefined);
  const arrivalStartedAt = useRef<number | undefined>(undefined);
  const [tagReady, setTagReady] = useState(false);
  const identityMotion = useRef<IdentityMotion | null>(null);
  useLayoutEffect(() => {
    const motion: IdentityMotion = desktopRenderer?.createIdentityMotion?.() ?? new ConversationIdentityMotion();
    motion.bindNativeFrame?.(() => frameRef.current);
    identityMotion.current = motion;
    return () => motion.cancel();
  }, [desktopRenderer]);
  const composerTint = useRef(new ComposerTintMotion(new ComposerButtonTint(() => frameRef.current)));
  const revealMotion = useRef(new ConversationRevealMotion());
  useLayoutEffect(() => {
    const preflight = (key: string) => {
      const dx = revealMotion.current.seatDisplacement('expanded');
      if (dx !== undefined) identityMotion.current?.preflightSeat?.(key, dx, switchInput?.gestureTimeline(key));
    };
    motionPreflight.current = preflight;
    return () => { if (motionPreflight.current === preflight) motionPreflight.current = undefined; };
  }, [motionPreflight, switchInput]);
  const [arriving, setArriving] = useState(false);
  const arrivingRef = useRef(false);
  const identityExit = useRef(new ConversationIdentityExit());
  const identityFlightRef = useRef<HTMLDivElement>(null);
  const seatMotion = useRef(new ComposerSeatMotion());
  const seatSwitchingRef = useRef(false);
  const placedCommitRef = useRef(0);
  const renderCommitRef = useRef(0);
  renderCommitRef.current++;
  const seatTargetRef = useRef(target);
  seatTargetRef.current = target;
  // The tag's circle flies to the real tag, wherever the box has put it (the more row, attachments and references all move it).
  // It lands on the tag the landing reveals: this binding's native tag, or else the loading tag standing in for it. Both are
  // read at rest; the carrier shares the composer stretch with them, so a seat read mid-reveal is still where they arrive.
  const placeIdentity = useCallback((force = false) => {
    if (!force && (seatSwitchingRef.current || seatMotion.current.active || placedCommitRef.current === renderCommitRef.current)) return;
    placedCommitRef.current = renderCommitRef.current;
    const panel = panelRef.current, flight = identityFlightRef.current;
    if (!panel?.offsetWidth || !flight || panel.hasAttribute('data-mascot')) return;
    let seat: { left: number; bottom: number } | undefined;
    try {
      const frame = frameRef.current, page = frame?.contentDocument, tag = page?.querySelector<HTMLElement>('[data-worka-identity-tag]');
      const native = tag?.firstElementChild as HTMLElement | null | undefined, loading = loadingLabelRef.current?.firstElementChild as HTMLElement | null | undefined;
      const box = layoutBox(panel), floor = box.top + panel.offsetHeight;
      const currentTag = preparedTargetRef.current === seatTargetRef.current && tag?.getAttribute('data-worka-tag-binding') === panelTokenRef.current;
      if (frame && native?.offsetWidth && (currentTag || !loading?.offsetWidth)) {
        const origin = layoutBox(frame), mark = layoutBox(native);
        seat = { left: origin.left - box.left + mark.left, bottom: floor - (origin.top + mark.top + mark.height) };
      } else if (loading?.offsetWidth) {
        const mark = layoutBox(loading);
        seat = { left: mark.left - box.left, bottom: floor - (mark.top + mark.height) };
      }
    } catch { /* A native page on another origin keeps the default seat. */ }
    const layoutWidth = panel.style.getPropertyValue('--native-composer-layout-width');
    // Record the layout width of this seat. The carrier then follows a width
    // commit even before the tag's new inset is measured.
    const seated = seat ? Math.abs(parseFloat(flight.style.left) - seat.left) < .5 && Math.abs(parseFloat(flight.style.bottom) - seat.bottom) < .5
      && flight.style.getPropertyValue('--native-identity-layout-width') === layoutWidth
      : !flight.style.left && !flight.style.bottom;
    if (!seated) {
      const update = () => {
        flight.style.bottom = seat ? `${seat.bottom.toFixed(1)}px` : '';
        flight.style.left = seat ? `${seat.left.toFixed(1)}px` : '';
        flight.style.setProperty('--native-identity-layout-width', seat ? layoutWidth : '');
      };
      if (identityMotion.current) identityMotion.current.reseat(update); else update();
    }
  }, []);
  const placeIdentityLive = useCallback(() => placeIdentity(true), [placeIdentity]);
  // The composer's layout width changes with its presentation; the circle's seat follows it in the same task.
  revealMotion.current.onLayout = placeIdentityLive;
  composerTint.current.present = desktopRenderer?.presentComposerTint;
  const identityKey = target ? JSON.stringify([target.desktopId, target.noteId, target.sessionId, target.creationRequestId]) : '';
  const inputKey = conversationInputKey(target);
  useEffect(() => {
    const media = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    const stop = () => { identityMotion.current?.cancel(); identityExit.current.cancel(); composerTint.current.cancel(); };
    media?.addEventListener('change', stop);
    // Moving the native seat retargets the existing flight at its visible pose.
    // A resize must not complete the tag or its colour wave halfway through.
    window.addEventListener('resize', placeIdentityLive);
    return () => { stop(); revealMotion.current.cancel(); identityExit.current.dispose(); media?.removeEventListener('change', stop); window.removeEventListener('resize', placeIdentityLive); };
  }, [placeIdentityLive]);

  const headerRef = useRef<HTMLDivElement>(null);
  const [headerHeight, setHeaderHeight] = useState(0);
  const accessoriesRef = useRef<HTMLDivElement>(null);
  const [accessoryHeight, setAccessoryHeight] = useState(0);
  useEffect(() => {
    const element = accessoriesRef.current;
    if (!element) return;
    const measure = () => setAccessoryHeight(Math.ceil(element.getBoundingClientRect().height));
    const header = headerRef.current;
    const measureAll = () => { measure(); setHeaderHeight(header?.hasAttribute('data-home-return') ? 0 : Math.ceil(header?.getBoundingClientRect().height ?? 0)); };
    const observer = new ResizeObserver(measureAll); observer.observe(element); if (header) observer.observe(header); measureAll();
    return () => observer.disconnect();
  }, []);
  const panelRef = useRef<HTMLElement>(null);
  const clearFocusedReveal = useCallback(() => { if (panelRef.current) delete panelRef.current.dataset.contentFocused; revealMotion.current.focusContent(false); }, []);
  const [nativePresentation, setPresentation] = useState({ view: 'preview' as ConversationView, reminder: undefined as string | undefined, expandSource: undefined as 'focus' | 'expand' | undefined, hasMessages: false, canScrollToBottom: false, composerHeight: 48, composerCardHeight: 48, composerCardBottom: 0, mascotCandidateWidth: 0, composerOverlayHeight: 0, composerFocused: false, mascotStackHeight: 0, mascotStackWidth: 0, mascotPileOpen: undefined as boolean | undefined, mascotMessagesReady: false, mascotMessagesReceipt: undefined as string | undefined, mascotMessagesOpen: false, mascotQuestionPending: false, mascotQuestionAnswerReceipt: undefined as string | undefined });
  const [rightbar, setRightbar] = useState<{ sessionId: string; shown: boolean; width: number }>();
  const [settledExpandRequest, setSettledExpandRequest] = useState<string>();
  const sentExpandRequest = useRef<string | undefined>(undefined);
  const previousWideNoteRender = useRef(wideNote);
  const switchingWideNote = previousWideNoteRender.current !== wideNote;
  const leavingWideNote = previousWideNoteRender.current && !wideNote && !noteOpen && !windowLayout;
  previousWideNoteRender.current = wideNote;
  const seatSwitchedUntilRef = useRef(0);
  const previousTargetRender = useRef(target);
  if (switchingWideNote) {
    seatSwitchedUntilRef.current = performance.now() + 900;
  } else if (previousTargetRender.current !== target && performance.now() > seatSwitchedUntilRef.current) {
    seatSwitchedUntilRef.current = 0;
  }
  previousTargetRender.current = target;
  const seatSwitchedActive = performance.now() <= seatSwitchedUntilRef.current;
  // Start the accepted gesture now; native readiness only gates its delivery.
  const expandingByRequest = Boolean(expandRequestId && settledExpandRequest !== expandRequestId);
  const presentationViewRef = useRef(nativePresentation.view);
  const presentationOwnerRef = useRef<{ token: string; sessionId: string } | undefined>(undefined);
  const pendingCollapseRef = useRef(false);
  const annotatingRef = useRef(annotating); annotatingRef.current = annotating;
  const [viewport, setViewport] = useState<{ height: number; bottom: number; occlusion: number; width: number }>();
  const latestViewportRef = useRef<{ height: number; bottom: number; occlusion: number; width: number } | undefined>(undefined);
  const appliedPanelVarsRef = useRef<Record<string, string> | undefined>(undefined);
  const settleHostViewportRef = useRef<(() => void) | undefined>(undefined);
  const anticipateKeyboardOpenRef = useRef<(() => void) | undefined>(undefined);
  const anticipateKeyboardCloseRef = useRef<(() => void) | undefined>(undefined);
  const composerFocusedRef = useRef(nativePresentation.composerFocused);
  composerFocusedRef.current = nativePresentation.composerFocused;
  const wasComposerFocusedRef = useRef(false);
  useEffect(() => {
    let settleTimer: number | undefined;
    let anticipateTimer: number | undefined;
    let anticipateCloseTimer: number | undefined;
    let keyboardFrame = 0;
    let unoccludedWidth = window.innerWidth;
    let unoccludedHeight = window.innerHeight;
    const readStoredKeyboardOcclusion = (w: number, h: number) => {
      try {
        const val = Number(window.sessionStorage.getItem(`worka:kbd-occ:${Math.round(w)}x${Math.round(h)}`));
        return Number.isFinite(val) && val >= 160 ? val : 0;
      } catch { return 0; }
    };
    const writeStoredKeyboardOcclusion = (w: number, h: number, occ: number) => {
      try { window.sessionStorage.setItem(`worka:kbd-occ:${Math.round(w)}x${Math.round(h)}`, String(Math.round(occ))); } catch {}
    };
    let lastKnownKeyboardOcclusion = readStoredKeyboardOcclusion(unoccludedWidth, unoccludedHeight);
    const targetKeyboardOcclusion = () => lastKnownKeyboardOcclusion >= 160
      ? lastKnownKeyboardOcclusion
      : Math.round(Math.min(336, Math.max(250, unoccludedHeight * 0.42)));
    let restingBottomGap = 16;
    type KeyboardSpringState = {
      started: number;
      occlusion: MotionTrajectory;
      startOcclusion: number;
      targetOcclusion: number;
      targetWidth: number;
      scrollEl: HTMLElement | null;
      pinBottom: boolean;
      startTopInset: number;
      closeShortfall: number;
      peakLift: number;
    };
    let activeSpring: KeyboardSpringState | undefined;
    let currentOcclusion = 0;
    let occlusionVelocity = 0;
    let appliedTopInset = 0;
    let nativeKeyboardSeen = false;
    let nativeKeyboardHeight: number | undefined;
    const hasNativeKeyboardEvents = () => Boolean((window as Window & { __WORKA_NATIVE_SHELL__?: { keyboardEvents?: boolean } }).__WORKA_NATIVE_SHELL__?.keyboardEvents || nativeKeyboardSeen);

    const clearScrollTranslate = (el?: HTMLElement | null) => {
      if (el) el.style.removeProperty('translate');
    };

    const composerLiftFor = (occlusion: number) => {
      const clamped = Math.max(0, occlusion);
      if (clamped <= 0) return 0;
      const peakOcc = Math.max(lastKnownKeyboardOcclusion, activeSpring?.targetOcclusion ?? 0, activeSpring?.startOcclusion ?? 0, clamped, 160);
      const peakSettledBottom = peakOcc + Math.max(4, restingBottomGap - peakOcc);
      const slope = Math.max(0, peakSettledBottom - restingBottomGap) / peakOcc;
      return clamped * slope;
    };

    const isCoarseTouch = () => Boolean(window.matchMedia?.('(pointer: coarse)').matches);
    const usesOverlayTranslate = (panel: HTMLElement | null) => Boolean(
      isCoarseTouch() && panel && !panel.hasAttribute('data-split') && !panel.hasAttribute('data-centered') && panel.dataset.layout !== 'window',
    );

    const applyFrameTopInset = (nextPx: number, mode: 'keep-bottom' | 'none' = 'none') => {
      const next = Math.max(0, Math.round(nextPx));
      const delta = next - appliedTopInset;
      appliedTopInset = next;
      try {
        const frameDoc = frameRef.current?.contentDocument;
        if (!frameDoc?.body) return;
        const scrollEl = frameDoc.querySelector<HTMLElement>('[data-conversation-active-scroll], [data-conversation-scroll]');
        if (next > 0) frameDoc.body.style.setProperty('--worka-keyboard-top-inset', `${next}px`);
        else frameDoc.body.style.removeProperty('--worka-keyboard-top-inset');
        if (scrollEl && delta !== 0 && mode === 'keep-bottom') {
          void scrollEl.scrollHeight;
          scrollEl.scrollTop = Math.max(0, scrollEl.scrollTop + delta);
        }
      } catch { /* Cross-origin frames own their own scrollport. */ }
    };

    const poseFromOcclusion = (occlusion: number, width: number) => {
      const clampedOcclusion = Math.max(0, occlusion);
      const containerLift = isCoarseTouch() ? Math.max(0, unoccludedHeight - window.innerHeight) : 0;
      // Physical-screen invariant: WKWebView's bottom sits at window.innerHeight (= unoccludedHeight - containerLift).
      // Setting --native-keyboard-inset = occlusion - containerLift places the composer at (unoccludedHeight - occlusion)
      // in physical screen space on every frame via pure compositor translate, cancelling any mid-flight container snap.
      const bottom = clampedOcclusion - containerLift;
      const height = Math.max(32, unoccludedHeight - clampedOcclusion);
      return { width, height, bottom, occlusion: clampedOcclusion };
    };

    const writePanelVars = (panel: HTMLElement | null, vars: Record<string, string>) => {
      appliedPanelVarsRef.current = vars;
      if (!panel) return;
      for (const [key, value] of Object.entries(vars)) {
        if (panel.style.getPropertyValue(key) !== value) panel.style.setProperty(key, value);
      }
    };

    const applySettledViewport = (pose: { height: number; bottom: number; occlusion: number; width: number }, kbdOpen: boolean, topInsetMode: 'keep-bottom' | 'none' = 'keep-bottom') => {
      currentOcclusion = pose.occlusion;
      latestViewportRef.current = pose;
      const panel = panelRef.current;
      const overlayTranslate = usesOverlayTranslate(panel);
      document.documentElement.toggleAttribute('data-worka-keyboard-open', kbdOpen);
      document.documentElement.removeAttribute('data-worka-keyboard-moving');
      document.documentElement.style.setProperty('--worka-keyboard-occlusion', `${pose.occlusion}px`);
      panel?.toggleAttribute('data-keyboard-open', kbdOpen);
      panel?.removeAttribute('data-keyboard-moving');
      panel?.toggleAttribute('data-keyboard-translate', overlayTranslate && kbdOpen);
      const h = `${pose.height}px`, occ = `${pose.occlusion}px`, unocc = `${unoccludedHeight}px`;
      let panelInset = `${pose.bottom}px`;
      let topComp = '0px';
      if (overlayTranslate) {
        const lift = kbdOpen ? composerLiftFor(pose.occlusion) : 0;
        const containerLift = Math.max(0, unoccludedHeight - window.innerHeight);
        panelInset = `${kbdOpen ? lift - containerLift : pose.bottom}px`;
        topComp = `${lift}px`;
        applyFrameTopInset(lift, topInsetMode);
      } else if (appliedTopInset > 0) {
        applyFrameTopInset(0, 'keep-bottom');
      }
      writePanelVars(panel, {
        '--native-unoccluded-height': unocc,
        '--native-visible-height': h,
        '--native-keyboard-inset': panelInset,
        '--native-keyboard-occlusion': occ,
        '--native-keyboard-top-compensate': topComp,
      });
      const bleed = readFrameBleedBottom(panel);
      if (!kbdOpen && bleed > 0) restingBottomGap = bleed;
      try {
        frameRef.current?.contentDocument?.body?.style.setProperty('--worka-composer-bottom-gap', `${overlayTranslate && kbdOpen ? restingBottomGap : bleed}px`);
      } catch { /* Cross-origin frames own their own bottom gap. */ }
      const b = `${pose.bottom}px`;
      for (const node of document.querySelectorAll<HTMLElement>('.native-conversation-greeting, .native-conversation-starters, .native-model-invitation')) {
        node.style.setProperty('--native-visible-height', h);
        node.style.setProperty('--native-keyboard-inset', b);
      }
    };

    const applyMovingFrame = (occlusion: number, width: number, spring: KeyboardSpringState) => {
      currentOcclusion = Math.max(0, occlusion);
      const containerLift = Math.max(0, unoccludedHeight - window.innerHeight);
      const lift = composerLiftFor(currentOcclusion);
      const inset = lift - containerLift;
      latestViewportRef.current = {
        width,
        height: Math.max(32, unoccludedHeight - currentOcclusion),
        bottom: currentOcclusion - containerLift,
        occlusion: currentOcclusion,
      };
      const panel = panelRef.current;
      if (panel?.hasAttribute('data-split')) {
        applySettledViewport(poseFromOcclusion(currentOcclusion, width), spring.targetOcclusion > 24);
        panel.toggleAttribute('data-keyboard-moving', true);
        return;
      }
      const insetPx = `${inset}px`, topCompPx = `${lift}px`, unocc = `${unoccludedHeight}px`;
      if (appliedPanelVarsRef.current) {
        appliedPanelVarsRef.current['--native-keyboard-inset'] = insetPx;
        appliedPanelVarsRef.current['--native-keyboard-top-compensate'] = topCompPx;
      }
      panel?.style.setProperty('--native-keyboard-inset', insetPx);
      panel?.style.setProperty('--native-keyboard-top-compensate', topCompPx);
      if (spring.scrollEl) {
        let scrollCounterY = 0;
        if (spring.targetOcclusion > spring.startOcclusion) {
          if (!spring.pinBottom) scrollCounterY = Math.max(0, lift - spring.startTopInset);
        } else if (spring.closeShortfall > 0 && spring.peakLift > 0) {
          const remainRatio = Math.min(1, Math.max(0, lift / spring.peakLift));
          scrollCounterY = spring.closeShortfall * remainRatio;
        }
        if (Math.abs(scrollCounterY) > 0.25) spring.scrollEl.style.translate = `0px ${scrollCounterY}px`;
        else spring.scrollEl.style.removeProperty('translate');
      }
      for (const node of document.querySelectorAll<HTMLElement>('.native-conversation-greeting, .native-conversation-starters, .native-model-invitation')) {
        node.style.setProperty('--native-visible-height', unocc);
        node.style.setProperty('--native-keyboard-inset', insetPx);
      }
    };

    const commitViewportState = (next: { height: number; bottom: number; occlusion: number; width: number }) => {
      if (panelRef.current?.hasAttribute('data-reveal-moving')) {
        if (settleTimer !== undefined) window.clearTimeout(settleTimer);
        settleTimer = window.setTimeout(() => {
          settleTimer = undefined;
          const latest = latestViewportRef.current ?? next;
          setViewport(current => current?.width === latest.width && current.height === latest.height && current.bottom === latest.bottom && current.occlusion === latest.occlusion ? current : latest);
        }, 120);
        return;
      }
      setViewport(current => current?.width === next.width && current.height === next.height && current.bottom === next.bottom && current.occlusion === next.occlusion ? current : next);
    };

    const stopKeyboardFrame = () => {
      if (keyboardFrame) window.cancelAnimationFrame(keyboardFrame);
      keyboardFrame = 0;
      clearScrollTranslate(activeSpring?.scrollEl);
      activeSpring = undefined;
      occlusionVelocity = 0;
      panelRef.current?.removeAttribute('data-keyboard-moving');
      if (document.documentElement.hasAttribute('data-worka-keyboard-moving')) {
        document.documentElement.removeAttribute('data-worka-keyboard-moving');
        window.dispatchEvent(new Event('worka:keyboard-settled'));
      }
    };

    const sampleCurrentSpring = () => {
      if (!activeSpring) return;
      const elapsed = motionTime() - activeSpring.started;
      const oSample = trajectoryAt(activeSpring.occlusion, elapsed);
      occlusionVelocity = oSample.v;
      currentOcclusion = Math.max(0, oSample.x);
    };

    const reducedKeyboardMotion = () => Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
    const driveToOcclusion = (targetOcclusion: number, width: number, widthChanged: boolean, durationOverride?: number) => {
      const kbdOpen = targetOcclusion > 24;
      const coarseTouch = isCoarseTouch();
      const reduced = reducedKeyboardMotion();
      sampleCurrentSpring();

      if (activeSpring && Math.abs(activeSpring.targetOcclusion - targetOcclusion) < 1 && activeSpring.targetWidth === width) {
        // Container height (window.innerHeight) may have snapped mid-spring while targetOcclusion stayed constant;
        // recompute pure compositor translate inset = lift - containerLift immediately so physical Y never jumps.
        applyMovingFrame(currentOcclusion, width, activeSpring);
        return;
      }

      const delta = Math.abs(targetOcclusion - currentOcclusion);
      if (latestViewportRef.current && coarseTouch && !reduced && !widthChanged && delta > 32) {
        const panel = panelRef.current;
        const wasMoving = Boolean(activeSpring);
        if (activeSpring?.scrollEl) clearScrollTranslate(activeSpring.scrollEl);
        if (!wasMoving && currentOcclusion <= 24) {
          const measuredBleed = readFrameBleedBottom(panel);
          if (measuredBleed > 0) restingBottomGap = measuredBleed;
        }
        let scrollEl: HTMLElement | null = null;
        try {
          scrollEl = frameRef.current?.contentDocument?.querySelector<HTMLElement>('[data-conversation-active-scroll], [data-conversation-scroll]') ?? null;
        } catch { scrollEl = null; }

        const startOcclusion = currentOcclusion;
        const opening = targetOcclusion > startOcclusion;
        const peakLift = composerLiftFor(Math.max(startOcclusion, targetOcclusion));
        const overlayTranslate = usesOverlayTranslate(panel);
        let pinBottom = false;
        let closeShortfall = 0;

        // Keep overlay height locked to unoccludedHeight throughout open, settled, and close so the
        // iframe never resizes or clips a stale backing store for a frame on iOS WKWebView.
        document.documentElement.toggleAttribute('data-worka-keyboard-open', kbdOpen);
        if (!panel?.hasAttribute('data-split')) {
          document.documentElement.toggleAttribute('data-worka-keyboard-moving', true);
        }
        panel?.toggleAttribute('data-keyboard-open', kbdOpen);
        panel?.toggleAttribute('data-keyboard-moving', true);
        if (overlayTranslate) panel?.toggleAttribute('data-keyboard-translate', true);
        if (!panel?.hasAttribute('data-split')) {
          const unocc = `${unoccludedHeight}px`;
          const containerLift = Math.max(0, unoccludedHeight - window.innerHeight);
          const initialLift = composerLiftFor(startOcclusion);
          writePanelVars(panel, {
            '--native-unoccluded-height': unocc,
            '--native-visible-height': unocc,
            '--native-keyboard-inset': `${initialLift - containerLift}px`,
            '--native-keyboard-occlusion': '0px',
            '--native-keyboard-top-compensate': `${initialLift}px`,
          });
          try {
            frameRef.current?.contentDocument?.body?.style.setProperty('--worka-composer-bottom-gap', `${restingBottomGap}px`);
          } catch { /* Cross-origin frames own their own bottom gap. */ }
        }

        if (scrollEl && overlayTranslate) {
          if (opening) {
            const clientH = scrollEl.clientHeight;
            const scrollH = scrollEl.scrollHeight;
            const currentTop = scrollEl.scrollTop;
            const distFromBottom = Math.max(0, scrollH - clientH - currentTop);
            pinBottom = scrollH > clientH + 2 && distFromBottom <= 48;
          } else if (appliedTopInset > 0) {
            const prevTopInset = appliedTopInset;
            const prevScrollTop = scrollEl.scrollTop;
            applyFrameTopInset(0, 'none');
            if (prevScrollTop >= prevTopInset) {
              scrollEl.scrollTop = prevScrollTop - prevTopInset;
              closeShortfall = 0;
            } else {
              scrollEl.scrollTop = 0;
              closeShortfall = prevTopInset - prevScrollTop;
            }
          }
        }

        const started = motionTime();
        const duration = durationOverride && durationOverride > 0 ? Math.max(120, Math.min(420, durationOverride)) : 260;
        const response = Math.max(0.18, Math.min(0.32, (duration / 1000) * 0.92));
        activeSpring = {
          started,
          startOcclusion,
          targetOcclusion,
          targetWidth: width,
          occlusion: springTrajectory({ x: startOcclusion, v: occlusionVelocity }, targetOcclusion, duration, { response, damping: 1 }),
          scrollEl,
          pinBottom,
          startTopInset: appliedTopInset,
          closeShortfall,
          peakLift,
        };
        applyMovingFrame(startOcclusion, width, activeSpring);
        const tick = () => {
          if (!activeSpring) return;
          const elapsed = motionTime() - activeSpring.started;
          if (elapsed >= activeSpring.occlusion.duration) {
            const finishedSpring = activeSpring;
            const finalOcclusion = finishedSpring.targetOcclusion;
            const finalWidth = finishedSpring.targetWidth;
            stopKeyboardFrame();
            const finalPose = poseFromOcclusion(finalOcclusion, finalWidth);
            const openingSettled = finalOcclusion > 24;
            applySettledViewport(finalPose, openingSettled, openingSettled ? (finishedSpring.pinBottom ? 'keep-bottom' : 'none') : 'none');
            commitViewportState(finalPose);
            return;
          }
          sampleCurrentSpring();
          applyMovingFrame(currentOcclusion, activeSpring.targetWidth, activeSpring);
          keyboardFrame = window.requestAnimationFrame(tick);
        };
        if (!keyboardFrame) keyboardFrame = window.requestAnimationFrame(tick);
        return;
      }

      stopKeyboardFrame();
      const nextPose = poseFromOcclusion(targetOcclusion, width);
      applySettledViewport(nextPose, kbdOpen);
      commitViewportState(nextPose);
    };

    const lateSettleTimers: number[] = [];
    const clearLateSettleTimers = () => { while (lateSettleTimers.length) window.clearTimeout(lateSettleTimers.pop()!); };
    const update = () => {
      if (document.hidden) return;
      if (window.scrollX !== 0 || window.scrollY !== 0) window.scrollTo(0, 0);
      try {
        const frameWin = frameRef.current?.contentWindow;
        if (frameWin && (frameWin.scrollX !== 0 || frameWin.scrollY !== 0)) frameWin.scrollTo(0, 0);
      } catch { /* Cross-origin frames clamp themselves. */ }
      const visible = window.visualViewport;
      const zoomed = Boolean(visible && (visible.scale ?? 1) > 1.01);
      const rawVisibleHeight = visible && !zoomed ? visible.height : window.innerHeight;
      const coarseTouch = isCoarseTouch();
      const activeEl = document.activeElement;
      const hostEditableOrFrameFocused = Boolean(
        activeEl && (
          activeEl.tagName === 'IFRAME'
          || activeEl.tagName === 'INPUT'
          || activeEl.tagName === 'TEXTAREA'
          || activeEl.tagName === 'SELECT'
          || (activeEl as HTMLElement).isContentEditable
        ),
      );
      const canHaveContainerKeyboard = coarseTouch && (
        composerFocusedRef.current
        || hostEditableOrFrameFocused
        || anticipateTimer !== undefined
        || anticipateCloseTimer !== undefined
        || activeSpring !== undefined
        || (nativeKeyboardSeen && (nativeKeyboardHeight ?? 0) > 24)
      );
      const widthChanged = Math.abs(window.innerWidth - unoccludedWidth) > 24;
      if (!coarseTouch || widthChanged) {
        unoccludedWidth = window.innerWidth;
        unoccludedHeight = Math.max(window.innerHeight, rawVisibleHeight);
        if (widthChanged) {
          lastKnownKeyboardOcclusion = readStoredKeyboardOcclusion(unoccludedWidth, unoccludedHeight);
          nativeKeyboardHeight = undefined;
        }
      } else if (
        (!canHaveContainerKeyboard && rawVisibleHeight >= window.innerHeight - 24)
        || (window.innerHeight >= unoccludedHeight - 24 && rawVisibleHeight >= window.innerHeight - 24 && anticipateTimer === undefined && activeSpring === undefined && !(nativeKeyboardSeen && (nativeKeyboardHeight ?? 0) > 24))
        || (!composerFocusedRef.current && window.innerHeight >= unoccludedHeight - 120 && rawVisibleHeight >= window.innerHeight - 24 && anticipateCloseTimer === undefined && activeSpring === undefined && !(nativeKeyboardSeen && (nativeKeyboardHeight ?? 0) > 24))
      ) {
        unoccludedWidth = window.innerWidth;
        unoccludedHeight = Math.max(window.innerHeight, rawVisibleHeight);
      } else if (window.innerHeight > unoccludedHeight) {
        unoccludedHeight = window.innerHeight;
      }
      const rawOffsetTop = composerFocusedRef.current || zoomed ? 0 : (visible?.offsetTop ?? 0);
      const containerLift = coarseTouch ? Math.max(0, unoccludedHeight - window.innerHeight) : 0;
      const viewportInset = visible && !zoomed ? Math.max(0, window.innerHeight - Math.min(window.innerHeight, rawVisibleHeight) - rawOffsetTop) : 0;
      const measuredOcclusion = containerLift + viewportInset;
      if (nativeKeyboardSeen && nativeKeyboardHeight !== undefined && !widthChanged) {
        driveToOcclusion(nativeKeyboardHeight, window.innerWidth, false);
        return;
      }
      if (measuredOcclusion >= 160) {
        if (anticipateTimer !== undefined) { window.clearTimeout(anticipateTimer); anticipateTimer = undefined; }
        lastKnownKeyboardOcclusion = measuredOcclusion;
        writeStoredKeyboardOcclusion(unoccludedWidth, unoccludedHeight, measuredOcclusion);
      }
      if (measuredOcclusion < 24 && anticipateCloseTimer !== undefined) {
        window.clearTimeout(anticipateCloseTimer);
        anticipateCloseTimer = undefined;
      }
      // Keep an active focus-anticipation glide alive during the brief ~150ms window before WKWebView commits keyboard metrics.
      if (anticipateTimer !== undefined && composerFocusedRef.current && measuredOcclusion < 24) {
        driveToOcclusion(targetKeyboardOcclusion(), window.innerWidth, false);
        return;
      }
      // Keep an active blur-anticipation glide alive during the brief ~180ms window before WKWebView commits keyboard dismissal.
      if (anticipateCloseTimer !== undefined && !composerFocusedRef.current && measuredOcclusion >= 24) {
        driveToOcclusion(0, window.innerWidth, false);
        return;
      }
      driveToOcclusion(measuredOcclusion, window.innerWidth, widthChanged);
    };
    const onNativeKeyboard = (event: Event) => {
      const detail = (event as CustomEvent<{ height?: unknown; duration?: unknown }>).detail;
      const height = typeof detail?.height === 'number' && Number.isFinite(detail.height) ? Math.max(0, detail.height) : undefined;
      if (height === undefined) return;
      const duration = typeof detail?.duration === 'number' && Number.isFinite(detail.duration) ? Math.max(0, detail.duration) : undefined;
      nativeKeyboardSeen = true;
      nativeKeyboardHeight = height;
      if (anticipateTimer !== undefined) { window.clearTimeout(anticipateTimer); anticipateTimer = undefined; }
      if (anticipateCloseTimer !== undefined) { window.clearTimeout(anticipateCloseTimer); anticipateCloseTimer = undefined; }
      if (height >= 160) {
        lastKnownKeyboardOcclusion = height;
        writeStoredKeyboardOcclusion(unoccludedWidth, unoccludedHeight, height);
      }
      driveToOcclusion(height, window.innerWidth, false, duration);
    };
    anticipateKeyboardOpenRef.current = () => {
      if (anticipateCloseTimer !== undefined) { window.clearTimeout(anticipateCloseTimer); anticipateCloseTimer = undefined; }
      if (!window.matchMedia?.('(pointer: coarse)').matches || hasNativeKeyboardEvents()) return;
      if (anticipateTimer !== undefined) { window.clearTimeout(anticipateTimer); anticipateTimer = undefined; }
      // Reduced motion should not turn a guessed keyboard movement into a jump.
      if (reducedKeyboardMotion()) { updateAndSettle(); return; }
      driveToOcclusion(targetKeyboardOcclusion(), window.innerWidth, false, 280);
      anticipateTimer = window.setTimeout(() => {
        anticipateTimer = undefined;
        update();
      }, 340);
    };
    anticipateKeyboardCloseRef.current = () => {
      if (anticipateTimer !== undefined) { window.clearTimeout(anticipateTimer); anticipateTimer = undefined; }
      if (hasNativeKeyboardEvents()) return;
      if (reducedKeyboardMotion() || currentOcclusion <= 24 || !window.matchMedia?.('(pointer: coarse)').matches) {
        updateAndSettle();
        return;
      }
      if (anticipateCloseTimer !== undefined) window.clearTimeout(anticipateCloseTimer);
      driveToOcclusion(0, window.innerWidth, false, 260);
      anticipateCloseTimer = window.setTimeout(() => {
        anticipateCloseTimer = undefined;
        update();
      }, 300);
    };
    const updateAndSettle = () => {
      update();
      clearLateSettleTimers();
      for (const delay of [100, 340]) lateSettleTimers.push(window.setTimeout(update, delay));
    };
    settleHostViewportRef.current = updateAndSettle;
    update();
    window.addEventListener('worka-native-keyboard', onNativeKeyboard);
    window.addEventListener('resize', updateAndSettle);
    window.addEventListener('focusout', updateAndSettle);
    window.addEventListener('pageshow', updateAndSettle);
    window.addEventListener('orientationchange', updateAndSettle);
    document.addEventListener('visibilitychange', updateAndSettle);
    window.visualViewport?.addEventListener('resize', updateAndSettle);
    window.visualViewport?.addEventListener('scroll', update);
    return () => {
      settleHostViewportRef.current = undefined;
      anticipateKeyboardOpenRef.current = undefined;
      anticipateKeyboardCloseRef.current = undefined;
      stopKeyboardFrame();
      applyFrameTopInset(0, 'none');
      panelRef.current?.removeAttribute('data-keyboard-translate');
      if (settleTimer !== undefined) window.clearTimeout(settleTimer);
      if (anticipateTimer !== undefined) window.clearTimeout(anticipateTimer);
      if (anticipateCloseTimer !== undefined) window.clearTimeout(anticipateCloseTimer);
      clearLateSettleTimers();
      document.documentElement.removeAttribute('data-worka-keyboard-open');
      document.documentElement.removeAttribute('data-worka-keyboard-moving');
      document.documentElement.style.removeProperty('--worka-keyboard-occlusion');
      window.removeEventListener('worka-native-keyboard', onNativeKeyboard);
      window.removeEventListener('resize', updateAndSettle);
      window.removeEventListener('focusout', updateAndSettle);
      window.removeEventListener('pageshow', updateAndSettle);
      window.removeEventListener('orientationchange', updateAndSettle);
      document.removeEventListener('visibilitychange', updateAndSettle);
      window.visualViewport?.removeEventListener('resize', updateAndSettle);
      window.visualViewport?.removeEventListener('scroll', update);
    };
  }, []);
  useEffect(() => {
    // Blurring an editor inside the conversation iframe does not fire focusout on the host window;
    // start the compositor dismiss glide immediately on blur and re-settle once WKWebView commits metrics.
    const wasFocused = wasComposerFocusedRef.current;
    wasComposerFocusedRef.current = nativePresentation.composerFocused;
    if (!wasFocused && nativePresentation.composerFocused) anticipateKeyboardOpenRef.current?.();
    else if (wasFocused && !nativePresentation.composerFocused) {
      anticipateKeyboardCloseRef.current?.();
      settleHostViewportRef.current?.();
    }
  }, [nativePresentation.composerFocused]);
  const panelTokenRef = useRef(randomToken());
  const releaseTag = useCallback((unfold = false) => releaseNativeTag(frameRef.current, {
    token: panelTokenRef.current, unfold: unfold || arrivalStartedAt.current !== undefined,
    presentArrival: (tag, startedAt) => identityMotion.current?.presentArrival?.(tag, startedAt) ?? false,
    startedAt: arrivalStartedAt.current, onReleased: () => {
      identityExit.current.captureTag(frameRef.current, panelTokenRef.current);
      // A tag the native page rendered anew is stretched before it shows, not a frame after.
      revealMotion.current.refresh();
      setTagReady(true);
    },
  }), []);
  const referenceSnapshot = useRef<{ owner: ConversationReferenceOwner; references: PendingReference[]; chips: ReferenceChipView[] } | undefined>(undefined);
  const publishReferences = useCallback((owner: ConversationReferenceOwner, references: PendingReference[], chips: ReferenceChipView[]) => {
    referenceSnapshot.current = { owner, references, chips };
    frameRef.current?.contentWindow?.postMessage({ ...NATIVE_ENVELOPE, type: 'reference-state', token: panelTokenRef.current, sessionId: owner.sessionId, owner, references, chips }, window.location.origin);
  }, []);
  const referenceSends = useRef(new ReferenceSendCoordinator());
  const prepareSerial = useRef(0);
  const prepareAbort = useRef<AbortController | undefined>(undefined);
  const creationRequest = useRef<{ target: ConversationTarget; id: string } | undefined>(undefined);
  const preparedTargetRef = useRef<ConversationTarget | null>(null);
  const openedSessionRef = useRef<SessionId | undefined>(undefined);
  // The native sidebar can select and clear a session before its preparation finishes.
  const nativeSelection = useRef<SessionId | undefined>(undefined);
  const boundNativeSession = useRef<string | undefined>(undefined);
  const nativeReadyRef = useRef(false);
  const nativeReloadBinding = useRef<{ sessionId: string; token: string } | undefined>(undefined);
  const nativeInteractiveRef = useRef(false);
  const retryingRef = useRef(false);
  const retrySerial = useRef(0);
  // A fresh preparation is a new binding even when it resolves to the same
  // session. React may batch the transient empty value with a warm response.
  const [preparedBinding, setPreparedBinding] = useState<SessionPrepareResult & { generation: number }>();
  const preparedSessionId = preparedBinding?.sessionId;
  const currentBinding = preparedTargetRef.current === target ? preparedBinding : undefined;
  const sessionDesktopId = currentBinding?.desktopId ?? target?.desktopId;
  const boundNoteId = target?.noteId ?? currentBinding?.noteId;
  const identity = home ? { palette: 'blue' as const, glyph: 'home' as const } : conversationIdentity(currentBinding?.sessionId ?? target?.sessionId, currentBinding?.paletteId ?? sessionPaletteId);
  const requestedSessionId = currentBinding?.sessionId ?? target?.sessionId;
  const samePresentationSession = Boolean(requestedSessionId && presentationOwnerRef.current?.sessionId === requestedSessionId);
  // A new target waits for its own presentation; native continuation within
  // the same target and token retains the current view while its ID rebinds.
  const stalePresentationOwner = Boolean(target && presentationOwnerRef.current && presentationOwnerRef.current.sessionId !== requestedSessionId
    && (preparedTargetRef.current !== target || presentationOwnerRef.current.token !== panelTokenRef.current));
  const closedSelection = stalePresentationOwner && !expandingByRequest && !wideNote;
  const presentation = target && (wideNote && !annotating || expandingByRequest)
    ? { ...nativePresentation, view: 'expanded' as const }
    : leavingWideNote && nativePresentation.view === 'expanded'
      ? { ...nativePresentation, view: 'preview' as const }
      : closedSelection ? { ...nativePresentation, view: 'preview' as const, mascotPileOpen: false } : nativePresentation;
  const activeRightbar = rightbar && !annotating && rightbar.sessionId === requestedSessionId
    && (wideNote || windowLayout || presentation.view === 'expanded') ? rightbar : undefined;
  const splitPreview = wideNote && Boolean(activeRightbar?.shown);
  // Linking already has two selected notes and a task to describe. Keep its
  // identity seat instead of the empty desktop's invitation.
  const linking = Boolean(target?.context?.linkFrom && target?.context?.linkTo);
  const centered = emptyDesktop === true && !windowLayout && !linking
    && !target?.noteId && !target?.childId && presentation.view !== 'expanded' && !presentation.hasMessages;
  // Only the closed box carries the agent's state; the open conversation shows it in its messages.
  const shownStatus = target && !windowLayout && presentation.view !== 'expanded' ? agentStatus : undefined;
  const [expiredDone, setExpiredDone] = useState<string>();
  const doneKey = shownStatus?.state === 'done' ? shownStatus.key : undefined;
  // A finished reply shows for a while; opening the conversation reads it sooner.
  useEffect(() => { if (!doneKey) return; const timer = setTimeout(() => setExpiredDone(doneKey), AGENT_DONE_MS); return () => clearTimeout(timer); }, [doneKey]);
  const closedStatus = shownStatus?.state === 'done' && shownStatus.key === expiredDone ? undefined : shownStatus;
  const needsYou = closedStatus?.state === 'needs-you';
  // Waiting on the person, the box takes the warning colour.
  const composerAccent = needsYou ? 'var(--warning)' : note ? (noteIdentityStyle(note) as Record<string, string>)['--note-accent']! : conversationAccent(identity.palette);
  // Message colour belongs to the conversation, independent of the composer's temporary warning state.
  const conversationPalette = !theme ? undefined : note ? resolveNotePalette(theme, note) : {
    accent: theme.tokens[`palette-${identity.palette}-primary`] ?? theme.tokens.primary!,
    foreground: theme.tokens[`palette-${identity.palette}-primary-foreground`] ?? theme.tokens['primary-foreground']!,
    pale: theme.tokens[`palette-${identity.palette}-accent`] ?? theme.tokens.accent!
  };
  // The same colours, resolved for the native page: its chrome, and the send button the host recolours on the wave.
  const nativePalette = theme && needsYou ? {
    accent: theme.tokens.warning!, foreground: NEEDS_YOU_FOREGROUND, pale: theme.tokens['warning-muted'] ?? theme.tokens.accent!,
  } : conversationPalette;
  const identityInk = nativePalette?.accent ?? conversationAccent(identity.palette);
  const identityFace = conversationFaceColor(identityInk, conversationPaper ?? 'var(--background)');
  const pictureTheme = desktopRenderer?.pictureIdentity && !target?.noteId ? identityFace : undefined;
  const identityStyle = { '--worka-identity-face': identityFace, color: identityInk, background: 'var(--worka-identity-face)' } as CSSProperties;
  // The composer shows pending references as chips; opening one shows its card, removing one asks the list to do it.
  const [openReference, setOpenReference] = useState<string>();
  const [removeRequest, setRemoveRequest] = useState<{ referenceId: string; serial: number }>();
  useEffect(() => { setOpenReference(undefined); }, [preparedSessionId, target]);
  const [sessionId, setSessionId] = useState<SessionId | undefined>(target?.sessionId);
  const [preparing, setPreparing] = useState(true);
  const [frameReady, setFrameReady] = useState(false);
  const [opened, setOpened] = useState(false);
  const [openedRevision, setOpenedRevision] = useState(0);
  const [failure, setFailure] = useState<OpenFailure | null>(null);
  const bootFailedRef = useRef(false);
  const [recoveryAttempts, setRecoveryAttempts] = useState(0);
  // Creation retries must reuse a durable identity, including when the first
  // response was lost after the host had already created the conversation.
  const recoverableTarget = Boolean(sessionId || target?.sessionId || target?.creationRequestId || target?.noteId && !target.newSession);
  const recovering = failure?.retryable && recoverableTarget && navigator.onLine !== false && recoveryAttempts < RECOVERY_DELAYS.length;
  const error = failure && !recovering ? failure.message : null;
  const fail = useCallback((openFailure: OpenFailure, _cause?: unknown) => {
    setFailure(openFailure);
  }, []);
  const [presentedSessionId, setPresentedSessionId] = useState<string>();
  useResourceValue(resourceHost, 'note.recordTarget', routeNoteId && routeLocation && !routeNoteSubject
    ? { noteId: routeNoteId, pathname: routeLocation.pathname, ...(requestedSessionId ? { sessionId: requestedSessionId } : {}) }
    : requestedSessionId ? { noteId: '', pathname: '', sessionId: requestedSessionId } : null);
  // A vanished native view reports zero. The host-owned loading/error row must
  // still occupy a visible, clickable seat instead of being clipped with it.
  const loading = preparedTargetRef.current !== target || preparing || !opened || Boolean(failure);
  // A warm binding keeps the composer painted; history has its own readiness
  // boundary. Input is blocked separately, so a stale draft cannot send.
  const hasBoundFrame = Boolean(boundNativeSession.current && !error && !nativeReloadBinding.current);
  // The centered invitation uses the regular editor so its prompt is visible
  // at rest. Elsewhere cold Home can use its sleeping face until it is ready.
  const mascotEnabled = home === true && !centered && !wideNote && !windowLayout && !failure;
  const lastOverlayViewRef = useRef<ConversationView>('preview');
  const lastMascotOverlayRef = useRef(false);
  const [closingRevealActive, setClosingRevealActive] = useState(false);
  const [mascotBridgeActive, setMascotBridgeActive] = useState(false);
  const canAnimateOverlay = Boolean(target) && !wideNote && !switchingWideNote && !windowLayout && !annotating && !failure && !reducedMotion && typeof panelRef.current?.animate === 'function';
  const startingClosingHandoff = canAnimateOverlay && hasBoundFrame && closedSelection && lastOverlayViewRef.current !== 'preview';
  // Keep the outgoing transcript and composer painted behind the closing clip
  // until the reveal reaches rest, then bind the hidden frame to the destination.
  const closingHandoff = canAnimateOverlay && hasBoundFrame && presentation.view === 'preview'
    && (startingClosingHandoff || closingRevealActive && boundNativeSession.current !== requestedSessionId);
  const closingHandoffRef = useRef(closingHandoff);
  closingHandoffRef.current = closingHandoff;
  const startingMascotBridgeOut = canAnimateOverlay && !mascotEnabled && lastMascotOverlayRef.current;
  const mascotVisible = mascotEnabled || canAnimateOverlay && (startingMascotBridgeOut || mascotBridgeActive);
  const mascotPresentation = mascotEnabled ? presentation.view : 'preview';
  const requestedSessionIdRef = useRef(requestedSessionId);
  requestedSessionIdRef.current = requestedSessionId;
  useLayoutEffect(() => {
    const panel = panelRef.current;
    revealMotion.current.onMascotBridge = setMascotBridgeActive;
    const syncMotionState = () => {
      const needsClosingHandoff = revealMotion.current.closing
        && Boolean(boundNativeSession.current && boundNativeSession.current !== requestedSessionIdRef.current);
      setClosingRevealActive(needsClosingHandoff);
      setMascotBridgeActive(revealMotion.current.bridging);
    };
    panel?.addEventListener('worka-reveal-motion', syncMotionState);
    return () => {
      panel?.removeEventListener('worka-reveal-motion', syncMotionState);
      revealMotion.current.onMascotBridge = undefined;
    };
  }, []);
  // Reopening the same session keeps its history, including while a fresh
  // handshake runs. A different/unknown target cannot borrow its old pixels.
  const historyPending = Boolean(target && (!requestedSessionId || requestedSessionId !== presentedSessionId));
  const effectiveHistoryPending = historyPending && !closingHandoff;
  useLayoutEffect(() => {
    const root = frameRef.current?.contentDocument?.documentElement;
    root?.toggleAttribute('data-worka-history-pending', effectiveHistoryPending);
    return () => root?.removeAttribute('data-worka-history-pending');
  }, [effectiveHistoryPending, frameReady]);
  const retainingPaint = loading && hasBoundFrame && (closingHandoff || boundNativeSession.current === requestedSessionId);
  const homeSession = home ? sessions?.find(session => session.id === preparedSessionId) : undefined;
  const rawMascotUnread = useMemo<MascotUnreadProjection | undefined>(() => homeSession && ({
    sessionId: homeSession.id, seenReplyAt: homeSession.seenReplyAt ?? 0, lastReplyAt: homeSession.lastReplyAt ?? 0,
    lastReplyRequestId: homeSession.lastReplyRequestId, noticeIds: homeUnreadNoticeIds ?? [],
  }), [homeSession?.id, homeSession?.seenReplyAt, homeSession?.lastReplyAt, homeSession?.lastReplyRequestId, homeUnreadNoticeIds]);
  const rawExpectedMascotReceipt = mascotUnreadReceipt(rawMascotUnread);
  const hasRawMascotUnread = Boolean(rawMascotUnread && (rawMascotUnread.lastReplyAt > rawMascotUnread.seenReplyAt || rawMascotUnread.noticeIds.length > 0));
  const [dismissedPeekReceipt, setDismissedPeekReceipt] = useState<string>();
  const rawMascotUnreadReceiptRef = useRef<string | undefined>(undefined);
  rawMascotUnreadReceiptRef.current = mascotEnabled && home && hasRawMascotUnread ? rawExpectedMascotReceipt : undefined;
  const peekSeenRef = useRef<{ receipt: string; at: number } | undefined>(undefined);
  useEffect(() => {
    if (mascotEnabled && home && hasRawMascotUnread && rawExpectedMascotReceipt && nativePresentation.view === 'peek' && nativePresentation.mascotMessagesOpen) {
      if (peekSeenRef.current?.receipt !== rawExpectedMascotReceipt) {
        peekSeenRef.current = { receipt: rawExpectedMascotReceipt, at: performance.now() };
      }
      return;
    }
    const viewed = peekSeenRef.current;
    peekSeenRef.current = undefined;
    if (!viewed || performance.now() - viewed.at < 280) return;
    setDismissedPeekReceipt(viewed.receipt);
  }, [mascotEnabled, home, hasRawMascotUnread, rawExpectedMascotReceipt, nativePresentation.view, nativePresentation.mascotMessagesOpen]);
  const mascotUnread = useMemo<MascotUnreadProjection | undefined>(() => rawMascotUnread && (
    dismissedPeekReceipt && dismissedPeekReceipt === rawExpectedMascotReceipt
      ? { ...rawMascotUnread, seenReplyAt: Math.max(rawMascotUnread.seenReplyAt, rawMascotUnread.lastReplyAt), noticeIds: [] }
      : rawMascotUnread
  ), [rawMascotUnread, rawExpectedMascotReceipt, dismissedPeekReceipt]);
  const expectedMascotReceipt = mascotUnreadReceipt(mascotUnread);
  const [activityPaint, setActivityPaint] = useState(true);
  const retainedActivity = useRef(false);
  if (loading) retainedActivity.current = retainingPaint;
  useLayoutEffect(() => {
    if (loading || !tagReady) return;
    loadingArrival.current?.forEach(animation => animation.cancel()); loadingArrival.current = undefined;
  }, [loading, tagReady]);
  useLayoutEffect(() => {
    if (arriving || tagReady || arrivalStartedAt.current === undefined) return;
    // Start on the committed, visible loading tag. Starting inside onEnd still
    // sees data-arriving and makes the browser animate an invisible capsule.
    if (!loadingLabelRef.current || !identityMotion.current?.presentArrival?.(loadingLabelRef.current, arrivalStartedAt.current))
      loadingArrival.current = unfoldIdentityTag(loadingLabelRef.current, { startedAt: arrivalStartedAt.current });
  }, [arriving, tagReady]);
  useEffect(() => () => { loadingArrival.current?.forEach(animation => animation.cancel()); }, []);
  useEffect(() => {
    if (loading) {
      if (activityPaint) return;
      if (!hasBoundFrame) { setActivityPaint(true); return; }
      // A bound frame can switch sessions before an indicator finishes
      // entering. Its old content remains covered during that switch.
      const timer = window.setTimeout(() => setActivityPaint(true), 120);
      return () => window.clearTimeout(timer);
    }
    if (!activityPaint) return;
    const timer = window.setTimeout(() => setActivityPaint(false), reducedMotion || seatMotion.current.active || performance.now() <= seatSwitchedUntilRef.current ? 0 : 120);
    return () => window.clearTimeout(timer);
  }, [loading, hasBoundFrame, activityPaint, reducedMotion]);
  const mascotCandidate = mascotEnabled && samePresentationSession && presentation.mascotCandidateWidth > 0;
  // Keep an outgoing recommendation's measured seat until the native layout
  // lands. Its ink and illustrated body fold together on the reveal clock.
  const mascotCompact = mascotEnabled && (!samePresentationSession || presentation.view !== 'expanded'
    && !mascotCandidate);
  const mascotDockHeight = samePresentationSession
    ? Math.max(0, presentation.composerHeight - presentation.composerCardHeight) : 0;
  const composerSeatHeight = mascotCompact ? MASCOT_FACE_HEIGHT + mascotDockHeight : loading ? Math.max(NATIVE_CARD_HEIGHT, presentation.composerHeight) : presentation.composerHeight;
  const composerCardHeight = mascotCompact ? MASCOT_FACE_HEIGHT : loading ? Math.max(NATIVE_CARD_HEIGHT, presentation.composerCardHeight) : presentation.composerCardHeight;
  const composerCardBottom = mascotCompact ? 0 : presentation.composerCardBottom;
  const errorDetailsRef = useRef<HTMLDivElement>(null);
  const [errorDetailsOpen, setErrorDetailsOpen] = useState(false);
  const [errorDetailsReach, setErrorDetailsReach] = useState(0);
  useLayoutEffect(() => { setErrorDetailsOpen(false); }, [error]);
  useLayoutEffect(() => {
    const details = errorDetailsRef.current;
    if (!error || !errorDetailsOpen || !details) { setErrorDetailsReach(0); return; }
    // Diagnostics live above the same composer seat as native menus. Give
    // them their measured space in the existing reveal, including on phones.
    const measure = () => setErrorDetailsReach(Math.max(0, -details.offsetTop));
    const observer = new ResizeObserver(measure);
    observer.observe(details); measure();
    return () => observer.disconnect();
  }, [error, errorDetailsOpen]);
  const overlayHeight = Math.max(presentation.composerOverlayHeight,
    error && errorDetailsOpen ? composerCardHeight + composerCardBottom + errorDetailsReach : 0);
  useEffect(() => { if (error) { identityMotion.current?.cancel(); identityExit.current.cancel(); composerTint.current.cancel(); } }, [error]);
  const [frameKey, setFrameKey] = useState(0);
  const [recoveredSessionId, setRecoveredSessionId] = useState<string>();
  const handoffState = useRef({ opened, preparedSessionId, recoveredSessionId, historyPending });
  handoffState.current = { opened, preparedSessionId, recoveredSessionId, historyPending };
  useEffect(() => { setRecoveredSessionId(undefined); }, [target, frameKey]);
  useEffect(() => { if (error) onRecoveryBlocked?.(); }, [error, onRecoveryBlocked]);
  useEffect(() => {
    const identity = client.getContentIdentity(), desktopId = sessionDesktopId;
    // Hosts without a shared recovery scope retain DSH's own draft storage.
    if (!identity || !desktopId) { setRecoveredSessionId(preparedSessionId); return; }
    if (!preparedSessionId) return;
    return bindConversationRecovery({ identity, desktopId, sessionId: preparedSessionId, connectionId: client.transport.connectionId,
      frame: () => frameRef.current, token: () => panelTokenRef.current });
  }, [client, sessionDesktopId, preparedSessionId, frameKey]);
  useEffect(() => {
    if (opened && !historyPending && preparedSessionId && recoveredSessionId === preparedSessionId) onRecoveryReadable?.(preparedSessionId);
  }, [opened, historyPending, preparedSessionId, recoveredSessionId, onRecoveryReadable]);
  useEffect(() => {
    const controller = new AbortController();
    const ready = async (handoffSignal: AbortSignal) => {
      const signal = AbortSignal.any([controller.signal, handoffSignal]);
      while (!handoffState.current.opened || !handoffState.current.preparedSessionId || !frameRef.current
        || handoffState.current.historyPending || handoffState.current.recoveredSessionId !== handoffState.current.preparedSessionId) {
        if (signal.aborted) throw new Error('Conversation is still opening');
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      if (signal.aborted) throw new Error('Conversation retired');
    };
    const unregister = registerNativeHandoffParticipant({ key: `conversation:${target?.desktopId}:${target?.sessionId}`, freeze() {}, resume() {}, flush: async () => {},
      ready,
      async refresh(handoffSignal) {
        if (!target) return;
        const signal = AbortSignal.any([controller.signal, handoffSignal]);
        await ready(signal);
        if (!target || !frameRef.current) return;
        await refreshConversationRecovery(frameRef.current!, handoffState.current.preparedSessionId!, panelTokenRef.current, client.transport.connectionId, signal);
      },
    });
    return () => { controller.abort(); unregister(); };
  }, [client, target, frameKey]);
  const [draftEmpty, setDraftEmpty] = useState(true);
  const recommendationReady = opened && preparedTargetRef.current === target && openedSessionRef.current === preparedSessionId;
  const presenceDesktopId = sessionDesktopId ?? note?.desktopId ?? sessions?.find(item => item.id === preparedSessionId)?.desktopId;
  const presenceView = windowLayout ? 'expanded' : presentation.view;
  useEffect(() => {
    if (!recommendationReady || historyPending || !presenceDesktopId || !preparedSessionId || presenceView === 'preview' || annotating) return;
    const method = home ? 'home.presence' : 'session.presence';
    const input = {desktopId:presenceDesktopId,sessionId:preparedSessionId,view:crypto.randomUUID()};
    const send = () => { void client.rpc(method,{...input,visible:document.visibilityState==='visible'}).catch(()=>{}); };
    const leave = () => {
      const token=client.transport.token?.();
      void client.transport.fetch('api',{method:'POST',keepalive:true,headers:{'content-type':'application/json',
        ...(token?{'x-workbench-token':token}:{}),'x-worka-device':deviceId},
        body:JSON.stringify({protocolVersion:WORKA_PROTOCOL_VERSION,method,input:{...input,visible:false}})}).catch(()=>{});
    };
    send(); document.addEventListener('visibilitychange',send); window.addEventListener('pagehide',leave);
    const timer=setInterval(send,15_000);
    return () => {clearInterval(timer);document.removeEventListener('visibilitychange',send);window.removeEventListener('pagehide',leave);leave();};
  },[client,home,recommendationReady,historyPending,presenceDesktopId,preparedSessionId,presenceView,annotating]);
  const recommendationInput = recommendationReady && target && sessionDesktopId && preparedSessionId && !target.parentSessionId && !target.childId && (home || Boolean(boundNoteId))
    ? { desktopId: sessionDesktopId, sessionId: preparedSessionId, ...(boundNoteId ? { noteId: boundNoteId } : {}) } : null;
  const recommendations = useResourceValue<ComposerNextStep[] | null>(resourceHost, 'conversation.recommendations', recommendationInput);
  const nextStep = useMemo(
    () => (recommendations.value ?? []).map(parseComposerNextStep).find(candidate => candidate
      && candidate.desktopId === sessionDesktopId && candidate.sessionId === preparedSessionId && candidate.noteId === boundNoteId),
    [recommendations.value, sessionDesktopId, preparedSessionId, boundNoteId],
  );
  const candidate = !loading && !annotating && !openReference ? nextStep ?? null : null;
  useEffect(() => {
    // The resident input owns candidate visibility, editing and acceptance, so
    // recommendations follow the same seat and reveal as the conversation.
    if (!opened || !preparedSessionId) return;
    frameRef.current?.contentWindow?.postMessage({ ...NATIVE_ENVELOPE, type: 'composer-candidate',
      token: panelTokenRef.current, sessionId: preparedSessionId, candidate }, window.location.origin);
  }, [opened, preparedSessionId, frameKey, candidate]);
  useEffect(() => () => referenceSends.current.cancelPending(), [target, frameKey]);
  // Prepare the session and boot its editor in parallel; collapsing does not discard the draft.
  const [hasMountedFrame, setHasMountedFrame] = useState(() => Boolean(target));
  const shouldMountFrame = hasMountedFrame || Boolean(target);
  useEffect(() => { if (target) setHasMountedFrame(true); }, [target]);
  useEffect(() => {
    const frame = frameRef.current, sync = () => syncNativeFrameTheme(frame);
    const rootThemeKey = () => `${document.documentElement.dataset.theme ?? ''}|${document.documentElement.dataset.userMessageColor ?? ''}|${document.documentElement.style.cssText.replace(/--worka-[^;]+;?/g, '').trim()}`;
    let lastRootTheme = rootThemeKey();
    const observer = typeof MutationObserver === "undefined" ? undefined : new MutationObserver(() => {
      const next = rootThemeKey();
      if (next === lastRootTheme) return;
      lastRootTheme = next;
      sync();
    });
    observer?.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-user-message-color", "style"] });
    let native: MutationObserver | undefined;
    const bind = () => {
      native?.disconnect(); native = undefined;
      try {
        const page = frame?.contentDocument;
        if (page?.body && typeof MutationObserver !== "undefined") {
          // DSH can apply its saved theme after the embedded page has loaded.
          native = new MutationObserver(sync);
          native.observe(page.documentElement, { attributes: true, attributeFilter: ["style"] });
          native.observe(page.body, { attributes: true, attributeFilter: ["data-ds-dark-theme", "style"] });
        }
      } catch { /* Cross-origin native pages own their appearance. */ }
      sync();
    };
    frame?.addEventListener('load', bind); bind();
    return () => { observer?.disconnect(); native?.disconnect(); frame?.removeEventListener('load', bind); };
  }, [frameKey, shouldMountFrame, target]);

  useEffect(() => {
    if (typeof window === 'undefined' || window.__WORKBENCH__?.remoteOwner !== true) return;
    if (!home || !target) return;
    const pending = !opened && !failure;
    setHomeConversationPending(pending);
    return () => { if (opened || failure) setHomeConversationPending(false); };
  }, [home, target, opened, failure]);

  const changePresentation = useCallback((action: 'expand' | 'collapse' | 'window' | 'embedded', guardStale = true, manual = true) => {
    if (action === 'collapse') {
      if (expandRequestId) { sentExpandRequest.current = expandRequestId; setSettledExpandRequest(expandRequestId); }
      if (expandRequestId || !nativeInteractiveRef.current) setPresentation(current => current.view === 'preview' ? current : { ...current, view: 'preview' });
    } else if (action === 'expand' && !nativeInteractiveRef.current) {
      // Unavailable pages cannot acknowledge presentation commands. Details
      // and the way back to the desktop must still work without that bridge.
      presentationViewRef.current = 'expanded';
      setPresentation(current => current.view === 'expanded' ? current : { ...current, view: 'expanded' });
    }
    if (action === 'collapse') pendingCollapseRef.current = guardStale && nativeInteractiveRef.current && presentationViewRef.current === 'expanded';
    else if (action === 'expand') pendingCollapseRef.current = false;
    if (action === 'collapse' && manual && typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)')?.matches) {
      try { (frameRef.current?.contentDocument?.activeElement as HTMLElement | null)?.blur?.(); } catch {}
    }
    if (action !== 'expand') clearFocusedReveal();
    frameRef.current?.contentWindow?.postMessage({ ...NATIVE_ENVELOPE, type: 'presentation', token: panelTokenRef.current, sessionId: preparedSessionId, action, ...(action === 'collapse' && !manual ? { manual: false } : {}) }, window.location.origin);
  }, [preparedSessionId, clearFocusedReveal, expandRequestId]);
  const sheetRef = useRef<{ id: string; drag: ConversationSheetDrag; back?: { requestId: string; velocity: number } } | undefined>(undefined);
  const [sheetHeight, setSheetHeight] = useState<number>();
  const [dragging, setDragging] = useState(false);
  useLayoutEffect(() => { nativeInteractiveRef.current = false; pendingCollapseRef.current = false; clearFocusedReveal(); }, [target, clearFocusedReveal]);
  useLayoutEffect(() => {
    clearFocusedReveal();
    if (annotating) setPresentation(current => current.view === 'preview' ? current : { ...current, view: 'preview', expandSource: undefined });
  }, [windowLayout, annotating, clearFocusedReveal]);
  const sheetFrame = useRef(0);
  const paintSheet = useCallback((height: number, _maximum: number) => {
    const panel = panelRef.current;
    if (!panel) return;
    revealMotion.current.drag(panel, height);
  }, []);
  const cancelSheetFrame = useCallback(() => {
    if (sheetFrame.current) cancelAnimationFrame(sheetFrame.current);
    sheetFrame.current = 0;
  }, []);
  // React owns the gesture boundaries. Pointer samples only paint the retained
  // surface once per frame; neither the native viewport nor its tree is resized.
  useLayoutEffect(() => {
    cancelSheetFrame();
    if (sheetHeight === undefined) {
      panelRef.current?.style.removeProperty('--native-sheet-height');
      panelRef.current?.style.removeProperty('--native-sheet-progress');
    } else if (dragging) {
      // The iframe can deliver its first move before this boundary commits.
      // Keep that newer pose when React cancels the pending paint frame.
      const drag = sheetRef.current?.drag;
      paintSheet(drag?.height ?? sheetHeight, drag?.maximum ?? (sheetHeight || 1));
    }
  }, [sheetHeight, dragging, paintSheet, cancelSheetFrame]);
  useEffect(() => cancelSheetFrame, [cancelSheetFrame]);
  const mobileSheet = (viewport?.width ?? 1024) <= 768 && presentation.hasMessages && !windowLayout;
  const pendingTint = useRef<string | undefined>(undefined);
  const lastSplitSeat = useRef(wideNote);
  seatSwitchingRef.current = lastSplitSeat.current !== wideNote;
  const identityTransition = useRef<{ key: string; noteId?: string; requestId?: string; view: string; windowLayout: boolean; annotating?: boolean } | undefined>(undefined);
  useLayoutEffect(() => {
    const panel = panelRef.current, wrapper = frameWrapRef.current;
    if (!panel || !wrapper) return;
    // The wrapper owns message height. The composer's lane can also resize independently
    // when the user drags a native preview divider in the same fixed-width frame.
    const material = panel.querySelector<HTMLElement>('.native-conversation-composer-material');
    let laneWidth = material?.clientWidth;
    const setHeight = (height: number) => {
      const bleed = readFrameBleedBottom(panel, wrapper);
      const value = `${Math.max(0, height - composerSeatHeight - bleed)}px`;
      if (panel.style.getPropertyValue('--native-message-height') === value) return false;
      panel.style.setProperty('--native-message-height', value);
      return true;
    };
    const observer = new ResizeObserver(entries => {
      const height = entries.find(entry => entry.target === wrapper)?.contentRect.height;
      const width = entries.find(entry => entry.target === material)?.contentRect.width;
      const heightChanged = height !== undefined && setHeight(height);
      const widthChanged = width !== undefined && width !== laneWidth;
      if (heightChanged || widthChanged) revealMotion.current.refresh();
      if (widthChanged) { laneWidth = width; placeIdentity(); }
    });
    observer.observe(wrapper);
    if (material) observer.observe(material);
    if (setHeight(wrapper.clientHeight)) revealMotion.current.refresh();
    return () => observer.disconnect();
  }, [composerSeatHeight, presentation.hasMessages, mobileSheet, windowLayout, identityKey, placeIdentity]);
  // Native messages can close while a recommendation keeps the short editor open.
  // Refresh their reveal target alongside geometry; loading controls join the existing clock below.
  const notePresentation = Boolean(target?.noteId);
  useLayoutEffect(() => { revealMotion.current.refresh(); }, [overlayHeight, composerCardHeight, composerSeatHeight, presentation.hasMessages, presentation.view, presentation.mascotMessagesOpen, presentation.mascotStackHeight, presentation.mascotStackWidth, presentation.mascotCandidateWidth, mascotAppearance.hoverBlur, mobileSheet, windowLayout, notePresentation, viewport?.width, viewport?.height, mascotEnabled]);
  const loadingRow = loading || activityPaint || !tagReady;
  useLayoutEffect(() => { revealMotion.current.refreshParts(); }, [loadingRow, activityPaint, error, opened, preparedBinding?.generation, frameKey, tagReady, identityKey]);
  const enteredAt = useRef(0);
  // Keep the current movement's timing across native composer/focus updates.
  // Only a new view chooses between a full reveal and the short hover preview.
  const motion = useRef({ view: presentation.view, long: presentation.view === 'expanded' });
  const longMotion = motion.current.view === presentation.view ? motion.current.long
    : motion.current.view === 'expanded' || presentation.view === 'expanded';
  useLayoutEffect(() => { motion.current = { view: presentation.view, long: longMotion }; }, [presentation.view, longMotion]);
  useLayoutEffect(() => {
    const switchingSeat = lastSplitSeat.current !== wideNote;
    lastSplitSeat.current = wideNote;
    if (switchingSeat && !seatMotion.current.active && restingSeats.current.composer) {
      const pose = revealMotion.current.composerPose();
      if (pose.moving && pose.width > 0) {
        const prev = restingSeats.current.composer;
        const cx = prev.x + prev.width / 2;
        restingSeats.current.composer = { ...prev, x: cx + pose.shift - pose.width / 2, width: pose.width };
      }
    }
    const previous = identityTransition.current;
    identityTransition.current = { key: identityKey, noteId: target?.noteId, requestId: expandRequestId, view: presentation.view, windowLayout, annotating };
    const changed = previous?.key !== identityKey;
    const seatTransition = !changed && previous?.view !== presentation.view;
    if (changed || seatTransition) identityMotion.current?.beginReplacement?.(changed ? identityKey : undefined);
    const switching = Boolean(identityMotion.current?.isSwitching?.(previous, identityKey, target?.noteId) ?? (changed && previous?.key)) && changed;
    // Binding can lag behind the visible target even when motion is disabled.
    if (changed) {
      identityExit.current.captureTag(frameRef.current, panelTokenRef.current);
      arrivalStartedAt.current = undefined;
      loadingArrival.current?.forEach(animation => animation.cancel()); loadingArrival.current = undefined;
      setTagReady(false);
      if (target && (!closingHandoffRef.current || Boolean(home && target.returnAnchor))) holdNativeTag(frameRef.current);
    }
    const requested = Boolean(expandRequestId && (changed || previous?.requestId !== expandRequestId));
    const opening = presentation.view === 'expanded' && (requested || (!changed
      && (previous?.view !== 'expanded' || previous.windowLayout || previous.annotating)));
    const reduced = windowLayout || reducedMotion;
    const panel = panelRef.current;
    // The presenter settles the destination layout in this effect. Preserve
    // the composer's earlier seat so the flying tag follows its moving DOM
    // counterpart while the new layout is revealed.
    const seatFlightHandlesTag = switchingSeat && !reduced && Boolean(target) && !windowLayout && !annotating;
    const seatBefore = !seatFlightHandlesTag && identityRef.current ? identityMotion.current?.captureSeat?.(identityRef.current) : undefined;
    if (!panel || !target || windowLayout || annotating) revealMotion.current.cancel();
    else if (dragging) revealMotion.current.cancel(true);
    else {
      // Less motion still keeps the composer's width, controls and material in one frame: each state is painted at once.
      revealMotion.current.still = reducedMotion || wideNote || switchingSeat || panel.hasAttribute('data-seat-flight');
      // New replaces the session inside the open surface. Keep its glass and
      // reveal clocks; rewinding them flashes the canvas during preparation.
      const creatingInPlace = Boolean(target?.creationRequestId && previous?.view === 'expanded');
      revealMotion.current.move(panel, presentation.view, !reducedMotion && !creatingInPlace && opening && (changed || previous?.view === 'expanded'),
        switchingSeat ? seatFlightHandlesTag && !wideNote && Boolean(restingSeats.current.composer) : undefined);
    }
    const nowClosing = revealMotion.current.closing
      && Boolean(boundNativeSession.current && boundNativeSession.current !== requestedSessionId);
    const nowBridging = revealMotion.current.bridging;
    setClosingRevealActive(nowClosing);
    setMascotBridgeActive(nowBridging);
    lastOverlayViewRef.current = wideNote || windowLayout || !target ? 'preview' : presentation.view;
    lastMascotOverlayRef.current = mascotEnabled && !switchingWideNote;
    if (seatTransition) identityMotion.current?.endReplacement?.();
    if (seatFlightHandlesTag) {
      // ComposerSeatMotion carries the card and tag between seats while [data-seat-flight] hides the canvas flight carrier.
      identityMotion.current?.cancel();
      identityExit.current.cancel();
      composerTint.current.cancel();
      arrivingRef.current = false;
      setArriving(false);
      panelRef.current?.removeAttribute('data-arriving');
      if (changed && !home && identityRef.current) identityExit.current.remember(identityRef.current, target!, identityLabelRef.current);
      releaseTag(false);
      return;
    }
    if (changed) identityExit.current.depart(identityRef.current, target?.desktopId, reduced, arrivingRef.current, identityMotion.current?.departIdentity, home ? target?.returnAnchor : undefined);
    if (!target || !identityRef.current || windowLayout || annotating) {
      identityMotion.current?.cancel();
      if (target) composerTint.current.cancel(); else composerTint.current.clear();
      return;
    }
    // Collapsing hides the messages, while the same composer stays on screen.
    // Let its incoming tag and colour finish instead of snapping to their end.
    if (!changed && previous?.view === 'expanded' && presentation.view !== 'expanded') return;
    if (!changed && !opening) return;
    // Focusing the existing editor reveals in place. Explicit opens still fly,
    // even if the editor already has focus; focus telemetry never cancels them.
    if (!changed && !requested && presentation.expandSource === 'focus') return;
    placeIdentity(true);
    if (changed && !home) identityExit.current.remember(identityRef.current, target, identityLabelRef.current);
    // Passive restoration stays quiet; explicit opens share the same flight
    // and native tag handover, including a reused session.
    if (home || (!opening && target.flight === false)) {
      if (switching && identityMotion.current?.switchWithoutFlight) identityMotion.current.switchWithoutFlight(reduced);
      else identityMotion.current?.cancel();
      composerTint.current.cancel(); return;
    }
    const origin = opening ? conversationOrigin(target, expandAnchor) : target.anchor;
    let flying = false, tintLanded = false;
    const spreadTint = () => {
      if (!identityRef.current) return;
      if (panelRef.current?.hasAttribute('data-seat-flight')) pendingTint.current = identityKey;
      else composerTint.current.land(identityRef.current);
    };
    // The real tag waits (hidden) while its circle is in flight, then unfolds out of the landing.
    identityMotion.current?.move(identityRef.current, origin, reduced, {
      noteId: target.noteId,
      sessionId: target.sessionId,
      startedAt: switchInput?.gestureTime(identityKey),
      seatBefore,
      reveal: opening,
      switching,
      inPlace: !changed,
      prepareLaunch: () => target.noteId ? noteTagLaunch(target.noteId, origin) : undefined,
      // Arrival reads the seat once more: a tag that moved since (the native page opened, the box resized) is flown to, not landed beside.
      retarget: placeIdentityLive,
      seatShift: () => revealMotion.current.settledSeatShift(),
      // The canvas presenter reports touchdown a moment ahead so the colour wash is staged (captured and uploaded) by then and
      // starts with the landing instead of after a capture round trip.
      onStart: () => {
        flying = true;
        pendingTint.current = undefined;
        composerTint.current.hold(panelRef.current!);
        arrivalStartedAt.current = undefined;
        loadingArrival.current?.forEach(animation => animation.cancel()); loadingArrival.current = undefined;
        arrivingRef.current = true; panelRef.current?.setAttribute('data-arriving', 'true'); setArriving(true); holdNativeTag(frameRef.current);
        if (!target.noteId && identityMotion.current?.animateHome !== false) dipHome(target.sessionId);
      },
      // The worker stages touchdown before the arrival tag and shade exchange.
      onLanding: () => {
        if (!arrivingRef.current || identityTransition.current?.key !== identityKey || !identityRef.current) return;
        tintLanded = true; spreadTint();
      },
      onEnd: landed => {
        arrivingRef.current = false;
        setArriving(false);
        // The tag takes over in the frame the circle leaves, not a render later: the native one when it is ready now,
        // otherwise the loading one. Showing the loading tag under a native tag that is already unfolding would flash
        // its full label for a frame. Both ends write the attribute directly: a replacing flight flips the state back
        // within one batch, and React then has nothing to commit.
        if (identityTransition.current?.key !== identityKey) { panelRef.current?.removeAttribute('data-arriving'); return; }
        if (landed) {
          arrivalStartedAt.current = performance.timeOrigin + performance.now();
          if (!tintLanded) spreadTint();
        } else {
          if (pendingTint.current === identityKey) pendingTint.current = undefined;
          composerTint.current.cancel();
        }
        if (!releaseTag(landed)) panelRef.current?.removeAttribute('data-arriving');
      },
    });
    if (!flying) composerTint.current.cancel();
  }, [identityKey, expandRequestId, expandAnchor, presentation.view, presentation.hasMessages, presentation.expandSource, windowLayout, wideNote, annotating, dragging, viewport?.width, mobileSheet, reducedMotion, desktopRenderer, home, mascotEnabled]);
  const tintNeedsYou = useRef(needsYou);
  useLayoutEffect(() => {
    composerTint.current.button?.set(nativePalette && { accent: nativePalette.accent, foreground: nativePalette.foreground });
    const panel = panelRef.current, flipped = tintNeedsYou.current !== needsYou;
    tintNeedsYou.current = needsYou;
    if (!target || !panel) return;
    // Starting or ending a wait washes the colour across the glass from the tag, like a conversation switch.
    if (flipped && identityRef.current && !reducedMotion && !arrivingRef.current) {
      composerTint.current.hold(panel); composerTint.current.sync(panel, composerAccent); composerTint.current.land(identityRef.current);
    } else composerTint.current.sync(panel, composerAccent);
  }, [target, composerAccent, theme, nativePalette?.accent, nativePalette?.foreground, needsYou, reducedMotion]);
  useEffect(() => { enteredAt.current = Date.now(); }, [noteOpen, target?.noteId]);
  useEffect(() => {
    if (!noteOpen || wideNote || windowLayout || annotating || presentation.view === 'preview') return;
    const apply = (activity: NoteSurfaceActivity) => {
      // Only a press moves the open conversation out of the way; scrolling the note leaves it alone.
      if (activity.type !== 'press' || Date.now() - enteredAt.current < 400) return;
      // A portalled preview owns its presses even though it is outside the conversation DOM.
      if (hasEscapeLayerAbove(escapeLayer.conversation)) return;
      changePresentation('collapse');
    };
    const fromNote = (event: Event) => apply((event as CustomEvent<NoteSurfaceActivity>).detail);
    const fromHost = (event: PointerEvent) => {
      if (event.target instanceof Element && !event.target.closest('.native-conversation-popover')) apply({ type: 'press' });
    };
    window.addEventListener(NOTE_SURFACE_ACTIVITY, fromNote);
    document.addEventListener('pointerdown', fromHost, true);
    return () => { window.removeEventListener(NOTE_SURFACE_ACTIVITY, fromNote); document.removeEventListener('pointerdown', fromHost, true); };
  }, [noteOpen, wideNote, windowLayout, annotating, presentation.view, changePresentation]);
  useEffect(() => {
    cancelSheetFrame(); sheetRef.current = undefined; setDragging(false); setSheetHeight(undefined);
  }, [target, windowLayout, annotating, cancelSheetFrame]);
  useEffect(() => {
    if (!dragging && sheetHeight !== undefined && (sheetHeight === 0 ? presentation.view === 'preview' : presentation.view === 'expanded')) setSheetHeight(undefined);
  }, [dragging, sheetHeight, presentation.view]);
  const sheetGestureHandler = useRef<(gesture: NativeSheetGesture) => void>(() => {});
  const beginSheet = (id: string, y: number, time: number) => {
    if (!mobileSheet || annotating || sheetRef.current || hasEscapeLayerAbove(escapeLayer.conversation)
      || document.querySelector('dialog:modal, [popover]:popover-open')) return false;
    const panel = panelRef.current!;
    clearFocusedReveal();
    const style = getComputedStyle(panel);
    const bleed = readFrameBleedBottom(panel, frameWrapRef.current);
    const seat = composerSeatHeight + headerHeight + accessoryHeight;
    const frameHeight = frameWrapRef.current?.clientHeight ?? 0;
    const maximum = Math.max(0, frameHeight > 0 ? frameHeight - composerSeatHeight - bleed
      : (viewport?.height ?? window.innerHeight) - (parseFloat(style.bottom) - (viewport?.bottom ?? 0)) - parseFloat(style.scrollMarginTop) - seat);
    const visualHeight = revealMotion.current.height(panel);
    const height = Math.max(0, Math.min(maximum, Number.isFinite(visualHeight) ? visualHeight : presentation.view === 'expanded' ? panel.getBoundingClientRect().height - seat : 0));
    sheetRef.current = { id, drag: new ConversationSheetDrag(y, height, maximum, time, presentation.view === 'expanded') };
    setSheetHeight(height); setDragging(true);
    paintSheet(height, maximum);
    changePresentation('expand');
    return true;
  };
  const moveSheet = (id: string, y: number, time: number) => {
    const sheet = sheetRef.current;
    if (sheet?.id !== id) return;
    sheet.drag.move(y, time);
    if (!sheetFrame.current) sheetFrame.current = requestAnimationFrame(() => {
      sheetFrame.current = 0;
      if (sheetRef.current === sheet) paintSheet(sheet.drag.height, sheet.drag.maximum);
    });
  };
  const activeConnectionId = target?.context?.connectionId
    ?? sessions?.find(item => item.id === (preparedSessionId ?? target?.sessionId))?.skillConnectionId;
  const dismissNativeRightbar = useCallback(() => {
    if (!rightbar?.shown || !preparedSessionId || rightbar.sessionId !== preparedSessionId) return;
    setRightbar(current => current && current.sessionId === preparedSessionId ? { ...current, shown: false, width: 0 } : current);
    frameRef.current?.contentWindow?.postMessage({ ...NATIVE_ENVELOPE, type: 'presentation', token: panelTokenRef.current, sessionId: preparedSessionId, action: 'dismiss-rightbar' }, window.location.origin);
  }, [rightbar?.shown, rightbar?.sessionId, preparedSessionId]);
  const closeOverlayConversation = useCallback(() => {
    if (returnToHome || Boolean(activeConnectionId && surfaceNoteId)) {
      dismissNativeRightbar();
      onClose();
    } else changePresentation('collapse');
  }, [returnToHome, activeConnectionId, surfaceNoteId, dismissNativeRightbar, onClose, changePresentation]);
  const handleBackdropCollapse = useCallback((pointerType?: string) => {
    if (pointerType === 'touch') {
      const keyboardVisible = composerFocusedRef.current
        || (latestViewportRef.current?.occlusion ?? 0) > 24
        || document.documentElement.hasAttribute('data-worka-keyboard-open');
      if (keyboardVisible) {
        try { (frameRef.current?.contentDocument?.activeElement as HTMLElement | null)?.blur?.(); } catch {}
        const hostActive = document.activeElement as HTMLElement | null;
        if (hostActive && hostActive !== document.body && hostActive !== document.documentElement) hostActive.blur?.();
        return;
      }
    }
    closeOverlayConversation();
  }, [closeOverlayConversation]);
  const endSheet = (id: string, time: number, y?: number, cancelled = false, destination?: boolean, velocity?: number) => {
    const sheet = sheetRef.current;
    if (sheet?.id !== id) return;
    cancelSheetFrame();
    const expanded = destination ?? (cancelled ? sheet.drag.expanded : sheet.drag.finish(time, y));
    revealMotion.current.release(panelRef.current!, expanded ? 'expanded' : 'preview', sheet.drag.height, velocity ?? (cancelled ? 0 : sheet.drag.releaseVelocity(time)));
    sheetRef.current = undefined;
    setSheetHeight(expanded ? sheet.drag.maximum : 0); setDragging(false);
    if (!expanded) closeOverlayConversation();
    else changePresentation('expand');
  };
  const edgeBackHandler = useRef<(requestId: string, handled: boolean) => void>(() => {});
  edgeBackHandler.current = (requestId, handled) => {
    const sheet = sheetRef.current;
    if (sheet?.id !== 'edge' || sheet.back?.requestId !== requestId) return;
    endSheet('edge', performance.now(), undefined, false, handled, handled ? 0 : -sheet.back.velocity);
  };
  const endEdge = ({ distance, velocity, cancelled }: MobilePullEnd) => {
    const sheet = sheetRef.current;
    if (sheet?.id !== 'edge') return;
    if (cancelled || !shouldDismissMobilePull(distance, velocity, sheet.drag.maximum)) {
      endSheet('edge', performance.now(), distance, true); return;
    }
    if (!nativeInteractiveRef.current) { endSheet('edge', performance.now(), distance, false, false, -velocity); return; }
    // Native menus and sidebar previews consume Escape before the conversation.
    // Hold this visible pose for the bridge's reply instead of closing two layers.
    cancelSheetFrame(); paintSheet(sheet.drag.height, sheet.drag.maximum);
    const requestId = randomToken();
    sheet.back = { requestId, velocity };
    frameRef.current?.contentWindow?.postMessage({ ...NATIVE_ENVELOPE, type: 'back', token: panelTokenRef.current, sessionId: preparedSessionId, requestId }, window.location.origin);
  };
  const cancelSheetGesture = useRef(() => {});
  cancelSheetGesture.current = () => { const sheet = sheetRef.current; if (sheet) endSheet(sheet.id, performance.now(), undefined, true); };
  useEffect(() => { cancelSheetGesture.current(); }, [viewport?.width]);
  sheetGestureHandler.current = gesture => {
    const id = `composer:${gesture.gestureId}`;
    if (gesture.phase === 'start') { if (beginSheet(id, gesture.y, gesture.time)) acknowledgeMobileGesture(); }
    else if (gesture.phase === 'move') moveSheet(id, gesture.y, gesture.time);
    else endSheet(id, gesture.time, gesture.y, gesture.phase === 'cancel');
  };
  // Annotating hides the split column; returning from it re-opens the column. Elsewhere annotation leaves this alone.
  const splitAnnotating = wideNote && Boolean(annotating);
  useEffect(() => {
    if (!opened || !target || splitAnnotating || preparedTargetRef.current !== target || openedSessionRef.current !== preparedSessionId) return;
    changePresentation(windowLayout ? 'window' : 'embedded');
    // The explicit expand is a one-shot intent. Re-running this effect after
    // delivering it must not issue a collapse (or consume it in window layout).
    const action = openedConversationAction({
      windowLayout, wideNote, noteId: target.noteId, expandRequestId, sentExpandRequest: sentExpandRequest.current,
    });
    if (action === 'expand') {
      if (expandRequestId) sentExpandRequest.current = expandRequestId;
      changePresentation('expand');
    } else if (action === 'collapse') changePresentation('collapse', presentationViewRef.current !== 'preview', false);
  }, [opened, windowLayout, wideNote, splitAnnotating, changePresentation, identityKey, target, expandRequestId]);
  useEffect(() => {
    if (opened && target && preparedTargetRef.current === target && openedSessionRef.current === preparedSessionId
      && presentationOwnerRef.current?.token === panelTokenRef.current && presentationOwnerRef.current.sessionId === preparedSessionId
      && nativePresentation.view === 'expanded' && expandRequestId && sentExpandRequest.current === expandRequestId) {
      setSettledExpandRequest(expandRequestId);
    }
  }, [opened, target, preparedSessionId, nativePresentation, expandRequestId]);
  useEffect(() => {
    const enter = () => { if (!windowLayout && !isWideNoteLayout() && !expandingByRequest) changePresentation('collapse', true, false); };
    window.addEventListener('worka-note-open', enter);
    return () => window.removeEventListener('worka-note-open', enter);
  }, [changePresentation, expandingByRequest, windowLayout]);
  const wasWideNote = useRef(false);
  useLayoutEffect(() => {
    if (wasWideNote.current && !wideNote && !noteOpen && !windowLayout && !expandingByRequest) {
      if (!focusRequestId && frameRef.current && document.activeElement === frameRef.current) {
        try { (frameRef.current.contentDocument?.activeElement as HTMLElement | null)?.blur?.(); } catch {}
        frameRef.current.blur();
      }
      presentationViewRef.current = 'preview';
      setPresentation(current => current.view === 'preview' ? current : { ...current, view: 'preview', expandSource: undefined });
      changePresentation('collapse', false, false);
    }
    wasWideNote.current = wideNote;
  }, [wideNote, noteOpen, windowLayout, expandingByRequest, focusRequestId, changePresentation]);
  const sentReminderRequest = useRef<string | undefined>(undefined);
  useEffect(() => {
    const deliver = () => {
      if (!home || !reminderRequest || reminderRequest.sessionId !== preparedSessionId
        || sentReminderRequest.current === reminderRequest.requestId || !recommendationReady || historyPending || loading
        || !nativePresentation.hasMessages || document.visibilityState === 'hidden'
        || annotating || switcherOpen || hasEscapeLayerAbove(escapeLayer.conversation)) return;
      // Already reading/typing needs no second reminder; defer delivery until Home returns to idle preview.
      if (windowLayout || (nativePresentation.view !== 'preview' && !(nativePresentation.view === 'peek' && Boolean(nativePresentation.reminder))) || nativePresentation.composerFocused) return;
      sentReminderRequest.current = reminderRequest.requestId;
      frameRef.current?.contentWindow?.postMessage({ ...NATIVE_ENVELOPE, type: 'presentation',
        token: panelTokenRef.current, sessionId: preparedSessionId, action: 'remind', requestId: reminderRequest.requestId }, window.location.origin);
    };
    deliver();
    document.addEventListener('visibilitychange', deliver);
    document.addEventListener('pointerup', deliver);
    document.addEventListener('keyup', deliver);
    return () => {
      document.removeEventListener('visibilitychange', deliver);
      document.removeEventListener('pointerup', deliver);
      document.removeEventListener('keyup', deliver);
    };
  }, [home, reminderRequest, preparedSessionId, recommendationReady, historyPending, loading,
    nativePresentation.hasMessages, nativePresentation.view, nativePresentation.reminder, nativePresentation.composerFocused,
    annotating, switcherOpen, windowLayout, frameKey]);
  useEffect(() => {
    if (!recommendationReady || !nativePresentation.reminder || nativePresentation.view !== 'peek') return;
    if (!home || !reminderRequest) {
      if (preparedSessionId) {
        frameRef.current?.contentWindow?.postMessage({ ...NATIVE_ENVELOPE, type: 'presentation',
          token: panelTokenRef.current, sessionId: preparedSessionId, action: 'clear-reminder' }, window.location.origin);
      } else {
        changePresentation('collapse', true, false);
      }
    }
  }, [home, reminderRequest, preparedSessionId, recommendationReady, nativePresentation.reminder, nativePresentation.view, changePresentation]);
  const changeLayout = useCallback(() => {
    if (wideNote) return;
    const next = !windowLayoutRef.current;
    windowLayoutRef.current = next;
    setWindowLayout(next);
    changePresentation(next ? 'window' : 'embedded');
  }, [wideNote, changePresentation]);
  const requestBack = useCallback(() => {
    if (activeRightbar?.shown && preparedSessionId && nativeInteractiveRef.current) {
      frameRef.current?.contentWindow?.postMessage({ ...NATIVE_ENVELOPE, type: 'back', token: panelTokenRef.current, sessionId: preparedSessionId, requestId: randomToken() }, window.location.origin);
    } else if (windowLayoutRef.current) changeLayout();
    else closeOverlayConversation();
  }, [activeRightbar?.shown, preparedSessionId, changeLayout, closeOverlayConversation]);
  const requestDesktop = useCallback(() => {
    if (windowLayoutRef.current) changeLayout();
    // A desktop return is one action, including an eventual native collapse receipt.
    // Keep the composer/draft alive without taking the ordinary return-to-origin path.
    presentationViewRef.current = 'preview';
    setPresentation(current => current.view === 'preview' ? current : { ...current, view: 'preview' });
    changePresentation('collapse');
  }, [changeLayout, changePresentation]);
  useEscapeBack(
    Boolean(target) && (!wideNote || splitPreview) && (windowLayout || presentation.view !== 'preview' || Boolean(returnToHome)),
    escapeLayer.conversation, requestBack, undefined, requestDesktop, activeRightbar?.shown,
  );

  const sendInit = useCallback(() => {
    const frame = frameRef.current;
    const session = preparedSessionId;
    if (!frame?.contentWindow || closingHandoffRef.current || !session || !target || preparedTargetRef.current !== target || openedSessionRef.current === session) return;
    const initialExpanded = presentationViewRef.current === 'expanded' || openedConversationAction({
      windowLayout, wideNote: wideNote && !annotating, noteId: boundNoteId, expandRequestId, sentExpandRequest: sentExpandRequest.current,
    }) === 'expand';
    const chrome = sendChrome.current?.();
    const init = {
      connectionId: client.transport.connectionId,
      recovery: Boolean(client.getContentIdentity() && sessionDesktopId),
      token: panelTokenRef.current,
      historyRevealAfter: 0,
      layout: windowLayout ? 'window' : 'embedded',
      ...(initialExpanded ? { expanded: true } : {}),
      sessionId: session,
      home: Boolean(home),
      desktopId: sessionDesktopId,
      noteId: boundNoteId,
      surfaceId: boundNoteId ? `note:${boundNoteId}` : `desktop:${sessionDesktopId ?? 'default'}`,
      ...(target.parentSessionId && target.sessionId === session ? { parentSessionId: target.parentSessionId } : {}),
      ...(target.childId && target.sessionId === session ? { childId: target.childId } : {}),
      // Placed in the composer once the session opens; never sent.
      ...(target.prefill ? { prefill: target.prefill } : {}),
      ...(chrome ? { chrome } : {}),
    };
    nativeSelection.current = session;
    frame.contentWindow.postMessage(
      {
        ...NATIVE_ENVELOPE,
        type: "init",
        ...init,
      },
      window.location.origin,
    );
    if (chrome) frame.contentWindow.postMessage({ ...NATIVE_ENVELOPE, type: 'composer-chrome', token: panelTokenRef.current, sessionId: session, chrome }, window.location.origin);
  }, [preparedBinding, target, expandRequestId, home, windowLayout, wideNote, annotating, boundNoteId]);

  const lastLinkCatalogRef = useRef<{ token: string; sessionId: string; payload: ReturnType<typeof markdownLinkCatalog> } | undefined>(undefined);
  const lastCreatedNotesRef = useRef<{ token: string; sessionId: string; notes: ReturnType<typeof createdNoteEntries> } | undefined>(undefined);
  const lastHandoffSessionsRef = useRef<{ token: string; sessionId: string; home: boolean; sessions: unknown[] } | undefined>(undefined);
  const lastHomeInteractionsRef = useRef<{ token: string; sessionId: string; sessions: unknown[] } | undefined>(undefined);
  const lastReplyQuotesRef = useRef<{ token: string; sessionId: string; quotes: unknown[] } | undefined>(undefined);
  const [loadingAckKey, setLoadingAckKey] = useState<string>();
  const resetPublishedFrameState = useCallback(() => {
    lastLinkCatalogRef.current = undefined;
    lastCreatedNotesRef.current = undefined;
    lastHandoffSessionsRef.current = undefined;
    lastHomeInteractionsRef.current = undefined;
    lastReplyQuotesRef.current = undefined;
  }, []);
  useEffect(() => {
    if (!opened) resetPublishedFrameState();
  }, [opened, resetPublishedFrameState]);

  const rebindNativeFrame = useCallback(() => {
    identityMotion.current?.rebindNativeFrame?.();
    setFrameReady(true);
    cancelSheetGesture.current();
    resetPublishedFrameState();
    if (!preparedSessionId || !target || preparedTargetRef.current !== target) return;
    // A load or ready belongs to the native page's lifetime, not the session's.
    // Its new document/listener can have lost the binding while the host still
    // remembers this session as open. Repeated init is acknowledged idempotently.
    nativeInteractiveRef.current = false; clearFocusedReveal();
    openedSessionRef.current = undefined;
    setLoadingAckKey(undefined);
    setOpened(false);
    setFailure(null);
    sendInit();
  }, [preparedBinding, target, sendInit, clearFocusedReveal]);

  useEffect(() => {
    if (!opened || !preparedSessionId || !sessionDesktopId) return;
    const publish = () => {
      const payload = markdownLinkCatalog(notes ?? [], sessions ?? [], sessionDesktopId,
        readNotePaletteTheme(getComputedStyle(document.documentElement)), connections);
      const token = panelTokenRef.current;
      const prev = lastLinkCatalogRef.current;
      if (prev && prev.token === token && prev.sessionId === preparedSessionId && equal(prev.payload, payload)) return;
      lastLinkCatalogRef.current = { token, sessionId: preparedSessionId, payload };
      frameRef.current?.contentWindow?.postMessage({ ...NATIVE_ENVELOPE, type: 'note-link-catalog', token,
        sessionId: preparedSessionId, ...payload }, window.location.origin);
    };
    publish();
    const rootThemeKey = () => `${document.documentElement.dataset.theme ?? ''}|${document.documentElement.style.cssText.replace(/--worka-[^;]+;?/g, '').trim()}`;
    let lastRootTheme = rootThemeKey();
    const observer = new MutationObserver(() => {
      const next = rootThemeKey();
      if (next === lastRootTheme) return;
      lastRootTheme = next;
      publish();
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style'] });
    return () => observer.disconnect();
  }, [opened, openedRevision, preparedSessionId, sessionDesktopId, notes, sessions, connections, frameKey]);

  useEffect(() => {
    if (!opened || !preparedSessionId || !sessionDesktopId) return;
    const publish = () => {
      const entries = createdNoteEntries(notes ?? [], sessionDesktopId, preparedSessionId, getComputedStyle(document.documentElement));
      const token = panelTokenRef.current;
      const prev = lastCreatedNotesRef.current;
      if (prev && prev.token === token && prev.sessionId === preparedSessionId && equal(prev.notes, entries)) return;
      lastCreatedNotesRef.current = { token, sessionId: preparedSessionId, notes: entries };
      frameRef.current?.contentWindow?.postMessage({ ...NATIVE_ENVELOPE,
        type: 'created-notes', token, sessionId: preparedSessionId,
        notes: entries,
      }, window.location.origin);
    };
    publish();
    const rootThemeKey = () => `${document.documentElement.dataset.theme ?? ''}|${document.documentElement.style.cssText.replace(/--worka-[^;]+;?/g, '').trim()}`;
    let lastRootTheme = rootThemeKey();
    const observer = new MutationObserver(() => {
      const next = rootThemeKey();
      if (next === lastRootTheme) return;
      lastRootTheme = next;
      publish();
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style'] });
    return () => observer.disconnect();
  }, [opened, openedRevision, preparedSessionId, target, sessionDesktopId, notes, frameKey]);

  // The dock and the face share activity facts; tag colours are added only when publishing.
  const homeHandoffs = useMemo(() => {
    const desktopNoteIds = home && sessionDesktopId
      ? new Set((notes ?? []).filter(item => !item.desktopId || item.desktopId === sessionDesktopId).map(item => item.id))
      : undefined;
    const desktopSessions = home && preparedSessionId && sessionDesktopId
      ? (sessions ?? []).filter(session => (session.desktopId === sessionDesktopId || !session.desktopId && Boolean(session.noteId && desktopNoteIds?.has(session.noteId))) && session.id !== preparedSessionId) : [];
    const sessionById = new Map(desktopSessions.map(session => [session.id, session]));
    const entries = desktopSessions.map(source => {
      const continued = source.continuedFromSessionId ? sessionById.get(source.continuedFromSessionId) : undefined;
      const conversation = source.conversationId ? sessionById.get(source.conversationId) : undefined;
      const connection = Boolean(source.skillConnectionId ?? continued?.skillConnectionId ?? conversation?.skillConnectionId);
      const parsedAt = Date.parse(source.updatedAt ?? source.createdAt ?? '');
      return {
        source, id: source.id,
        ...(source.paletteId ? { paletteId: source.paletteId } : {}),
        ...(source.parentId ? { parentId: source.parentId } : {}),
        ...(source.conversationId ? { conversationId: source.conversationId } : {}),
        ...(source.continuedFromSessionId ? { continuedFromSessionId: source.continuedFromSessionId } : {}),
        ...(connection ? { connection: true } : {}),
        ...(Number.isFinite(parsedAt) ? { updatedAt: parsedAt } : {}),
        title: source.title ?? ui('新对话'),
        status: homeHandoffStatus(source, source.homeAttentionPending || interactions?.some(item => item.sessionId === source.id && (!item.status || item.status === 'pending'))),
      };
    });
    return { entries, attention: homeSessionActivityTargets(entries).length > 0 };
  }, [home, preparedSessionId, sessionDesktopId, notes, sessions, interactions, locale]);
  useEffect(() => {
    if (!opened || !preparedSessionId || !sessionDesktopId) return;
    const publish = () => {
      const desktopSessions = homeHandoffs.entries.map(entry => entry.source);
      const theme = desktopSessions.length ? readNotePaletteTheme(getComputedStyle(document.documentElement)) : undefined;
      const handoffTag = theme ? homeHandoffTagResolver(notes ?? [], desktopSessions, sessionDesktopId, theme, connections) : undefined;
      const projected = homeHandoffs.entries.map(({ source, ...entry }) => {
        const noteTag = handoffTag?.(source);
        return {
          ...entry,
          ...(noteTag ? { note: noteTag } : {}),
          title: source.title ?? noteTag?.title ?? entry.title,
        };
      });
      const token = panelTokenRef.current;
      const isHome = Boolean(home);
      const prev = lastHandoffSessionsRef.current;
      if (prev && prev.token === token && prev.sessionId === preparedSessionId && prev.home === isHome && equal(prev.sessions, projected)) return;
      lastHandoffSessionsRef.current = { token, sessionId: preparedSessionId, home: isHome, sessions: projected };
      frameRef.current?.contentWindow?.postMessage({ ...NATIVE_ENVELOPE, type: 'home-handoff-sessions', token, sessionId: preparedSessionId, home: isHome,
        sessions: projected,
      }, window.location.origin);
    };
    publish();
    if (!home) return;
    const rootThemeKey = () => `${document.documentElement.dataset.theme ?? ''}|${document.documentElement.style.cssText.replace(/--worka-[^;]+;?/g, '').trim()}`;
    let lastRootTheme = rootThemeKey();
    const observer = new MutationObserver(() => {
      const next = rootThemeKey();
      if (next === lastRootTheme) return;
      lastRootTheme = next;
      publish();
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style'] });
    return () => observer.disconnect();
  }, [opened, openedRevision, preparedSessionId, sessionDesktopId, notes, connections, homeHandoffs, home, frameKey]);

  useEffect(() => {
    if (!opened || !preparedSessionId) return;
    const projected = home ? (sessions ?? []).filter(session => session.desktopId === sessionDesktopId && session.homeAttentionSessionId === preparedSessionId && (session.homeAttentionNativePending || session.homeAttentionNativeLinkOnly))
      .map(session => {
        const createdAt = interactions?.find(item => item.sessionId === session.id && item.notificationOwner === 'home')?.createdAt;
        return { id: session.id, ...(session.homeAttentionNativeLinkOnly ? { linkOnly: true } : {}), ...(createdAt === undefined ? {} : { createdAt }) };
      }) : [];
    const token = panelTokenRef.current;
    const prev = lastHomeInteractionsRef.current;
    if (prev && prev.token === token && prev.sessionId === preparedSessionId && equal(prev.sessions, projected)) return;
    lastHomeInteractionsRef.current = { token, sessionId: preparedSessionId, sessions: projected };
    frameRef.current?.contentWindow?.postMessage({ ...NATIVE_ENVELOPE, type: 'home-interactions', token, sessionId: preparedSessionId,
      sessions: projected,
    }, window.location.origin);
  }, [opened, openedRevision, preparedSessionId, sessionDesktopId, sessions, interactions, home, frameKey]);

  useEffect(() => {
    if (!opened || !home || !preparedSessionId || !sessionDesktopId) return;
    let alive = true;
    const desktopId = sessionDesktopId, sessionId = preparedSessionId;
    const sync = () => {
      void client.rpc('conversation.reference.replies', { desktopId, sessionId }).then(quotes => {
        if (!alive || !Array.isArray(quotes)) return;
        const token = panelTokenRef.current;
        const prev = lastReplyQuotesRef.current;
        if (prev && prev.token === token && prev.sessionId === sessionId && equal(prev.quotes, quotes)) return;
        lastReplyQuotesRef.current = { token, sessionId, quotes };
        frameRef.current?.contentWindow?.postMessage({ ...NATIVE_ENVELOPE, type: 'home-reply-quotes', token, sessionId, quotes }, window.location.origin);
      }).catch(() => {});
    };
    sync();
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ desktopId?: string; sessionId?: string }>).detail;
      if (!detail || (detail.desktopId === desktopId && detail.sessionId === sessionId)) sync();
    };
    window.addEventListener(REFERENCES_CHANGED, onChanged);
    return () => { alive = false; window.removeEventListener(REFERENCES_CHANGED, onChanged); };
  }, [opened, openedRevision, home, preparedSessionId, sessionDesktopId, client, frameKey]);

  const publishHomeForms = useCallback((forms: readonly import('../home-interactions-contract').HomeHostForm[]) => {
    if (!opened || !preparedSessionId || !home) return;
    frameRef.current?.contentWindow?.postMessage({ ...NATIVE_ENVELOPE, type: 'home-host-forms', token: panelTokenRef.current, sessionId: preparedSessionId, forms }, window.location.origin);
  }, [opened, preparedSessionId, home, frameKey]);

  const prepareInitialSession = useCallback(async (nextTarget: ConversationTarget, retrySessionId?: SessionId) => {
    const serial = ++prepareSerial.current;
    prepareAbort.current?.abort();
    const controller = new AbortController();
    prepareAbort.current = controller;
    const deadline = window.setTimeout(() => controller.abort(new Error(ui("准备对话超时，请重试"))), 30_000);
    // A paint receipt belongs to the uninterrupted selection of this session.
    setPresentedSessionId(current => nextTarget.sessionId === current ? current : undefined);
    panelTokenRef.current = randomToken();
    holdNativeTag(frameRef.current); setTagReady(false);
    nativeInteractiveRef.current = false; cancelSheetGesture.current(); clearFocusedReveal();
    openedSessionRef.current = undefined;
    setOpened(false);
    setPreparing(true);
    setFailure(null);
    setPreparedBinding(undefined);
    // A failed newer target must never retry the session from the old panel.
    setSessionId(retrySessionId ?? nextTarget.sessionId);
    preparedTargetRef.current = null;
    try {
      // A response can be lost after creation succeeds. Keep the same creation
      // identity on retry so opening a new conversation cannot create duplicates.
      if (creationRequest.current?.target !== nextTarget) creationRequest.current = { target: nextTarget, id: nextTarget.creationRequestId ?? randomToken() };
      const canCreate = !nextTarget.sessionId && !nextTarget.parentSessionId && !nextTarget.childId && (!nextTarget.noteId || nextTarget.newSession === true);
      const input = prepareInput({ ...nextTarget, creationRequestId: nextTarget.creationRequestId ?? (canCreate ? creationRequest.current.id : undefined) }, client.transport.cwd);
      const prewarmedHome = home && !retrySessionId && !nextTarget.noteId && !nextTarget.parentSessionId && !nextTarget.childId && client === defaultWorkbenchClient
        ? consumeOwnerOpeningHomeSession(nextTarget.desktopId, nextTarget.sessionId)
        : undefined;
      const prepared: SessionPrepareResult = prewarmedHome
        ? {
            sessionId: asSessionId(prewarmedHome.sessionId)!,
            desktopId: prewarmedHome.desktopId,
            paletteId: isNotePalette(prewarmedHome.paletteId) ? prewarmedHome.paletteId : undefined,
            historyUnavailable: prewarmedHome.historyUnavailable === true,
          }
        : await prepareSession(client.rpc, retrySessionId && retrySessionId !== nextTarget.sessionId
            ? { ...input, creationRequestId: undefined, sessionId: retrySessionId, parentSessionId: undefined, childId: undefined }
            : input, controller.signal);
      if (serial !== prepareSerial.current) return;
      setSessionId(prepared.sessionId);
      setPreparedBinding({ ...prepared, generation: serial });
      preparedTargetRef.current = nextTarget;
    } catch (cause) {
      if (serial !== prepareSerial.current) return;
      fail(controller.signal.aborted
        ? { message: describeError(controller.signal.reason), retryable: true }
        : preparationFailure(cause), cause);
    } finally {
      window.clearTimeout(deadline);
      if (prepareAbort.current === controller) prepareAbort.current = undefined;
      if (serial === prepareSerial.current) setPreparing(false);
    }
  }, []);

  useEffect(() => {
    setRecoveryAttempts(0);
    retryingRef.current = false;
    if (target) void prepareInitialSession(target);
    return () => { retrySerial.current++; prepareSerial.current += 1; prepareAbort.current?.abort(); };
  }, [prepareInitialSession, target]);

  // Loading the native page (including its assets) has its own bounded budget.
  // Do not spend the session handshake budget before load/ready can receive init.
  // Preparation runs in parallel and retains its independent RPC deadline.
  useEffect(() => {
    if (!target || !shouldMountFrame || frameReady || opened || failure) return;
    let active = true;
    const timer = window.setTimeout(() => {
      if (active) fail({ message: ui("对话页面加载超时，请重试"), retryable: true });
    }, 60_000);
    return () => { active = false; window.clearTimeout(timer); };
  }, [target, shouldMountFrame, frameReady, opened, failure, frameKey]);

  // The input may be ready before history. Only wait for the separate
  // transcript commit if it is visible or the recovery handoff needs it.
  const waitingForHistory = opened && historyPending && (presentation.view !== 'preview' || windowLayout || Boolean(onRecoveryBlocked));
  const bridgeLoading = Boolean(preparedBinding && loadingAckKey === `${panelTokenRef.current}:${preparedBinding.sessionId}`);
  useEffect(() => {
    if (!target || preparedTargetRef.current !== target || !preparedBinding || !frameReady || closingHandoff || failure || ((opened || bridgeLoading) && !waitingForHistory)) return;
    let active = true;
    const timer = window.setTimeout(() => {
      if (!active) return;
      if (waitingForHistory) {
        nativeReloadBinding.current = { sessionId: preparedBinding.sessionId, token: panelTokenRef.current };
        fail({ message: ui("对话历史加载超时，请重试"), retryable: false, historyTimeout: true });
      } else fail({ message: ui("对话连接超时"), retryable: true });
    }, 15_000);
    return () => { active = false; window.clearTimeout(timer); };
  }, [target, preparedBinding, frameReady, closingHandoff, opened, bridgeLoading, waitingForHistory, failure, frameKey]);

  useEffect(() => {
    if (frameReady && preparedSessionId && !closingHandoff) sendInit();
  }, [frameReady, preparedSessionId, closingHandoff, sendInit]);

  useEffect(() => {
    if (!failure?.historyTimeout || historyPending || !opened) return;
    nativeReloadBinding.current = undefined;
    setFailure(null);
  }, [failure, historyPending, opened]);

  const sentFocusRequest = useRef<string | undefined>(undefined);
  const sendRequestedFocus = useRef<() => void>(() => {});
  sendRequestedFocus.current = () => {
    if (!focusRequestId || sentFocusRequest.current === focusRequestId || !target || !opened || !preparedSessionId
      || preparedTargetRef.current !== target || openedSessionRef.current !== preparedSessionId || (switchInput && !switchInput.transferReady)) return;
    sentFocusRequest.current = focusRequestId;
    frameRef.current?.contentWindow?.postMessage({ ...NATIVE_ENVELOPE, type: 'composer-focus',
      token: panelTokenRef.current, sessionId: preparedSessionId, target: 'draft', requestId: focusRequestId, ...(focusText ? { text: focusText } : {}) }, window.location.origin);
  };
  useEffect(() => { sendRequestedFocus.current(); }, [focusRequestId, focusText, target, opened, preparedSessionId, switchInput]);
  useEffect(() => switchInput?.watch(() => sendRequestedFocus.current()), [switchInput]);
  const bufferFlight = useRef<{ owner: string; requestId: string; text: string; fileIds: string[]; actions: BufferedNavigationAction[]; sessionId: string } | undefined>(undefined);
  const bufferNavigation = useRef(new Map<string, { owner: string; sessionId: string; total: number }>());
  const bufferTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const sendSwitchBufferRef = useRef<() => void>(() => {});
  sendSwitchBufferRef.current = () => {
    if (!switchInput?.active || !switchInput.transferReady) return;
    // Keep one snapshot in flight. Edits made while it is awaiting the native
    // acknowledgement are sent after that exact snapshot has been reconciled.
    if (bufferFlight.current) return;
    clearTimeout(bufferTimer.current);
    bufferTimer.current = setTimeout(() => onSwitchInputError?.(() => { bufferFlight.current = undefined; sendSwitchBufferRef.current(); }), 3000);
    if (!target || !opened || !preparedSessionId || preparedTargetRef.current !== target || openedSessionRef.current !== preparedSessionId) return;
    const value = switchInput.snapshot(inputKey, () => sendSwitchBufferRef.current());
    if (!value) return;
    bufferFlight.current = { owner: inputKey, requestId: value.requestId, text: value.text, fileIds: value.files.map(item => item.id), actions: value.actions, sessionId: preparedSessionId };
    frameRef.current?.contentWindow?.postMessage({ ...NATIVE_ENVELOPE, type: 'composer-buffer', token: panelTokenRef.current,
      sessionId: preparedSessionId, requestId: value.requestId, text: value.text, files: value.files }, window.location.origin);
  };
  useEffect(() => { sendSwitchBufferRef.current(); }, [switchInput, target, opened, preparedSessionId]);
  useEffect(() => switchInput?.watch(() => sendSwitchBufferRef.current()), [switchInput]);
  useEffect(() => switchInput?.watchDeferred((owner, files) => {
    const retryOwner = () => { if (switchInput.isCurrent(owner)) sendSwitchBufferRef.current(); };
    onSwitchInputError?.(retryOwner, { text: '', files }, undefined, () => switchInput.clearDeferredFiles(owner, files));
  }), [switchInput, onSwitchInputError]);
  useEffect(() => () => { clearTimeout(bufferTimer.current); bufferFlight.current = undefined; }, [target]);
  const [composerIdle, setComposerIdle] = useState(false);
  const composerHadDraftRef = useRef(false);
  useEffect(() => { setComposerIdle(false); }, [target, frameKey]);
  useEffect(() => { composerHadDraftRef.current = false; }, [frameKey]);
  const exposureTrackerRef = useRef<RecommendationExposureTracker | null>(null);
  if (!exposureTrackerRef.current && typeof document !== 'undefined') {
    exposureTrackerRef.current = new RecommendationExposureTracker({
      onShown: shown => {
        void client.rpc('suggestion.shown', {
          desktopId: shown.desktopId, sessionId: shown.sessionId, candidateId: shown.id, token: shown.token,
        }).catch(() => {});
      },
      onPassiveIgnore: ignored => {
        void client.rpc('suggestion.dismiss', {
          desktopId: ignored.desktopId, sessionId: ignored.sessionId, candidateId: ignored.id, token: ignored.token,
        }).catch(() => {});
      },
    }, {
      now: () => Date.now(),
      isVisible: () => document.visibilityState === 'visible',
      isFocused: () => {
        if (document.hasFocus()) return true;
        try { return Boolean(frameRef.current?.contentDocument?.hasFocus()); } catch { return false; }
      },
      setInterval: (fn, ms) => window.setInterval(fn, ms),
      clearInterval: id => window.clearInterval(id as number),
    });
  }
  useEffect(() => {
    const tracker = exposureTrackerRef.current;
    if (!tracker) return;
    const onActivity = () => tracker.noteUserActivity();
    const onVisibility = () => tracker.noteVisibilityChange();
    const events = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'focus'] as const;
    for (const ev of events) window.addEventListener(ev, onActivity, { passive: true, capture: true });
    document.addEventListener('visibilitychange', onVisibility);
    let boundFrameWin: Window | null = null;
    const bindFrame = () => {
      let win: Window | null = null;
      try {
        win = frameRef.current?.contentWindow ?? null;
        if (win) void win.document;
      } catch { win = null; }
      if (win === boundFrameWin) return;
      if (boundFrameWin) {
        for (const ev of events) boundFrameWin.removeEventListener(ev, onActivity, true);
      }
      boundFrameWin = win;
      if (boundFrameWin) {
        for (const ev of events) boundFrameWin.addEventListener(ev, onActivity, { passive: true, capture: true });
      }
    };
    const frame = frameRef.current;
    frame?.addEventListener('load', bindFrame);
    bindFrame();
    return () => {
      frame?.removeEventListener('load', bindFrame);
      for (const ev of events) window.removeEventListener(ev, onActivity, true);
      document.removeEventListener('visibilitychange', onVisibility);
      if (boundFrameWin) {
        for (const ev of events) boundFrameWin.removeEventListener(ev, onActivity, true);
      }
    };
  }, [frameKey, hasMountedFrame]);
  useEffect(() => () => exposureTrackerRef.current?.dispose(), []);
  const queuedCandidateRendered = Boolean(
    candidate
    && candidate.id.startsWith('suggestion:queue:')
    && opened
    && !loading
    && !annotating
    && composerIdle
    && closedStatus?.state !== 'working'
    && closedStatus?.state !== 'needs-you'
    && (!mascotEnabled || mascotCandidate || presentation.view === 'expanded'),
  );
  useEffect(() => {
    exposureTrackerRef.current?.sync(candidate, queuedCandidateRendered);
  }, [candidate, queuedCandidateRendered]);
  useEffect(() => {
    onIdleChange?.(!target ? !hasMountedFrame || composerIdle : opened && !preparing && !error && composerIdle
      && !presentation.composerFocused && presentation.composerOverlayHeight === 0 && presentation.view === 'preview' && !windowLayout && !annotating);
  }, [target, hasMountedFrame, opened, preparing, error, composerIdle, presentation.composerFocused, presentation.composerOverlayHeight, presentation.view, windowLayout, annotating, onIdleChange]);
  useEffect(() => connectionExit?.register({
    resume() {
      if (preparedSessionId) frameRef.current?.contentWindow?.postMessage({ ...NATIVE_ENVELOPE, type: 'resume', token: panelTokenRef.current,
        sessionId: preparedSessionId, connectionId: client.transport.connectionId }, location.origin);
    },
    async checkpoint() {
      if (!frameRef.current) return;
      if (!preparedSessionId || !opened) {
        if (!boundNativeSession.current || !composerHadDraftRef.current) return;
        throw new Error(ui("对话正在切换或重连，已有草稿已保留；请稍后再切换电脑"));
      }
      await checkpointNativeDraft(frameRef.current, preparedSessionId, panelTokenRef.current, client.transport.connectionId);
    },
  }), [connectionExit, client, preparedSessionId, opened, draftEmpty, frameKey]);

  // The request of the way in being pointed at: the box shows it as its hint, so a chip is understood before it is used.
  const [preview, setPreview] = useState<string>();
  const [imagePreview, setImagePreview] = useState<{ src: string; alt: string; images?: readonly { src: string; alt?: string }[]; index?: number }>();
  useEffect(() => { setImagePreview(undefined); }, [preparedSessionId, target]);
  useLayoutEffect(() => {
    try {
      const root = nativeFrame?.contentDocument?.documentElement;
      if (!root) return;
      root.toggleAttribute('data-worka-split', wideNote);
      root.toggleAttribute('data-worka-split-preview', splitPreview);
      return () => {
        root.removeAttribute('data-worka-split');
        root.removeAttribute('data-worka-split-preview');
      };
    } catch { /* A remote or navigating page will synchronize on its next load. */ }
  }, [nativeFrame, frameKey, opened, wideNote, splitPreview]);

  useEffect(() => {
    const controller = new AbortController();
    const unregister = registerReplyOriginResolver((request, signal) => {
      if (!opened || !target || request.desktopId !== sessionDesktopId || request.sessionId !== preparedSessionId || !frameRef.current) return;
      const linked = AbortSignal.any([signal, controller.signal]);
      return frameReplyOrigin(frameRef.current, panelTokenRef.current, request, linked);
    });
    return () => { controller.abort(); unregister(); };
  }, [opened, target, sessionDesktopId, preparedSessionId, frameKey]);

  const committedPresentationRef = useRef(nativePresentation);
  committedPresentationRef.current = nativePresentation;
  const presentedSessionIdRef = useRef(presentedSessionId);
  presentedSessionIdRef.current = presentedSessionId;

  const applyPresentationMessage = (message: NativeMessage, commit: (fn: () => void) => void = fn => fn()) => {
    if (!target || message.token !== panelTokenRef.current) return false;
    if (message.sessionId !== preparedSessionId || !['preview', 'peek', 'expanded'].includes(String(message.view))
      || typeof message.hasMessages !== 'boolean' || typeof message.composerHeight !== 'number'
      || !Number.isFinite(message.composerHeight) || message.composerHeight < 0) return false;
    const willPresentSession = message.historySessionId === preparedSessionId;
    // Presentation messages can be queued before Esc but arrive after the
    // host has already collapsed. Keep the requested preview until native
    // acknowledges it, unless the user actually focused the live editor.
    const frame = frameRef.current;
    const active = document.activeElement === frame ? frame?.contentDocument?.activeElement : null;
    const liveFocus = message.expandSource === 'focus' && Boolean(active?.closest('[data-conversation-region="composer"]'));
    const staleExpanded = pendingCollapseRef.current && message.view === 'expanded' && !liveFocus;
    const next = { view: (staleExpanded ? 'preview' : message.view) as ConversationView, reminder: typeof message.reminder === 'string' ? message.reminder : undefined, hasMessages: message.hasMessages, canScrollToBottom: message.canScrollToBottom === true, composerHeight: message.composerHeight, composerFocused: message.composerFocused === true,
      expandSource: message.expandSource === 'focus' ? 'focus' as const : message.expandSource === 'expand' ? 'expand' as const : undefined,
      composerCardHeight: typeof message.composerCardHeight === 'number' && Number.isFinite(message.composerCardHeight) && message.composerCardHeight >= 0 ? message.composerCardHeight : message.composerHeight,
      composerCardBottom: typeof message.composerCardBottom === 'number' && Number.isFinite(message.composerCardBottom) && message.composerCardBottom >= 0 ? message.composerCardBottom : 0,
      mascotCandidateWidth: typeof message.mascotCandidateWidth === 'number' && Number.isFinite(message.mascotCandidateWidth) && message.mascotCandidateWidth > 0 ? Math.min(MASCOT_COMPOSER_WIDTH.expanded, message.mascotCandidateWidth) : 0,
      composerOverlayHeight: typeof message.composerOverlayHeight === 'number' && Number.isFinite(message.composerOverlayHeight) && message.composerOverlayHeight >= 0 ? message.composerOverlayHeight : 0,
      mascotStackHeight: typeof message.mascotStackHeight === 'number' && Number.isFinite(message.mascotStackHeight) && message.mascotStackHeight >= 0 ? message.mascotStackHeight : 0,
      mascotStackWidth: typeof message.mascotStackWidth === 'number' && Number.isFinite(message.mascotStackWidth) && message.mascotStackWidth >= 0 ? message.mascotStackWidth : 0,
      mascotPileOpen: typeof message.mascotPileOpen === 'boolean' ? message.mascotPileOpen : undefined,
      mascotMessagesReady: message.mascotMessagesReady === true,
      mascotMessagesOpen: message.mascotMessagesOpen === true,
      mascotQuestionPending: message.mascotQuestionPending === true,
      mascotQuestionAnswerReceipt: typeof message.mascotQuestionAnswerReceipt === 'string' ? message.mascotQuestionAnswerReceipt : undefined,
      mascotMessagesReceipt: typeof message.mascotMessagesReceipt === 'string' ? message.mascotMessagesReceipt : undefined };
    // A newly bound conversation can first report preview while the previous
    // conversation was expanded. Only a collapse within this binding is a
    // user return to Home.
    const sameOwner = presentationOwnerRef.current?.token === message.token && presentationOwnerRef.current.sessionId === message.sessionId;
    const wasExpanded = sameOwner && presentationViewRef.current === 'expanded';
    presentationOwnerRef.current = { token: message.token as string, sessionId: message.sessionId as string };
    presentationViewRef.current = next.view;
    if (message.view !== 'expanded' || liveFocus) pendingCollapseRef.current = false;
    if (next.view !== 'expanded' || next.composerFocused) clearFocusedReveal();
    if (wasExpanded && next.view === 'preview' && !staleExpanded && returnToHome
      && nativeInteractiveRef.current && openedSessionRef.current === preparedSessionId) {
      commit(() => {
        if (willPresentSession) setPresentedSessionId(preparedSessionId);
        onClose();
      });
      return true;
    }
    const needsBindingAcknowledgement = !sameOwner && next.view === 'expanded';
    const sameState = (current: typeof next) => !needsBindingAcknowledgement && current.view === next.view && current.reminder === next.reminder && current.expandSource === next.expandSource && current.hasMessages === next.hasMessages && current.canScrollToBottom === next.canScrollToBottom
      && current.composerHeight === next.composerHeight && current.composerFocused === next.composerFocused
      && current.composerCardHeight === next.composerCardHeight && current.composerCardBottom === next.composerCardBottom
      && current.mascotCandidateWidth === next.mascotCandidateWidth
      && current.composerOverlayHeight === next.composerOverlayHeight
      && current.mascotStackHeight === next.mascotStackHeight && current.mascotStackWidth === next.mascotStackWidth && current.mascotPileOpen === next.mascotPileOpen
      && current.mascotMessagesReady === next.mascotMessagesReady && current.mascotMessagesReceipt === next.mascotMessagesReceipt
      && current.mascotQuestionPending === next.mascotQuestionPending && current.mascotQuestionAnswerReceipt === next.mascotQuestionAnswerReceipt
      && current.mascotMessagesOpen === next.mascotMessagesOpen;
    const sessionChanged = willPresentSession && presentedSessionIdRef.current !== preparedSessionId;
    if (!sessionChanged && sameState(committedPresentationRef.current)) return true;
    commit(() => {
      if (willPresentSession) {
        presentedSessionIdRef.current = preparedSessionId;
        setPresentedSessionId(preparedSessionId);
      }
      setPresentation(current => {
        if (sameState(current)) return current;
        committedPresentationRef.current = next;
        return next;
      });
    });
    return true;
  };
  presentationReceiverRef.current = data => {
    if (!validNativeMessage(data, 'native-to-host') || data.type !== 'presentation') return false;
    if ((data.connectionId ?? 'local') !== client.transport.connectionId) return false;
    if (flushingPresentationRef.current) return applyPresentationMessage(data as NativeMessage);
    return applyPresentationMessage(data as NativeMessage, work => {
      flushingPresentationRef.current = true;
      try {
        flushSync(work);
      } finally {
        flushingPresentationRef.current = false;
      }
    });
  };
  const messageNotesRef = useRef({ notes, onOpenReferenceNote });
  messageNotesRef.current = { notes, onOpenReferenceNote };
  useEffect(() => {
    const origin = window.location.origin;
    const handleMessage = (event: MessageEvent<unknown>) => {
      const message = messageFromEvent(event, frameRef.current, origin);
      if (!message) return;
      // Older native envelopes may predate named connections. A verified frame
      // can report a version mismatch without authorizing session operations.
      if ((message.type !== 'protocol-mismatch' || message.connectionId !== undefined)
        && (message.connectionId ?? 'local') !== client.transport.connectionId) return;
      const type = message.type;
      if (type === 'composer-buffer-result') {
        const flight = bufferFlight.current;
        if (!flight || message.token !== panelTokenRef.current || message.sessionId !== flight.sessionId || message.requestId !== flight.requestId) return;
        clearTimeout(bufferTimer.current); bufferTimer.current = undefined;
        bufferFlight.current = undefined;
        if (message.accepted !== true) {
          const acknowledged = Array.isArray(message.fileIds) ? message.fileIds.filter((id): id is string => typeof id === 'string') : [];
          switchInput?.acknowledgeFiles(flight.owner, acknowledged);
          const files = switchInput?.pendingFiles(flight.owner) ?? [];
          onSwitchInputError?.(() => sendSwitchBufferRef.current(), files.length ? { text: '', files } : undefined, undefined,
            () => switchInput?.clearPendingFiles(flight.owner, files), message.filePending === true);
          return;
        }
        const current = switchInput?.snapshot(flight.owner, () => sendSwitchBufferRef.current());
        const needsFocus = Boolean(current?.focused || flight.actions.length);
        const acknowledged = switchInput?.acknowledge(flight.owner, flight.text, flight.fileIds, flight.actions.length, needsFocus, JSON.stringify(flight.actions));
        if (acknowledged) {
          if (needsFocus) {
            bufferNavigation.current.set(flight.requestId, { owner: flight.owner, sessionId: flight.sessionId, total: flight.actions.length });
            bufferTimer.current = setTimeout(() => onSwitchInputError?.(() => sendSwitchBufferRef.current()), 3000);
          }
          if (needsFocus) frameRef.current?.contentWindow?.postMessage({ ...NATIVE_ENVELOPE, type: 'composer-buffer-focus', token: panelTokenRef.current,
            sessionId: flight.sessionId, requestId: flight.requestId, bufferOwner: flight.owner, actions: flight.actions, completed: current?.completed ?? 0,
            ...(current?.focused ? { restoreBufferedFocus: true } : {}),
            ...(typeof message.position === 'number' && current ? { start: message.position + current.start, end: message.position + current.end } : {}) }, window.location.origin);
          if (!needsFocus) frameRef.current?.contentWindow?.postMessage({ ...NATIVE_ENVELOPE, type: 'composer-buffer-release', token: panelTokenRef.current,
            sessionId: flight.sessionId, requestId: flight.requestId }, window.location.origin);
        } else {
          const deferred = switchInput?.deferred(flight.owner);
          if (deferred) onSwitchInputError?.(() => sendSwitchBufferRef.current(), deferred, () => switchInput?.clearDeferredText(flight.owner, deferred.text), () => switchInput?.clearDeferredFiles(flight.owner, deferred.files));
          else sendSwitchBufferRef.current();
        }
        return;
      }
      if (type === 'composer-buffer-navigation') {
        const requestId = typeof message.requestId === 'string' ? message.requestId : '';
        const flight = bufferNavigation.current.get(requestId);
        if (!flight || message.token !== panelTokenRef.current || message.sessionId !== flight.sessionId || typeof message.completed !== 'number') return;
        if (switchInput?.acknowledgeNavigation(flight.owner, requestId, message.completed)) {
          bufferNavigation.current.delete(requestId); clearTimeout(bufferTimer.current); bufferTimer.current = undefined;
          frameRef.current?.contentWindow?.postMessage({ ...NATIVE_ENVELOPE, type: 'composer-buffer-release', token: panelTokenRef.current,
            sessionId: flight.sessionId, requestId }, window.location.origin);
        } else if (message.completed >= flight.total) {
          const deferred = switchInput?.deferred(flight.owner);
          if (deferred) {
            const retryOwner = () => {
              if (switchInput?.isCurrent(flight.owner)) sendSwitchBufferRef.current();
            };
            onSwitchInputError?.(retryOwner, deferred, () => switchInput?.clearDeferredText(flight.owner, deferred.text),
              () => switchInput?.clearDeferredFiles(flight.owner, deferred.files));
          } else sendSwitchBufferRef.current();
        }
        return;
      }
      if (type === "protocol-mismatch") { nativeInteractiveRef.current = false; setRightbar(undefined); cancelSheetGesture.current(); clearFocusedReveal(); fail({ message: STALE_PAGE, retryable: false }); setPreparing(false); setOpened(false); return; }
      if (type === "ready") {
        if (bootFailedRef.current) return;
        if (target) {
          holdNativeTag(frameRef.current);
          if (!arrivingRef.current) releaseTag();
        }
        nativeReadyRef.current = true;
        setRightbar(undefined);
        rebindNativeFrame();
        return;
      }
      // Retained frames can finish work while hidden. They must not navigate
      // the workbench until a target is open again.
      if (!target || message.token !== panelTokenRef.current) return;
      if (type === 'recommendation-dismiss') {
        if (message.sessionId !== preparedSessionId || preparedTargetRef.current !== target || openedSessionRef.current !== preparedSessionId
          || typeof message.desktopId !== 'string' || message.desktopId !== sessionDesktopId || typeof message.candidateId !== 'string' || typeof message.candidateToken !== 'string') return;
        void client.rpc('suggestion.dismiss', { desktopId: message.desktopId, sessionId: message.sessionId as string,
          candidateId: message.candidateId, token: message.candidateToken }).catch(error => console.warn('Recommendation dismissal failed', error));
        return;
      }
      if (type === 'recovery-ready') {
        if (message.sessionId === preparedSessionId && message.accepted === true) setRecoveredSessionId(preparedSessionId);
        else if (message.sessionId === preparedSessionId && message.accepted === false && !message.requestId) onRecoveryBlocked?.();
        return;
      }
      if (type === 'page-navigate') {
        if (message.sessionId === preparedSessionId && nativeInteractiveRef.current && typeof message.href === 'string') {
          if (message.sourceCollapsed === true && rawMascotUnreadReceiptRef.current) {
            const receipt = rawMascotUnreadReceiptRef.current;
            flushSync(() => setDismissedPeekReceipt(receipt));
          }
          const navAnchor = isRecord(message.anchor)
            && typeof message.anchor.x === 'number' && Number.isFinite(message.anchor.x)
            && typeof message.anchor.y === 'number' && Number.isFinite(message.anchor.y)
            ? { x: message.anchor.x, y: message.anchor.y } : undefined;
          void noteNavigation?.openHref?.(message.href, {
            ...(navAnchor ? { anchor: navAnchor } : {}),
            sourceSessionId: message.sourceCollapsed === true ? undefined : preparedSessionId,
          }).catch(cause => console.warn('Page navigation failed', cause));
        }
        return;
      }
      if (type === 'back-result') {
        if (message.sessionId === preparedSessionId && nativeInteractiveRef.current) edgeBackHandler.current(String(message.requestId), message.handled === true);
        return;
      }
      if (type === 'sheet-gesture') {
        if (message.sessionId === preparedSessionId && nativeInteractiveRef.current && preparedTargetRef.current === target && openedSessionRef.current === preparedSessionId) {
          sheetGestureHandler.current(message as unknown as NativeSheetGesture);
        }
        return;
      }
      if (type === 'content-focus') {
        if (message.sessionId !== preparedSessionId || !nativeInteractiveRef.current || preparedTargetRef.current !== target
          || openedSessionRef.current !== preparedSessionId || windowLayout || annotatingRef.current
          || presentationViewRef.current !== 'expanded' || pendingCollapseRef.current) return;
        const panel = panelRef.current;
        if (!panel || panel.dataset.contentFocused === 'true' && !sheetRef.current) return;
        // Clip-path does not constrain Tab. Finish the visual reveal without
        // moving focus or touching the native editor/composition state.
        sheetRef.current = undefined;
        cancelSheetFrame(); setSheetHeight(undefined); setDragging(false);
        panel.style.removeProperty('--native-sheet-height'); panel.style.removeProperty('--native-sheet-progress');
        panel.dataset.contentFocused = 'true';
        revealMotion.current.focusContent(true);
        revealMotion.current.finish();
        return;
      }
      if (type === 'created-note-open') {
        if (message.sessionId !== preparedSessionId) return;
        const note = messageNotesRef.current.notes?.find(note => note.id === message.noteId && note.desktopId === sessionDesktopId
          && note.source?.sessionId === preparedSessionId && note.source?.toolCallId === message.callId);
        if (note) messageNotesRef.current.onOpenReferenceNote?.(note.id, undefined, preparedSessionId);
        return;
      }
      if (type === 'reference-action') {
        if (message.sessionId !== preparedSessionId || typeof message.referenceId !== 'string') return;
        const referenceId = message.referenceId;
        if (message.action === 'open') setOpenReference(current => current === referenceId ? undefined : referenceId);
        else if (message.action === 'remove') setRemoveRequest(current => ({ referenceId, serial: (current?.serial ?? 0) + 1 }));
        return;
      }
      if (type === 'reference-cancel') {
        if (message.sessionId === preparedSessionId && typeof message.requestId === 'string' && sessionDesktopId) {
          referenceSends.current.cancel({ desktopId: sessionDesktopId, sessionId: preparedSessionId!, requestId: message.requestId });
        }
        return;
      }
      if (type === 'reference-status') {
        if (typeof message.desktopId !== 'string' || typeof message.sessionId !== 'string' || typeof message.requestId !== 'string'
          || message.sessionId !== preparedSessionId || message.desktopId !== sessionDesktopId) return;
        const { desktopId, sessionId, requestId, token } = message;
        const responseWindow = event.source as Window;
        const respond = (result: ReferenceSendResult) => responseWindow.postMessage({ ...NATIVE_ENVELOPE,
          type: 'reference-result', token, requestId, ...result }, origin);
        void client.rpc('conversation.reference.status', { desktopId, sessionId, requestId }).then(
          result => respond({ state: result.state === 'missing' ? 'unknown' : result.state }),
          () => respond({ state: 'unknown' }),
        );
        return;
      }
      if (type === 'reference-submit') {
        const responseWindow = event.source as Window | null;
        const token = message.token;
        const raw = isRecord(message.request) ? message.request : undefined;
        const rawRequestId = typeof raw?.requestId === 'string' ? raw.requestId : undefined;
        const rejectSubmit = (reason: string) => {
          if (rawRequestId && responseWindow) {
            responseWindow.postMessage({ ...NATIVE_ENVELOPE, type: 'reference-result', token, requestId: rawRequestId, state: 'failed', message: reason }, origin);
          }
        };
        if (!onReferenceSubmit || !raw) { rejectSubmit(ui("消息未能发送，请重试")); return; }
        if (message.sessionId !== preparedSessionId) { rejectSubmit(ui("发送已取消")); return; }
        const { noteIds, nextStep: rawNextStep, replyPreview: rawReplyPreview, ...payload } = raw;
        if (!Array.isArray(noteIds) || noteIds.length > 256 || !noteIds.every(id => typeof id === 'string')) { rejectSubmit(ui("消息未能发送，请重试")); return; }
        let request: ReferenceSendRequest;
        try { request = { ...validateRpcCall('conversation.reference.submit', { ...payload, locale: uiLocale() }, 'user'), noteIds }; }
        catch (cause) { rejectSubmit(cause instanceof Error ? cause.message : ui("消息未能发送，请重试")); return; }
        if (request.sessionId !== preparedSessionId || request.desktopId !== sessionDesktopId) { rejectSubmit(ui("发送已取消")); return; }
        if (rawNextStep !== undefined) {
          const candidate = parseComposerNextStep(rawNextStep);
          if (!candidate || candidate.command !== request.text || request.references.length || request.delivery.attachments.length
            || candidate.sessionId !== request.sessionId || candidate.desktopId !== request.desktopId || candidate.noteId !== boundNoteId) {
            rejectSubmit(ui("消息未能发送，请重试"));
            return;
          }
          request.nextStep = candidate;
        }
        const replyPreview = typeof rawReplyPreview === 'string' ? rawReplyPreview.trim() : '';
        if (replyPreview) request.replyPreview = replyPreview;
        void referenceSends.current.run(request, onReferenceSubmit).then(async result => {
          if (result.state === 'accepted' && replyPreview && request.delivery.replyContext) {
            await client.rpc('conversation.reference.recordReply', {
              desktopId: request.desktopId, sessionId: request.sessionId, requestId: request.requestId, preview: replyPreview,
            }).catch(() => {});
          }
          responseWindow?.postMessage({ ...NATIVE_ENVELOPE, type: 'reference-result', token, requestId: request.requestId, ...result }, origin);
          window.dispatchEvent(new window.CustomEvent(REFERENCES_CHANGED, { detail: { desktopId: request.desktopId, sessionId: request.sessionId } }));
        }, () => responseWindow?.postMessage({ ...NATIVE_ENVELOPE, type: 'reference-result', token, requestId: request.requestId, state: 'unknown' }, origin));
        return;
      }
      if (type === 'composer-idle') {
        if (message.sessionId === preparedSessionId && typeof message.idle === 'boolean') {
          if (!message.idle) composerHadDraftRef.current = true;
          setComposerIdle(message.idle);
        }
        return;
      }
      if (type === 'missing-model-credential' || type === 'model-credential-cleared') {
        if (message.sessionId === preparedSessionId) setMissingCredential(type === 'missing-model-credential');
        return;
      }
      if (type === 'image-preview') {
        if (message.sessionId === preparedSessionId && typeof message.src === 'string') {
          const rawImages = Array.isArray(message.images)
            ? message.images.flatMap(item =>
                item && typeof item === 'object' && typeof (item as { src?: unknown }).src === 'string'
                  ? [{
                      src: (item as { src: string }).src,
                      alt: typeof (item as { alt?: unknown }).alt === 'string' ? (item as { alt: string }).alt : '',
                    }]
                  : [],
              )
            : undefined;
          setImagePreview({
            src: message.src,
            alt: typeof message.alt === 'string' ? message.alt : '',
            ...(rawImages && rawImages.length > 0 ? { images: rawImages } : {}),
            ...(typeof message.index === 'number' && Number.isSafeInteger(message.index) ? { index: message.index } : {}),
          });
        }
        return;
      }
      if (type === 'pin-to-desktop') {
        if (message.sessionId === preparedSessionId && (message.kind === 'image' || message.kind === 'message')) {
          const rawImages = Array.isArray(message.images)
            ? message.images.flatMap(item =>
                item && typeof item === 'object' && typeof (item as { src?: unknown }).src === 'string'
                  ? [{
                      src: (item as { src: string }).src,
                      ...(typeof (item as { alt?: unknown }).alt === 'string' && (item as { alt: string }).alt ? { alt: (item as { alt: string }).alt } : {}),
                    }]
                  : [],
              )
            : undefined;
          const role = message.role === 'assistant' || message.role === 'user' || message.role === 'notice' ? message.role : undefined;
          const originRect = isRecord(message.originRect)
            && typeof message.originRect.left === 'number' && Number.isFinite(message.originRect.left)
            && typeof message.originRect.top === 'number' && Number.isFinite(message.originRect.top)
            && typeof message.originRect.width === 'number' && Number.isFinite(message.originRect.width) && message.originRect.width > 0
            && typeof message.originRect.height === 'number' && Number.isFinite(message.originRect.height) && message.originRect.height > 0
            ? {
                left: message.originRect.left,
                top: message.originRect.top,
                width: message.originRect.width,
                height: message.originRect.height,
              }
            : undefined;
          if (!windowLayout && !isWideNoteLayout() && presentationViewRef.current === 'expanded') {
            changePresentation('collapse', true, false);
          }
          void Promise.resolve(onPinToDesktopRef.current?.({
            kind: message.kind,
            ...(typeof message.text === 'string' && message.text ? { text: message.text } : {}),
            ...(typeof message.caption === 'string' && message.caption ? { caption: message.caption } : {}),
            ...(rawImages && rawImages.length > 0 ? { images: rawImages } : {}),
            ...(originRect ? { originRect } : {}),
            source: {
              ...(preparedSessionId ? { sessionId: preparedSessionId } : {}),
              ...(typeof message.messageId === 'string' && message.messageId ? { messageId: message.messageId } : {}),
              ...(role ? { role } : {}),
              ...(pinSourceLabelRef.current ? { label: pinSourceLabelRef.current } : {}),
            },
          })).catch(() => {});
        }
        return;
      }
      if (type === 'rightbar-state') {
        if (preparedSessionId && message.sessionId === preparedSessionId && typeof message.shown === 'boolean' && typeof message.width === 'number') {
          setRightbar({ sessionId: preparedSessionId, shown: message.shown, width: message.width });
        }
        return;
      }
      if (type === 'draft-state') {
        if (message.sessionId === preparedSessionId && typeof message.empty === 'boolean') {
          setDraftEmpty(message.empty);
          onDraftState?.({ sessionId: preparedSessionId!, empty: message.empty });
        }
        return;
      }
      if (type === 'presentation') {
        applyPresentationMessage(message);
        return;
      }
      if (type === 'cleared') {
        if (message.sessionId !== nativeSelection.current) return;
        nativeSelection.current = undefined;
        ++prepareSerial.current;
        nativeInteractiveRef.current = false; cancelSheetGesture.current(); clearFocusedReveal();
        openedSessionRef.current = undefined;
        resetPublishedFrameState();
        setOpened(false);
        setPresentedSessionId(undefined);
        onClose();
        return;
      }
      if (type === "close") {
        dispatchEscapeBack();
        return;
      }
      if (type === 'desktop') {
        returnToDesktop();
        return;
      }
      if (type === "loading") {
        if (bootFailedRef.current || message.sessionId !== (openedSessionRef.current ?? preparedSessionId)) return;
        nativeInteractiveRef.current = false; cancelSheetGesture.current(); clearFocusedReveal();
        // The bridge can outlive a crashed native React root. Rebinding its
        // Session cannot remount that root; recovery needs a new page.
        nativeReloadBinding.current = message.reload === true ? { sessionId: message.sessionId as string, token: panelTokenRef.current } : undefined;
        setLoadingAckKey(message.reload === true ? undefined : `${panelTokenRef.current}:${message.sessionId as string}`);
        resetPublishedFrameState();
        setOpened(false);
        setFailure(null);
        return;
      }
      if (type === "opened") {
        const nextSessionId = asSessionId(message.sessionId);
        if (!nextSessionId || nextSessionId !== (openedSessionRef.current ?? preparedSessionId)) return;
        bootFailedRef.current = false;
        markOwnerPage('conversation-ready');
        resetPublishedFrameState();
        setOpened(true);
        setOpenedRevision(value => value + 1);
        nativeReloadBinding.current = undefined;
        nativeReadyRef.current = true;
        nativeInteractiveRef.current = true;
        setFailure(null);
        setRecoveryAttempts(0);
        setSessionId(nextSessionId);
        openedSessionRef.current = nextSessionId;
        boundNativeSession.current = nextSessionId;
        const snapshot = referenceSnapshot.current;
        if (snapshot?.owner.sessionId === nextSessionId && snapshot.owner.desktopId === sessionDesktopId) publishReferences(snapshot.owner, snapshot.references, snapshot.chips);
        onSessionChange(nextSessionId);
        return;
      }
      if (type === "error") {
        if (message.sessionId !== (openedSessionRef.current ?? preparedSessionId)) return;
        if (message.boot === true) {
          bootFailedRef.current = true;
          nativeReadyRef.current = false;
          nativeReloadBinding.current = undefined;
          boundNativeSession.current = undefined;
        }
        nativeInteractiveRef.current = false; cancelSheetGesture.current(); clearFocusedReveal();
        resetPublishedFrameState();
        setOpened(false);
        fail({ message: typeof message.message === "string" && message.message ? message.message : ui("对话没有打开"), retryable: message.retryable === true });
        return;
      }
      if (type === "session") {
        const nextSessionId = asSessionId(message.sessionId);
        if (!nextSessionId) return;
        nativeSelection.current = nextSessionId;
        // Returning to the bound session supersedes any pending sidebar selection.
        const serial = ++prepareSerial.current;
        if (nextSessionId === sessionId) return;
        // The native sidebar's New Session creates a root session that carries
        // no note of its own. Offer this panel's note so a chat started from a
        // note conversation stays bound to it; the service keeps the offer only
        // while that session is still new and unowned. It becomes the note's
        // conversation once its user actually speaks there.
        void prepareSession(client.rpc, {
          sessionId: nextSessionId,
          ...(target?.noteId ? { noteId: target.noteId, adoptNote: true } : {}),
          canvasPosition: target?.canvasPosition,
        })
          .then((prepared) => {
            if (serial !== prepareSerial.current) return;
            // Adoption changes every session-scoped bridge contract, including
            // composer geometry/chrome. Keeping the old prepared binding makes
            // all subsequent presentation updates look stale to this panel.
            resetPublishedFrameState();
            setPreparedBinding({ ...prepared, generation: serial });
            setOpened(false);
            nativeInteractiveRef.current = false; cancelSheetGesture.current();
            setSessionId(prepared.sessionId);
            openedSessionRef.current = undefined;
            onRefresh?.();
          })
          .catch((cause) => { if (serial === prepareSerial.current) fail({ message: describeError(cause), retryable: false }, cause); });
      }
    };
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [requestBack, returnToHome, onClose, onRefresh, onSessionChange, onDraftState, onRecoveryBlocked, rebindNativeFrame, sessionId, target, sessionDesktopId, preparedSessionId, boundNoteId, onReferenceSubmit, publishReferences, home, draftEmpty, annotating, windowLayout, client, locale]);

  const handleFrameError = useCallback(() => {
    nativeInteractiveRef.current = false; cancelSheetGesture.current(); clearFocusedReveal();
    bootFailedRef.current = false;
    nativeReadyRef.current = false;
    nativeReloadBinding.current = undefined;
    boundNativeSession.current = undefined;
    setRightbar(undefined);
    setOpened(false);
    fail({ message: ui("对话页面没有加载出来"), retryable: true });
  }, []);

  const handleFrameLoad = useCallback(() => {
    // A frame load event also reports an HTTP failure. The remote gateway answers one with its
    // own page (plain text from an older host) that will never bind: offer retry instead of waiting.
    if (gatewayFailure(frameRef.current)) { handleFrameError(); return; }
    // The initial about:blank hold does not survive native document navigation.
    if (target) {
      holdNativeTag(frameRef.current);
      if (!arrivingRef.current) releaseTag();
    }
    bootFailedRef.current = false;
    nativeReadyRef.current = false;
    nativeReloadBinding.current = undefined;
    boundNativeSession.current = undefined;
    setRightbar(undefined);
    setPresentedSessionId(undefined);
    frameRef.current?.contentDocument?.documentElement.toggleAttribute('data-worka-history-pending', true);
    syncNativeFrameTheme(frameRef.current);
    // A new native document has none of the host's colours: lend the send button its colour again.
    if (target) composerTint.current.button?.commit();
    rebindNativeFrame();
  }, [rebindNativeFrame, target, handleFrameError]);

  const retry = useCallback(async () => {
    if (!target || retryingRef.current) return;
    retryingRef.current = true;
    bootFailedRef.current = false;
    setFailure(null);
    const recoverySerial = ++retrySerial.current;
    const serial = prepareSerial.current;
    try {
      // A crashed view can leave the bridge/input stores alive. Persist those
      // stores before replacing its page; a failed save leaves the frame intact.
      const reloadBinding = nativeReloadBinding.current;
      if (reloadBinding && frameRef.current) {
        await checkpointNativeDraft(frameRef.current, reloadBinding.sessionId, reloadBinding.token, client.transport.connectionId);
        if (serial !== prepareSerial.current) return;
      }
      if (nativeReloadBinding.current || !nativeReadyRef.current && !boundNativeSession.current) {
        nativeReloadBinding.current = undefined;
        nativeReadyRef.current = false;
        boundNativeSession.current = undefined;
        setFrameReady(false);
        setFrameKey((value) => value + 1);
      }
      setOpened(false);
      openedSessionRef.current = undefined;
      await prepareInitialSession(target, sessionId);
    } catch (cause) {
      if (serial === prepareSerial.current) fail({ message: describeError(cause), retryable: false }, cause);
    } finally {
      if (recoverySerial === retrySerial.current) {
        retryingRef.current = false;
      }
    }
  }, [prepareInitialSession, sessionId, target, preparedSessionId, client]);

  useEffect(() => {
    if (!target || !failure?.retryable || !recoverableTarget || preparing) return;
    let active = true;
    let timer: number | undefined;
    const recover = (newConnection = false) => {
      if (!active || retryingRef.current) return;
      // Remember reconnection while hidden, so returning to an exhausted
      // conversation can use the new carrier without spending attempts hidden.
      if (newConnection) setRecoveryAttempts(0);
      if (document.visibilityState === 'hidden' || navigator.onLine === false
        || !newConnection && recoveryAttempts >= RECOVERY_DELAYS.length) return;
      active = false;
      window.clearTimeout(timer);
      setRecoveryAttempts(count => newConnection ? 1 : count + 1);
      void retry();
    };
    const resume = () => recover();
    const online = () => recover(true);
    // A bounded burst absorbs short outages. A real carrier reconnection can
    // start another burst even after exhaustion; focus alone cannot do that.
    if (recoveryAttempts < RECOVERY_DELAYS.length && document.visibilityState !== 'hidden' && navigator.onLine !== false) {
      timer = window.setTimeout(resume, RECOVERY_DELAYS[recoveryAttempts]);
    }
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', online);
    const unsubscribe = client.subscribeToConnection(undefined, reconnected => { if (reconnected) online(); });
    return () => {
      active = false;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('online', online);
      unsubscribe();
    };
  }, [target, failure, recoverableTarget, preparing, recoveryAttempts, retry, client]);

  // A partial reveal can still be cancelled. Confirm reading only after release
  // commits the expanded view, so unread notification cards stay put during a drag.
  const mascotMessagesReadable = !mascotEnabled || nativePresentation.view === 'expanded'
    && nativePresentation.mascotMessagesOpen && nativePresentation.mascotMessagesReady
    && expectedMascotReceipt !== undefined && nativePresentation.mascotMessagesReceipt === expectedMascotReceipt;
  const peekDismissedReadable = Boolean(mascotEnabled && home && !dragging && !annotating && dismissedPeekReceipt && dismissedPeekReceipt === rawExpectedMascotReceipt);
  const messagesReadable = !dragging && !annotating && sheetHeight !== 0 && presentation.hasMessages && mascotMessagesReadable
    && (windowLayout || presentation.view === 'expanded' || Boolean(home && presentation.view === 'peek' && !nativePresentation.reminder));
  const effectiveReadable = messagesReadable || peekDismissedReadable;
  const readingReceipt = peekDismissedReadable ? dismissedPeekReceipt : mascotEnabled ? nativePresentation.mascotMessagesReceipt : expectedMascotReceipt;
  useEffect(() => {
    if (!onReadingSessionChange) return;
    const notify = () => onReadingSessionChange(target && opened && !historyPending && preparedTargetRef.current === target
      && effectiveReadable
      && document.visibilityState !== 'hidden' ? preparedSessionId : undefined, readingReceipt);
    notify();
    document.addEventListener('visibilitychange', notify);
    return () => { document.removeEventListener('visibilitychange', notify); onReadingSessionChange(undefined); };
  }, [target, opened, preparedSessionId, historyPending, effectiveReadable, readingReceipt, onReadingSessionChange]);

  // A phone's expanded note keeps its tools in a seat beside the composer (note-tools-seat); the composer makes room
  // for them outside the expanded view. The note in turn ends above the box at rest (--worka-chat-dock).
  const toolsSeat = useContext(NoteToolsSeatContext), toolsDocked = useNoteToolsDocked();
  const toolsSeatRef = useRef<HTMLDivElement>(null);
  const resting = Boolean(target) && !windowLayout && !centered;
  const phoneSeat = resting && (viewport?.width ?? 1024) <= 480;
  const toolsReserve = phoneSeat && toolsDocked ? NOTE_TOOLS_RESERVE : 0;
  useLayoutEffect(() => {
    if (!phoneSeat) return;
    toolsSeat.offer(toolsSeatRef.current);
    return () => toolsSeat.offer(null);
  }, [phoneSeat, toolsSeat]);
  useLayoutEffect(() => { revealMotion.current.setReserve(toolsReserve); }, [toolsReserve]);
  // The resting composer reserves the note's lower edge, including two-row narrow recommendations or drafts while collapsed;
  // freeze the reserved height while messages are expanded so typing or toolbars never relayout the note underneath.
  const restingNoteDockRef = useRef<{ noteId?: string; height: number }>({ noteId: surfaceNoteId, height: NATIVE_CARD_HEIGHT });
  if (restingNoteDockRef.current.noteId !== surfaceNoteId) {
    restingNoteDockRef.current = { noteId: surfaceNoteId, height: NATIVE_CARD_HEIGHT };
  }
  if (noteOpen && samePresentationSession && !loading && presentation.view !== 'expanded' && !dragging && sheetHeight === undefined) {
    const viewportCap = Math.max(NATIVE_CARD_HEIGHT, Math.round((viewport?.height ?? (typeof window === 'undefined' ? 678 : window.innerHeight)) * 0.45));
    restingNoteDockRef.current.height = Math.min(viewportCap, Math.max(NATIVE_CARD_HEIGHT, Math.ceil(composerCardHeight + composerCardBottom)));
  }
  const narrowNoteDock = !wideViewport || (viewport?.width ?? (typeof window === 'undefined' ? 1024 : window.innerWidth)) <= 680;
  const dockHeight = resting && narrowNoteDock ? (noteOpen ? restingNoteDockRef.current.height : NATIVE_CARD_HEIGHT) : 0;
  useLayoutEffect(() => {
    if (!dockHeight) return;
    const root = document.documentElement;
    root.style.setProperty('--worka-chat-dock', `calc(var(--ui-chat-bottom) + ${dockHeight}px)`);
    return () => { root.style.removeProperty('--worka-chat-dock'); };
  }, [dockHeight]);
  // Notifications follow the current input seat, including multiline growth and the phone keyboard.
  // Keep the note-layout dock above unchanged: notes deliberately use the resting composer size.
  useLayoutEffect(() => {
    if (!resting || windowLayout || (viewport?.width ?? 1024) > 768) return;
    const root = document.documentElement;
    root.style.setProperty('--worka-notification-dock', `calc(var(--ui-chat-bottom) + ${Math.max(composerSeatHeight, composerCardHeight) + (viewport?.bottom ?? 0)}px)`);
    return () => { root.style.removeProperty('--worka-notification-dock'); };
  }, [resting, windowLayout, viewport?.width, viewport?.bottom, composerSeatHeight, composerCardHeight, mobileSheet]);
  useLayoutEffect(() => { placeIdentity(); }, [placeIdentity, presentation.composerHeight, presentation.composerCardHeight, composerCardBottom, presentation.hasMessages, note?.title, sessionTitle, loading, composerCardHeight, frameKey]);
  const bare = !wideNote && (Boolean(home) || !linking && !target?.noteId && !target?.childId && !presentation.hasMessages && deskHasChats === false);
  const boundTitle = sessionTitle ?? (home && !bare ? 'Super Agent' : undefined);
  const [seatFlightClosing, setSeatFlightClosing] = useState(false);
  // The seats as they last rested. The host draws both the composer card and the column, so a switch can always read
  // where it starts, whatever the native page is doing.
  // The canvas seat is kept from before the note opened: on the way back the panel is still collapsing into it.
  const restingSeats = useRef<{
    split: boolean;
    mascot?: boolean;
    mascotHint?: string;
    splitCard?: { tagSpec?: { icon: Element | null; iconStyle?: string; title?: string }; hint?: string; accent?: string };
    composer?: Rect;
    column?: ColumnSeat;
    canvas?: Rect & { viewport: string };
  }>({ split: wideNote, mascot: mascotEnabled });
  useLayoutEffect(() => {
    const panel = panelRef.current, last = restingSeats.current, viewportKey = `${window.innerWidth}x${window.innerHeight}`;
    const switched = Boolean(panel && last.split !== wideNote && target && last.composer);
    const retargetingClose = Boolean(!switched && !wideNote && panel?.dataset.seatFlight === 'close' && target && last.composer && !reducedMotion);
    restingSeats.current = { ...last, split: wideNote, mascot: mascotEnabled };
    seatSwitchingRef.current = false;
    if ((!switched && !retargetingClose) || !panel || !last.composer) return;
    if (switched && wideNote && !seatMotion.current.active) restingSeats.current.canvas = { ...last.composer, viewport: viewportKey };
    // Read destination and column seats after revealMotion has settled the destination layout.
    // Read the requested canvas width on close, even while its history stays covered.
    const rawCanvas = !wideNote && last.canvas?.viewport === viewportKey ? last.canvas : undefined;
    const canvasFallback = rawCanvas && mascotCompact
      ? { ...rawCanvas, x: rawCanvas.x + (rawCanvas.width - 64) / 2, width: 64, height: MASCOT_FACE_HEIGHT }
      : rawCanvas;
    const destination = composerSeat(panel) ?? canvasFallback;
    if (retargetingClose) {
      if (!destination || (Math.abs(destination.width - last.composer.width) <= 1
        && Math.abs(destination.x - last.composer.x) <= 1
        && Math.abs(destination.height - last.composer.height) <= 1)) return;
    }
    const column = wideNote ? columnSeat(panel) : last.column;
    const releaseHistory = () => {
      revealMotion.current.still = reducedMotion || wideNote;
      revealMotion.current.releaseHistory();
    };
    if (!destination) { releaseHistory(); return; }
    restingSeats.current.column = column;
    restingSeats.current.composer = destination;
    const destinationNote = note ?? (target?.noteId ? notes?.find(item => item.id === target.noteId) : undefined);
    const destinationSession = target?.sessionId ? sessions?.find(item => item.id === target.sessionId) : undefined;
    const destinationHasMessages = boundNativeSession.current === target?.sessionId
      ? presentation.hasMessages
      : (destinationSession?.hasMessages ?? Boolean(destinationSession?.lastReplyAt));
    const avatar = identityRef.current;
    const faceCanvas = !destinationNote ? avatar?.querySelector<HTMLCanvasElement>('canvas[data-conversation-face]') ?? null : null;
    const tagIcon = faceCanvas && faceCanvas.width > 0
      ? faceCanvas
      : avatar
        ? Array.from(avatar.children).find(child => !child.classList.contains('native-conversation-identity-tail') && child.tagName !== 'CANVAS') ?? null
        : null;
    const tagInk = destinationNote ? (noteIdentityStyle(destinationNote) as Record<string, string>)['--note-accent']! : identityInk;
    const tagFace = conversationFaceColor(tagInk, conversationPaper ?? 'var(--background)');
    const tagIconStyle = faceCanvas && faceCanvas.width > 0
      ? ''
      : `--worka-identity-face: ${tagFace}; color: ${tagInk}; background: var(--worka-identity-face)`;
    const tagTitle = bare ? undefined : destinationNote?.title ?? destinationSession?.title ?? boundTitle ?? composerCopy.newTitle;
    const destinationTagSpec = bare ? undefined : { icon: tagIcon, iconStyle: tagIconStyle, title: tagTitle };
    const seatFrameWidth = wideNote ? (column?.width ?? destination.width + 20) : Math.min(1000, (viewport?.width ?? window.innerWidth) - 48);
    const destinationSeatHint = !home && (closedStatus?.state === 'done' || closedStatus?.state === 'needs-you') && closedStatus.text
      ? closedStatus.text
      : destinationNote
        ? (seatFrameWidth <= 520 ? composerCopy.noteShortPlaceholder : composerCopy.notePlaceholder.replace('{title}', destinationNote.title))
        : centered ? ui(HINTS[0]) : home ? homePlaceholder(locale) : destinationHasMessages ? composerCopy.continuePlaceholder : composerCopy.startPlaceholder;
    const mascotEnd = wideNote && last.mascot ? 'from' as const : !wideNote && mascotEnabled ? 'to' as const : undefined;
    const mascotSpec: SeatMascotSpec | undefined = mascotEnd ? {
      appearance: mascotAppearance,
      chrome: mascotLook,
      resolver: mascotCatalog.resolver,
      end: mascotEnd,
      hint: mascotEnd === 'from' ? last.mascotHint : destination.width >= MASCOT_COMPOSER_WIDTH.peek ? homePlaceholder(locale) : undefined,
    } : undefined;
    // Closing into the mascot picks up the departed split-column composer at t=0 and dissolves into the mascot by landing.
    const cardTagSpec = mascotEnd === 'to' && last.splitCard ? last.splitCard.tagSpec : destinationTagSpec;
    const cardSeatHint = mascotEnd === 'to' && last.splitCard ? last.splitCard.hint : destinationSeatHint;
    const cardAccent = mascotEnd === 'to' && last.splitCard?.accent ? last.splitCard.accent : composerAccent;
    const closingIntoMascot = !wideNote && Boolean(mascotSpec) && !reducedMotion;
    setSeatFlightClosing(closingIntoMascot);
    seatMotion.current.move(last.composer, destination, column, panel, wideNote, reducedMotion, () => {
      setSeatFlightClosing(false);
      releaseHistory();
      const settledSeat = composerSeat(panel);
      if (settledSeat) restingSeats.current.composer = settledSeat;
      placeIdentity(true);
      if (pendingTint.current && pendingTint.current === identityTransition.current?.key && identityRef.current) composerTint.current.land(identityRef.current);
      pendingTint.current = undefined;
    }, cardTagSpec, cardSeatHint, cardAccent, mascotSpec);
  }, [wideNote, presentation.view, mascotCandidate, mascotEnabled]);
  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    let seatFrame = 0;
    const syncSeatNow = () => {
      seatFrame = 0;
      if (seatMotion.current.active || seatSwitchingRef.current || panel.hasAttribute('data-reveal-moving')) return;
      const seat = composerSeat(panel), col = columnSeat(panel);
      if (seat) restingSeats.current.composer = seat;
      if (col) restingSeats.current.column = col;
      placeIdentity(true);
    };
    const syncSeatDeferred = () => {
      if (panel.hasAttribute('data-reveal-moving')) {
        if (seatFrame) { cancelAnimationFrame(seatFrame); seatFrame = 0; }
        return;
      }
      if (!seatFrame) seatFrame = requestAnimationFrame(syncSeatNow);
    };
    panel.addEventListener('worka-reveal-motion', syncSeatDeferred);
    const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(syncSeatNow);
    resize?.observe(panel);
    return () => {
      if (seatFrame) cancelAnimationFrame(seatFrame);
      panel.removeEventListener('worka-reveal-motion', syncSeatDeferred);
      resize?.disconnect();
    };
  }, [placeIdentity]);
  useLayoutEffect(() => {
    const panel = panelRef.current, column = columnSeat(panel);
    // The document may report a new colour during the opening flight. Keep it for a quick close.
    if (column) restingSeats.current.column = column;
    const mascotHint = !wideNote && mascotEnabled && presentation.view !== 'preview'
      ? (composerIdle && nextStep ? nextStep.command : homePlaceholder(locale))
      : undefined;
    let splitCard = restingSeats.current.splitCard;
    if (wideNote && target) {
      const splitNote = note ?? (target.noteId ? notes?.find(item => item.id === target.noteId) : undefined);
      const splitSession = target.sessionId ? sessions?.find(item => item.id === target.sessionId) : undefined;
      const splitHasMessages = boundNativeSession.current === target.sessionId
        ? presentation.hasMessages
        : (splitSession?.hasMessages ?? Boolean(splitSession?.lastReplyAt));
      const avatar = identityRef.current;
      const faceCanvas = !splitNote ? avatar?.querySelector<HTMLCanvasElement>('canvas[data-conversation-face]') ?? null : null;
      const rawIcon = faceCanvas && faceCanvas.width > 0
        ? faceCanvas
        : avatar
          ? Array.from(avatar.children).find(child => !child.classList.contains('native-conversation-identity-tail') && child.tagName !== 'CANVAS') ?? null
          : null;
      let clonedIcon: Element | null = null;
      if (typeof HTMLCanvasElement !== 'undefined' && rawIcon instanceof HTMLCanvasElement && rawIcon.width > 0) {
        const copy = document.createElement('canvas');
        copy.width = rawIcon.width;
        copy.height = rawIcon.height;
        copy.style.cssText = rawIcon.style.cssText;
        copy.setAttribute('data-conversation-face', '');
        copy.getContext('2d')?.drawImage(rawIcon, 0, 0);
        clonedIcon = copy;
      } else if (rawIcon) {
        clonedIcon = rawIcon.cloneNode(true) as Element;
      }
      const tagInk = splitNote ? (noteIdentityStyle(splitNote) as Record<string, string>)['--note-accent']! : identityInk;
      const tagFace = conversationFaceColor(tagInk, conversationPaper ?? 'var(--background)');
      const tagIconStyle = faceCanvas && faceCanvas.width > 0
        ? ''
        : `--worka-identity-face: ${tagFace}; color: ${tagInk}; background: var(--worka-identity-face)`;
      const splitTitle = splitNote?.title ?? splitSession?.title ?? boundTitle ?? composerCopy.newTitle;
      const splitFrameWidth = column?.width ?? 420;
      const splitHint = splitNote
        ? (splitFrameWidth <= 520 ? composerCopy.noteShortPlaceholder : composerCopy.notePlaceholder.replace('{title}', splitNote.title))
        : home ? homePlaceholder(locale) : splitHasMessages ? composerCopy.continuePlaceholder : composerCopy.startPlaceholder;
      splitCard = { tagSpec: { icon: clonedIcon, iconStyle: tagIconStyle, title: splitTitle }, hint: splitHint, accent: composerAccent };
      restingSeats.current.splitCard = splitCard;
    }
    if (seatMotion.current.active) return;
    const measuredComposer = panel?.hasAttribute('data-reveal-moving') ? undefined : composerSeat(panel);
    restingSeats.current = { ...restingSeats.current, mascot: mascotEnabled, mascotHint, splitCard, composer: measuredComposer ?? restingSeats.current.composer, column };
  }, [wideNote, mascotEnabled, composerIdle, nextStep, locale, note, notes, sessions, sessionTitle, boundTitle, identityInk, conversationPaper, composerAccent, surfaceBackground, target, windowLayout, centered, composerCardHeight, composerSeatHeight, composerCardBottom, presentation.view, presentation.hasMessages, viewport?.width, viewport?.height]);
  useEffect(() => () => seatMotion.current.clear(), []);
  const activeConnection = activeConnectionId ? connections?.find(item => item.id === activeConnectionId) : undefined;
  const surfaceNote = surfaceNoteId ? notes?.find(item => item.id === surfaceNoteId) : undefined;
  const cornerRail = topRightCorner && (viewport?.width ?? (typeof window === 'undefined' ? 1024 : window.innerWidth)) <= 768 && !wideNote && !windowLayout && Boolean(target);
  const overlayClose = !activeRightbar?.shown && (Boolean(returnToHome) || (!wideNote && !windowLayout && (!home || coarsePointer || cornerRail) && Boolean(target)));
  const showCornerScrollBottom = cornerRail && samePresentationSession && !effectiveHistoryPending && presentation.view === 'expanded' && presentation.canScrollToBottom;
  const scrollConversationToBottom = useCallback(() => {
    if (!preparedSessionId) return;
    frameRef.current?.contentWindow?.postMessage({ ...NATIVE_ENVELOPE, type: 'presentation', token: panelTokenRef.current, sessionId: preparedSessionId, action: 'scroll-to-bottom' }, window.location.origin);
  }, [preparedSessionId]);
  const overlayCloseLabel = returnToHome
    ? ui("返回{p0}", { p0: "Super Agent" })
    : surfaceNote?.title ? ui("返回{p0}", { p0: surfaceNote.title }) : ui("收起对话");
  // The invitation: the question above the centred box, the hints in it and the ways in below it.
  const invitation = centered && Boolean(target) && opened;
  const welcome = Boolean(target) && !linking && !centered && !loading && !historyPending && !annotating && !presentation.hasMessages
    && presentation.composerOverlayHeight === 0 && (windowLayout || presentation.view === 'expanded');
  const noteWelcome = Boolean(target?.noteId) && !home;
  const connectionWelcome = Boolean(activeConnectionId) && !home;
  const scopedWelcome = noteWelcome || connectionWelcome;
  // The ways in are gone (the person typed, or the desk is no longer empty): so is the hint they were showing.
  useEffect(() => { if (!invitation || !draftEmpty) setPreview(undefined); }, [invitation, draftEmpty]);
  // The empty box walks through things to say. It holds still while a chip is being read, while the box has the caret
  // (text that changes under someone about to type is no help), and for people who asked for less motion.
  const hintStep = useRotation(HINTS.length, invitation && draftEmpty && preview === undefined && !presentation.composerFocused && !reducedMotion, HINT_EVERY_MS);
  const hint = ui(HINTS[hintStep]);
  const placeholderRef = useRef(preview ?? hint); placeholderRef.current = preview ?? hint;
  const recommendationUpdatesRef = useRef(new Map<string, { lastCommand: string; activeCommand?: string; shownInPeek: boolean }>());
  const recommendationScopeKey = recommendationInput ? `${sessionDesktopId}\0${preparedSessionId}\0${boundNoteId ?? ''}` : '';
  const mascotRecommended = (() => {
    if (!mascotEnabled || !recommendationScopeKey) return false;
    const currentCommand = nextStep?.command ?? '';
    let entry = recommendationUpdatesRef.current.get(recommendationScopeKey);
    if (!recommendations.loading && !recommendations.stale && recommendations.value !== undefined) {
      if (!entry) {
        entry = { lastCommand: currentCommand, activeCommand: undefined, shownInPeek: false };
        recommendationUpdatesRef.current.set(recommendationScopeKey, entry);
      } else if (!currentCommand) {
        entry.lastCommand = '';
        entry.activeCommand = undefined;
        entry.shownInPeek = false;
      } else if (currentCommand !== entry.lastCommand) {
        entry.lastCommand = currentCommand;
        entry.activeCommand = currentCommand;
        entry.shownInPeek = false;
      }
    }
    if (!entry?.activeCommand || entry.activeCommand !== currentCommand) return false;
    if (presentation.view === 'expanded' || entry.shownInPeek && (!composerIdle || presentation.view !== 'peek')) {
      entry.activeCommand = undefined;
      entry.shownInPeek = false;
      return false;
    }
    if (!seatFlightClosing && composerIdle && presentation.view === 'peek') entry.shownInPeek = true;
    return !seatFlightClosing && composerIdle;
  })();
  const sendChrome = useRef<(() => import('../native-client/presentation').ComposerChrome) | undefined>(undefined);
  sendChrome.current = () => ({ locale, title: note?.title ?? boundTitle ?? (target?.childId ? ui("子对话") : target?.noteId ? ui("便笺对话") : ui("新对话")),
    ...(theme && nativePalette ? { paper: conversationPaper, ink: theme.tokens.foreground, muted: theme.tokens['muted-foreground'], mutedLight: theme.tokens['muted-foreground'], surfaceDeep: theme.tokens.muted, foreground: nativePalette.foreground, fontFamily: theme.tokens['font-family'], accent: nativePalette.accent, pale: nativePalette.pale, messageAccent: conversationPalette?.accent } : {}),
    ...(note ? {} : { glyph: identity.glyph, pictureIdentity: pictureTheme !== undefined }),
    narrow: (viewport?.width ?? 1024) <= 768, note: Boolean(boundNoteId), icon: note?.icon, canCreate: Boolean(onCreateConversation && !centered), canAnnotate: Boolean(onAnnotate) && !centered, annotating: annotating === true, ...(arriving ? { arriving: true } : {}), ...(seatSwitchedActive ? { seatSwitched: true } : {}),
    ...(needsModel ? { modelSetupPrompt: ui('连接模型以开始') } : {}),
    ...(bare ? { bare: true } : {}), ...(typeof home === 'boolean' ? { home } : {}), ...(centered ? { placeholder: placeholderRef.current } : {}),
    agentBubbles: true,
    composerBlur: mascotEnabled ? mascotAppearance.composerBlur !== false : true,
    ...(mascotEnabled ? { mascot: mascotLook, mascotRecommended, mascotUnread } : {}),
    ...(switcherOpen ? { switcherOpen: true } : {}),
    ...(closedStatus ? { status: closedStatus.state, ...(closedStatus.state !== 'working' && closedStatus.text ? { statusText: closedStatus.text } : {}) } : {}) });
  useLayoutEffect(() => {
    if (!opened || !preparedSessionId || preparedTargetRef.current !== target || openedSessionRef.current !== preparedSessionId) return;
    if (!arrivingRef.current) releaseTag();
  }, [opened, preparedSessionId, target, arriving, releaseTag]);
  useEffect(() => {
    if (!opened || !preparedSessionId || preparedTargetRef.current !== target || openedSessionRef.current !== preparedSessionId) return;
    const chrome = sendChrome.current?.();
    if (chrome) frameRef.current?.contentWindow?.postMessage({ ...NATIVE_ENVELOPE, type: 'composer-chrome', token: panelTokenRef.current,
      sessionId: preparedSessionId, chrome }, window.location.origin);
    if (!arrivingRef.current) releaseTag();
  }, [locale, opened, preparedSessionId, viewport?.width, note?.title, note?.icon, note?.paletteId, note?.color, identity.palette, identity.glyph, pictureTheme, theme, conversationPaper, boundTitle, target, onCreateConversation, onAnnotate, annotating, arriving, bare, home, centered, needsModel, switcherOpen, closedStatus?.state, closedStatus && 'text' in closedStatus ? closedStatus.text : undefined, needsYou, mascotEnabled, mascotAppearance.composerBlur, mascotLook, mascotUnread, mascotRecommended]);
  useEffect(() => {
    if (!centered || !opened || !preparedSessionId || preparedTargetRef.current !== target || openedSessionRef.current !== preparedSessionId) return;
    frameRef.current?.contentWindow?.postMessage({ ...NATIVE_ENVELOPE, type: 'composer-placeholder', token: panelTokenRef.current,
      sessionId: preparedSessionId, placeholder: preview ?? hint }, window.location.origin);
  }, [centered, opened, preparedSessionId, target, preview, hint]);
  useLayoutEffect(() => { syncNativeFrameTheme(frameRef.current); }, [viewport?.width, viewport?.height, opened, frameKey, wideNote, centered, windowLayout, activeRightbar?.shown, topRightCorner]);
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      const message = messageFromEvent(event, frameRef.current, window.location.origin);
      if (message?.type !== 'composer-action' || message.token !== panelTokenRef.current || message.sessionId !== preparedSessionId) return;
      if (message.action === 'connect-model' && needsModel) onConnectModel?.();
      if (message.action === 'create') onCreateConversation?.(target?.noteId);
      if (message.action === 'annotate') onAnnotate?.();
      if (message.action !== 'recent' && message.action !== 'conversations') return;
      const anchor = onOpenSwitcher && switcherAnchor(frameRef.current);
      if (anchor) onOpenSwitcher(anchor, typeof message.open === 'boolean' ? message.open : undefined);
      else onOpenRecent?.();
    };
    window.addEventListener('message', receive); return () => window.removeEventListener('message', receive);
  }, [preparedSessionId, target?.noteId, needsModel, onConnectModel, onCreateConversation, onAnnotate, onOpenRecent, onOpenSwitcher]);
  useEffect(() => {
    const focus = (event: Event) => {
      if (!target || !opened || !preparedSessionId || annotating) return;
      event.preventDefault();
      frameRef.current?.contentWindow?.postMessage({ ...NATIVE_ENVELOPE, type: 'composer-focus', token: panelTokenRef.current, sessionId: preparedSessionId, target: 'annotation' }, window.location.origin);
    };
    window.addEventListener('worka-focus-annotation-trigger', focus);
    return () => window.removeEventListener('worka-focus-annotation-trigger', focus);
  }, [target, opened, preparedSessionId, annotating]);
  const title = target?.childId ? ui("子对话") : target?.noteId ? ui("便笺对话") : ui("对话");
  const mascotThinking = agentStatus?.state === 'working';
  // The resource already owns desktop membership and deduplication, excluding nested subagents from top-level task overload.
  const runningSessionCount = useMemo(() => (sessions ?? []).filter(session => session.status === 'running' && !session.parentId).length, [sessions]);
  // A retained native binding keeps its current face across a warm handoff.
  const mascotReady = !loading || hasBoundFrame;
  const mascotAttention = Boolean(homeUnread || needsYou || homeHandoffs.attention);
  const sameQuestionBinding = samePresentationSession && presentationOwnerRef.current?.token === panelTokenRef.current;
  const mascotQuestionPending = sameQuestionBinding && presentation.mascotQuestionPending;
  const mascotQuestionAnswerReceipt = sameQuestionBinding ? presentation.mascotQuestionAnswerReceipt : undefined;
  const mascotAvailable = !mascotCatalog.pending || Boolean(mascotCatalog.resolver.body(mascotAppearance.bodyId)
    && mascotCatalog.resolver.eyes(mascotAppearance.eyesId));
  const mascotSurfaceElement = useMemo(
    () => mascotVisible && mascotAvailable ? <MascotComposerSurface appearance={mascotAppearance} resolver={mascotCatalog.resolver} colorScheme={mascotScheme} panel={panelRef} frame={nativeFrame} motion={revealMotion.current} presentation={mascotPresentation} ready={mascotReady} attention={mascotAttention} thinking={mascotThinking} runningSessionCount={runningSessionCount} questionPending={mascotEnabled && mascotQuestionPending} questionAnswerReceipt={mascotEnabled ? mascotQuestionAnswerReceipt : undefined} stackHeight={mascotEnabled ? presentation.mascotStackHeight : 0} messagesOpen={mascotEnabled && presentation.mascotMessagesOpen} /> : null,
    [mascotVisible, mascotAvailable, mascotAppearance, mascotCatalog.resolver, mascotScheme, nativeFrame, mascotPresentation, mascotReady, mascotAttention, mascotThinking, runningSessionCount, mascotEnabled, mascotQuestionPending, mascotQuestionAnswerReceipt, presentation.mascotStackHeight, presentation.mascotMessagesOpen],
  );
  // Always read the latest imperative viewport pose so React re-renders during reveal motion or focus never
  // clobber --native-keyboard-inset / data-keyboard-open back to a stale pre-keyboard value.
  const liveViewport = latestViewportRef.current ?? viewport;
  // The question and the ways in sit around the centred composer, so they follow the same visible area (keyboard included).
  const seatStyle = { '--native-composer-seat-height': `${composerSeatHeight}px`,
    ...(liveViewport ? { '--native-visible-height': `${liveViewport.height}px`, '--native-keyboard-inset': `${liveViewport.bottom}px`, '--native-keyboard-occlusion': `${liveViewport.occlusion}px` } : {}) } as CSSProperties;
  const lastMascotStackRef = useRef({ width: 120, height: 48 });
  const mascotHasUnread = Boolean(mascotUnread && (mascotUnread.lastReplyAt > mascotUnread.seenReplyAt || mascotUnread.noticeIds.length > 0));
  const mascotThinkingCompact = Boolean(mascotThinking && !mascotHasUnread && !presentation.mascotMessagesOpen && (presentation.mascotStackWidth || 0) <= 148);
  if (mascotEnabled && presentation.mascotStackWidth > 0 && presentation.mascotStackHeight > 0 && !mascotThinkingCompact) {
    lastMascotStackRef.current = { width: presentation.mascotStackWidth, height: presentation.mascotStackHeight };
  }
  const mascotBubbleOpen = Boolean(mascotEnabled && !loading && (
    presentation.mascotMessagesOpen
    || (presentation.mascotPileOpen ?? (!peekDismissedReadable && presentation.mascotStackHeight > 0 && (mascotHasUnread || mascotThinking)))
  ));
  const mascotBlurHeight = mascotEnabled
    ? (mascotThinkingCompact ? Math.min(presentation.mascotStackHeight || 48, 64) : (presentation.mascotStackHeight || lastMascotStackRef.current.height))
    : 0;
  const mascotBlurWidth = mascotEnabled
    ? (mascotThinkingCompact ? Math.min(presentation.mascotStackWidth || 120, 148) : (presentation.mascotStackWidth || lastMascotStackRef.current.width))
    : 0;
  return (
    <>
    {/* The floating layer owns its way out: one transparent sheet under the open
        conversation catches outside presses, above the canvas and the expanded note. */}
    {Boolean(target) && !wideNote && !windowLayout && !annotating && presentation.view === 'expanded' &&
      <NativeConversationBackdrop onCollapse={handleBackdropCollapse} />}
    {/* An empty desk is one quiet composition around the centred composer: the question above it, a few ways in below.
        The ways in step aside once the person starts typing. */}
    {invitation && <>
      {needsModel ? <div className="workbench-feedback native-model-invitation" style={seatStyle}><FeedbackNotice tone="info" message={ui('连接模型以开始')} action={{ label: ui('连接模型'), onPress: connectModel }} /></div>
        : <h1 className="native-conversation-greeting" style={seatStyle}>{ui.rich("今天想做点什么？")}</h1>}
      <ConversationStarters style={seatStyle} hidden={!draftEmpty} onPreview={setPreview} onSelect={text => onStarter?.(text)} onOpenTemplates={onOpenTemplates} />
    </>}
    <section data-keyboard-open={(liveViewport?.occlusion ?? 0) > 24 || undefined} data-mascot={mascotEnabled || undefined} data-mascot-bubble-open={mascotBubbleOpen || undefined} data-mascot-body={mascotVisible ? mascotAppearance.bodyId : undefined} data-mascot-composer-blur={mascotVisible ? (mascotAppearance.composerBlur === false ? 'false' : 'true') : undefined} data-mascot-hover-blur={mascotEnabled ? (mascotAppearance.hoverBlur ? 'true' : 'false') : undefined} data-mascot-expanded-blur={mascotVisible ? (mascotAppearance.expandedBlur !== false ? 'true' : 'false') : undefined} data-mascot-candidate={mascotCandidate || undefined} data-mascot-material={mascotVisible ? mascotLook.palette.material : undefined} data-mascot-messages-open={mascotEnabled && presentation.mascotMessagesOpen || undefined} data-split={wideNote || undefined} data-seat-switching={switchingWideNote || undefined} data-split-preview={splitPreview || undefined} data-reminder={home && opened && !loading && presentation.view === 'peek' ? nativePresentation.reminder : undefined} data-home-return={returnToHome || undefined} data-arriving={arriving || undefined} data-note={Boolean(target?.noteId) || undefined} data-has-messages={presentation.hasMessages || undefined} data-composer-focused={presentation.composerFocused || undefined} data-composer-overlay={presentation.composerOverlayHeight > 0 || undefined} data-motion={longMotion ? 'long' : undefined} data-annotating={annotating || undefined} data-sheet={mobileSheet || undefined} data-dragging={dragging || undefined} data-sheet-height={sheetHeight !== undefined || undefined} data-rightbar={activeRightbar?.shown || undefined} ref={panelRef} data-centered={centered || undefined} data-layout={windowLayout ? "window" : "embedded"} data-presentation={windowLayout ? "expanded" : presentation.view} className="native-conversation-popover" role="region" aria-label={title} aria-hidden={!target || annotating || undefined} inert={annotating} hidden={!target} style={{
      ...(note ? noteIdentityStyle(note) : { '--note-accent': conversationAccent(identity.palette) }),
      '--note-surface-bg': wideNote ? surfaceBackground : undefined,
      '--native-composer-seat-height': `${composerSeatHeight}px`,
      '--native-composer-max': `${mascotCandidate && presentation.view === 'peek' && !windowLayout ? Math.max(MASCOT_COMPOSER_WIDTH.peek, presentation.mascotCandidateWidth) : (mascotEnabled ? MASCOT_COMPOSER_WIDTH : COMPOSER_WIDTH)[windowLayout ? 'expanded' : presentation.view]}px`,
      '--native-mascot-candidate-width': `${mascotCandidate ? presentation.mascotCandidateWidth : 0}px`,
      '--native-composer-width': 'min(var(--native-composer-max), 100%)',
      '--native-composer-height': `${composerCardHeight}px`,
      '--native-composer-bottom': `${composerCardBottom}px`,
      '--native-overlay-height': `${overlayHeight}px`,
      '--native-mascot-stack-height': `${mascotEnabled ? presentation.mascotStackHeight : 0}px`,
      '--native-mascot-stack-width': `${mascotEnabled ? presentation.mascotStackWidth : 0}px`,
      '--native-mascot-blur-height': `${mascotBlurHeight}px`,
      '--native-mascot-blur-width': `${mascotBlurWidth}px`,
      '--native-mascot-dock-width': mascotEnabled && mascotDockHeight > 0 ? (presentation.view === 'peek' ? `${MASCOT_COMPOSER_WIDTH.expanded}px` : 'var(--native-composer-layout-width, var(--native-composer-max))') : '0px',
      '--native-rightbar-width': `${activeRightbar?.width ?? 0}px`,
      '--native-header-height': `${headerHeight}px`,
      '--native-accessory-height': `${accessoryHeight}px`,
      // The box keeps its hover height; at rest the part above the composer is clipped away, so hovering reveals it in place.
      '--native-preview-height': `${composerSeatHeight + (presentation.hasMessages ? previewHeight('peek', (liveViewport?.height ?? window.innerHeight) - 16 - ((liveViewport?.width ?? window.innerWidth) <= 680 ? target?.noteId ? 60 : 138 : 70), composerSeatHeight) : 0)}px`,
      '--native-visible-preview-height': `${composerSeatHeight + (presentation.hasMessages && presentation.view === 'peek' ? CONVERSATION_PEEK_HEIGHT : 0)}px`,
      ...(appliedPanelVarsRef.current ?? (liveViewport ? { '--native-visible-height': `${liveViewport.height}px`, '--native-keyboard-inset': `${liveViewport.bottom}px`, '--native-keyboard-occlusion': `${liveViewport.occlusion}px` } : {})),
    } as CSSProperties & Record<string, string>}>
      <div className="native-conversation-column-body">
      <div className="native-conversation-column-aperture">
      <div ref={toolsSeatRef} className="native-conversation-note-tools" data-docked={toolsDocked || undefined} />
      <div className="native-conversation-column-inner">
      <NativeConversationMaterial live={!loading || retainingPaint} desktop={Boolean(target) && !windowLayout && !annotating}>
        {mascotSurfaceElement}
      </NativeConversationMaterial>
      <MobileGestureHint visible={mobileSheet && presentation.view === 'preview' && !dragging && !mascotEnabled} />
      {mobileSheet && <MobileEdgeSwipe className="native-conversation-edge-swipe" active={presentation.view === 'expanded' || dragging}
        onStart={() => beginSheet('edge', 0, performance.now())}
        onMove={({ distance }) => moveSheet('edge', distance, performance.now())}
        onEnd={endEdge} />}
      <div ref={headerRef} className="native-conversation-header" data-home-return={overlayClose || undefined} hidden={!overlayClose}>
        {showCornerScrollBottom && <button type="button" className="icon-button native-conversation-scroll-bottom" aria-label={ui("回到底部")} title={ui("回到底部")} onClick={scrollConversationToBottom}><ChevronDown size={20} /></button>}
        {overlayClose && <button type="button" className="icon-button native-conversation-home-return" data-home-unread={returnToHome && homeUnread || undefined} aria-label={overlayCloseLabel} title={overlayCloseLabel} onClick={requestBack}><X size={20} /></button>}
      </div>
      {target?.context?.runId && <ConversationRunContext key={target.context.runId} runId={target.context.runId} />}
      <div ref={accessoriesRef} className="conversation-accessories">
        {(missingCredential || (needsModel && !invitation)) && <div className="workbench-feedback"><FeedbackNotice tone="warning" message={ui('连接模型以开始')} action={{ label: ui('连接模型'), onPress: connectModel }} onClose={missingCredential ? () => setMissingCredential(false) : undefined} /></div>}
        {preparedBinding?.historyUnavailable && <div className="workbench-feedback"><FeedbackNotice tone="info" message={ui("原会话历史已不可用，已恢复为新对话。")}/></div>}
        {preparedSessionId&&<div className="conversation-session-inputs" hidden={loading||!target||!!openReference} inert={loading||!target}><RenderBoundary resetKey={preparedSessionId}><SessionInputs sessionId={preparedSessionId}/></RenderBoundary>{home&&opened&&!loading&&<RenderBoundary resetKey={preparedSessionId}><HomeSessionInputs key={preparedSessionId} homeSessionId={preparedSessionId} sessions={sessions??[]} frame={nativeFrame} publishForms={publishHomeForms} onOpenSession={onOpenTargetSession}/></RenderBoundary>}</div>}
        {currentBinding&&sessionDesktopId&&preparedSessionId&&<RenderBoundary resetKey={JSON.stringify([sessionDesktopId,preparedSessionId])}><ConversationReferences key={JSON.stringify([sessionDesktopId,preparedSessionId])} owner={{desktopId:sessionDesktopId,sessionId:preparedSessionId}} notes={notes} onOpenNote={onOpenReferenceNote ? (noteId, source) => onOpenReferenceNote(noteId, source, preparedSessionId) : undefined} onReferences={publishReferences} variant="composer" openId={openReference} onClose={()=>setOpenReference(undefined)} removeRequest={removeRequest}/></RenderBoundary>}
      </div>
      <div ref={frameWrapRef} className="native-conversation-frame-wrap" data-has-messages={presentation.hasMessages || undefined} data-loading={loading || undefined} data-retained-paint={retainingPaint || undefined}>
        <div className="native-conversation-frame-content">
        {shouldMountFrame && (
          <iframe
            key={frameKey}
            ref={bindNativeFrame}
            className="native-conversation-frame"
            name={nativeFrameName(client.transport.connectionId, locale)}
            src={frameSrc}
            title={ui("对话")}
            inert={loading || !target}
            onLoad={handleFrameLoad}
            onError={handleFrameError}
          />
        )}
        {welcome && <div className="native-conversation-welcome" data-note={scopedWelcome || undefined}>
          {noteWelcome
            ? <span className="ui-tile" data-size="lg" style={note ? noteTileStyle(note) : undefined} aria-hidden="true"><NoteIcon icon={note?.icon} size={24} /></span>
            : connectionWelcome
              ? <span className="ui-tile" data-size="lg" style={{ color: 'var(--note-accent, var(--primary))', background: 'color-mix(in srgb, var(--note-accent, var(--primary)) 14%, var(--background))' }} aria-hidden="true"><GitBranch size={24} /></span>
              : <WorkaMark size={96} />}
          <h2>{noteWelcome
            ? note?.title.trim() ? ui.rich("聊聊「{p0}」吧", { p0: note.title }) : ui.rich("聊聊这张便笺吧")
            : connectionWelcome
              ? ui.rich("聊聊「{p0}」吧", { p0: (activeConnection?.name ?? boundTitle)?.trim() || ui("连线") })
              : ui.rich("今天想做点什么？")}</h2>
          <p>{noteWelcome
            ? ui.rich("想了解什么，或需要我帮你调整哪里？")
            : connectionWelcome
              ? cleanConnectionGoal(activeConnection?.goal) || ui.rich("想了解什么，或需要我帮你调整哪里？")
              : ui.rich("说说你的想法，或直接问一个问题。")}</p>
          {onStarter && !scopedWelcome && !target?.childId && <ConversationStarters hidden={!draftEmpty} onSelect={onStarter} />}
        </div>}
        {(effectiveHistoryPending || activityPaint && !retainedActivity.current || wideNote) && !error && !centered && (windowLayout || presentation.view !== 'preview') && <div className="native-conversation-skeleton" data-fading={!effectiveHistoryPending && !loading || undefined} aria-hidden="true">
          <ConversationSkeleton label={ui("正在打开对话…")} />
        </div>}
        {loadingRow && <div className="native-conversation-loading" data-error={Boolean(error) || undefined} data-fading={!loading || undefined} data-tag-ready={tagReady || undefined} data-retained-paint={(retainingPaint || activityPaint && retainedActivity.current) || undefined} role={loading && !error ? "status" : undefined} aria-label={loading && !error ? ui("正在打开对话…") : undefined} style={note ? noteIdentityStyle(note) : undefined} onClick={() => { if (loading && !error && presentation.view === 'preview') changePresentation('expand'); }}>
          {!bare && <span ref={loadingLabelRef} className="native-conversation-loading-label"><span style={note ? (() => {
            const ink = (noteIdentityStyle(note) as Record<string, string>)['--note-accent']!;
            return { '--worka-identity-face': conversationFaceColor(ink, conversationPaper ?? 'var(--background)'), color: ink, background: 'var(--worka-identity-face)' } as CSSProperties;
          })() : pictureTheme === undefined ? undefined : identityStyle}>{note ? <NoteIcon icon={note.icon} size={14} /> : <ConversationIcon size={14} diameter={24} pictureTheme={pictureTheme} glyph={identity.glyph} />}</span><strong>{note?.title ?? boundTitle ?? composerCopy.newTitle}</strong></span>}
          {!error && <span className="native-conversation-loading-hint" role={loading ? "textbox" : undefined} aria-hidden={!loading || undefined} aria-disabled="true" aria-label={ui("连接后继续输入")}>
            {/* The live composer's twin (embedded-conversation.tsx): a narrow or split-column frame gets the short note hint.
                A selected session's history state already supplies its hint, before its handshake arrives. */}
            {!home && (closedStatus?.state === 'done' || closedStatus?.state === 'needs-you') && closedStatus.text ? closedStatus.text : note ? (wideNote || (viewport?.width ?? window.innerWidth) - 20 <= 520) ? composerCopy.noteShortPlaceholder : composerCopy.notePlaceholder.replace('{title}', note.title) : centered ? hint : home ? homePlaceholder(locale) : (samePresentationSession ? presentation.hasMessages : sessions?.some(session => session.id === requestedSessionId && (session.hasMessages || session.lastReplyAt))) ? composerCopy.continuePlaceholder : composerCopy.startPlaceholder}
          </span>}
          {error ? <>
            <details className="native-conversation-error" key={error} onToggle={event => {
              setErrorDetailsOpen(event.currentTarget.open);
              if (event.currentTarget.open && !windowLayout && presentation.view === 'preview') changePresentation('expand');
            }}>
              <summary aria-label={ui("对话暂不可用，查看错误详情")}>
                <AlertCircle size={16} aria-hidden="true" />
                <span className="native-conversation-error-copy">
                  <span role="alert">{error === STALE_PAGE ? ui(STALE_PAGE) : ui.rich("对话没有打开")}</span>
                  <span className="native-conversation-error-hint"><span>{ui.rich("查看详情")}</span><ChevronDown size={12} aria-hidden="true" /></span>
                </span>
              </summary>
              <div ref={errorDetailsRef} className="native-conversation-error-details overflow-auto">
                <strong>{error === STALE_PAGE ? ui(STALE_PAGE) : ui("暂时无法打开对话")}</strong>
                {error !== STALE_PAGE && <p>{ui.rich("重试会重新打开对话，不会发送草稿。")}</p>}
                <pre>{error === STALE_PAGE ? ui(STALE_PAGE) : error}</pre>
              </div>
            </details>
            {/* A stale page requires new code. A normal retry only reopens history,
                never submits the draft or repeats an unconfirmed send. */}
            {error === STALE_PAGE
              ? <Button className="native-conversation-retry" size="sm" variant="secondary" onClick={() => window.location.reload()}><RefreshCw size={14} />{ui.rich("刷新页面")}</Button>
              : <Button className="native-conversation-retry" size="sm" variant="secondary" onClick={() => { setRecoveryAttempts(0); void retry(); }}><RefreshCw size={14} />{ui.rich("重试")}</Button>}
          </> : activityPaint && <span className="native-conversation-loading-action"><LoaderCircle size={16} className="animate-spin" /></span>}
        </div>}
        </div>
      </div>
      </div>
      </div>
      </div>
      <div ref={identityFlightRef} className="native-conversation-identity-flight" aria-hidden="true" style={note ? noteIdentityStyle(note) : undefined}>
        <div ref={identityRef} className="native-conversation-avatar" style={note ? noteTileStyle(note) : identityStyle}><span className="native-conversation-identity-tail" style={{ '--worka-tail-shape': `path("${conversationTailPath}")` } as CSSProperties} />{note ? <NoteIcon icon={note.icon} size={17} /> : <ConversationIcon size={pictureTheme === undefined ? 17 : 14} diameter={24} pictureTheme={pictureTheme} glyph={identity.glyph} />}</div>
        <div ref={identityLabelRef}>{home ? null : note?.title ?? sessionTitle ?? ui("新对话")}</div>
      </div>
    </section>
    {imagePreview && Boolean(target) && <ImagePreviewLayer
      src={imagePreview.src}
      alt={imagePreview.alt}
      images={imagePreview.images}
      initialIndex={imagePreview.index}
      onPinImage={onPinToDesktop ? async (image, originRect) => {
        setImagePreview(undefined);
        if (!windowLayout && !isWideNoteLayout() && presentationViewRef.current === 'expanded') {
          changePresentation('collapse', true, false);
        }
        await onPinToDesktop({
          kind: 'image',
          images: [{ src: image.src, ...(image.alt ? { alt: image.alt } : {}) }],
          ...(originRect ? { originRect } : {}),
          source: {
            ...(preparedSessionId ? { sessionId: preparedSessionId } : {}),
            ...(pinSourceLabelRef.current ? { label: pinSourceLabelRef.current } : {}),
          },
        });
      } : undefined}
      onClose={() => setImagePreview(undefined)}
    />}
    </>
  );
});

