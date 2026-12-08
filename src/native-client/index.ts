import { nativeCopy, nativeMessages } from './messages';
import { failureCopy } from '../model-failure-message';
import { installEscapePress } from '../escape-press';
import { HomeInteractionTargets } from '../home-interactions-contract';
import { registerHomeInteractions } from './home-interactions';
import { registerApprovalPresentation } from './approval-presentation';
import {registerMessagePresentation} from './message-presentation-view';
import { registerHomeNotebookProjection } from './home-notebook-projection';
import { registerReplyFold } from './reply-fold-view';
import { registerMessageImageStacks } from './message-image-stack';
import { watchModelSwitch } from './session-switch';
import { watchConversationRecovery } from './conversation-recovery';
import { selectMessages } from '@dsh-workbench/runtime/internal';
import { parseComposerNextStep } from '../next-step-contract';
import { CreatedNotes, registerCreatedNotes } from './created-notes';
import { MarkdownNoteCatalog, objectMarkdownLink } from './markdown-object-links';
import { readReplyOrigin } from './reply-origin';
import { nativeConnectionId } from '../../vendor/dsh-conversation/src/client/storage-scope';
import { NATIVE_BRIDGE as bridge, NATIVE_ENVELOPE, NATIVE_PRESENTATION_HANDLER, nativeVersionMismatch, validNativeMessage, type NativePresentationFrame } from '../native-conversation-contract';
import { SwitchDraftBuffer } from './switch-draft-buffer';
import { selectBufferedRange } from './composer-buffer-selection';
import { BufferedNavigation, bufferedActiveElement, mayStartBufferedFocus, mayRestoreBufferedFocus, performBufferedKey, performBufferedNavigation, type BufferedNavigationAction } from './buffered-navigation';
import { BufferedFilePaste } from './buffered-file-paste';
import type { InputActions, IConversation } from '@deepseek-ai/dsh-client-ui-conversation/client';
import { NativeHistoryReveal } from './history-reveal';
import { presentedHistorySession } from './history-deck';
import { NativeHistoryTransition } from './history-transition';
import { settleNativeReading } from './reading-position';
import { interceptImagePreviews } from './image-preview';
import { internalWorkbenchLink, workbenchPageUrl } from '../workbench-page-link';
import { NativeReferenceAdmission } from './reference-admission';
import { visibleHomeReply } from './home-reply-reference';
import { parseReferenceChips, type PendingReference, type ReferenceSendResult } from '../reference-send-contract';
import { NativePresentation } from './presentation';
import { connectNativeRightbar } from './rightbar-presentation';
import { waitForSessionCatalog } from './session-catalog';
import { registerEmbeddedConversation, scrollNativeConversationToBottom } from './embedded-conversation';
import { mountModelSettings } from './model-settings';
import { applyFontFamily } from '@dsh-workbench/runtime/internal';
import { observeNativeComposer, type ObserveNativeComposer } from './composer-readiness';
import type { Context } from '@deepseek-ai/cordis';
import type { ISessions, SessionSnapshot, SessionReference, SessionRetainOptions } from '@deepseek-ai/dsh-api-session-controller/client';
import type {} from '@deepseek-ai/dsh-client-ui-layout/client';
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client';
import { getLocale, normalizeLocale, setLocale } from '@dsh-workbench/runtime/internal';
import designTokens from '../../sdk/runtime/src/design-tokens.css' with {type: 'text'};
import type { SessionId } from '@deepseek-ai/dsh-session/types';

import { createElement } from 'react';
import type {} from '@deepseek-ai/dsh-api-workspace-controller/client';
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client';
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client';
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client';
import type {} from '@deepseek-ai/dsh-client-ui-input-trigger/client';
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client';
import type { ModelDirectory } from '../../vendor/dsh-model-selection/src/client/directory';

export const inject = ['sessions', 'layout', 'sidebarRight', 'slots', 'workspaces', 'uiWorkspace', 'conversation', 'uiConversation', 'locale'];
const styleId = 'dsh-workbench-native-header-style';

function retryableOpenError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error.code === 'gateway/internal' || error.code === 'gateway/cancelled');
}

function ensureStyles(): void {
  if (typeof document === 'undefined' || document.getElementById(styleId)) return;
  const style = document.createElement('style');
  style.id = styleId;
  style.textContent = designTokens + `
    html[data-worka-native], html[data-worka-native] body { margin: 0; width: 100%; height: 100%; overflow: hidden; overscroll-behavior: none; background: transparent !important; }
    html[data-worka-home] [data-chat-running],
    html[data-worka-home] [data-worka-working],
    html[data-worka-home] [data-codex-process-turn],
    html[data-worka-home] [data-queue-dock],
    :is([data-worka-history-home], html[data-worka-home] :is([data-worka-history-current]:not([data-worka-history-owner]), [data-worka-bound-history])) :is([data-step-process], [data-chat-flow-kind="tool-call"], [data-chat-flow-kind="turn-process"], [data-chat-flow-kind="model-retry"], [data-chat-flow-kind="compaction"], [data-chat-flow-kind="manual-compaction"], [data-chat-flow-kind="system-prompt"], [data-chat-flow-kind="relay-codex-activity"], [data-chat-flow-kind="relay-claude-activity"]) { display: none !important; }
    html[data-worka-native] [data-codex-activity-group] > button > span:first-of-type,
    html[data-worka-native] [data-codex-activity] [data-disclosure-row] [class$="_title"] {
      white-space: normal;
      overflow-wrap: anywhere;
      text-overflow: clip;
    }
    html[data-worka-native] [data-codex-activity] [data-disclosure-row] [class*="_header"],
    html[data-worka-native] [data-codex-activity] [data-disclosure-row] [class*="_row"] {
      height: auto;
      min-height: 23px;
    }
    [data-worka-turn-action-row] {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      column-gap: var(--ui-radius-sm);
    }
    [data-worka-turn-action] {
      min-height: var(--ui-control-sm);
      padding-inline: var(--ui-radius-xs);
      border: 0;
      border-radius: var(--ui-radius-sm);
      background: transparent;
      color: var(--dsw-alias-state-business-primary);
      font: inherit;
      font-size: var(--ui-text-small);
      cursor: pointer;
    }
    [data-worka-turn-action]:hover { background: var(--dsw-alias-interactive-bg-hover); }
    [data-worka-turn-action]:focus-visible {
      outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
      outline-offset: 2px;
    }
    [data-worka-history-readonly] [data-worka-turn-action] { display: none; }
    @media (max-width: 768px), (pointer: coarse) {
      [data-worka-turn-action] { min-height: var(--ui-touch); }
    }
    /* Home keeps its native Todo mounted; only the fully opened conversation
       shows it. Follow the reveal target immediately, including while closing. */
    html[data-worka-home] [data-worka-mascot-motion]:not([data-worka-mascot-motion="expanded"]) [data-testid="todo-panel"],
    html[data-worka-home] [data-worka-embedded]:not([data-worka-embedded="expanded"]) [data-conversation-region="composer"]:not([data-worka-mascot-motion]) [data-testid="todo-panel"] { display: none !important; }
    [hidden="until-found"]:has([data-worka-home-link]) { content-visibility: visible !important; }
    .dsh-worka-header-btn {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      height: 28px;
      padding: 0 10px 0 8px;
      border-radius: var(--ui-radius-pill);
      border: 0.5px solid var(--dsw-alias-border-l4, transparent);
      background: var(--dsw-alias-bg-module-platform, transparent);
      color: var(--dsw-alias-label-primary, currentColor);
      text-decoration: none;
      font-family: var(--dsw-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
      font-size: var(--ui-text-small);
      font-weight: 500;
      line-height: 28px;
      white-space: nowrap;
      transition: background-color 0.15s ease, border-color 0.15s ease, opacity 0.15s ease;
      user-select: none;
      box-sizing: border-box;
    }
    .dsh-worka-header-btn:hover {
      background: var(--dsw-alias-interactive-bg-hover, transparent);
      border-color: var(--dsw-alias-border-l3, transparent);
    }
    .dsh-worka-header-mark {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .dsh-worka-header-arrow {
      font-size: var(--ui-text-caption);
      opacity: 0.7;
      margin-left: 1px;
    }
  `;
  document.head.appendChild(style);
}

function renderWorkaLogo(size = 16) {
  return createElement('svg', {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    xmlns: 'http://www.w3.org/2000/svg',
    className: 'dsh-worka-header-mark',
    'aria-hidden': 'true',
  },
    createElement('rect', {
      x: 4.5,
      y: 4.5,
      width: 7,
      height: 15,
      rx: 2.5,
      transform: 'rotate(-15 8 12)',
      fill: 'currentColor',
      opacity: 0.5,
    }),
    createElement('rect', {
      x: 12.5,
      y: 4.5,
      width: 7.5,
      height: 15,
      rx: 2.5,
      transform: 'rotate(15 16.2 12)',
      fill: 'var(--color-primary, var(--primary, #2563eb))',
    }),
    createElement('circle', {
      cx: 16.5,
      cy: 15.5,
      r: 1.3,
      fill: '#ffffff',
    })
  );
}

