import { validHomeInteractionSessions, validHomeHostForms } from './home-interactions-contract';
import { parseComposerNextStep } from './next-step-contract';
import { validCreatedNotes, validHomeHandoffSessions } from './created-note-contract';
import { validNoteLinkCatalog, validConnectionLinkCatalog, validSessionLinkCatalog } from './note-link-catalog';
import { validComposerDraftUpdate, validSavedComposerDraft, validSavedConversation } from './conversation-recovery-contract';
/** Host integration protocol, independent of RPC and author iframe protocol versions. */
export const NATIVE_BRIDGE = 'dsh-workbench-native';
export const NATIVE_BRIDGE_VERSION = 1;
export const NATIVE_ENVELOPE = { bridge: NATIVE_BRIDGE, version: NATIVE_BRIDGE_VERSION } as const;
export const NATIVE_PRESENTATION_HANDLER = '__workaReceiveNativePresentation' as const;
export type NativePresentationFrame = HTMLIFrameElement & {
  [NATIVE_PRESENTATION_HANDLER]?: (data: Record<string, unknown>) => boolean;
};
export type NativeDirection = 'host-to-native' | 'native-to-host';
export type NativeSheetGesture = { phase: 'start' | 'move' | 'end' | 'cancel'; gestureId: number; y: number; time: number };
/** The composer's real width in each presentation, clamped to its frame. The native card lays out at it and the host
 * material, loading row and identity seat follow it; the host animates every change between two of them. */
export const COMPOSER_WIDTH = { preview: 600, peek: 800, expanded: 1000 } as const;
/** Home changes the composer only; transcript and native editor keep their existing seats. */
export const MASCOT_COMPOSER_WIDTH = { preview: 64, peek: 360, expanded: COMPOSER_WIDTH.expanded } as const;
export const MASCOT_FACE_HEIGHT = 56;
/** Read facts owned by the host. Native presentation never advances these cursors. */
export type NativePinOriginRect = {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
};

export type NativePinToDesktopPayload = {
  readonly kind: 'image' | 'message';
  readonly text?: string;
  readonly caption?: string;
  readonly images?: readonly { readonly src: string; readonly alt?: string }[];
  readonly messageId?: string;
  readonly role?: 'assistant' | 'user' | 'notice';
  readonly originRect?: NativePinOriginRect;
};

