import { nativeCopy } from './messages';
import type { ComposerNextStep } from '../next-step-contract';
import type { HomeReplyQuote } from '../conversation-reference-contract';
import type { ReferenceChipView } from '../reference-send-contract';
import type { SelectedHomeReply } from './reference-admission';
import type { PropsRenderSlots, SessionProviderComponent } from '@deepseek-ai/dsh-client-ui-slots';
import { ConversationSurfaceController, type ConversationPresentationEvent, type ConversationSurfaceBinding } from '../web/conversation-surface/controller';
import type { MascotChrome } from '../shared/mascot/renderer';
import { mascotUnreadReceipt, type MascotUnreadProjection } from '../native-conversation-contract';
import { HomeMessageMetadataStore } from './home-message-metadata';
import { presentedHistorySession } from './history-deck';

export class HomeReplyQuoteStore {
  private durable = new Map<string, Map<string, HomeReplyQuote>>();
  private optimistic = new Map<string, Map<string, HomeReplyQuote>>();
  private listeners = new Set<() => void>();
  private version = 0;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  getVersion = () => this.version;
  private changed() { this.version++; for (const listener of this.listeners) listener(); }
  setOptimistic(sessionId: string, quote: HomeReplyQuote) {
    let session = this.optimistic.get(sessionId);
    if (!session) { session = new Map(); this.optimistic.set(sessionId, session); }
    session.set(quote.requestId, quote);
    this.changed();
  }
  removeOptimistic(sessionId: string, requestId: string) {
    if (this.optimistic.get(sessionId)?.delete(requestId)) this.changed();
  }
  setDurable(sessionId: string, quotes: readonly HomeReplyQuote[]) {
    const next = new Map<string, HomeReplyQuote>();
    for (const quote of quotes) next.set(quote.requestId, quote);
    const prev = this.durable.get(sessionId);
    if (prev && prev.size === next.size && [...next].every(([id, item]) => {
      const old = prev.get(id);
      return old && old.preview === item.preview
        && old.replyContext.sessionId === item.replyContext.sessionId
        && old.replyContext.messageId === item.replyContext.messageId;
    })) return;
    this.durable.set(sessionId, next);
    const opt = this.optimistic.get(sessionId);
    if (opt) for (const id of next.keys()) opt.delete(id);
    this.changed();
  }
  get(sessionId: string | undefined, requestId: string | undefined): HomeReplyQuote | undefined {
    if (!sessionId || !requestId) return undefined;
    return this.durable.get(sessionId)?.get(requestId) ?? this.optimistic.get(sessionId)?.get(requestId);
  }
  dispose() { this.durable.clear(); this.optimistic.clear(); this.listeners.clear(); }
}

/** `bare`: no conversation exists yet, so the composer shows neither the conversation tag nor the conversation picker. `placeholder` replaces the default hint. */
export type ComposerChrome = { locale?: string; title: string; tagBinding?: string; modelSetupPrompt?: string; icon?: import('@dsh-workbench/runtime/internal').NoteIcon; note?: boolean; home?: boolean; bare?: boolean; arriving?: boolean; seatSwitched?: boolean; glyph?: string; pictureIdentity?: boolean; placeholder?: string; paper?: string; ink?: string; accent?: string; pale?: string; muted?: string; mutedLight?: string; surfaceDeep?: string; foreground?: string; fontFamily?: string; narrow?: boolean; canCreate: boolean; canAnnotate: boolean; annotating: boolean;
  /** Worka opts into these presentation fields; native clients without them retain their current UI. */
  agentBubbles?: boolean;
  composerBlur?: boolean;
  /** Stable note/session colour; composer accent can temporarily carry a warning. */
  messageAccent?: string;
  mascot?: MascotChrome;
  mascotRecommended?: boolean;
  mascotUnread?: MascotUnreadProjection;
  /** The tag's conversation menu is open in the host. */
  switcherOpen?: boolean;
  /** What the closed box tells the desk: the agent is working, has finished (statusText = its last sentence), or waits on you (statusText = the question). */
  status?: 'working' | 'done' | 'needs-you'; statusText?: string };