function renderHeaderButton(locale: string) {
  ensureStyles();
  const m = selectMessages(nativeMessages, locale);
  return createElement('a', {
    href: '/workbench/',
    title: m.openWorkaTitle,
    'aria-label': m.openWorkaTitle,
    className: 'dsh-worka-header-btn',
  },
    renderWorkaLogo(16),
    createElement('span', null, m.openWorka),
    createElement('span', { className: 'dsh-worka-header-arrow', 'aria-hidden': 'true' }, '↗')
  );
}

/** Bind the ordinary Harness conversation to its same-origin workbench owner. */
export function apply(ctx: Context): void { mountNativeClient(ctx); }

/** Persistence port stays explicit for isolated bridge verification. */
export function mountNativeClient(ctx: Context, observeComposer: ObserveNativeComposer = observeNativeComposer): void {
  // The bundled session controller implements ISessions; stock DSH types still describe the legacy SessionStore.
  const sessions = ctx.sessions as unknown as ISessions;
  // The installed public locale service; keep this small port independent of
  // settings UI declarations, which bring the stock session controller types.
  const localeService = (ctx as Context & { locale: { getSnapshot(): { active: string }; setLocale(locale: string): void } }).locale;
  if (window.parent === window) {
    // 顶栏 utilities 按钮
    ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
      name: 'conversation.session.header.utilities', id: 'worka-header', order: -20,
    }, () => renderHeaderButton(localeService.getSnapshot().active)));
    return;
  }
  try {
    if (window.parent.location.origin !== window.location.origin || !window.parent.location.pathname.startsWith('/workbench')) return;
  } catch { return; }
  const connectionId = nativeConnectionId();
  if (mountModelSettings(ctx, connectionId)) return;
  ensureStyles();
  const presentation = new NativePresentation();
  ctx.effect(() => {
    const interact = () => presentation.acknowledgeReminder();
    document.addEventListener('pointerdown', interact, true);
    document.addEventListener('keydown', interact, true);
    return () => {
      document.removeEventListener('pointerdown', interact, true);
      document.removeEventListener('keydown', interact, true);
    };
  });
  const scopedInputActions = new Map<string, { actions: InputActions }>();
  registerEmbeddedConversation(ctx, presentation, scopedInputActions);
  ctx.effect(() => {
    // Only this embedded DSH document receives the system-font repair. Preserve
    // its own custom first family and restore an existing inline token on unload.
    const root = window.document?.documentElement;
    const previousFont = root?.style.getPropertyValue('--dsw-font-family');
    const previousPriority = root?.style.getPropertyPriority('--dsw-font-family');
    const nativeFont = root ? window.getComputedStyle(root).getPropertyValue('--dsw-font-family') : '';
    const resolvedFont = root ? applyFontFamily(nativeFont, window.document) : nativeFont;
    const repairFont = resolvedFont !== nativeFont;
    if (repairFont) root!.style.setProperty('--dsw-font-family', resolvedFont, previousPriority);
    ctx.layout.setEmbedded(true);
    window.document?.documentElement?.setAttribute('data-worka-native', '');
    const historyReveal: NativeHistoryReveal = new NativeHistoryReveal(window.document, () => historyTransition.release());
    const historyTransition: NativeHistoryTransition = new NativeHistoryTransition(window.document, () => historyReveal.freeze());
    let surfaceId = 'desktop';
    let token: string | undefined;
    let opening = false;
    let bindingReady = false;
    let catalogWait = new AbortController();
    let generation = 0;
    let pending: { token: string; sessionId: string; reacknowledge?: boolean } | undefined;
    let unwatch: (() => void) | undefined;
    let switchPending: (() => Promise<void> | undefined) | undefined;
    let recoveryReceiver: ((value: Record<string, unknown>) => void) | undefined;
    let recoveryCheckpoint: (() => Promise<void>) | undefined;
    let recoveryEnabled = false;
    let lastSession: string | undefined;
    let lastDesktopId: string | undefined;
    let disposed = false;
    const publish = (message: Record<string, unknown>) => window.parent.postMessage({ ...NATIVE_ENVELOPE, ...message, connectionId }, window.location.origin);
    const frame = window.frameElement;
    const hostDocument = frame?.ownerDocument;
    const closeInputMenu = (sessionId = lastSession) => {
      if (!sessionId) return;
      const scope = sessions.scope?.(sessionId as SessionId);
      const triggers = scope && ctx.get('inputTriggers')?.sessionOf(scope);
      if (triggers?.menu.getSnapshot().open) triggers.dismiss();
    };
    // Outside presses and focus changes in Worka never reach the native menu's document.
    const dismissInputMenu = (event: Event) => {
      if (event.target !== frame && !opening && bindingReady) closeInputMenu();
    };
    hostDocument?.addEventListener('pointerdown', dismissInputMenu, true);
    hostDocument?.addEventListener('focusin', dismissInputMenu, true);
    const rightbar = connectNativeRightbar(presentation, ctx.layout.rightbarInfo, ctx.sidebarRight,
      () => !disposed && !opening && bindingReady && Boolean(token && lastSession),
      state => { if (!disposed && token && lastSession) publish({ type: 'rightbar-state', token, sessionId: lastSession, ...state }); });
    presentation.onCollapse = reason => {
      const sessionId = lastSession;
      // The rightbar follows native navigation and may already belong to the incoming session.
      if (reason !== 'binding') rightbar.dismiss();
      closeInputMenu(sessionId);
      if (sessionId) window.document.dispatchEvent(new window.document.defaultView!.CustomEvent('worka:composer-collapse', { detail: { sessionId } }));
    };
    const composer = observeComposer(window.document, () => {
      if (disposed || opening || !bindingReady || !lastSession || !token) return;
      const session = sessions.binding(lastSession as SessionId)?.session;
      publishSessionStatus(lastSession, session?.getSnapshot() ?? { openState: 'cold', openError: null });
    });
    /** Text the Workbench asked to place in this session's composer once it opens. */
    let prefill: { sessionId: string; text: string } | undefined;
    const releaseImagePreviews = interceptImagePreviews(window.document, image => {
      if (!disposed && token && lastSession) publish({ type: 'image-preview', token, sessionId: lastSession, ...image });
    });
    const internalLink = (event: MouseEvent) => {
      const anchor = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null;
      if (!anchor || anchor.download || disposed || !token || !lastSession || !bindingReady) return;
      const href = anchor.getAttribute('href')!;
      const route = internalWorkbenchLink(href, window.parent.location.href);
      if (!route) return;
      // Preserve native modified-click/new-tab semantics with an official host URL.
      anchor.href = workbenchPageUrl(href, window.parent.location.href)!;
      const homeMarkdownTarget = anchor.target === '_blank' && window.document.documentElement.hasAttribute('data-worka-home');
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || anchor.target && anchor.target !== '_self' && !homeMarkdownTarget) return;
      event.preventDefault(); event.stopPropagation();
      const sourceCollapsed = window.document.documentElement.hasAttribute('data-worka-home')
        && presentation.getSnapshot().layout !== 'window'
        && presentation.getView() !== 'expanded';
      let anchorPoint: { x: number; y: number } | undefined;
      try {
        const frameRect = window.frameElement?.getBoundingClientRect();
        const glyph = anchor.closest('[data-worka-home-link]')?.querySelector<HTMLElement>('.conversation-bubble-symbol, [data-worka-object-tag-icon]')
          ?? anchor.querySelector<HTMLElement>('.conversation-bubble-symbol, [data-worka-object-tag-icon]');
        const box = glyph?.getBoundingClientRect();
        if (frameRect && box && box.width > 0 && box.height > 0) {
          anchorPoint = { x: frameRect.left + box.left + box.width / 2, y: frameRect.top + box.top + box.height / 2 };
        }
      } catch { /* Cross-origin hosts fall back to their own origin resolution. */ }
      publish({ type: 'page-navigate', token, sessionId: lastSession, href: route.href, ...(sourceCollapsed ? { sourceCollapsed: true } : {}), ...(anchorPoint ? { anchor: anchorPoint } : {}) });
    };
    window.document.addEventListener('click', internalLink, true);
    const hostBacks = new WeakMap<Event, { handled: boolean }>();
    presentation.onReferenceAction = (action, referenceId) => { if (lastSession && action === 'remove') referenceAdmission.forgetFailed(lastSession); if (token && lastSession) publish({ type: 'reference-action', token, sessionId: lastSession, action, referenceId }); };
    presentation.onChromeAction = (action, open) => { if (token && lastSession) publish({ type: 'composer-action', token, sessionId: lastSession, action, ...(open !== undefined ? { open } : {}) }); };
    presentation.onContentFocus = () => {
      if (!disposed && !opening && bindingReady && token && lastSession) publish({ type: 'content-focus', token, sessionId: lastSession });
    };
    presentation.onSheetGesture = gesture => {
      if (!disposed && !opening && bindingReady && token && lastSession) publish({ type: 'sheet-gesture', token, sessionId: lastSession, ...gesture });
    };
    const createdNotes = new CreatedNotes((sessionId, note) => { if (token && sessionId === lastSession) publish({ type: 'created-note-open', token, sessionId, noteId: note.id, callId: note.callId }); });
    const stopHomeAttribute = createdNotes.subscribeHome(() => root?.toggleAttribute('data-worka-home', createdNotes.isSelectedHome()));
    const noteLinks = new MarkdownNoteCatalog();
    const interactionTargets = new HomeInteractionTargets();
    const unregisterHomeInteractions = registerHomeInteractions(ctx, createdNotes, interactionTargets, presentation);
    const unregisterApprovalPresentation = registerApprovalPresentation(ctx);
    const notebookProjection = registerHomeNotebookProjection(ctx, { isHome: createdNotes.mayBeHome, subscribe: createdNotes.subscribeHome });
    presentation.messageMetadata.register(ctx.uiConversation.events, notebookProjection);
    const replyFold = registerReplyFold(ctx);
    const disposeImageStacks = registerMessageImageStacks(ctx, window.document);
    const linkOwner = window as typeof window & { __workaMarkdownLink?: (href: string, children: import('react').ReactNode, glyph: boolean) => import('react').ReactNode | undefined };
    const renderObjectLink = (href: string, children: import('react').ReactNode, glyph: boolean) =>
      replyFold.renderMarkdownLink(href) ?? objectMarkdownLink(noteLinks, window.parent.location.href, href, children, glyph);
    linkOwner.__workaMarkdownLink = renderObjectLink;
    // Optional generic presentation policy for native consumers that group
    // tool calls outside the standard tool accessory tree.
    const unprovideToolPresentation = ctx.provide('conversationToolPresentation', {
      subscribe: notebookProjection.subscribe, hideToolRows: createdNotes.mayBeHome,
      projectAssistantText: notebookProjection.projectAssistantText,
    });
    const unregisterCreatedNotes = registerCreatedNotes(ctx, createdNotes);
    const sends = new Map<string, { token: string; sessionId: string; type: unknown; finish: (result: ReferenceSendResult) => void }>();
    const requestReference = (request: Pick<import('../reference-send-contract').ReferenceSendRequest, 'sessionId' | 'requestId'>,
      message: Record<string, unknown>, signal?: AbortSignal) => {
      if (!token || signal?.aborted) return Promise.resolve<ReferenceSendResult>({ state: message.type === 'reference-submit' ? 'failed' : 'unknown', message: nativeCopy().sendCancelled });
      const sendToken = token;
      return new Promise<ReferenceSendResult>(resolve => {
        const finish = (result: ReferenceSendResult) => {
          if (!sends.delete(request.requestId)) return;
          clearTimeout(timer); signal?.removeEventListener('abort', abort); resolve(result);
        };
        const abort = () => {
          publish({ type: 'reference-cancel', token: sendToken, sessionId: request.sessionId, requestId: request.requestId });
          finish({ state: 'unknown', message: nativeCopy().sendInterrupted });
        };
        const timer = setTimeout(() => finish({ state: 'unknown', message: nativeCopy().sendUnconfirmed }), 60_000);
        sends.set(request.requestId, { token: sendToken, sessionId: request.sessionId, type: message.type, finish });
        signal?.addEventListener('abort', abort, { once: true });
        publish({ ...message, token: sendToken, sessionId: request.sessionId });
      });
    };
    const referenceAdmission = new NativeReferenceAdmission((request, signal) =>
      requestReference(request, { type: 'reference-submit', request }, signal),
      sessionId => createdNotes.isHome(sessionId) ? visibleHomeReply(window.document, presentation, sessionId) : undefined,
      {
        onSubmitted: (sessionId, quote) => presentation.replyQuotes.setOptimistic(sessionId, quote),
        onFailed: (sessionId, requestId) => presentation.replyQuotes.removeOptimistic(sessionId, requestId),
      });
    const unregisterMessagePresentation = registerMessagePresentation(ctx, createdNotes, { presentation, admission: referenceAdmission },
      (sessionId, prompt) => {
        if (disposed || opening || !bindingReady || sessionId !== lastSession || presentation.getSnapshot().chrome.annotating) return;
        const binding = sessions.binding(sessionId as SessionId);
        if (!binding || binding.session.getSnapshot().openState !== 'open') return;
        const { input, blocks } = ctx.conversation;
        const editor = input.for(binding.ctx);
        const draft = editor.state.getSnapshot();
        const copy = nativeCopy();
        const blocked = blocks.storeFor(binding.sessionId).getSnapshot() || draft.phase !== 'plain' || draft.draftTransferPending;
        const hasReferences = draft.hasExternalContent || draft.occurrences.length > 0 || referenceAdmission.referencesFor(sessionId)?.length;
        const result = blocked ? 'blocked'
          : hasReferences ? 'preserved'
          : input.requestDraftInitialization(binding, { prompt, whenDraftExists: 'keep' });
        if (result === 'blocked') {
          editor.notify('info', copy.interruptedDraftBusy, 'toast');
          return;
        }
        if (result === 'preserved' && draft.draft !== prompt) editor.notify('info', copy.interruptedDraftPreserved, 'toast');
        presentation.requestComposerFocus(sessionId, crypto.randomUUID());
      }, async (sessionId, isCurrent) => {
        if (disposed || opening || !bindingReady || sessionId !== lastSession || presentation.getSnapshot().chrome.annotating) return;
        const binding = sessions.binding(sessionId);
        if (!binding || binding.session.getSnapshot().openState !== 'open' || sessions.subagentAddress(sessionId)) return;
        const attempt = generation;
        try {
          const models: { directoryFor(id: SessionId): ModelDirectory } | undefined = ctx.get('modelDirectories');
          const directory = models?.directoryFor(sessionId);
          if (directory && !directory.store.getSnapshot().current) await directory.load();
          if (disposed || attempt !== generation || !isCurrent()) return;
          const state = directory?.store.getSnapshot();
          if (state?.pending) return;
          if (directory && state?.current && (await directory.select(state.current)).ok) return;
        } catch { /* Use the same feedback when native selection is unavailable or rejected. */ }
        if (!disposed && attempt === generation && isCurrent()) ctx.conversation.input.for(binding.ctx)
          .notify('error', failureCopy(getLocale()).sessionReconnectFailed, 'toast');
      }, (sessionId, payload) => {
        const boundSession = lastSession ?? sessionId;
        if (!disposed && token && boundSession) publish({ type: 'pin-to-desktop', token, sessionId: boundSession, ...payload });
      });
    presentation.onCancelReply = reply => {
      if (!lastSession || referenceAdmission.selectedReplyFor(lastSession) !== reply) return;
      referenceAdmission.clearReply(lastSession);
      presentation.requestComposerFocus(lastSession, crypto.randomUUID());
    };
    presentation.onConsumeNextStep = candidate => !!lastSession && bindingReady && referenceAdmission.stageNextStep(candidate, lastSession);
    let candidateHintShown = false;
    try { candidateHintShown = window.localStorage.getItem('worka-next-step-explained') === '1'; } catch { /* Storage can be unavailable. */ }
    presentation.onCandidateShown = () => {
      candidateHintShown = true;
      try { window.localStorage.setItem('worka-next-step-explained', '1'); } catch { /* This window still remembers. */ }
    };
    presentation.onCandidateDismissed = candidate => {
      if (token && lastSession && candidate.sessionId === lastSession)
        publish({ type: 'recommendation-dismiss', token, sessionId: lastSession, desktopId: candidate.desktopId,
          candidateId: candidate.id, candidateToken: candidate.token });
    };
    const unregisterAdmission = ctx.conversation?.admissions?.register({
      hasContent: referenceAdmission.hasContent,
      subscribe: referenceAdmission.subscribe,
      draftChanged: referenceAdmission.draftChanged,
      capture(sessionId) {
        const { chrome } = presentation.getSnapshot();
        if (token && sessionId === lastSession && chrome.tagBinding === token && chrome.modelSetupPrompt) {
          publish({ type: 'composer-action', token, sessionId, action: 'connect-model' });
          // Admission is captured before the editor clears the draft or creates an optimistic turn.
          throw new Error(chrome.modelSetupPrompt);
        }
        const admission = referenceAdmission.capture(sessionId);
        // The first Home draft has no history when it receives focus. Reveal
        // its conversation on the user's send, before live text or a handoff
        // arrives; subsequent background updates must not reopen a collapse.
        if (sessionId === lastSession && createdNotes.isHome(sessionId)) presentation.dispatch({ type: 'expand' });
        return admission;
      },
    });
    let publishedPresentation: { token: string; sessionId: string; snapshot: ReturnType<NativePresentation['getHostSnapshot']> } | undefined;
    let presentationDeferred = false;
    let presentationPublishCount = 0;
    const syncRetainedHistoryPresentation = (expectedSessionId?: string) => {
      if (!presentation.history) return;
      const presented = presentedHistorySession(presentation.history.getSnapshot());
      if (presented && (!expectedSessionId || presented === expectedSessionId)) presentation.setHistorySessionId(presented);
    };
    const publishPresentation = (force = false) => {
      if (!token || !lastSession) return;
      if (!force && opening) {
        presentationDeferred = true;
        return;
      }
      presentationDeferred = false;
      const snapshot = presentation.getHostSnapshot();
      if (!force && publishedPresentation?.token === token && publishedPresentation.sessionId === lastSession && publishedPresentation.snapshot === snapshot) return;
      publishedPresentation = { token, sessionId: lastSession, snapshot };
      presentationPublishCount++;
      const payload = { ...NATIVE_ENVELOPE, type: 'presentation', token, sessionId: lastSession, ...snapshot, connectionId };
      try {
        const frame = window.frameElement as NativePresentationFrame | null;
        if (frame?.[NATIVE_PRESENTATION_HANDLER]?.(payload)) return;
      } catch { /* Cross-origin or isolated hosts receive the standard postMessage envelope. */ }
      publish({ type: 'presentation', token, sessionId: lastSession, ...snapshot });
    };
    const unpresent = presentation.subscribe(() => publishPresentation());
    // Fill, never send; an unsent draft the user already wrote is kept.
    const fillComposer = (sessionId: string) => {
      if (prefill?.sessionId !== sessionId) return;
      const text = prefill.text;
      prefill = undefined;
      try {
        const binding = sessions.binding(sessionId as SessionId);
        const conversation = ctx.get('conversation') as { input?: { for(actx: unknown): { setDraft(text: string): void; state?: { getSnapshot?(): { draft?: string } } } } } | undefined;
        const input = binding && conversation?.input?.for(binding.ctx);
        if (!input || input.state?.getSnapshot?.()?.draft?.trim()) return;
        input.setDraft(text);
      } catch { /* The composer stays empty; the conversation still carries its context. */ }
    };
    // A repeated handshake must get an acknowledgement without reapplying
    // opening effects (prefill/reveal) or replacing its subscriptions.
    let publishedStatus: string | undefined;
    const publishSessionStatus = (sessionId: string, snapshot: Pick<SessionSnapshot, 'openState' | 'openError'> & Partial<Pick<SessionSnapshot, 'blank'>>, force = false) => {
      const viewReady = composer.ready(sessionId);
      // The bound (non-retained) conversation owns a single transcript. Its
      // DOM and session must agree before the host uncovers that transcript.
      const bound = document.querySelector('[data-worka-embedded][data-worka-bound-history]');
      if (bound) {
        const content = bound.querySelector<HTMLElement>('[data-conversation-content]');
        const body = content?.querySelector(':scope > [data-conversation-scroll] > [data-worka-messages]');
        const readable = snapshot.openState === 'open' && viewReady && content?.dataset.conversationSession === sessionId
          && body && (snapshot.blank === true || body.querySelector(':scope > :not([aria-hidden="true"])'));
        presentation.setHistorySessionId(readable ? sessionId : undefined);
      } else {
        syncRetainedHistoryPresentation(sessionId);
      }
      const archived = ctx.workspaces?.list?.getSnapshot?.().archivedSessionIds?.includes(sessionId as SessionId) === true;
      const historyFailed = !bound && presentation.history?.getSnapshot().failedSessionId === sessionId;
      const status = archived ? { type: 'error', message: nativeCopy().sessionArchived, retryable: false }
        : historyFailed ? { type: 'error', message: nativeCopy().historyOpenFailed, retryable: false }
        : snapshot.openState === 'error'
        ? { type: 'error', message: snapshot.openError?.message ?? nativeCopy().historyFailed, retryable: retryableOpenError(snapshot.openError) }
        : snapshot.openState === 'open' && viewReady
          ? { type: 'opened' }
          : { type: 'loading', ...(!viewReady ? { reload: true } : {}) };
      const key = JSON.stringify([token, sessionId, status]);
      if (!force && publishedStatus === key) return;
      publishedStatus = key;
      if (status.type === 'opened' || status.type === 'error') {
        try { (globalThis as { __workaSessionSettled?: () => void }).__workaSessionSettled?.(); } catch {}
      }
      publish({ ...status, token, sessionId });
    };
    const watchSession = (sessionId: string) => {
      unwatch?.();
      const session = sessions.binding(sessionId as SessionId)?.session;
      if (!session) throw new Error(nativeCopy().stateUnavailable);
      const serial = generation;
      const recovery = recoveryEnabled ? watchConversationRecovery(ctx, sessionId, message => {
        if (!disposed && serial === generation && sessionId === lastSession) publish({ ...message, token });
      }) : undefined;
      recoveryReceiver = recovery?.receive;
      recoveryCheckpoint = recovery?.checkpoint;
      const input = ctx.get('conversation')?.input?.for(sessions.binding(sessionId as SessionId)!.ctx);
      let previousEmpty: boolean | undefined;
      let previousIdle: boolean | undefined;
      const publishDraft = () => {
        if (disposed || serial !== generation || sessionId !== lastSession) return;
        presentation.retainReferences(referenceAdmission.referencesFor(sessionId) ?? []);
        presentation.setReply(referenceAdmission.selectedReplyFor(sessionId));
        presentation.setCandidateBlocked(!referenceAdmission.canSuggest(sessionId));
        const draft = input?.state?.getSnapshot();
        const snapshot = session.getSnapshot();
        // Idleness is independent of history blankness. Only this boolean crosses
        // the frame boundary; drafts and send state remain owned by DSH.
        const idle = snapshot.openState === 'open'
          && draft?.draft === '' && draft.phase === 'plain'
          && draft.attachmentIds?.length === 0 && draft.occurrences?.length === 0
          && draft.queue?.length === 0 && !draft.hasExternalContent
          && !prefill?.text.trim() && referenceAdmission.canSuggest(sessionId);
        if (previousIdle !== idle) {
          previousIdle = idle;
          publish({ type: 'composer-idle', token, sessionId, idle });
        }
        const empty = snapshot.blank === true && idle && referenceAdmission.isEmpty(sessionId);
        if (previousEmpty === empty) return;
        previousEmpty = empty;
        publish({ type: 'draft-state', token, sessionId, empty });
      };
      let previousState: string | undefined;
      let previousBlank: boolean | undefined;
      let previousError: unknown;
      const binding = sessions.binding(sessionId as SessionId);
      let scannedPages = 0;
      let lastAttempt: { firstSeq?: number; length: number } | undefined;
      let retryCount = 0;
      let retryTimer: ReturnType<typeof setTimeout> | undefined;
      const HOME_OLDER_SCAN_LIMIT = 6;
      const OLDER_RETRY_DELAYS = [800, 2_000, 5_000] as const;
      const firstEntrySeq = (entries: readonly { event: { seq?: number } }[]) => {
        const seq = entries[0]?.event.seq;
        return typeof seq === 'number' ? seq : undefined;
      };
      const canScanOlderHome = (snapshot: SessionSnapshot, hasMore: boolean | undefined) => {
        if (!hasMore) return false;
        const expanded = presentation.getView() === 'expanded';
        const withinBudget = scannedPages < HOME_OLDER_SCAN_LIMIT || expanded;
        if (!withinBudget) return false;
        return expanded || snapshot.loadingOlder || lastAttempt === undefined || retryTimer !== undefined || retryCount < OLDER_RETRY_DELAYS.length;
      };
      let visibleCache: { revision?: number; entries?: readonly unknown[]; home: boolean; visible: boolean } | undefined;
      const readHomeVisible = (eventSnap: ReturnType<NonNullable<typeof binding>['eventSource']['getSnapshot']>) => {
        const home = createdNotes.isHome(sessionId);
        const rev = (eventSnap as { revision?: number }).revision;
        if (visibleCache && visibleCache.home === home) {
          if (rev !== undefined ? visibleCache.revision === rev : visibleCache.entries === eventSnap.entries) {
            return visibleCache.visible;
          }
          const change = (eventSnap as { change?: { kind?: string; entries?: readonly { type?: string; event: { type: string; seq?: number; data?: unknown } }[] } }).change;
          if (rev !== undefined && visibleCache.revision !== undefined && rev === visibleCache.revision + 1
            && (change?.kind === 'append' || change?.kind === 'prepend') && Array.isArray(change.entries)) {
            const visible = visibleCache.visible || notebookProjection.hasVisibleEntries(sessionId, change.entries);
            visibleCache = { revision: rev, home, visible };
            return visible;
          }
        }
        const visible = notebookProjection.hasVisibleEntries(sessionId, eventSnap.entries);
        visibleCache = rev !== undefined ? { revision: rev, home, visible } : { entries: eventSnap.entries, home, visible };
        return visible;
      };
      const computeHasVisibleMessages = (snapshot: SessionSnapshot) => {
        if (snapshot.blank === true) return false;
        if (!createdNotes.isHome(sessionId) || !binding) return snapshot.blank === false;
        return readHomeVisible(binding.eventSource.getSnapshot());
      };
      const maybeLoadOlderVisibleHome = () => {
        if (disposed || serial !== generation || sessionId !== lastSession || !binding) return;
        if (!createdNotes.isHome(sessionId)) {
          presentation.setScanningOlderMessages(false);
          return;
        }
        const snapshot = session.getSnapshot();
        const eventSnap = binding.eventSource.getSnapshot();
        const visible = readHomeVisible(eventSnap);
        if (visible || !eventSnap.hasMore) {
          clearTimeout(retryTimer); retryTimer = undefined;
          lastAttempt = undefined;
          retryCount = 0;
        } else {
          const firstSeq = firstEntrySeq(eventSnap.entries);
          const length = eventSnap.entries.length;
          if (!snapshot.loadingOlder && lastAttempt !== undefined
            && ((firstSeq !== undefined && lastAttempt.firstSeq !== undefined && firstSeq < lastAttempt.firstSeq) || length > lastAttempt.length)) {
            scannedPages++;
            lastAttempt = undefined;
            retryCount = 0;
          }
        }
        const canScanMore = canScanOlderHome(snapshot, eventSnap.hasMore);
        presentation.setScanningOlderMessages(snapshot.openState === 'open' && !visible && canScanMore);
        presentation.dispatch({ type: 'history', hasMessages: visible || canScanMore });
        const expanded = presentation.getView() === 'expanded';
        const withinBudget = scannedPages < HOME_OLDER_SCAN_LIMIT || expanded;
        if (snapshot.openState !== 'open' || visible || !eventSnap.hasMore || snapshot.loadingOlder || !withinBudget || retryTimer !== undefined) return;
        if (lastAttempt !== undefined) {
          const delay = OLDER_RETRY_DELAYS[retryCount] ?? (expanded ? 8_000 : undefined);
          if (delay === undefined) return;
          retryCount++;
          retryTimer = setTimeout(() => {
            retryTimer = undefined;
            lastAttempt = undefined;
            maybeLoadOlderVisibleHome();
          }, delay);
          return;
        }
        lastAttempt = { firstSeq: firstEntrySeq(eventSnap.entries), length: eventSnap.entries.length };
        void session.loadOlder();
      };
      const resumeOlderScan = () => {
        if (disposed || serial !== generation || sessionId !== lastSession || window.document.visibilityState === 'hidden') return;
        if (!createdNotes.isHome(sessionId)) return;
        clearTimeout(retryTimer); retryTimer = undefined;
        retryCount = 0;
        lastAttempt = undefined;
        maybeLoadOlderVisibleHome();
      };
      const publishState = () => {
        if (disposed || serial !== generation || sessionId !== lastSession) return;
        publishDraft();
        const snapshot = session.getSnapshot();
        const eventSnap = binding?.eventSource.getSnapshot();
        const hasVisible = computeHasVisibleMessages(snapshot)
          || Boolean(createdNotes.isHome(sessionId) && canScanOlderHome(snapshot, eventSnap?.hasMore));
        presentation.dispatch({ type: 'history', hasMessages: hasVisible });
        if (snapshot.openState === 'open') maybeLoadOlderVisibleHome();
        if (previousState === snapshot.openState && previousError === snapshot.openError && previousBlank === snapshot.blank) return;
        previousState = snapshot.openState;
        previousBlank = snapshot.blank;
        previousError = snapshot.openError;
        if (snapshot.openState === 'open') {
          if (!presentation.history) historyReveal.ready(sessionId);
          const pendingSwitch = switchPending?.();
          if (pendingSwitch) {
            void pendingSwitch.then(() => {
              if (!disposed && serial === generation && sessionId === lastSession) fillComposer(sessionId);
            });
          } else {
            fillComposer(sessionId);
          }
        }
        publishSessionStatus(sessionId, snapshot);
      };
      const stopSession = session.subscribe(publishState);
      const stopHistory = presentation.history?.subscribe(() => {
        if (serial !== generation || lastSession !== sessionId) return;
        syncRetainedHistoryPresentation(sessionId);
        if (presentation.history?.getSnapshot().failedSessionId === sessionId)
          publishSessionStatus(sessionId, session.getSnapshot());
      });
      let lastPresentationView = presentation.getView();
      const stopPresentationExpand = presentation.subscribe(() => {
        const nextView = presentation.getView();
        const becameExpanded = nextView === 'expanded' && lastPresentationView !== 'expanded';
        lastPresentationView = nextView;
        if (!becameExpanded || disposed || serial !== generation || sessionId !== lastSession || !createdNotes.isHome(sessionId)) return;
        clearTimeout(retryTimer); retryTimer = undefined;
        retryCount = 0;
        lastAttempt = undefined;
        maybeLoadOlderVisibleHome();
      });
      const stopWorkspaces = ctx.workspaces?.list?.subscribe?.(() => {
        if (!disposed && serial === generation && lastSession === sessionId)
          publishSessionStatus(sessionId, session.getSnapshot());
      });
      let lastCredentialSeq: number | undefined;
      const publishCredential = (entries: ReturnType<NonNullable<typeof binding>['eventSource']['getSnapshot']>['entries']) => {
        // A later terminal turn supersedes an earlier failure in the restored window.
        const end = entries.findLast(({ event }) => event.type === 'turn/end')?.event;
        if (end?.type !== 'turn/end' || end.seq === lastCredentialSeq) return;
        lastCredentialSeq = end.seq;
        const missing = end.data.reason.kind === 'error' && end.data.reason.error.code === 'MISSING_CREDENTIAL';
        publish({ type: missing ? 'missing-model-credential' : 'model-credential-cleared', token, sessionId });
      };
      const observeCredential = () => {
        if (disposed || serial !== generation || sessionId !== lastSession || !binding) return;
        const snapshot = binding.eventSource.getSnapshot();
        if (snapshot.change.kind === 'append') {
          if (snapshot.change.entries.every(entry => entry.type === 'transient')) return;
          publishCredential(snapshot.change.entries);
        } else if (snapshot.change.kind === 'settle-assistant') {
          if (!snapshot.change.entry) return;
        } else if (snapshot.change.kind === 'replace') {
          publishCredential(snapshot.entries);
        }
        maybeLoadOlderVisibleHome();
      };
      window.addEventListener('online', resumeOlderScan);
      window.addEventListener('focus', resumeOlderScan);
      window.document.addEventListener('visibilitychange', resumeOlderScan);
      const stopCredentialNotice = binding?.eventSource.subscribe(observeCredential);
      const stopHomeVisible = createdNotes.subscribeHome(() => { visibleCache = undefined; maybeLoadOlderVisibleHome(); });
      const stopNotebook = notebookProjection.subscribe(() => { visibleCache = undefined; maybeLoadOlderVisibleHome(); });
      // The binding can already contain a loaded window before this watcher is attached.
      if (binding) publishCredential(binding.eventSource.getSnapshot().entries);
      const stopInput = input?.state?.subscribe?.(publishDraft);
      const stopReferences = referenceAdmission.subscribe(publishDraft);
      const stopSwitch = watchModelSwitch(ctx, sessionId, () => !disposed && serial === generation && sessionId === lastSession);
      switchPending = () => stopSwitch.pending();
      unwatch = () => { clearTimeout(retryTimer); retryTimer = undefined; presentation.setScanningOlderMessages(false); window.removeEventListener('online', resumeOlderScan); window.removeEventListener('focus', resumeOlderScan); window.document.removeEventListener('visibilitychange', resumeOlderScan); recovery?.dispose(); recoveryReceiver = undefined; recoveryCheckpoint = undefined; switchPending = undefined; stopSession(); stopHistory?.(); stopPresentationExpand(); stopWorkspaces?.(); stopCredentialNotice?.(); stopHomeVisible(); stopNotebook(); stopInput?.(); stopReferences(); stopSwitch(); };
      publishState();
    };
    const switchDraftBuffer = new SwitchDraftBuffer();
    const bufferedNavigation = new BufferedNavigation(task => requestAnimationFrame(task));
    const bufferedFocus = new Map<string, HTMLElement>();
    const bufferedFilePaste = new BufferedFilePaste();
    const bufferedFiles = new Set<string>();
    const bufferedFileOwners = new Map<string, Set<string>>();
    const fileRequests = new Map<string, Promise<boolean>>();
    const receive = async (event: MessageEvent) => {
      if (event.source !== window.parent || event.origin !== window.location.origin) return;
      const data = event.data;
      if (nativeVersionMismatch(data)) { publish({ type: "protocol-mismatch", message: nativeCopy().protocolMismatch }); return; }
      if (!validNativeMessage(data, "host-to-native")) return;
      if (data.connectionId !== undefined && data.connectionId !== connectionId) return;
      if (data.type === 'composer-buffer' && data.token === token && data.sessionId === lastSession) {
        let accepted = false, filePending = false;
        const owner = `${data.sessionId}:${data.requestId}`;
        try {
          const pendingSwitch = switchPending?.();
          if (pendingSwitch) {
            await pendingSwitch;
            if (disposed || data.token !== token || data.sessionId !== lastSession) return;
          }
          const binding = !opening && bindingReady && sessions.binding(lastSession as SessionId);
          const conversation = ctx.get('conversation') as IConversation | undefined;
          const input = binding && conversation?.input?.for(binding.ctx);
          const actions = scopedInputActions.get(data.sessionId)?.actions;
          if (input && conversation && actions) {
            const previous = fileRequests.get(owner)?.catch(() => false) ?? Promise.resolve(true);
            const task = previous.then(async () => {
              for (const item of data.files as Array<{ id: string; file: File }>) {
                const id = `${data.sessionId}:${item.id}`;
                if (bufferedFiles.has(id)) continue;
                if (data.token !== token || data.sessionId !== lastSession) return false;
                const editor = document.querySelector<HTMLElement>('[data-conversation-region="composer"] [contenteditable="true"]');
                if (!editor) return false;
                const result = await bufferedFilePaste.paste(`${owner}:${item.id}`, editor, input,
                  ids => conversation.resolveDraftAttachments(ids as Parameters<IConversation['resolveDraftAttachments']>[0]), item.file);
                if (result !== 'confirmed') { filePending = result === 'pending'; return false; }
                bufferedFiles.add(id);
                const owned = bufferedFileOwners.get(owner) ?? new Set<string>(); owned.add(id); bufferedFileOwners.set(owner, owned);
              }
              return data.token === token && data.sessionId === lastSession;
            });
            fileRequests.set(owner, task);
            let filesAccepted: boolean;
            try { filesAccepted = await task; }
            finally { if (fileRequests.get(owner) === task) fileRequests.delete(owner); }
            if (filesAccepted) accepted = switchDraftBuffer.apply(owner, data.text, actions);
          }
        } catch { /* Keep the host buffer intact for retry. */ }
        publish({ type: 'composer-buffer-result', token: data.token, sessionId: data.sessionId, requestId: data.requestId, accepted, filePending,
          fileIds: (data.files as Array<{ id: string }>).filter(item => bufferedFiles.has(`${data.sessionId}:${item.id}`)).map(item => item.id),
          position: switchDraftBuffer.position(`${data.sessionId}:${data.requestId}`) });
        return;
      }
      if (data.type === 'composer-buffer-release' && data.token === token && data.sessionId === lastSession) {
        const owner = `${data.sessionId}:${data.requestId}`;
        switchDraftBuffer.release(owner); bufferedNavigation.release(owner); bufferedFilePaste.release(owner);
        bufferedFocus.delete(owner);
        for (const file of bufferedFileOwners.get(owner) ?? []) bufferedFiles.delete(file);
        bufferedFileOwners.delete(owner);
        return;
      }
      if (data.type === 'composer-buffer-focus' && data.token === token && data.sessionId === lastSession && !opening && bindingReady) {
        const binding = sessions.binding(lastSession as SessionId);
        const conversation = ctx.get('conversation') as IConversation | undefined;
        const owner = `${data.sessionId}:${data.requestId}`;
        const resumed = data.completed > 0;
        const input = binding && conversation?.input?.for(binding.ctx);
        if (resumed && bufferedActiveElement(document) !== bufferedFocus.get(owner)) {
          if (!mayRestoreBufferedFocus(bufferedActiveElement(document), bufferedFocus.get(owner), data.restoreBufferedFocus === true, data.bufferOwner)) return;
          input?.focus();
          const focused = bufferedActiveElement(document);
          if (!focused || focused.ownerDocument !== document) return;
          bufferedFocus.set(owner, focused);
        }
        const editor = document.querySelector<HTMLElement>('[data-conversation-region="composer"] [contenteditable="true"]');
        if (!resumed) {
          const active = bufferedActiveElement(document);
          if (!mayStartBufferedFocus(active, editor, data.bufferOwner)) return;
          bufferedFocus.delete(owner); presentation.requestComposerFocus(lastSession!, data.requestId); input?.focus();
        }
        const revision = input?.state.getSnapshot().draftRev;
        if (!resumed && editor && data.start !== undefined && data.end !== undefined) selectBufferedRange(editor, data.start, data.end);
        const actions = data.actions as BufferedNavigationAction[];
        const perform = (action: BufferedNavigationAction) => {
          if (action.kind === 'text') {
            const actions = scopedInputActions.get(data.sessionId)?.actions;
            return Boolean(actions && actions.insertText(action.text, actions.captureInsertion()));
          }
          if (action.kind === 'submit') {
            if (!editor) return false;
            const event = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', ctrlKey: action.ctrl, metaKey: action.meta, bubbles: true, cancelable: true });
            editor.dispatchEvent(event);
            return event.defaultPrevented;
          }
          if (action.kind === 'type') {
            const target = bufferedActiveElement(document);
            if (!target) return false;
            const editable = target.isContentEditable || target.tagName === 'TEXTAREA' || target.tagName === 'INPUT' && !['button', 'checkbox', 'radio', 'submit', 'reset', 'file'].includes((target as HTMLInputElement).type);
            if (!editable) return true; // Native printable input on a button is a no-op.
            if (target === editor) {
              const actions = scopedInputActions.get(data.sessionId)?.actions;
              return Boolean(actions && actions.insertText(action.text, actions.captureInsertion()));
            }
            return target.ownerDocument.execCommand('insertText', false, action.text);
          }
          if (action.kind === 'key') {
            const target = bufferedActiveElement(document);
            return Boolean(target && performBufferedKey(target, action));
          }
          return performBufferedNavigation(document, action);
        };
        requestAnimationFrame(() => requestAnimationFrame(() => {
          if (data.token !== token || data.sessionId !== lastSession) return;
          if (editor && document.activeElement === editor && revision === input?.state.getSnapshot().draftRev && data.start !== undefined && data.end !== undefined) selectBufferedRange(editor, data.start, data.end);
          if (!resumed && (!editor || document.activeElement !== editor)) return;
          if (resumed && bufferedActiveElement(document) !== bufferedFocus.get(owner)) return;
          if (!resumed && editor) bufferedFocus.set(owner, editor);
          bufferedNavigation.run(owner, actions, data.completed,
            () => data.token === token && data.sessionId === lastSession
              && (!bufferedFocus.has(owner) || bufferedActiveElement(document) === bufferedFocus.get(owner)), perform,
            completed => { const focused = bufferedActiveElement(document); if (focused) bufferedFocus.set(owner, focused); publish({ type: 'composer-buffer-navigation', token: data.token, sessionId: data.sessionId, requestId: data.requestId, completed }); });
        }));
        return;
      }
      if ((data.type === 'recovery-result' || data.type === 'recovery-refresh') && data.token === token && data.sessionId === lastSession) { recoveryReceiver?.(data); return; }
      if (data.type === 'checkpoint' && data.token === token && data.sessionId === lastSession) {
        const serial = generation;
        const reply = { type: 'checkpoint-result', token: data.token, sessionId: data.sessionId, requestId: data.requestId };
        try {
          if (opening || !bindingReady || sends.size) throw Object.assign(new Error(), { code: 'input.processing' });
          if (typeof ctx.conversation.checkpointForSuspend !== 'function') throw new Error(nativeCopy().componentUpdateRequired);
          await ctx.conversation.checkpointForSuspend(data.sessionId);
          if (disposed || serial !== generation || token !== data.token || lastSession !== data.sessionId) {
            ctx.conversation.resumeDraft(data.sessionId); return;
          }
          await recoveryCheckpoint?.();
          if (disposed || serial !== generation || token !== data.token || lastSession !== data.sessionId) {
            ctx.conversation.resumeDraft(data.sessionId); return;
          }
          publish({ ...reply, accepted: true });
        } catch (error) {
          ctx.conversation.resumeDraft?.(data.sessionId);
          if (!disposed && serial === generation) publish({ ...reply, accepted: false, message: ctx.conversation.message?.(error instanceof Error ? error : { code: 'draft.checkpointFailed' })
            ?? (error instanceof Error && error.message || nativeCopy().componentUpdateRequired) });
        }
        return;
      }
      if (data.type === 'resume' && data.token === token && data.sessionId === lastSession) {
        ctx.conversation.resumeDraft?.(data.sessionId); return;
      }
      const activeOrPendingSession = (sessionId: unknown) => typeof sessionId === 'string' && Boolean(sessionId)
        && (sessionId === lastSession || pending?.sessionId === sessionId);
      if (data.type === 'created-notes' && data.token === token && activeOrPendingSession(data.sessionId)) { createdNotes.update(data.sessionId, data.notes); return; }
      if (data.type === 'note-link-catalog' && data.token === token && activeOrPendingSession(data.sessionId)) { noteLinks.update(data.notes, data.connections, data.sessions); return; }
      if (data.type === 'home-host-forms' && data.token === token && activeOrPendingSession(data.sessionId)) { interactionTargets.updateForms(data.sessionId, data.forms); return; }
      if (data.type === 'home-interactions' && data.token === token && activeOrPendingSession(data.sessionId)) { interactionTargets.update(data.sessionId, data.sessions); return; }
      if (data.type === 'home-handoff-sessions' && data.token === token && activeOrPendingSession(data.sessionId)) { createdNotes.updateSessions(data.sessionId, data.sessions, data.home === true); return; }
      if (data.type === 'home-reply-quotes' && data.token === token && activeOrPendingSession(data.sessionId)) { presentation.replyQuotes.setDurable(data.sessionId, data.quotes); return; }
      if (data.type === 'reply-origin-request' && lastSession && data.token === token && data.sessionId === lastSession) {
        publish({ type: 'reply-origin', token, sessionId: lastSession, requestId: data.requestId, callId: data.callId, noteId: data.noteId,
          rect: readReplyOrigin(typeof document === 'undefined' ? undefined : document, lastSession, data.callId, data.noteId) });
        return;
      }
      if (data?.bridge === bridge && data.type === 'reference-result' && typeof data.requestId === 'string') {
        const pendingSend = sends.get(data.requestId);
        if (pendingSend && pendingSend.token === data.token && ['accepted', 'failed', 'unknown'].includes(data.state)) {
          pendingSend.finish({ state: data.state, ...(typeof data.message === 'string' ? { message: data.message } : {}) });
        }
        return;
      }
      if (data.type === 'composer-candidate' && data.token === token && data.sessionId === lastSession) {
        const candidate = parseComposerNextStep(data.candidate);
        presentation.setNextStep(candidate && candidate.sessionId === lastSession ? candidate : undefined, !candidateHintShown); return;
      }
      if (data.type === 'composer-focus' && data.token === token && data.sessionId === lastSession) {
        if (presentation.getSnapshot().chrome.annotating) return;
        if (data.target === 'draft') {
          // A starter the person picked replaces the draft; it is placed, never sent.
          if (typeof data.text === 'string' && data.text && !opening && bindingReady) {
            try {
              const binding = sessions.binding(lastSession as SessionId);
              const conversation = ctx.get('conversation') as { input?: { for(actx: unknown): { setDraft(text: string): void } } } | undefined;
              const input = binding && conversation?.input?.for(binding.ctx);
              input?.setDraft(data.text);
            } catch { /* The composer keeps its draft; focus still moves there. */ }
          }
          if (!opening && bindingReady) presentation.requestComposerFocus(lastSession!, data.requestId);
        } else {
          // Annotate lives on the options row; while that row is closed, focus returns to the button that opens it.
          const trigger = document.querySelector<HTMLElement>('[data-worka-annotation-trigger]');
          (trigger && !trigger.closest('[inert]') ? trigger : document.querySelector<HTMLElement>('[data-composer-actions] button[aria-controls]'))?.focus({ preventScroll: true });
        }
        return;
      }
      if (data.type === 'composer-placeholder' && data.token === token && data.sessionId === lastSession) {
        presentation.setChrome({ ...presentation.getSnapshot().chrome, placeholder: data.placeholder });
        return;
      }
      const applyHostChrome = (rawChrome: Record<string, unknown>, tagToken: string, targetSessionId?: string) => {
        if (targetSessionId && typeof rawChrome.home === 'boolean') {
          createdNotes.setHome(targetSessionId, rawChrome.home);
          presentation.setHomeSession(targetSessionId, rawChrome.home);
        }
        const locale = normalizeLocale(typeof rawChrome.locale === 'string' ? rawChrome.locale : undefined);
        if (locale) {
          setLocale(locale);
          const language = locale.toLowerCase().startsWith('en') ? 'en' : 'zh';
          if (localeService.getSnapshot().active !== language) localeService.setLocale(language);
          window.document.documentElement.lang = locale;
        }
        presentation.setChrome({
          ...(rawChrome as import('./presentation').ComposerChrome),
          tagBinding: tagToken,
          ...(typeof rawChrome.fontFamily === 'string' && rawChrome.fontFamily && window.document
            ? { fontFamily: applyFontFamily(rawChrome.fontFamily, window.document) } : {}),
        }, targetSessionId);
      };
      if (data.type === 'composer-chrome' && data.token === token && (data.sessionId === lastSession || pending?.sessionId === data.sessionId)) {
        applyHostChrome(data.chrome as Record<string, unknown>, data.token, data.sessionId);
        return;
      }
      if (data?.bridge === bridge && data.type === 'reference-state' && data.token === token && !opening && bindingReady
        && data.sessionId === lastSession && data.owner?.sessionId === lastSession && typeof data.owner?.desktopId === 'string') {
        if (!Array.isArray(data.references) || data.references.length > 128 || !data.references.every((item: PendingReference) =>
          item && typeof item.referenceId === 'string' && Number.isInteger(item.revision) && item.revision > 0
          && typeof item.body === 'string' && typeof item.locked === 'boolean' && Array.isArray(item.noteIds) && item.noteIds.every(id => typeof id === 'string'))) return;
        if (!referenceAdmission.update(data.owner, data.references)) return;
        presentation.setReferences(parseReferenceChips(data.chips) ?? [], referenceAdmission.referencesFor(data.sessionId));
        return;
      }
      if (data.type === 'back' && data.token === token && data.sessionId === lastSession && bindingReady && !opening) {
        const document = window.document;
        const event = new document.defaultView!.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        const result = { handled: true };
        hostBacks.set(event, result);
        (document.activeElement ?? document.body).dispatchEvent(event);
        publish({ type: 'back-result', token, sessionId: lastSession, requestId: data.requestId, handled: result.handled });
        return;
      }
      if (data?.bridge === bridge && data.type === 'presentation' && data.token === token && activeOrPendingSession(data.sessionId)) {
        if (data.action === 'window' || data.action === 'embedded') {
          if (data.sessionId === lastSession) settleNativeReading(window.document, lastSession);
          historyTransition.cancel(); historyReveal.cancel();
          presentation.setLayout(data.action);
        } else if (data.action === 'expand' || data.action === 'collapse') {
          const beforePublishes = presentationPublishCount;
          if (data.sessionId === lastSession) settleNativeReading(window.document, lastSession);
          presentation.batch(() => {
            if (data.sessionId === lastSession) syncRetainedHistoryPresentation(lastSession);
            presentation.dispatch(data.action === 'collapse' && data.manual === false ? { type: 'collapse', manual: false } : { type: data.action });
          });
          if (presentationPublishCount === beforePublishes) publishPresentation(!opening);
        } else if (data.action === 'remind' && data.sessionId === lastSession && bindingReady && !opening) {
          presentation.remind(data.requestId);
        } else if (data.action === 'clear-reminder' && data.sessionId === lastSession && bindingReady) {
          presentation.clearReminder();
        } else if (data.action === 'scroll-to-bottom' && data.sessionId === lastSession && bindingReady && !opening) {
          scrollNativeConversationToBottom(window.document, lastSession);
        } else if (data.action === 'dismiss-rightbar' && data.sessionId === lastSession && bindingReady && !opening) {
          rightbar.dismiss();
          closeInputMenu(lastSession);
        }
        return;
      }
      if (!data || data.bridge !== bridge || data.type !== 'init' || typeof data.token !== 'string' || typeof data.sessionId !== 'string') return;
      if ((data.connectionId ?? 'local') !== connectionId) {
        publish({ type: 'error', token: data.token, sessionId: data.sessionId, message: '工作台连接不匹配，请重新打开' }); return;
      }
      const syncInitOptions = () => {
        presentation.batch(() => {
          if (typeof data.home === 'boolean') {
            createdNotes.setHome(data.sessionId, data.home);
            presentation.setHomeSession(data.sessionId, data.home);
          }
          if (data.layout === 'window' || data.layout === 'embedded') presentation.setLayout(data.layout);
          if (data.expanded === true) presentation.dispatch({ type: 'expand' });
          if (data.chrome && typeof data.chrome === 'object') applyHostChrome(data.chrome as Record<string, unknown>, data.token, data.sessionId);
        });
      };
      if (lastSession) ctx.conversation?.resumeDraft?.(lastSession);
      if (pending && pending.token === data.token && pending.sessionId === data.sessionId) {
        syncInitOptions();
        pending.reacknowledge = true;
        return;
      }
      if (bindingReady && token === data.token && lastSession === data.sessionId) {
        const beforePublishes = presentationPublishCount;
        presentation.batch(() => {
          syncInitOptions();
          syncRetainedHistoryPresentation(data.sessionId);
        });
        const snapshot = sessions.binding(data.sessionId as SessionId)?.session.getSnapshot();
        if (snapshot) {
          if (presentationPublishCount === beforePublishes) publishPresentation(true);
          publishSessionStatus(data.sessionId, snapshot, true);
          return;
        }
      }
      const outgoingSession = lastSession;
      opening = true;
      bindingReady = false;
      const serial = ++generation;
      catalogWait.abort(); catalogWait = new AbortController();
      const catalogSignal = catalogWait.signal;
      if (!presentation.history && data.layout !== 'window' && data.sessionId !== outgoingSession) historyReveal.begin(data.sessionId, data.historyRevealAfter);
      else historyReveal.cancel();
      pending = { token: data.token, sessionId: data.sessionId };
      token = data.token;
      recoveryEnabled = data.recovery === true;
      surfaceId = typeof data.surfaceId === 'string' ? data.surfaceId : 'desktop';
      createdNotes.select(data.sessionId, data.home === true); noteLinks.update([]); interactionTargets.select(data.sessionId);
      presentation.batch(() => {
        presentation.setHomeSession(data.sessionId, data.home === true);
        presentation.select({ surfaceId, sessionId: data.sessionId }, data.layout === 'window' ? 'window' : 'embedded');
        if (data.expanded === true) presentation.dispatch({ type: 'expand' });
        if (data.chrome && typeof data.chrome === 'object') {
          applyHostChrome(data.chrome as Record<string, unknown>, data.token, data.sessionId);
        } else {
          const nextHome = data.home === true, nextNote = typeof data.noteId === 'string' && Boolean(data.noteId);
          const prevChrome = presentation.getSnapshot().chrome;
          if (Boolean(prevChrome.home) !== nextHome || Boolean(prevChrome.note) !== nextNote || !nextHome && Boolean(prevChrome.mascot)) {
            presentation.setChrome({
              ...prevChrome,
              home: nextHome,
              note: nextNote,
              ...(nextHome ? { bare: true } : { mascot: undefined, mascotRecommended: undefined, mascotUnread: undefined }),
            }, data.sessionId);
          }
        }
      });
      if (typeof data.desktopId === 'string') {
        lastDesktopId = data.desktopId;
        referenceAdmission.bind({ desktopId: data.desktopId, sessionId: data.sessionId }, typeof data.noteId === 'string' ? data.noteId : undefined);
      }
      prefill = typeof data.prefill === 'string' && data.prefill ? { sessionId: data.sessionId, text: data.prefill } : undefined;
      unwatch?.();
      unwatch = undefined;
      try {
        let catalog = sessions.list.getSnapshot();
        // The maintained controller can acquire a host-prepared identity before
        // full catalog arrival. Older controllers keep connection-owned discovery;
        // never race their initial baseline with an extra whole-list request.
        const preparedSessions = sessions as ISessions & { retainPreparedSession?: (id: SessionId, options: SessionRetainOptions) => SessionReference };
        const directPrepared = typeof preparedSessions.retainPreparedSession === 'function';
        if (!directPrepared && catalog.phase === 'pending') {
          await waitForSessionCatalog(sessions.list, catalogSignal);
          if (disposed || serial !== generation) return;
          catalog = sessions.list.getSnapshot();
        }
        const known = catalog.byId[data.sessionId as SessionId];
        // Catalog membership admits any known ordinary Session, including an
        // empty one. The shared control stream keeps that catalog current. A
        // whole-list refresh on every Open adds disk work without new authority.
        const canRetainKnown = catalog.phase === 'ready' && known !== undefined
          && known.origin !== 'subagent' && !data.parentSessionId && !data.childId;
        if (!directPrepared && !canRetainKnown) {
          await sessions.refresh();
          await waitForSessionCatalog(sessions.list, catalogSignal);
        }
        if (disposed || serial !== generation) return;
        if (typeof data.parentSessionId === 'string' && typeof data.childId === 'string') {
          await sessions.refreshProjections(data.parentSessionId as SessionId);
          if (disposed || serial !== generation) return;
          const address = sessions.subagentAddress(data.childId as SessionId);
          if (!address) throw new Error(nativeCopy().childUnavailable);
          settleNativeReading(window.document, outgoingSession);
          if (!presentation.history && data.layout !== 'window') historyTransition.capture(outgoingSession, data.sessionId);
          else historyTransition.cancel();
          if (disposed || serial !== generation) return;
          (ctx.layout as { beginNavigation?(): AbortSignal }).beginNavigation?.();
          ctx.uiWorkspace.openSession(address);
        } else {
          settleNativeReading(window.document, outgoingSession);
          if (!presentation.history && data.layout !== 'window') historyTransition.capture(outgoingSession, data.sessionId);
          else historyTransition.cancel();
          if (disposed || serial !== generation) return;
          if (ctx.workspaces?.list?.getSnapshot?.().archivedSessionIds?.includes(data.sessionId as SessionId)) {
            throw new Error(nativeCopy().sessionArchived);
          }
          // Preparation already resolved this exact ordinary target. Hold one
          // temporary reference while the unchanged workspace acquires its own;
          // the full catalog can finish independently and never gates history.
          const prepared = preparedSessions.retainPreparedSession?.(data.sessionId as SessionId, { source: 'mainView', signal: catalogSignal });
          try {
            (ctx.layout as { beginNavigation?(): AbortSignal }).beginNavigation?.();
            ctx.uiWorkspace.openSession(data.sessionId as SessionId);
          }
          finally { prepared?.release(); }
        }
        ctx.layout.selectPanel(null);
        lastSession = data.sessionId;
        presentation.history?.select(data.sessionId, data.home === true);
        syncRetainedHistoryPresentation(data.sessionId);
        publishPresentation(true);
        watchSession(data.sessionId);
        bindingReady = true;
      } catch (error) {
        if (serial === generation) { historyTransition.cancel(); historyReveal.cancel(); }
        if (!disposed && serial === generation) publish({ type: 'error', token: data.token, sessionId: data.sessionId,
          message: error instanceof Error ? error.message : String(error), retryable: retryableOpenError(error) });
      } finally {
        if (serial === generation) {
          const reacknowledge = Boolean(pending?.reacknowledge);
          opening = false;
          pending = undefined;
          syncRetainedHistoryPresentation(lastSession);
          if ((presentationDeferred || reacknowledge) && bindingReady) publishPresentation(reacknowledge);
          if (reacknowledge && bindingReady && lastSession) {
            const snapshot = sessions.binding(lastSession as SessionId)?.session.getSnapshot();
            if (snapshot) publishSessionStatus(lastSession, snapshot, true);
          }
          rightbar.sync();
        }
      }
    };
    const listener = (event: MessageEvent) => { void receive(event); };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !token) return;
      if (rightbar.dismiss()) { event.preventDefault(); return; }
      // Host gestures ask the same native Escape path to consume one inner
      // layer, then settle their visual surface from the scoped response.
      const requested = hostBacks.get(event);
      if (requested) { requested.handled = false; return; }
      event.preventDefault();
      publish({ type: 'close', token });
    };
    window.addEventListener('message', listener);
    window.addEventListener('keydown', handleKeyDown);
    const stopEscapePress = installEscapePress(window, () => {
      presentation.onCollapse?.();
      publish({ type: 'desktop', token });
    }, {
      ignore: event => !token || hostBacks.has(event),
    });
    const unsubscribe = sessions.list.subscribe(() => {
      const rows = sessions.list.getSnapshot().byId;
      const sessionId = lastSession && (rows[lastSession as SessionId]?.retainedBy.mainView ?? 0) > 0
        ? lastSession : Object.values(rows).find(row => (row.retainedBy.mainView ?? 0) > 0)?.id;
      if (opening || !bindingReady || !token || sessionId === lastSession) return;
      if (sessionId && lastSession && createdNotes.isHome(lastSession) && presentation.getSnapshot().layout !== 'window' && !switchPending?.()) return;
      if (!sessionId) {
        const clearedSessionId = lastSession;
        // Releasing history references can synchronously notify this same catalog subscriber.
        bindingReady = false;
        try {
          unwatch?.(); unwatch = undefined;
          prefill = undefined;
          historyTransition.cancel(); historyReveal.cancel();
          presentation.batch(() => {
            presentation.clear();
            lastSession = undefined;
            createdNotes.select(''); noteLinks.update([]); interactionTargets.select('');
          });
        } finally { bindingReady = true; }
        publish({ type: 'cleared', token, sessionId: clearedSessionId });
        rightbar.sync();
        return;
      }
      // Native continuation keeps this panel's explicit expansion. A host
      // target selection still initializes its own presentation in receive().
      const expanded = presentation.getView() === 'expanded';
      const continuingHome = Boolean(lastSession && createdNotes.isHome(lastSession) && switchPending?.());
      if (continuingHome && lastDesktopId) referenceAdmission.bind({ desktopId: lastDesktopId, sessionId });
      presentation.batch(() => {
        if (continuingHome) presentation.setHomeSession(sessionId, true);
        presentation.select({ surfaceId, sessionId });
        lastSession = sessionId;
        presentation.history?.select(sessionId, continuingHome ? true : undefined);
        createdNotes.select(sessionId, continuingHome ? true : undefined); noteLinks.update([]); interactionTargets.select(sessionId);
        if (expanded) presentation.dispatch({ type: 'expand' });
      });
      publish({ type: 'session', token, sessionId });
      watchSession(sessionId);
      rightbar.sync();
    });
    publish({ type: 'ready' });
    return () => {
      if (repairFont && root && root.style.getPropertyValue('--dsw-font-family') === resolvedFont) {
        if (previousFont) root.style.setProperty('--dsw-font-family', previousFont, previousPriority);
        else root.style.removeProperty('--dsw-font-family');
      }
      if (!disposed && token && lastSession) publish({ type: 'loading', token, sessionId: lastSession, reload: true });
      disposed = true;
      stopEscapePress();
      hostDocument?.removeEventListener('pointerdown', dismissInputMenu, true);
      hostDocument?.removeEventListener('focusin', dismissInputMenu, true);
      window.document.removeEventListener('click', internalLink, true);
      if (linkOwner.__workaMarkdownLink === renderObjectLink) delete linkOwner.__workaMarkdownLink;
      unregisterApprovalPresentation();
      releaseImagePreviews(); rightbar.dispose(); composer.dispose(); catalogWait.abort(); root?.removeAttribute('data-worka-native'); unregisterHomeInteractions(); interactionTargets.select(''); unregisterCreatedNotes(); disposeImageStacks(); replyFold.dispose(); unregisterMessagePresentation(); notebookProjection.dispose(); createdNotes.select(''); stopHomeAttribute(); void unprovideToolPresentation(); ctx.layout.setEmbedded(false); historyReveal.dispose(); historyTransition.dispose(); generation++; unwatch?.(); unpresent(); presentation.dispose(); unregisterAdmission?.(); for (const pendingSend of [...sends.values()]) pendingSend.finish({ state: 'unknown' }); referenceAdmission.dispose(); unsubscribe(); window.removeEventListener('message', listener); window.removeEventListener('keydown', handleKeyDown);
    };
  });
}