export type MascotUnreadProjection = {
  sessionId: string;
  seenReplyAt: number;
  lastReplyAt: number;
  lastReplyRequestId?: string;
  noticeIds: readonly string[];
};
/** The native paint acknowledgement applies only to the exact host facts it received. */
export function mascotUnreadReceipt(value: MascotUnreadProjection | undefined): string | undefined {
  return value && JSON.stringify([value.sessionId, value.seenReplyAt, value.lastReplyAt,
    value.lastReplyRequestId ?? null, [...value.noticeIds].sort()]);
}
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 1024;
const connection = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(value);
/** The mascot reaches the native composer as resolved colours only: no design ids, no code. */
function validMascot(value: unknown): boolean {
  if (!record(value) || (value.colorScheme !== 'light' && value.colorScheme !== 'dark') || !record(value.palette)) return false;
  const palette = value.palette;
  const css = (item: unknown, max = 160) => typeof item === 'string' && item.length > 0 && item.length <= max && !/[;{}<>\\]/.test(item);
  return ['surface', 'ink', 'muted', 'accent', 'accentInk'].every(key => css(palette[key]))
    && (palette.material === 'solid' || palette.material === 'glass')
    && (palette.sendIcon === undefined || css(palette.sendIcon, 4096) && String(palette.sendIcon).startsWith('url("data:image/svg+xml,'));
}
function validMascotUnread(value: unknown, sessionId: unknown): boolean {
  return record(value) && value.sessionId === sessionId && text(value.sessionId)
    && ['seenReplyAt', 'lastReplyAt'].every(key => typeof value[key] === 'number' && Number.isFinite(value[key]) && Number(value[key]) >= 0)
    && (value.lastReplyRequestId === undefined || text(value.lastReplyRequestId))
    && Array.isArray(value.noticeIds) && value.noticeIds.length <= 4096 && value.noticeIds.every(text);
}
function validComposerChrome(chrome: unknown, sessionId: unknown): boolean {
  return record(chrome) && text(chrome.title)
    && (chrome.locale === undefined || text(chrome.locale))
    && (chrome.icon === undefined || record(chrome.icon) && (chrome.icon.type === 'emoji' && text(chrome.icon.value) || chrome.icon.type === 'svg' && typeof chrome.icon.src === 'string' && (chrome.icon.monochrome === undefined || typeof chrome.icon.monochrome === 'boolean')))
    && (chrome.note === undefined || typeof chrome.note === 'boolean')
    && (chrome.home === undefined || typeof chrome.home === 'boolean')
    && (chrome.agentBubbles === undefined || typeof chrome.agentBubbles === 'boolean')
    && (chrome.composerBlur === undefined || typeof chrome.composerBlur === 'boolean')
    && (chrome.mascotRecommended === undefined || typeof chrome.mascotRecommended === 'boolean')
    && (chrome.mascotUnread === undefined || chrome.home === true && validMascotUnread(chrome.mascotUnread, sessionId))
    && (chrome.mascot === undefined || chrome.home === true && validMascot(chrome.mascot))
    && (chrome.modelSetupPrompt === undefined || text(chrome.modelSetupPrompt))
    && (chrome.bare === undefined || typeof chrome.bare === 'boolean')
    && (chrome.arriving === undefined || typeof chrome.arriving === 'boolean')
    && (chrome.seatSwitched === undefined || typeof chrome.seatSwitched === 'boolean')
    && (chrome.glyph === undefined || typeof chrome.glyph === 'string')
    && (chrome.pictureIdentity === undefined || typeof chrome.pictureIdentity === 'boolean')
    && (chrome.placeholder === undefined || typeof chrome.placeholder === 'string' && chrome.placeholder.length <= 200)
    && (chrome.paper === undefined || typeof chrome.paper === 'string')
    && (chrome.ink === undefined || typeof chrome.ink === 'string')
    && (chrome.accent === undefined || typeof chrome.accent === 'string')
    && (chrome.messageAccent === undefined || typeof chrome.messageAccent === 'string')
    && (chrome.pale === undefined || typeof chrome.pale === 'string')
    && (chrome.narrow === undefined || typeof chrome.narrow === 'boolean')
    && (chrome.muted === undefined || typeof chrome.muted === 'string')
    && (chrome.mutedLight === undefined || typeof chrome.mutedLight === 'string')
    && (chrome.surfaceDeep === undefined || typeof chrome.surfaceDeep === 'string')
    && (chrome.foreground === undefined || typeof chrome.foreground === 'string')
    && (chrome.fontFamily === undefined || typeof chrome.fontFamily === 'string')
    && (chrome.switcherOpen === undefined || typeof chrome.switcherOpen === 'boolean')
    && (chrome.status === undefined || ['working', 'done', 'needs-you'].includes(String(chrome.status)))
    && (chrome.statusText === undefined || typeof chrome.statusText === 'string' && chrome.statusText.length <= 200)
    && typeof chrome.canCreate === 'boolean' && typeof chrome.canAnnotate === 'boolean' && typeof chrome.annotating === 'boolean';
}
function rect(value: unknown) {
  return record(value) && ['left', 'top', 'width', 'height'].every(key => typeof value[key] === 'number' && Number.isFinite(value[key]))
    && Number(value.width) > 0 && Number(value.height) > 0;
}
export function nativeVersionMismatch(value: unknown) {
  return record(value) && value.bridge === NATIVE_BRIDGE && value.version !== NATIVE_BRIDGE_VERSION;
}
/** Envelope/dispatch schema; reference RPC payloads retain their own domain validation. */
export function validNativeMessage(value: unknown, direction: NativeDirection): boolean {
  if (!record(value) || value.bridge !== NATIVE_BRIDGE || value.version !== NATIVE_BRIDGE_VERSION) return false;
  const token = text(value.token), session = text(value.sessionId);
  if (direction === 'native-to-host') {
    switch (value.type) {
      case 'recovery-ready': return token && session && connection(value.connectionId) && typeof value.accepted === 'boolean'
        && (value.requestId === undefined || text(value.requestId)) && (value.message === undefined || typeof value.message === 'string');
      case 'recovery-read': return token && session && text(value.requestId) && connection(value.connectionId);
      case 'recovery-write': return token && session && text(value.requestId) && connection(value.connectionId)
        && (value.conversation !== undefined || value.draft !== undefined)
        && (value.conversation === undefined || validSavedConversation(value.conversation) && value.conversation.sessionId === value.sessionId)
        && (value.draft === undefined || validComposerDraftUpdate(value.draft));
      case 'ready': return true;
      case 'checkpoint-result': return token && session && text(value.requestId) && connection(value.connectionId) && typeof value.accepted === 'boolean'
        && (value.message === undefined || typeof value.message === 'string');
      case 'composer-action': return token && session && ['create', 'annotate', 'recent', 'conversations', 'connect-model'].includes(String(value.action))
        && (value.open === undefined || typeof value.open === 'boolean');
      case 'protocol-mismatch': return typeof value.message === 'string';
      case 'close': case 'desktop': return token;
      case 'image-preview': return token && session && typeof value.src === 'string' && value.src.length > 0 && value.src.length <= 16_000_000
        && (value.alt === undefined || typeof value.alt === 'string' && value.alt.length <= 1024)
        && (value.images === undefined || Array.isArray(value.images) && value.images.length >= 1 && value.images.length <= 256
          && value.images.every(item => record(item) && typeof item.src === 'string' && item.src.length > 0 && item.src.length <= 16_000_000
            && (item.alt === undefined || typeof item.alt === 'string' && item.alt.length <= 1024)))
        && (value.index === undefined || typeof value.index === 'number' && Number.isSafeInteger(value.index) && value.index >= 0
          && (!Array.isArray(value.images) || value.index < value.images.length));
      case 'pin-to-desktop': return token && session
        && (value.kind === 'image' || value.kind === 'message')
        && (value.text === undefined || typeof value.text === 'string' && value.text.length <= 100_000)
        && (value.caption === undefined || typeof value.caption === 'string' && value.caption.length <= 1000)
        && (value.messageId === undefined || text(value.messageId))
        && (value.role === undefined || value.role === 'assistant' || value.role === 'user' || value.role === 'notice')
        && (value.originRect === undefined || rect(value.originRect))
        && (value.images === undefined || Array.isArray(value.images) && value.images.length >= 1 && value.images.length <= 12
          && value.images.every(item => record(item) && typeof item.src === 'string' && item.src.length > 0 && item.src.length <= 16_000_000
            && (item.alt === undefined || typeof item.alt === 'string' && item.alt.length <= 1024)))
        && (Boolean(typeof value.text === 'string' && value.text.trim()) || Boolean(Array.isArray(value.images) && value.images.length > 0));
      case 'rightbar-state': return token && session && typeof value.shown === 'boolean'
        && typeof value.width === 'number' && Number.isSafeInteger(value.width) && value.width >= 0;
      case 'cleared': return token && session;
      case 'opened': case 'session': return token && session;
      case 'loading': return token && session && (value.reload === undefined || typeof value.reload === 'boolean');
      case 'error': return token && session && typeof value.message === 'string'
        && (value.retryable === undefined || typeof value.retryable === 'boolean')
        && (value.boot === undefined || typeof value.boot === 'boolean')
        && (value.connectionId === undefined || connection(value.connectionId));
      case 'draft-state': return token && session && typeof value.empty === 'boolean';
      case 'composer-buffer-result': return token && session && text(value.requestId) && typeof value.accepted === 'boolean'
        && typeof value.filePending === 'boolean'
        && Array.isArray(value.fileIds) && value.fileIds.length <= 30 && value.fileIds.every(text)
        && (value.position === undefined || Number.isSafeInteger(value.position) && Number(value.position) >= 0);
      case 'composer-buffer-navigation': return token && session && text(value.requestId) && Number.isSafeInteger(value.completed) && Number(value.completed) >= 0;
      case 'composer-idle': return token && session && typeof value.idle === 'boolean';
      case 'recommendation-dismiss': return token && session && connection(value.connectionId)
        && text(value.desktopId) && text(value.candidateId) && text(value.candidateToken);
      case 'missing-model-credential':
      case 'model-credential-cleared': return token && session;
      case 'content-focus': return token && session;
      case 'page-navigate': return token && session && text(value.href)
        && (value.sourceCollapsed === undefined || typeof value.sourceCollapsed === 'boolean')
        && (value.anchor === undefined || record(value.anchor)
          && typeof value.anchor.x === 'number' && Number.isFinite(value.anchor.x)
          && typeof value.anchor.y === 'number' && Number.isFinite(value.anchor.y));
      case 'back-result': return token && session && text(value.requestId) && typeof value.handled === 'boolean';
      case 'sheet-gesture': return token && session && ['start', 'move', 'end', 'cancel'].includes(String(value.phase))
        && Number.isSafeInteger(value.gestureId) && Number(value.gestureId) > 0
        && typeof value.y === 'number' && Number.isFinite(value.y)
        && typeof value.time === 'number' && Number.isFinite(value.time) && value.time >= 0;
      case 'created-note-open': return token && session && text(value.noteId) && text(value.callId);
      case 'reference-submit': return token && session && record(value.request);
      case 'reference-status': return token && session && text(value.desktopId) && text(value.requestId);
      case 'reply-origin': return token && session && text(value.requestId) && text(value.callId)
        && (value.noteId === undefined || text(value.noteId)) && (value.rect === null || rect(value.rect));
      case 'reference-cancel': return token && session && text(value.requestId);
      case 'reference-action': return token && session && text(value.referenceId) && ['open', 'remove'].includes(String(value.action));
      case 'presentation': return token && session && ['preview', 'peek', 'expanded'].includes(String(value.view))
        && (value.reminder === undefined || text(value.reminder))
        && (value.historySessionId === undefined || text(value.historySessionId))
        && (value.expandSource === undefined || value.expandSource === 'focus' || value.expandSource === 'expand')
        && typeof value.hasMessages === 'boolean' && typeof value.composerHeight === 'number' && Number.isFinite(value.composerHeight) && value.composerHeight >= 0
        && (value.canScrollToBottom === undefined || typeof value.canScrollToBottom === 'boolean')
        && ['mascotStackHeight', 'mascotStackWidth', 'mascotCandidateWidth'].every(key => value[key] === undefined || typeof value[key] === 'number' && Number.isFinite(value[key]) && Number(value[key]) >= 0)
        && (value.mascotPileOpen === undefined || typeof value.mascotPileOpen === 'boolean')
        && (value.mascotMessagesReady === undefined || typeof value.mascotMessagesReady === 'boolean')
        && (value.mascotMessagesOpen === undefined || typeof value.mascotMessagesOpen === 'boolean')
        && (value.mascotQuestionPending === undefined || typeof value.mascotQuestionPending === 'boolean')
        && (value.mascotQuestionAnswerReceipt === undefined || typeof value.mascotQuestionAnswerReceipt === 'string'
          && value.mascotQuestionAnswerReceipt.length > 0 && value.mascotQuestionAnswerReceipt.length <= 4096)
        && (value.mascotMessagesReceipt === undefined || typeof value.mascotMessagesReceipt === 'string' && value.mascotMessagesReceipt.length <= 4_300_000);
      default: return false;
    }
  }
  switch (value.type) {
    case 'recovery-refresh': return token && session && text(value.requestId) && connection(value.connectionId);
    case 'recovery-result': return token && session && text(value.requestId) && connection(value.connectionId) && typeof value.accepted === 'boolean'
      && (value.draft === undefined || validSavedComposerDraft(value.draft));
    case 'back': return token && session && text(value.requestId);
    case 'checkpoint': return token && session && text(value.requestId) && connection(value.connectionId);
    case 'resume': return token && session && connection(value.connectionId);
    case 'init': return token && session && text(value.surfaceId)
      && (value.connectionId === undefined || connection(value.connectionId))
      && (value.recovery === undefined || typeof value.recovery === 'boolean')
      && (value.layout === undefined || ['embedded', 'window'].includes(String(value.layout)))
      && (value.expanded === undefined || typeof value.expanded === 'boolean')
      && (value.home === undefined || typeof value.home === 'boolean')
      && (value.desktopId === undefined || text(value.desktopId))
      && (value.noteId === undefined || text(value.noteId))
      && (value.parentSessionId === undefined || text(value.parentSessionId))
      && (value.childId === undefined || text(value.childId))
      && (value.prefill === undefined || typeof value.prefill === 'string')
      && (value.historyRevealAfter === undefined || typeof value.historyRevealAfter === 'number' && Number.isFinite(value.historyRevealAfter))
      && (value.chrome === undefined || validComposerChrome(value.chrome, value.sessionId));
    case 'composer-candidate': return token && session && (value.candidate === null || Boolean(parseComposerNextStep(value.candidate)));
    case 'composer-buffer': return token && session && text(value.requestId) && typeof value.text === 'string' && value.text.length <= 256_000
      && Array.isArray(value.files) && value.files.length <= 30
      && value.files.every(item => record(item) && text(item.id) && typeof File !== 'undefined' && item.file instanceof File);
    case 'composer-buffer-focus': return token && session && text(value.requestId) && text(value.bufferOwner) && Array.isArray(value.actions) && value.actions.length <= 1024
      && Number.isSafeInteger(value.completed) && Number(value.completed) >= 0 && Number(value.completed) <= value.actions.length
      && (value.restoreBufferedFocus === undefined || typeof value.restoreBufferedFocus === 'boolean')
      && (value.start === undefined || Number.isSafeInteger(value.start) && Number(value.start) >= 0)
      && (value.end === undefined || Number.isSafeInteger(value.end) && Number(value.end) >= Number(value.start))
      && value.actions.every(action => record(action) && (action.kind === 'tab' && (action.direction === 1 || action.direction === -1)
        || action.kind === 'submit' && typeof action.ctrl === 'boolean' && typeof action.meta === 'boolean'
        || (action.kind === 'text' || action.kind === 'type') && typeof action.text === 'string' && action.text.length <= 256_000
        || action.kind === 'key' && text(action.key) && typeof action.code === 'string' && action.code.length <= 128
          && typeof action.ctrl === 'boolean' && typeof action.meta === 'boolean' && typeof action.alt === 'boolean' && typeof action.shift === 'boolean'));
    case 'composer-buffer-release': return token && session && text(value.requestId);
    case 'composer-focus': return token && session && (value.target === 'annotation' || value.target === 'draft' && text(value.requestId)
      && (value.text === undefined || typeof value.text === 'string' && value.text.length <= 4000));
    case 'composer-placeholder': return token && session && typeof value.placeholder === 'string' && value.placeholder.length <= 200;
    case 'composer-chrome': return token && session && validComposerChrome(value.chrome, value.sessionId);
    case 'created-notes': return token && session && validCreatedNotes(value.notes);
    case 'note-link-catalog': return token && session && validNoteLinkCatalog(value.notes)
      && (value.connections === undefined || validConnectionLinkCatalog(value.connections))
      && (value.sessions === undefined || validSessionLinkCatalog(value.sessions));
    case 'home-host-forms': return token && session && validHomeHostForms(value.forms);
    case 'home-interactions': return token && session && validHomeInteractionSessions(value.sessions);
    case 'home-handoff-sessions': return token && session && typeof value.home === 'boolean' && validHomeHandoffSessions(value.sessions);
    case 'home-reply-quotes': return token && session && Array.isArray(value.quotes)
      && value.quotes.every(item => record(item) && text(item.requestId)
        && record(item.replyContext) && text(item.replyContext.sessionId) && text(item.replyContext.messageId)
        && (item.preview === undefined || typeof item.preview === 'string' && item.preview.length <= 1024));
    case 'reply-origin-request': return token && session && text(value.requestId) && text(value.callId) && (value.noteId === undefined || text(value.noteId));
    case 'presentation': return token && session && (value.action === 'remind' ? text(value.requestId)
      : ['expand', 'collapse', 'window', 'embedded', 'clear-reminder', 'scroll-to-bottom', 'dismiss-rightbar'].includes(String(value.action))
        && (value.manual === undefined || value.action === 'collapse' && typeof value.manual === 'boolean'));
    case 'reference-state': return token && session && record(value.owner) && text(value.owner.desktopId) && value.owner.sessionId === value.sessionId && Array.isArray(value.references) && value.references.length <= 128;
    case 'reference-result': return token && text(value.requestId) && ['accepted', 'failed', 'unknown'].includes(String(value.state));
    case 'reference-reconciled': return token && session && text(value.requestId) && ['accepted', 'failed'].includes(String(value.state));
    default: return false;
  }
}