type HoverClock = { schedule(callback: () => void, delay: number): () => void };
const hoverClock: HoverClock = { schedule(callback, delay) { const timer = setTimeout(callback, delay); return () => clearTimeout(timer); } };
/** Authorized by the live conversation.content factory; never crosses the host bridge. */
export type NativeComposerRenderer = Pick<PropsRenderSlots<'conversation.composer'>, 'renderSlotChain'> & { SessionProvider: SessionProviderComponent };
export type SessionLifecycleObserver = {
  onEnter?: (sessionId: string) => void;
  onExit?: (sessionId: string, reason: 'collapse' | 'binding') => void;
  onDepart?: (sessionId: string) => void;
};

/** One cached projection per consumer boundary, rather than one per update or session. */
function projectSnapshot<T extends object, K extends keyof T>(read: () => T, keys: readonly K[]) {
  let snapshot: Pick<T, K> | undefined;
  return () => {
    const value = read();
    if (!snapshot || keys.some(key => !Object.is(snapshot![key], value[key]))) {
      snapshot = Object.fromEntries(keys.map(key => [key, value[key]])) as Pick<T, K>;
    }
    return snapshot;
  };
}

function sameChrome(a: ComposerChrome, b: ComposerChrome): boolean {
  const keys = Object.keys(a) as Array<keyof ComposerChrome>;
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every(key => {
    if (Object.is(a[key], b[key])) return true;
    if (key === 'icon' || key === 'mascot' || key === 'mascotUnread') return JSON.stringify(a[key]) === JSON.stringify(b[key]);
    return false;
  });
}
export class NativePresentation {
  /** Optional root-owned transcript presentation; the native input remains Session-owned. */
  history?: import('./history-deck').NativeHistoryDeck;
  readonly messageMetadata = new HomeMessageMetadataStore();
  readonly replyQuotes = new HomeReplyQuoteStore();
  private controller = new ConversationSurfaceController();
  private selectedSessionId?: string;
  private expandedSessionId?: string;
  private homeBySession = new Map<string, boolean>();
  private sessionObservers = new Set<SessionLifecycleObserver>();
  private generation = 0;
  private listeners = new Set<() => void>();
  private batchDepth = 0;
  private batchDirty = false;
  private composerRenderer?: NativeComposerRenderer;
  private questionScope = {};
  private questionBindings = new Map<object, string>();
  private answeredQuestions = new Set<string>();
  private value = { mascotQuestionPending: false, mascotQuestionAnswerReceipt: undefined as string | undefined, layout: 'embedded' as 'embedded' | 'window', view: 'preview' as 'preview' | 'peek' | 'expanded', reminder: undefined as string | undefined, expandSource: undefined as 'focus' | 'expand' | undefined, hasMessages: false, scanningOlderMessages: false, canScrollToBottom: false, historySessionId: undefined as string | undefined, composerHeight: 48, composerCardHeight: 48, composerCardBottom: 0, composerOverlayHeight: 0, composerFocused: false, mascotCandidateWidth: 0, mascotStackHeight: 0, mascotStackWidth: 0, mascotPileOpen: false, mascotMessagesReady: false, mascotMessagesReceipt: undefined as string | undefined, mascotMessagesOpen: false, composerFocus: undefined as { sessionId: string; requestId: string } | undefined, references: [] as ReferenceChipView[], reply: undefined as SelectedHomeReply | undefined, nextStep: undefined as ComposerNextStep | undefined, candidateHint: false, candidateBlocked: true, chrome: { title: nativeCopy().newTitle, canCreate: true, canAnnotate: true, annotating: false } as ComposerChrome };
  private hover?: { over: boolean; cancel: () => void };
  private reminded = new Set<string>();
  /** Where the pointer rests, kept apart from the scheduled transitions so a state change under a still pointer can honour it. */
  private pointerOver = false;
  /** Settled hover ownership after the enter/leave delay. */
  private hovered = false;
  /** Whether the current short peek was proactively opened by a recommendation update. */
  private recommendedPeek = false;
  /** Explicit dismissal wins over movement/history within this hover; leaving starts a new one. */
  private hoverDismissed = false;
  constructor(private readonly clock: HoverClock = hoverClock) {}
  onChromeAction?: (action: 'create' | 'annotate' | 'recent' | 'conversations', open?: boolean) => void;
  /** Focus entering native messages needs a fully visible host reveal. */
  onContentFocus?: () => void;
  onSheetGesture?: (gesture: import('../native-conversation-contract').NativeSheetGesture) => void;
  /** Dismiss transient chrome for the current or departing composer. */
  onCollapse?: (reason?: 'binding') => void;
  onConsumeNextStep?: (candidate: ComposerNextStep) => boolean;
  onCandidateShown?: (candidate: ComposerNextStep) => void;
  onCandidateDismissed?: (candidate: ComposerNextStep) => void;
  getComposerRenderer = () => this.composerRenderer;
  bindComposerRenderer(renderer: NativeComposerRenderer) {
    this.composerRenderer = renderer; this.emit();
    return () => {
      // An older factory occurrence cannot revoke its replacement's delegate.
      if (this.composerRenderer !== renderer) return;
      this.composerRenderer = undefined; this.emit();
    };
  }
  setNextStep(nextStep: ComposerNextStep | undefined, candidateHint = false) {
    if (JSON.stringify(nextStep) === JSON.stringify(this.value.nextStep)) return;
    this.value = { ...this.value, nextStep, candidateHint }; this.emit();
  }
  setCandidateBlocked(candidateBlocked: boolean) {
    if (this.value.candidateBlocked === candidateBlocked) return;
    this.value = { ...this.value, candidateBlocked }; this.emit();
  }
  consumeNextStep(candidate: ComposerNextStep) {
    if (candidate !== this.value.nextStep || this.onConsumeNextStep?.(candidate) !== true) return false;
    this.setNextStep(undefined); return true;
  }
  onReferenceAction?: (action: 'open' | 'remove', referenceId: string) => void;
  onCancelReply?: (reply: SelectedHomeReply) => void;
  setReply(reply: SelectedHomeReply | undefined) {
    if (this.value.reply === reply) return;
    this.value = { ...this.value, reply }; this.emit();
  }
  setReferences(references: ReferenceChipView[], pending?: readonly Pick<ReferenceChipView, 'referenceId' | 'revision'>[]) {
    if (pending) references = references.filter(chip => pending.some(item => item.referenceId === chip.referenceId && item.revision === chip.revision));
    if (references.length === this.value.references.length && references.every((item, index) => item === this.value.references[index])) return;
    this.value = { ...this.value, references }; this.emit();
  }
  retainReferences(pending: readonly Pick<ReferenceChipView, 'referenceId' | 'revision'>[]) { this.setReferences(this.value.references, pending); }
  setComposerFocused(composerFocused: boolean) {
    if (composerFocused === this.value.composerFocused) return;
    if (composerFocused) this.endReminder();
    this.value = { ...this.value, composerFocused }; this.emit();
  }
  setComposerOverlayHeight(composerOverlayHeight: number) {
    if (composerOverlayHeight === this.value.composerOverlayHeight) return;
    this.value = { ...this.value, composerOverlayHeight }; this.emit();
  }
  setCanScrollToBottom(canScrollToBottom: boolean) {
    if (canScrollToBottom === this.value.canScrollToBottom) return;
    this.value = { ...this.value, canScrollToBottom }; this.emit();
  }
  setScanningOlderMessages(scanningOlderMessages: boolean) {
    if (scanningOlderMessages === this.value.scanningOlderMessages) return;
    this.value = { ...this.value, scanningOlderMessages }; this.emit();
  }
  /** Observe an existing native question. This grants no answer authority and
   * never infers success from a disappearing form. The owner reports only a
   * newly accepted answer, after establishing its live projection baseline. */
  bindQuestion(questionKey: string) {
    const scope = this.questionScope, owner = {};
    this.questionBindings.set(owner, questionKey);
    const pending = () => [...this.questionBindings.values()].some(key => !this.answeredQuestions.has(key));
    const updatePending = () => {
      const mascotQuestionPending = pending();
      if (this.value.mascotQuestionPending === mascotQuestionPending) return;
      this.value = { ...this.value, mascotQuestionPending }; this.emit();
    };
    updatePending();
    return {
      answerReceived: () => {
        if (scope !== this.questionScope || !this.controller.current || this.answeredQuestions.has(questionKey)) return;
        this.answeredQuestions.add(questionKey);
        // Keep only call identity across the bridge; answer text stays native.
        this.value = { ...this.value, mascotQuestionPending: pending(), mascotQuestionAnswerReceipt: questionKey };
        this.emit();
      },
      dispose: () => {
        if (scope !== this.questionScope || !this.questionBindings.delete(owner)) return;
        updatePending();
      },
    };
  }
  private resetQuestions() {
    this.questionScope = {};
    this.questionBindings.clear(); this.answeredQuestions.clear();
    this.value = { ...this.value, mascotQuestionPending: false, mascotQuestionAnswerReceipt: undefined };
  }
  /** Only the active native rows, once settled in their flow seats, confirm a readable receipt. */
  setMascotMessages({ height, width, ready, pileOpen = false }: { height: number; width: number; ready: boolean; pileOpen?: boolean }) {
    if (!Number.isFinite(height) || height < 0 || !Number.isFinite(width) || width < 0) return;
    const mascotStackHeight = Math.ceil(height), mascotStackWidth = Math.ceil(width);
    const mascotMessagesReceipt = ready ? mascotUnreadReceipt(this.value.chrome.mascotUnread) : undefined;
    if (mascotStackHeight === this.value.mascotStackHeight && mascotStackWidth === this.value.mascotStackWidth
      && pileOpen === this.value.mascotPileOpen
      && ready === this.value.mascotMessagesReady && mascotMessagesReceipt === this.value.mascotMessagesReceipt) return;
    this.value = { ...this.value, mascotStackHeight, mascotStackWidth, mascotPileOpen: pileOpen, mascotMessagesReady: ready, mascotMessagesReceipt }; this.emit();
  }
  setHomeSession(sessionId: string, home: boolean) {
    if (!sessionId) return;
    this.homeBySession.delete(sessionId);
    this.homeBySession.set(sessionId, home);
    if (this.homeBySession.size > 32) {
      const keys = this.homeBySession.keys();
      const oldest = keys.next().value!;
      this.homeBySession.delete(oldest === this.selectedSessionId ? keys.next().value! : oldest);
    }
  }
  isHomeSession = (sessionId: string | undefined): boolean =>
    Boolean(sessionId && (this.homeBySession.get(sessionId) ?? (sessionId === this.selectedSessionId && this.value.chrome.home === true)));
  getSelectedSessionId = () => this.selectedSessionId;
  getExpandedSessionId = () => this.expandedSessionId;
  observeSessionLifecycle(observer: SessionLifecycleObserver) {
    this.sessionObservers.add(observer);
    return () => { this.sessionObservers.delete(observer); };
  }
  departSession(sessionId = this.selectedSessionId) {
    if (!sessionId) return;
    if (this.expandedSessionId === sessionId) {
      this.expandedSessionId = undefined;
      for (const observer of this.sessionObservers) observer.onExit?.(sessionId, 'binding');
    } else {
      for (const observer of this.sessionObservers) observer.onDepart?.(sessionId);
    }
  }
  setChrome(chrome: ComposerChrome, targetSessionId = this.selectedSessionId) {
    if (targetSessionId && typeof chrome.home === 'boolean') this.setHomeSession(targetSessionId, chrome.home);
    if (!chrome.annotating && !chrome.switcherOpen && sameChrome(this.value.chrome, chrome)) return;
    const wasAnnotating = this.value.chrome.annotating;
    const wasSwitcherOpen = this.value.chrome.switcherOpen;
    const wasMascot = Boolean(this.value.chrome.mascot);
    const wasNarrow = Boolean(this.value.chrome.narrow);
    const hadRecommendation = this.value.chrome.mascotRecommended;
    const unreadChanged = mascotUnreadReceipt(chrome.mascotUnread) !== mascotUnreadReceipt(this.value.chrome.mascotUnread);
    this.value = { ...this.value, chrome, ...(unreadChanged ? { mascotMessagesReady: false, mascotMessagesReceipt: undefined } : {}) };
    if (chrome.annotating || chrome.switcherOpen) this.endReminder();
    // The host's portalled menu is part of this interaction. Keep its anchor
    // still while the pointer travels between the tag, composer and menu.
    if (chrome.switcherOpen) this.cancelHover();
    const collapse = chrome.annotating ? { type: 'collapse' } as const : undefined;
    if (collapse) {
      this.value = { ...this.value, composerFocus: undefined };
      this.cancelHover();
      this.pointerOver = false;
      this.hovered = false;
      this.recommendedPeek = false;
      this.controller.dispatch(this.generation, collapse);
    }
    if (!chrome.mascot || chrome.narrow) this.hovered = false;
    if (chrome.mascot && !chrome.annotating && !chrome.switcherOpen && this.value.layout !== 'window') {
      if (chrome.mascotRecommended && !hadRecommendation && !this.hoverDismissed) {
        this.recommendedPeek = true;
        this.controller.dispatch(this.generation, { type: 'hover', allowEmpty: true });
      } else if (!chrome.mascotRecommended) {
        const wasRecommendedPeek = this.recommendedPeek;
        this.recommendedPeek = false;
        if ((hadRecommendation || wasRecommendedPeek) && !this.pointerOver && !this.hovered)
          this.controller.dispatch(this.generation, { type: 'leave' });
      }
    } else if (!chrome.mascotRecommended || this.value.layout === 'window') {
      this.recommendedPeek = false;
    }
    this.update(false, collapse);
    this.emit();
    if (wasSwitcherOpen && !chrome.switcherOpen) this.pointer(this.pointerOver);
    if ((wasAnnotating && !chrome.annotating || !wasMascot && Boolean(chrome.mascot) || wasNarrow && !chrome.narrow) && this.hoverable()) this.pointer(true);
  }
  requestComposerFocus(sessionId: string, requestId: string) {
    if (this.value.chrome.annotating) return;
    if (this.value.composerFocus?.sessionId === sessionId && this.value.composerFocus.requestId === requestId) return;
    this.endReminder();
    this.value = { ...this.value, composerFocus: { sessionId, requestId } }; this.emit();
  }
  /** Reuse the presentation clock so native timers stay deterministic in tests. */
  scheduleTimer(callback: () => void, delay: number): () => void { return this.clock.schedule(callback, delay); }
  getSnapshot = () => this.value;
  // Geometry/focus notifications must not invalidate the native factory's owner props.
  getSurfaceSnapshot = projectSnapshot(this.getSnapshot, ['layout', 'view', 'hasMessages', 'historySessionId', 'composerHeight', 'composerOverlayHeight', 'mascotStackHeight', 'mascotStackWidth', 'mascotMessagesOpen', 'chrome']);
  getContentSnapshot = projectSnapshot(this.getSnapshot, ['layout', 'hasMessages', 'chrome', 'composerFocus', 'references', 'reply', 'nextStep', 'candidateHint', 'candidateBlocked']);
  getMessagesSnapshot = projectSnapshot(this.getSnapshot, ['view', 'hasMessages', 'mascotMessagesOpen', 'scanningOlderMessages']);
  getView = () => this.value.view;
  isHoverDismissed = () => this.hoverDismissed;
  holdPointerPress = () => { this.cancelHover(); };
  // Only these fields cross back to the host. Composer identity, candidates and references stay local.
  getHostSnapshot = projectSnapshot(this.getSnapshot, ['view', 'reminder', 'expandSource', 'hasMessages', 'canScrollToBottom', 'historySessionId', 'composerHeight', 'composerCardHeight', 'composerCardBottom', 'composerOverlayHeight', 'composerFocused', 'mascotCandidateWidth', 'mascotStackHeight', 'mascotStackWidth', 'mascotPileOpen', 'mascotMessagesReady', 'mascotMessagesReceipt', 'mascotMessagesOpen', 'mascotQuestionPending', 'mascotQuestionAnswerReceipt']);
  setHistorySessionId = (historySessionId: string | undefined) => {
    if (this.value.historySessionId === historySessionId) return;
    this.value = { ...this.value, historySessionId, mascotMessagesReady: false, mascotMessagesReceipt: undefined };
    if (historySessionId && this.expandedSessionId === historySessionId) {
      for (const observer of this.sessionObservers) observer.onEnter?.(historySessionId);
    }
    this.emit();
  };
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  clear() {
    if (this.selectedSessionId) this.departSession(this.selectedSessionId);
    this.expandedSessionId = undefined;
    if (this.controller.current) this.onCollapse?.('binding');
    this.cancelHover(); this.endReminder(); this.reminded.clear(); this.pointerOver = false; this.hovered = false; this.recommendedPeek = false; this.hoverDismissed = false;
    this.controller.clear();
    this.selectedSessionId = undefined;
    this.resetQuestions();
    this.history?.clear();
    this.value = { ...this.value, view: 'preview', expandSource: undefined, hasMessages: false, scanningOlderMessages: false, canScrollToBottom: false,
      historySessionId: undefined, composerFocus: undefined, references: [], reply: undefined, nextStep: undefined,
      mascotCandidateWidth: 0, mascotStackHeight: 0, mascotStackWidth: 0, mascotPileOpen: false, mascotMessagesReady: false, mascotMessagesReceipt: undefined,
      candidateHint: false, candidateBlocked: true,
      chrome: { title: nativeCopy().newTitle, canCreate: true, canAnnotate: true, annotating: false } };
    this.emit();
  }
  select(binding: ConversationSurfaceBinding, layout = this.value.layout) {
    const hadBinding = Boolean(this.controller.current);
    if (hadBinding && this.selectedSessionId && this.selectedSessionId !== binding.sessionId) {
      this.departSession(this.selectedSessionId);
    }
    let questionChanged = false;
    const hadCandidateWidth = this.value.mascotCandidateWidth !== 0;
    if (hadCandidateWidth) this.value = { ...this.value, mascotCandidateWidth: 0 };
    this.setNextStep(undefined);
    this.setReply(undefined);
    this.setCandidateBlocked(true);
    const hadFocusRequest = Boolean(this.value.composerFocus);
    if (hadFocusRequest) this.value = { ...this.value, composerFocus: undefined };
    // Chips belong to one session; the Workbench republishes them when the next one opens.
    if (this.value.references.length) { this.value = { ...this.value, references: [] }; this.emit(); }
    const generation = this.controller.select(binding);
    this.selectedSessionId = binding.sessionId;
    if (!this.homeBySession.has(binding.sessionId) && this.value.chrome.home === true) {
      this.setHomeSession(binding.sessionId, true);
    }
    const bindingChanged = generation !== this.generation;
    if (bindingChanged) {
      questionChanged = this.value.mascotQuestionPending || this.value.mascotQuestionAnswerReceipt !== undefined;
      this.resetQuestions();
      this.cancelHover(); this.endReminder(); this.reminded.clear(); this.hovered = false; this.recommendedPeek = false; this.hoverDismissed = false;
      this.value = { ...this.value, scanningOlderMessages: false, canScrollToBottom: false, mascotStackHeight: 0, mascotStackWidth: 0, mascotPileOpen: false, mascotMessagesReady: false, mascotMessagesReceipt: undefined };
    }
    this.generation = generation;
    const layoutChanged = this.updateLayout(layout);
    this.update(!layoutChanged, undefined, hadBinding && bindingChanged);
    if (hadFocusRequest || hadCandidateWidth || questionChanged || layoutChanged) this.emit();
  }
  setLayout(layout: 'embedded' | 'window') {
    if (!this.updateLayout(layout)) return;
    this.update(false);
    this.emit();
  }
  private updateLayout(layout: 'embedded' | 'window') {
    if (layout === this.value.layout) return false;
    this.cancelHover();
    this.hovered = false;
    this.recommendedPeek = false;
    if (this.endReminder()) this.controller.dispatch(this.generation, { type: 'leave' });
    this.value = { ...this.value, layout };
    return true;
  }
  dispatch(event: ConversationPresentationEvent) {
    if (this.value.chrome.annotating && event.type !== 'history' && event.type !== 'collapse') return;
    if (this.value.layout === 'window' && event.type !== 'history') return;
    const endedReminder = event.type !== 'history' && this.endReminder();
    if (event.type !== 'history') this.cancelHover();
    const pointerReset = event.type === 'collapse' && (this.hovered || event.manual === false && this.pointerOver);
    if (event.type === 'collapse') {
      this.hovered = false;
      if (event.manual === false) { this.pointerOver = false; this.hoverDismissed = false; }
      else { this.hoverDismissed = this.pointerOver; this.recommendedPeek = false; }
    } else if (event.type === 'focus' || event.type === 'expand') {
      this.hoverDismissed = false;
      this.recommendedPeek = false;
    }
    let syncedHistory = false;
    if ((event.type === 'focus' || event.type === 'expand') && !this.value.historySessionId && this.history && this.selectedSessionId) {
      const presented = presentedHistorySession(this.history.getSnapshot());
      if (presented && presented === this.selectedSessionId) {
        this.value = { ...this.value, historySessionId: presented, mascotMessagesReady: false, mascotMessagesReceipt: undefined };
        syncedHistory = true;
      }
    }
    const presentationEvent = this.value.chrome.mascot && (event.type === 'focus' || event.type === 'hover')
      ? { ...event, allowEmpty: true } : event;
    this.controller.dispatch(this.generation, presentationEvent);
    if (event.type === 'collapse' && event.manual === false && this.recommendedPeek && this.value.chrome.mascot && this.value.chrome.mascotRecommended
      && !this.value.chrome.annotating && !this.value.chrome.switcherOpen && this.value.layout !== 'window') {
      this.controller.dispatch(this.generation, { type: 'hover', allowEmpty: true });
    }
    this.update(!endedReminder && !pointerReset && !syncedHistory, event);
    if (endedReminder || pointerReset || syncedHistory) this.emit();
    if (event.type === 'history' && event.hasMessages && this.hoverable()) this.pointer(true);
  }
  /** Mascot unread cards wait in preview; ordinary conversations retain their passive peek. */
  remind(requestId: string) {
    const state = this.controller.current;
    if (!requestId || this.reminded.has(requestId) || !state?.hasMessages
      || (state.view !== 'preview' && !(state.view === 'peek' && Boolean(this.value.reminder)))
      || this.value.layout === 'window' || this.value.chrome.annotating || this.value.chrome.switcherOpen
      || this.pointerOver || this.value.composerFocused) return false;
    this.reminded.add(requestId);
    this.cancelHover();
    this.value = { ...this.value, reminder: requestId };
    if (state.view === 'preview' && !this.value.chrome.mascot) this.controller.dispatch(this.generation, { type: 'hover' });
    this.update(false); this.emit();
    return true;
  }
  clearReminder() {
    if (!this.endReminder()) return false;
    if (!this.pointerOver && this.controller.current?.view === 'peek') {
      this.controller.dispatch(this.generation, { type: 'leave' });
      this.update(false);
    }
    this.emit();
    return true;
  }
  acknowledgeReminder() { if (this.endReminder()) this.emit(); }
  private endReminder() {
    if (!this.value.reminder) return false;
    this.value = { ...this.value, reminder: undefined };
    return true;
  }
  /** The pointer already rests over a collapsed box that has something to show: hovering applies without waiting for it to move. */
  private hoverable() {
    const state = this.controller.current;
    return this.pointerOver && !this.hoverDismissed && this.value.layout !== 'window' && !this.value.chrome.annotating && !this.value.chrome.narrow && !this.value.chrome.switcherOpen && Boolean(state && (state.hasMessages || this.value.chrome.mascot)) && (state?.view === 'preview' || Boolean(this.value.chrome.mascot) && !this.hovered);
  }
  /** Pointer travel never postpones an already scheduled transition. */
  pointer(over: boolean) {
    if (this.value.layout === 'window') return;
    this.pointerOver = over;
    // Pointer telemetry outside the visible input cannot immediately undo a passive peek.
    if (this.value.reminder) {
      if (!over) return;
      this.acknowledgeReminder();
    }
    if (!over) this.hoverDismissed = false;
    if (this.value.chrome.switcherOpen) return;
    // Annotating picks things on the canvas; the recent messages stay out of the way.
    if (over && (this.hoverDismissed || this.value.chrome.annotating || this.value.chrome.narrow)) return;
    if (this.hover?.over === over) return;
    this.cancelHover();
    const needsHoverState = Boolean(this.value.chrome.mascot) && this.hovered !== over;
    if ((!this.value.hasMessages && !this.value.chrome.mascot) || this.value.view === 'expanded'
      || over && this.value.view === 'peek' && !needsHoverState
      || !over && this.value.view === 'preview' && !needsHoverState) return;
    if (!over && this.value.chrome.mascot && this.recommendedPeek && !this.hoverDismissed && !needsHoverState) return;
    const generation = this.generation;
    const pending = { over, cancel: () => {} };
    this.hover = pending;
    pending.cancel = this.clock.schedule(() => {
      if (this.hover !== pending) return;
      this.hover = undefined;
      this.hovered = over;
      if (over) {
        this.controller.dispatch(generation, { type: 'hover', allowEmpty: Boolean(this.value.chrome.mascot) });
      } else if (!(this.value.chrome.mascot && this.recommendedPeek && !this.hoverDismissed)) {
        this.controller.dispatch(generation, { type: 'leave' });
      }
      const before = this.value.view;
      this.update();
      if (this.value.view === before && this.value.chrome.mascot) this.emit();
    }, over ? 110 : 220);
  }
  private cancelHover() { this.hover?.cancel(); this.hover = undefined; }
  dispose() { this.cancelHover(); this.endReminder(); this.reminded.clear(); this.controller.clear(); this.selectedSessionId = undefined; this.expandedSessionId = undefined; this.homeBySession.clear(); this.sessionObservers.clear(); this.resetQuestions(); this.messageMetadata.dispose(); this.replyQuotes.dispose(); this.composerRenderer = undefined; this.listeners.clear(); }
  measure(composerHeight: number, composerCardHeight = composerHeight, composerCardBottom = 0, mascotCandidateWidth = 0) {
    if (!Number.isFinite(composerHeight) || composerHeight < 0 || !Number.isFinite(mascotCandidateWidth) || mascotCandidateWidth < 0) return;
    const height = Math.ceil(composerHeight), candidateWidth = Math.ceil(mascotCandidateWidth);
    if (height === this.value.composerHeight && composerCardHeight === this.value.composerCardHeight && composerCardBottom === this.value.composerCardBottom
      && candidateWidth === this.value.mascotCandidateWidth) return;
    this.value = { ...this.value, composerHeight: height, composerCardHeight, composerCardBottom, mascotCandidateWidth: candidateWidth };
    this.emit();
  }
  private update(notify = true, event?: ConversationPresentationEvent, departingBinding = false) {
    const state = this.controller.current;
    const view = state ? (this.value.chrome.annotating ? 'preview' : this.value.layout === 'window' ? 'expanded' : state.view) : this.value.view;
    const leftExpanded = this.value.view === 'expanded' && view !== 'expanded';
    const nextExpanded = state && view === 'expanded' ? this.selectedSessionId : undefined;
    if (this.expandedSessionId && this.expandedSessionId !== nextExpanded) {
      const exiting = this.expandedSessionId;
      this.expandedSessionId = undefined;
      for (const observer of this.sessionObservers) observer.onExit?.(exiting, departingBinding ? 'binding' : 'collapse');
    }
    if (departingBinding || event?.type === 'collapse' || leftExpanded) this.onCollapse?.(departingBinding ? 'binding' : undefined);
    const enteredExpanded = Boolean(nextExpanded && this.expandedSessionId !== nextExpanded);
    if (enteredExpanded) this.expandedSessionId = nextExpanded;
    if (!state || view === this.value.view && state.hasMessages === this.value.hasMessages) {
      if (enteredExpanded && nextExpanded) {
        for (const observer of this.sessionObservers) observer.onEnter?.(nextExpanded);
      }
      return;
    }
    // Preserve the opening's cause through focus/geometry/history telemetry.
    const expandSource = view === this.value.view ? this.value.expandSource
      : view === 'expanded' && (event?.type === 'focus' || event?.type === 'expand') ? event.type : undefined;
    this.value = { ...this.value, view, expandSource, hasMessages: state.hasMessages };
    if (enteredExpanded && nextExpanded) {
      for (const observer of this.sessionObservers) observer.onEnter?.(nextExpanded);
    }
    if (notify) this.emit();
  }
  batch<T>(fn: () => T): T {
    this.batchDepth++;
    try {
      return fn();
    } finally {
      if (--this.batchDepth === 0 && this.batchDirty) {
        this.batchDirty = false;
        this.emit();
      }
    }
  }
  private emit() {
    const mascotMessagesOpen = Boolean(this.value.chrome.mascot) && !this.value.chrome.annotating
      && (this.value.view === 'expanded' || this.value.view === 'peek' && this.hovered && !this.hoverDismissed && !this.value.chrome.narrow);
    if (mascotMessagesOpen !== this.value.mascotMessagesOpen) this.value = { ...this.value, mascotMessagesOpen,
      mascotMessagesReady: false, mascotMessagesReceipt: undefined };
    if (this.batchDepth > 0) {
      this.batchDirty = true;
      return;
    }
    for (const listener of this.listeners) listener();
  }
}
