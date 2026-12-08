import { useNativeCopy } from './messages';
import { homePlaceholder } from './home-presentation';
import { NoteIcon } from '../../sdk/react/src/note-icon';
import { ConversationIcon } from '../web/ConversationIcon';
import { conversationFaceColor } from '../web/conversation-glyph';
import { isConversationGlyph } from '../web/conversation-identity';
import { unfoldIdentityTag } from '../web/conversation-surface/tag-arrival';
import type { Context } from '@deepseek-ai/cordis';
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client';
import type { PropsRenderFactories, PropsRenderSlots, PropsRuntime, SessionProviderComponent } from '@deepseek-ai/dsh-client-ui-slots';
import type { ConversationViewsProps, ConversationWidthControlsProps, ConversationTranscriptRenderer, InputActions } from '@deepseek-ai/dsh-client-ui-conversation/client';
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client';
import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { NativePresentation, type ComposerChrome } from './presentation';
import { nativeMotionPolicy, NATIVE_CANVAS_MOTION_CSS } from './canvas-motion';
import { CanvasHoverIntent } from './canvas-hover';
import { COMPOSER_WIDTH } from '../native-conversation-contract';
import { observeComposerOverlays } from './composer-overlays';
import { installComposerSwipe } from './composer-swipe';
import { NativeHistoryDeck, RetainedHistory } from './history-deck';
import { ConversationSkeleton } from '../shared/ConversationSkeleton';
import type { ReferenceChipView } from '../reference-send-contract';
import type { SelectedHomeReply } from './reference-admission';
import { HomeReplyChip } from './home-message-reply';
import homeMessageReplyStyles from './home-message-reply.css' with { type: 'text' };
import controlSelectionStyles from '../../sdk/runtime/src/control-selection.css' with { type: 'text' };
import composerIdentityTitleStyles from '../shared/composer-identity-title.css' with { type: 'text' };
import mascotComposerStyles from './mascot-composer.css' with { type: 'text' };
import { RunningRing, runningRingStyles } from './running-ring';
import { MASCOT_MESSAGES_CSS, TURN_TAIL_HOVER_CSS, observeMascotMessages } from './mascot-messages';
import { observeMascotBubbleTheme } from './mascot-bubble-theme';
import { observeHomeReadingPosition } from './reading-position';
import { measureMascotCandidateWidth, observeMascotCandidate } from './mascot-candidate';
import { registerMascotQuestions } from './mascot-questions';
import mascotQuestionStyles from './mascot-questions.css' with { type: 'text' };

/** The options row's one control: a tinted circle the row sizes (32px, 44px for touch). */
const optionTool = { display: 'grid', placeItems: 'center', width: 'var(--worka-option-size,32px)', padding: 0, border: 0, background: 'var(--worka-composer-control-fill)', color: 'var(--worka-ink,var(--dsw-alias-label-primary))', cursor: 'pointer' } as const;
const Presentation = createContext<NativePresentation | null>(null);
const ExternalFrame = createContext<{ container: HTMLDivElement | null; onTranscriptRenderer: (renderer: ConversationTranscriptRenderer) => void } | undefined>(undefined);

/** The public factory's measurement seat keeps native composer takeover sizing intact. */
function MeasureComposer({ container, renderSlotChain, SessionProvider }: ConversationWidthControlsProps) {
  const state = useContext(Presentation)!;
  // The factory remains the exclusive declaring owner. Delegate only its public
  // rendering kit, as the resident transcript renderer already does.
  useLayoutEffect(() => state.bindComposerRenderer({ renderSlotChain, SessionProvider }), [state, renderSlotChain, SessionProvider]);
  useEffect(() => {
    if (!container) return;
    // Semantic region published by ConversationContent; no private class or node mutation.
    const seat = container.querySelector<HTMLElement>('[data-conversation-region="composer"]');
    if (!seat) return;
    // The blur must sample the desktop behind this iframe. Fit its host to
    // the same committed layout as the native card, before this frame paints.
    const host = seat.ownerDocument.defaultView?.frameElement?.closest('.native-conversation-popover');
    const backing = host?.querySelector<HTMLElement>('.native-conversation-composer-material');
    const dockMaterials = Array.from(host?.querySelectorAll<HTMLElement>('[data-native-dock-material]') ?? []);
    let observedCard: Element | null = null;
    const observedDocks = new Map<HTMLElement, Element>();
    const measure = () => {
      const mascotCandidateWidth = measureMascotCandidateWidth(seat);
      const bounds = seat.getBoundingClientRect();
      const element = seat.querySelector('[data-composer-card]');
      if (element !== observedCard) {
        if (observedCard) observer.unobserve(observedCard);
        observedCard = element;
        if (observedCard) observer.observe(observedCard);
      }
      // A native question keeps the resident editor mounted but hidden. Its
      // floating panel must not turn the mascot's 56px body into the form height.
      const question = state.getSnapshot().chrome.mascot
        ? Array.from(seat.querySelectorAll<HTMLElement>('[data-question-key]')).find(panel => !panel.closest('[data-worka-home-interaction]'))
        : undefined;
      const measuredCard = element?.getBoundingClientRect();
      const card = question ? { width: bounds.width, height: 56, bottom: bounds.bottom } : measuredCard;
      const seatHeight = question ? 56 : bounds.height;
      backing?.style.setProperty('--native-live-composer-height', (card?.height ?? bounds.height) + 'px');
      // The iframe can blur its transcript, not the desktop behind it. Reuse
      // the composer's measurement and bottom anchor for the shared dock glass.
      for (const plate of dockMaterials) {
        const dock = seat.querySelector<HTMLElement>(`[data-composer-dock-material="${plate.dataset.nativeDockMaterial}"]`);
        const previousDock = observedDocks.get(plate) ?? null;
        if (dock !== previousDock) {
          if (previousDock) observer.unobserve(previousDock);
          if (dock) { observedDocks.set(plate, dock); observer.observe(dock); }
          else observedDocks.delete(plate);
        }
        const rect = dock?.getBoundingClientRect();
        const visible = Boolean(rect && rect.width > 0 && rect.height > 0);
        if (rect && visible) {
          plate.style.width = `${rect.width}px`;
          plate.style.height = `${rect.height}px`;
          plate.style.bottom = `${Math.max(0, bounds.bottom - rect.bottom)}px`;
        }
        plate.toggleAttribute('data-measured', visible);
      }
      const cardHeight = Math.ceil(card?.height ?? seatHeight);
      const chat = seat.closest<HTMLElement>('[data-conversation-region="chat"]') ?? seat.parentElement;
      const embedded = seat.closest<HTMLElement>('[data-worka-embedded]');
      for (const scope of [chat, embedded]) {
        if (!scope) continue;
        scope.style.setProperty('--worka-live-composer-seat-height', `${Math.ceil(seatHeight)}px`);
        scope.style.setProperty('--worka-live-composer-card-height', `${cardHeight}px`);
      }
      state.measure(seatHeight, card?.height ?? seatHeight, card ? Math.max(0, bounds.bottom - card.bottom) : 0, mascotCandidateWidth);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(seat);
    const composerWatch = new MutationObserver(measure);
    composerWatch.observe(seat, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-worka-question-seat', 'data-worka-mascot-motion', 'hidden'] });
    composerWatch.observe(seat.ownerDocument.documentElement, { attributes: true, attributeFilter: ['data-worka-mascot-pile', 'data-worka-mascot-opening'] });
    const stopCandidate = observeMascotCandidate(seat, measure);
    const stopOverlays = observeComposerOverlays(seat, height => state.setComposerOverlayHeight(height));
    measure();
    return () => {
      observer.disconnect(); composerWatch.disconnect(); stopCandidate(); stopOverlays();
      for (const plate of dockMaterials) {
        plate.removeAttribute('data-measured');
        plate.style.removeProperty('width');
        plate.style.removeProperty('height');
        plate.style.removeProperty('bottom');
      }
      backing?.style.removeProperty('--native-live-composer-height');
      const chat = seat.closest<HTMLElement>('[data-conversation-region="chat"]') ?? seat.parentElement;
      const embedded = seat.closest<HTMLElement>('[data-worka-embedded]');
      for (const scope of [chat, embedded]) {
        scope?.style.removeProperty('--worka-live-composer-seat-height');
        scope?.style.removeProperty('--worka-live-composer-card-height');
      }
    };
  }, [container, state]);
  return null;
}
/** The native session owns its own live subscriptions; visibility only changes its outer seat. */
const SessionContent = memo(function SessionContent({ renderSlot }: Pick<ConversationViewsProps, 'renderSlot'>) {
  return renderSlot('conversation.session', {});
});
function MessageViews({ renderSlot }: Pick<ConversationViewsProps, 'renderSlot'>) {
  const root = useRef<HTMLDivElement>(null);
  const state = useContext(Presentation)!;
  const m = useNativeCopy();
  const snapshot = useSyncExternalStore(state.subscribe, state.getMessagesSnapshot);
  const preview = snapshot.view !== 'expanded' && !snapshot.mascotMessagesOpen;
  const scanning = snapshot.scanningOlderMessages && snapshot.view === 'expanded';
  useLayoutEffect(() => { root.current!.inert = preview; }, [preview]);
  return <div ref={root} data-worka-messages="" aria-hidden={preview || undefined} style={{ display: 'flex', flexDirection: 'column', flex: scanning ? '1 1 auto' : 'none', minHeight: 0 }}>
    {snapshot.hasMessages && <div aria-hidden="true" style={{ height: 24, flex: 'none', pointerEvents: 'none' }} />}
    <SessionContent renderSlot={renderSlot} />
    {scanning && <div data-worka-older-scan-skeleton="" aria-hidden="true" style={{ display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', flex: '1 1 auto', boxSizing: 'border-box', padding: 'var(--ui-gutter-compact) var(--ui-gutter-compact) calc(var(--worka-composer-overlap, 0px) + var(--ui-gutter-compact))', '--worka-skeleton-delay': '120ms' } as React.CSSProperties}>
      <ConversationSkeleton label={m.historyLoading} />
    </div>}
    {snapshot.hasMessages && <div aria-hidden="true" style={{ height: 24, flex: 'none', pointerEvents: 'none' }} />}
  </div>;
}
const components = { widthControls: MeasureComposer, views: MessageViews };


const chipIcon = { display: 'grid', placeItems: 'center', width: 18, height: 18, flex: 'none', borderRadius: '50%', background: 'color-mix(in srgb,var(--worka-accent,var(--dsw-alias-state-business-primary)) 13%,var(--worka-paper))' } as const;
/** Pending references ride the identity row like the label does: one line, scrolling sideways, never taller than a chip. */
function ReferenceChips({ chips, onAction, reply, onCancelReply }: { chips: readonly ReferenceChipView[]; onAction?: (action: 'open' | 'remove', referenceId: string) => void; reply?: SelectedHomeReply; onCancelReply?: (reply: SelectedHomeReply) => void }) {
  const m = useNativeCopy();
  if (!chips.length && !reply) return null;
  return <div role="list" aria-label={m.pendingReferences} data-worka-reference-chips="" style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, overflowX: 'auto', scrollbarWidth: 'none', marginBottom: 6,
    // 14px in from the card's edge (card padding included): a 28px chip's round end shares the card corner's centre.
    padding: '8px 18px 2px 8px', WebkitMaskImage: 'linear-gradient(to right,#000 calc(100% - 22px),transparent)', maskImage: 'linear-gradient(to right,#000 calc(100% - 22px),transparent)' }}>
    {reply && <HomeReplyChip reply={reply} onCancel={() => onCancelReply?.(reply)} />}
    {chips.map(chip => <span role="listitem" key={chip.referenceId} data-reference-chip={chip.referenceId} style={{ display: 'inline-flex', flex: 'none', alignItems: 'center', height: 28, maxWidth: 220, borderRadius: 999,
      background: 'var(--worka-composer-control-fill)', color: 'var(--worka-ink,var(--dsw-alias-label-primary))', fontSize: 12, fontWeight: 560, opacity: chip.locked ? 0.7 : 1 }}>
      <button type="button" aria-label={m.viewReference + chip.title} title={chip.title} onClick={() => onAction?.('open', chip.referenceId)} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0, height: '100%', padding: '0 4px 0 5px', border: 0, borderRadius: 999, background: 'transparent', color: 'inherit', font: 'inherit', cursor: 'pointer' }}>
        <span style={chipIcon}>{chip.icon ? <NoteIcon icon={chip.icon} size={12} /> : <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 8V5a1 1 0 0 1 1-1h3m8 0h3a1 1 0 0 1 1 1v3m0 8v3a1 1 0 0 1-1 1h-3m-8 0H5a1 1 0 0 1-1-1v-3" /></svg>}</span>
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{chip.title}</span>
        {chip.commented && <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="var(--worka-accent,currentColor)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-label={m.commented} style={{ flex: 'none' }}><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12Z" /></svg>}
      </button>
      <button type="button" aria-label={m.removeReference + chip.title} onClick={() => onAction?.('remove', chip.referenceId)} style={{ display: 'grid', placeItems: 'center', width: 22, height: 22, margin: '0 3px 0 0', padding: 0, border: 0, borderRadius: '50%', background: 'transparent', color: 'var(--worka-muted,currentColor)', cursor: 'pointer' }}>
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" /></svg>
      </button>
    </span>)}
  </div>;
}

const LAYOUT_CSS = controlSelectionStyles + runningRingStyles + homeMessageReplyStyles + composerIdentityTitleStyles + `
/* Native slots can introduce their own theme scope below the flow row.
   Apply outgoing material at both public boundaries and local pending echoes,
   including retained history; default grey has no override and agent rows keep their own material. */
body[data-worka-user-message-color] [data-worka-messages] :is([data-chat-flow-kind="user"], [data-chat-flow-kind="steering"], [data-chat-flow-kind="worka-pending-steering"], [data-submission-echo], [data-pending-steering]),
body[data-worka-user-message-color] [data-worka-messages] :is([data-chat-flow-kind="user"], [data-chat-flow-kind="steering"], [data-chat-flow-kind="worka-pending-steering"]) [data-slot="conversation.chat.node"] {
  --dsw-alias-bg-module-platform: var(--ui-user-message-fill);
  --dsw-specific-bubble: var(--ui-user-message-fill);
  --dsw-alias-label-primary: var(--ui-user-message-text);
}
/* This iframe owns its controls and portals; host selection styles cannot cross it. */
:where([data-composer-toolbar]) {
  -webkit-user-select: none;
  user-select: none;
}
/* Messages keep a stable column. The composer uses its real expanded width,
   including for line wrapping and pointer/caret hit testing. */
/* Width belongs to the input. Putting this inherited variable on the surface
   makes every retained (including searchable folded) message restyle on reveal. */
/* DSH draws every corner as a superellipse; the host's glass is a plain circular arc. Inside the box, controls use round
   corners too, so each one's ends stay concentric with the glass instead of bulging toward it. */
[data-worka-embedded] [data-conversation-region="composer"] { --dsw-corner-shape: round; }
/* The host flies a stand-in composer between seats; the real one waits under it. */
html[data-worka-seat-flight] [data-conversation-region="composer"] { opacity: 0; }
/* A wide note gives an open native preview the entire shared workspace. The
   native panel still owns its tabs, focus, transitions and dismissal. */
html[data-worka-split-preview] [data-sidebar-right-panel] { width: 100vw !important; --dsh-sidebar-width: 100vw !important; }
[data-worka-embedded] [data-conversation-region="composer"] { --worka-composer-width: ${COMPOSER_WIDTH.preview}px; }
[data-worka-embedded="peek"] [data-conversation-region="composer"] { --worka-composer-width: ${COMPOSER_WIDTH.peek}px; }
[data-worka-embedded="expanded"] [data-conversation-region="composer"] { --worka-composer-width: ${COMPOSER_WIDTH.expanded}px; }
[data-worka-embedded] [data-conversation-content] {
  --dsh-chat-content-width: 1000px;
  --dsh-composer-card-max-width: 100%;
}
/* A same-origin host times the width change with its own motion (--worka-host-composer-width on this seat): the card
   changes layout only in the frame the host moves its controls and material to match. */
[data-worka-embedded]:not([data-worka-window]) { box-sizing: border-box; padding-inline: var(--worka-frame-bleed-inline, 0px); }
html[data-worka-split] [data-worka-embedded] { padding-inline: 0px; }
[data-worka-embedded] [data-conversation-region="composer"] { width: min(var(--worka-host-composer-width, var(--worka-composer-width)), 100%); margin-inline: auto; box-sizing: border-box; }
:is(html[data-worka-mascot-bridge], html[data-worka-reveal-moving]) :is([data-worka-embedded="expanded"], html[data-worka-mascot-bridge] [data-worka-embedded]):not([data-worka-mascot]) [data-conversation-region="composer"] [data-composer-dock-material] {
  width: calc(var(--worka-host-composer-open-width, var(--worka-composer-width)) - 2 * var(--dsh-composer-side-clearance, 0px) - 4 * var(--dsh-composer-dock-inset, 0px));
  max-width: none;
  margin-inline: 50% auto;
  translate: -50% 0;
}
/* Overlay conversations scroll messages across the full viewport height (screen top to screen bottom, behind the floating
   composer and session dock) while keeping resting first/last messages clear of top controls and the composer, with one
   rounded-rectangle optical progressive blur diffusing outward from the center equally on top, bottom, left and right. */
html:not([data-worka-split]) [data-worka-embedded]:not([data-worka-window]) [data-conversation-region="chat"]:not(:has([data-conversation-composer-overlay])) {
  --worka-composer-overlap: calc(var(--worka-live-composer-seat-height, var(--worka-composer-seat-height, 56px)) + var(--worka-composer-bottom-gap, 0px));
  --worka-bottom-blur-core-height: var(--worka-live-composer-card-height, 56px);
  --worka-scroll-top-clearance: var(--worka-host-top-clearance, calc(env(safe-area-inset-top, 0px) + 44px));
  overflow: visible;
}
html:not([data-worka-split], [data-worka-mascot-pile]) [data-worka-embedded]:not([data-worka-window]) [data-conversation-region="chat"]:not(:has([data-conversation-composer-overlay])):has([data-conversation-region="composer"] [data-worka-home-links] > [data-worka-home-link]) {
  --worka-bottom-blur-core-height: max(var(--worka-live-composer-card-height, 56px), calc(var(--worka-live-composer-seat-height, var(--worka-composer-seat-height, 56px)) - 16px));
}
html:not([data-worka-split]) [data-worka-embedded]:not([data-worka-window]) [data-conversation-region="chat"]:not(:has([data-conversation-composer-overlay])):has([data-conversation-region="composer"] :is([data-worka-home-interaction]:has(header, [data-worka-home-interaction-form] > *, [data-worka-home-host-seat] > *), [data-testid="todo-panel"])),
html:not([data-worka-split], [data-worka-home]) [data-worka-embedded]:not([data-worka-window]) [data-conversation-region="chat"]:not(:has([data-conversation-composer-overlay])):has([data-conversation-region="composer"] [data-queue-dock]) {
  --worka-bottom-blur-core-height: var(--worka-live-composer-seat-height, var(--worka-composer-seat-height, 56px));
}
html:not([data-worka-split]) [data-worka-embedded]:not([data-worka-window]) > [data-worka-bottom-blur] {
  --worka-bottom-blur-core-width: min(var(--worka-host-composer-width, var(--worka-composer-width, 1000px)), calc(100% - 2 * var(--worka-frame-bleed-inline, 0px)));
  --worka-bottom-blur-core-height: var(--worka-live-composer-card-height, 56px);
}
html:not([data-worka-split], [data-worka-mascot-pile]) [data-worka-embedded]:not([data-worka-window]):has([data-conversation-region="composer"] [data-worka-home-links] > [data-worka-home-link]) > [data-worka-bottom-blur] {
  --worka-bottom-blur-core-height: max(var(--worka-live-composer-card-height, 56px), calc(var(--worka-live-composer-seat-height, var(--worka-composer-seat-height, 56px)) - 16px));
}
html:not([data-worka-split]) [data-worka-embedded]:not([data-worka-window]):has([data-conversation-region="composer"] :is([data-worka-home-interaction]:has(header, [data-worka-home-interaction-form] > *, [data-worka-home-host-seat] > *), [data-testid="todo-panel"])) > [data-worka-bottom-blur],
html:not([data-worka-split], [data-worka-home]) [data-worka-embedded]:not([data-worka-window]):has([data-conversation-region="composer"] [data-queue-dock]) > [data-worka-bottom-blur] {
  --worka-bottom-blur-core-height: var(--worka-live-composer-seat-height, var(--worka-composer-seat-height, 56px));
}
[data-worka-message-stage] {
  position: relative;
  z-index: 1;
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
}
[data-worka-bottom-blur] {
  --worka-bottom-blur-extent: 32px;
  --worka-bottom-blur-core-width: min(var(--worka-host-composer-width, var(--worka-composer-width, 1000px)), 100%);
  display: none;
}
html:not([data-worka-split], [data-worka-mascot-stack])[data-worka-mascot-in-frame] [data-worka-mascot]:not([data-worka-window]) [data-conversation-region="chat"]:not(:has([data-conversation-composer-overlay])) [data-worka-bottom-blur],
html:not([data-worka-split]) :is([data-worka-embedded="expanded"], html[data-worka-reveal-moving] [data-worka-embedded]):not([data-worka-mascot], [data-worka-window]) [data-conversation-region="chat"]:not(:has([data-conversation-composer-overlay])) [data-worka-bottom-blur],
html:not([data-worka-split]) :is([data-worka-embedded="expanded"], html[data-worka-reveal-moving] [data-worka-embedded]):not([data-worka-mascot], [data-worka-window]) > [data-worka-bottom-blur] {
  display: block;
  position: absolute;
  left: calc(50% - var(--worka-bottom-blur-core-width) / 2 - var(--worka-bottom-blur-extent));
  width: calc(var(--worka-bottom-blur-core-width) + 2 * var(--worka-bottom-blur-extent));
  bottom: calc(var(--worka-composer-bottom-gap, 0px) - var(--worka-bottom-blur-extent));
  height: calc(var(--worka-bottom-blur-core-height, 56px) + 2 * var(--worka-bottom-blur-extent));
  z-index: 4;
  pointer-events: none;
}
[data-worka-bottom-blur]::before,
[data-worka-bottom-blur] > span,
[data-worka-bottom-blur]::after {
  content: "";
  position: absolute;
  pointer-events: none;
  background: color-mix(in srgb, var(--background) .4%, transparent);
  opacity: 1;
  transition: opacity var(--ui-duration) var(--ui-ease-out);
  --worka-blur-v: linear-gradient(to bottom, transparent 0px, rgba(0, 0, 0, .067) calc(var(--worka-blur-fade) * .167), rgba(0, 0, 0, .25) calc(var(--worka-blur-fade) * .333), rgba(0, 0, 0, .5) calc(var(--worka-blur-fade) * .5), rgba(0, 0, 0, .75) calc(var(--worka-blur-fade) * .667), rgba(0, 0, 0, .933) calc(var(--worka-blur-fade) * .833), #000 var(--worka-blur-fade), #000 calc(100% - var(--worka-blur-fade)), rgba(0, 0, 0, .933) calc(100% - var(--worka-blur-fade) * .833), rgba(0, 0, 0, .75) calc(100% - var(--worka-blur-fade) * .667), rgba(0, 0, 0, .5) calc(100% - var(--worka-blur-fade) * .5), rgba(0, 0, 0, .25) calc(100% - var(--worka-blur-fade) * .333), rgba(0, 0, 0, .067) calc(100% - var(--worka-blur-fade) * .167), transparent 100%); /* design-allow: alpha-only mask gradient */
  --worka-blur-h: linear-gradient(to right, transparent 0px, rgba(0, 0, 0, .067) calc(var(--worka-blur-fade) * .167), rgba(0, 0, 0, .25) calc(var(--worka-blur-fade) * .333), rgba(0, 0, 0, .5) calc(var(--worka-blur-fade) * .5), rgba(0, 0, 0, .75) calc(var(--worka-blur-fade) * .667), rgba(0, 0, 0, .933) calc(var(--worka-blur-fade) * .833), #000 var(--worka-blur-fade), #000 calc(100% - var(--worka-blur-fade)), rgba(0, 0, 0, .933) calc(100% - var(--worka-blur-fade) * .833), rgba(0, 0, 0, .75) calc(100% - var(--worka-blur-fade) * .667), rgba(0, 0, 0, .5) calc(100% - var(--worka-blur-fade) * .5), rgba(0, 0, 0, .25) calc(100% - var(--worka-blur-fade) * .333), rgba(0, 0, 0, .067) calc(100% - var(--worka-blur-fade) * .167), transparent 100%); /* design-allow: alpha-only mask gradient */
  -webkit-mask-image: var(--worka-blur-v), var(--worka-blur-h);
  -webkit-mask-composite: source-in;
  mask-image: var(--worka-blur-v), var(--worka-blur-h);
  mask-composite: intersect;
}
[data-worka-bottom-blur]::before {
  inset: 0;
  --worka-blur-fade: min(64px, 50%);
  -webkit-backdrop-filter: var(--ui-composer-halo-blur-soft);
  backdrop-filter: var(--ui-composer-halo-blur-soft);
}
[data-worka-bottom-blur] > span {
  inset: 14px;
  --worka-blur-fade: min(52px, 50%);
  -webkit-backdrop-filter: var(--ui-composer-halo-blur-medium);
  backdrop-filter: var(--ui-composer-halo-blur-medium);
}
[data-worka-bottom-blur]::after {
  inset: 28px;
  --worka-blur-fade: min(40px, 50%);
  -webkit-backdrop-filter: var(--ui-composer-halo-blur-strong);
  backdrop-filter: var(--ui-composer-halo-blur-strong);
}
html[data-worka-reveal-moving] [data-worka-bottom-blur]::before,
html[data-worka-reveal-moving] [data-worka-bottom-blur] > span,
html[data-worka-reveal-moving] [data-worka-bottom-blur]::after,
[data-worka-embedded]:not([data-worka-embedded="expanded"]) [data-worka-bottom-blur]::before,
[data-worka-embedded]:not([data-worka-embedded="expanded"]) [data-worka-bottom-blur] > span,
[data-worka-embedded]:not([data-worka-embedded="expanded"]) [data-worka-bottom-blur]::after {
  opacity: 0;
  transition: opacity var(--ui-duration-fast) var(--ui-ease-out);
}
@media (prefers-reduced-motion: reduce) {
  [data-worka-bottom-blur]::before,
  [data-worka-bottom-blur] > span,
  [data-worka-bottom-blur]::after { transition: none; }
}
@media (prefers-reduced-transparency: reduce) {
  [data-worka-bottom-blur] { display: none !important; }
}
@media (pointer: coarse) {
  [data-worka-bottom-blur] > span,
  [data-worka-bottom-blur]::after { display: none; }
}
html[data-worka-canvas-motion] [data-worka-bottom-blur]::before,
html[data-worka-canvas-motion] [data-worka-bottom-blur] > span,
html[data-worka-canvas-motion] [data-worka-bottom-blur]::after { transition: none; }
html:not([data-worka-split], [data-worka-reveal-moving]) [data-worka-embedded="expanded"]:not([data-worka-mascot], [data-worka-window]) [data-conversation-region="chat"]:not(:has([data-conversation-composer-overlay])) [data-composer-card][data-composer-card] {
  corner-shape: initial;
  background: color-mix(in srgb, var(--worka-accent, var(--primary)) var(--ui-composer-tint-strength, 6%), var(--background));
  -webkit-backdrop-filter: none;
  backdrop-filter: none;
}
[data-worka-embedded] [data-conversation-region="chat"] > [data-conversation-region="composer"],
[data-worka-embedded] [data-conversation-region="chat"] > [data-slot] > [data-conversation-region="composer"] {
  background: transparent;
}
html:not([data-worka-split]) [data-worka-embedded]:not([data-worka-window]) [data-conversation-region="chat"]:not(:has([data-conversation-composer-overlay])) > [data-conversation-region="composer"],
html:not([data-worka-split]) [data-worka-embedded]:not([data-worka-window]) [data-conversation-region="chat"]:not(:has([data-conversation-composer-overlay])) > [data-slot] > [data-conversation-region="composer"] {
  position: absolute;
  left: 0;
  right: 0;
  bottom: var(--worka-composer-bottom-gap, 0px);
  z-index: 9;
  background: transparent;
  pointer-events: none;
}
:where([data-worka-embedded] [data-conversation-region="composer"] :is([data-composer-card], [data-approval-key], [data-worka-home-links], [data-worka-home-interaction], [data-testid="todo-panel"], [data-queue-dock], [data-conversation-composer-overlay])) {
  pointer-events: auto;
}
[data-worka-embedded] [data-approval-key] { min-inline-size: 0; overflow-wrap: anywhere; }
[data-worka-embedded] [data-approval-scroll],
[data-worka-approval-reason] { white-space: pre-wrap; }
[data-worka-embedded] [data-approval-scroll] {
  overscroll-behavior-y: contain;
  /* Keep the approval detail's scrollbar visible at rest. */
  --dsh-scrollbar-width: calc(var(--ui-gutter-compact) / 2);
  --dsh-scrollbar-thumb: var(--muted-foreground, var(--dsw-alias-label-secondary));
  --dsh-scrollbar-thumb-hover: var(--foreground, var(--dsw-alias-label-primary));
  --worka-approval-scrollbar-track: var(--ui-hairline, var(--dsw-alias-border-l2));
}
[data-worka-embedded] [data-approval-scroll]::-webkit-scrollbar-track {
  background-color: var(--worka-approval-scrollbar-track);
}
@supports not selector(::-webkit-scrollbar) {
  [data-worka-embedded] [data-approval-scroll] {
    scrollbar-color: var(--dsh-scrollbar-thumb) var(--worka-approval-scrollbar-track);
  }
}
[data-worka-approval-receipt] { color: var(--muted-foreground); font-size: var(--ui-text-small); overflow-wrap: anywhere; }
[data-worka-approval-receipt] > summary { cursor: pointer; }
[data-worka-messages] {
  --dsh-composer-height: var(--worka-composer-overlap, 0px);
}
/* Native TurnNavigator appears above 900px usable width (932px before its
   16px side padding). Its 28px hit area sits 12px from the edge. Give only
   the transcript scroller 48px side gutters: an 8px gap, with wide tables
   measuring the same content box and the sibling rail staying in place. */
@container (width > 932px) {
  [data-worka-messages] :has(> [data-chat-flow]):not([data-chat-flow], [data-chat-flow] *) {
    padding-inline: calc(var(--ui-gutter-compact) + var(--ui-gutter-page));
  }
}
@media (pointer: coarse), (max-width: 1024px) {
  [data-worka-embedded] [data-worka-messages] {
    --dsh-content-font-size: var(--ui-text-body);
    --dsh-content-font-delta: -1px;
    --dsh-content-font-size-secondary: var(--ui-text-small);
    --dsh-content-font-delta-secondary: -1px;
    --dsh-code-font-size: var(--ui-text-caption);
    --dsh-code-font-delta: 0px;
    --dsw-font-markdown-h1: 650 18px/26px var(--dsw-font-family);
    --dsw-font-markdown-h1-font-size: 18px;
    --dsw-font-markdown-h1-line-height: 26px;
    --dsw-font-markdown-h2: 650 16px/24px var(--dsw-font-family);
    --dsw-font-markdown-h2-font-size: 16px;
    --dsw-font-markdown-h2-line-height: 24px;
    --dsw-font-markdown-h3: 600 15px/22px var(--dsw-font-family);
    --dsw-font-markdown-h3-font-size: 15px;
    --dsw-font-markdown-h3-line-height: 22px;
    --dsw-font-markdown-h4: 600 var(--ui-text-body)/20px var(--dsw-font-family);
    --dsw-font-markdown-h4-font-size: var(--ui-text-body);
    --dsw-font-markdown-h4-line-height: 20px;
    --dsw-font-markdown-base: var(--ui-text-body)/21px var(--dsw-font-family);
    --dsw-font-markdown-base-font-size: var(--ui-text-body);
    --dsw-font-markdown-base-line-height: 21px;
    --dsw-font-markdown-base-strong: 600 var(--ui-text-body)/21px var(--dsw-font-family);
    --dsw-font-markdown-base-strong-font-size: var(--ui-text-body);
    --dsw-font-markdown-base-strong-line-height: 21px;
    --dsw-font-markdown-base-italic: italic var(--ui-text-body)/21px var(--dsw-font-family);
    --dsw-font-markdown-base-italic-font-size: var(--ui-text-body);
    --dsw-font-markdown-base-italic-line-height: 21px;
    --dsw-font-markdown-base-strong-italic: italic 600 var(--ui-text-body)/21px var(--dsw-font-family);
    --dsw-font-markdown-base-strong-italic-font-size: var(--ui-text-body);
    --dsw-font-markdown-base-strong-italic-line-height: 21px;
    --dsw-font-markdown-table: var(--ui-text-small)/19px var(--dsw-font-family);
    --dsw-font-markdown-table-font-size: var(--ui-text-small);
    --dsw-font-markdown-table-line-height: 19px;
    --dsw-font-markdown-table-head: 500 var(--ui-text-small)/19px var(--dsw-font-family);
    --dsw-font-markdown-table-head-font-size: var(--ui-text-small);
    --dsw-font-markdown-table-line-height: 19px;
    font-size: var(--ui-text-body);
  }
}
@media (pointer: coarse) {
  [data-worka-embedded] [data-composer-card] :is([data-composer-input], [data-composer-placeholder], textarea, input) {
    font-size: var(--ui-text-composer);
  }
}
/* Only the outer transcript needs viewport clearance. Native tool groups also
   expose data-chat-flow; reserving the composer inside them separates their
   task links from the following answer by another full composer height. */
[data-worka-messages] [data-chat-flow]:not([data-chat-flow] [data-chat-flow])::before {
  content: "";
  display: block;
  height: calc(var(--worka-scroll-top-clearance, 0px) + var(--worka-keyboard-top-inset, 0px));
  flex: none;
  pointer-events: none;
}
[data-worka-messages] [data-chat-flow]:not([data-chat-flow] [data-chat-flow])::after {
  content: "";
  display: block;
  height: var(--worka-composer-overlap, 0px);
  flex: none;
  pointer-events: none;
}
/* Side rails stay outside this reading column; the composer keeps its width. */
[data-worka-embedded][data-worka-mobile] [data-worka-messages] { margin-inline: var(--worka-message-inset, 12px); }
/* A little of the conversation colour keeps the controls within the tinted glass. */
[data-worka-embedded] [data-conversation-region="composer"] {
  --worka-composer-control-fill: color-mix(in srgb,var(--worka-accent,var(--dsw-alias-state-business-primary)) 9%,transparent);
  --worka-composer-control-hover: color-mix(in srgb,var(--worka-accent,var(--dsw-alias-state-business-primary)) 15%,transparent);
}
[data-worka-embedded] [data-composer-card] {
  --dsw-specific-selector: var(--worka-composer-control-fill);
  --dsw-alias-interactive-bg-hover-solid: var(--worka-composer-control-hover);
  --dsw-alias-interactive-bg-hover: var(--worka-composer-control-hover);
  --dsw-alias-button-info-fill: var(--worka-accent,var(--dsw-alias-state-business-primary));
  --dsw-alias-button-info-hover: color-mix(in srgb,var(--worka-accent,var(--dsw-alias-state-business-primary)) 90%,var(--worka-ink));
}
[data-worka-embedded="expanded"]:not([data-worka-mascot]) [data-composer-card]:has([data-composer-input][contenteditable="true"]:focus) {
  outline: var(--ui-ring-focus);
  outline-offset: -2px;
}
/* Done: the circle becomes a check for as long as the box shows the finished reply. */
[data-worka-tag-done] { animation: worka-tag-done .32s cubic-bezier(.2,.9,.3,1.3) both; }
@keyframes worka-tag-done { from { opacity: 0; transform: scale(.4); } }
/* A finished reply or a question is the agent talking, not a hint: it reads in the box's text colour. */
[data-worka-status="done"] [data-composer-placeholder], [data-worka-status="needs-you"] [data-composer-placeholder] { color: var(--worka-ink, var(--dsw-alias-label-primary)); }
[data-worka-review] { display: inline-flex; align-items: center; height: 44px; margin: 0; padding: 0 18px; border: 0; border-radius: var(--ui-radius-pill); background: var(--worka-accent,var(--dsw-alias-state-business-primary)); color: var(--worka-foreground,var(--primary-foreground)); font: inherit; font-size: var(--ui-text-body); font-weight: 650; white-space: nowrap; cursor: pointer; }
[data-worka-review]:hover { background: color-mix(in srgb,var(--worka-accent,var(--dsw-alias-state-business-primary)) 90%,var(--worka-ink)); }
@media (prefers-reduced-motion: reduce) { [data-worka-tag-done] { animation: none; transition: none; } }
[data-worka-embedded] [data-composer-primary] { color: var(--worka-foreground,var(--primary-foreground)); }
[data-worka-annotation-trigger]:hover { background: var(--worka-composer-control-hover) !important; }
[data-worka-annotation-trigger][aria-pressed="true"] { background: color-mix(in srgb,var(--worka-accent,var(--dsw-alias-state-business-primary)) 18%,var(--worka-paper)) !important; color: var(--worka-accent,var(--dsw-alias-state-business-primary)) !important; }
/* Hide the transcript and draft scrollbars without overriding independent composer panels. */
[data-worka-embedded] :is([data-conversation-scroll], [data-input-scroll]) { scrollbar-width: none; }
[data-worka-embedded] :is([data-conversation-scroll], [data-input-scroll])::-webkit-scrollbar { display: none; }
/* Corner-status phones dock a full 44px back-to-bottom control in the host's right safe-area rail;
   keep the native button mounted for scroll-follow telemetry while hiding its overlapping 34px circle. */
html[data-worka-corner-rail] [data-worka-messages] [class*="_toBottomSlot"] { visibility: hidden; pointer-events: none; }
[data-menu-material="translucent"] > div[aria-hidden="true"]:first-child {
  -webkit-backdrop-filter: var(--ui-material-blur);
  backdrop-filter: var(--ui-material-blur);
}
`;
/** Split columns fade messages inside their bounded card; full-bleed overlay conversations scroll cleanly to both screen edges. */
const SCROLL_SHADOW_CSS = `
html[data-worka-split] [data-worka-scroll-shadow] {
  /* A short, prepainted edge stays fixed through scrolling and reveals. The
     first/last message spacers keep resting content out of the faded strip. */
  -webkit-mask-image: linear-gradient(to bottom, transparent, #000 24px, #000 calc(100% - 24px), transparent);
  mask-image: linear-gradient(to bottom, transparent, #000 24px, #000 calc(100% - 24px), transparent);
}
html:not([data-worka-split], [data-worka-mascot-stack]) [data-worka-embedded="expanded"][data-worka-mobile]:not([data-worka-window]) [data-worka-scroll-shadow] {
  --worka-scroll-mask-top: calc(var(--worka-safe-top, 0px) + var(--worka-keyboard-top-inset, 0px));
  -webkit-mask-image: linear-gradient(to bottom, transparent 0px, transparent var(--worka-scroll-mask-top), #000 calc(var(--worka-scroll-mask-top) + 24px));
  mask-image: linear-gradient(to bottom, transparent 0px, transparent var(--worka-scroll-mask-top), #000 calc(var(--worka-scroll-mask-top) + 24px));
}
[data-worka-embedded="preview"][data-worka-overlay] [data-worka-messages] { visibility: hidden; }
`;
/** Quieter turns: a finished turn with nothing to unfold drops its "已完成，用时 N 秒" header; one that has steps keeps it as a plain label without the full-width rule. Usage and clock under a reply appear on hover. */
/** Without the conversation tag the text would start at the card's rounded edge: give it the room the tag used to take. */
const BARE_CSS = `
[data-worka-bare] [data-composer-card][data-composer-card] { padding-left: 14px; }
/* The box is only glass: the host paints the material behind it. Its corners are concentric with the tag's (a pill inset 12px). */
[data-composer-card][data-composer-card] { background: transparent; border-radius: 28px; }
/* While its circle is still flying in from the desktop, the tag is not here yet. */
[data-worka-identity-tag][data-worka-arriving] { visibility: hidden; }
[data-worka-identity-tag] > span:has(> canvas[data-conversation-face]) { background-color: transparent !important; }
`;
const QUIET_TURN_CSS = `
[data-chat-flow-kind="turn-process"]:has(button[data-turn-process][disabled][data-turn-process-messages="0"][data-turn-process-tool-calls="0"][data-turn-process-subagents="0"]) { display: none; }
button[data-turn-process] { height: auto !important; padding: 0 0 2px !important; border-bottom: 0 !important; font-size: 12px !important; }
${TURN_TAIL_HOVER_CSS}
`;
function useScrollShadow(root: { current: HTMLElement | null }) {
  useEffect(() => {
    const host = root.current;
    if (!host) return;
    const bind = (node: ParentNode) => {
      if (node instanceof HTMLElement && node.matches('[data-conversation-scroll]')) node.setAttribute('data-worka-scroll-shadow', '');
      for (const scroller of node.querySelectorAll('[data-conversation-scroll]')) scroller.setAttribute('data-worka-scroll-shadow', '');
    };
    bind(host);
    const observer = new MutationObserver(records => { for (const record of records) for (const node of record.addedNodes) if (node instanceof Element) bind(node); });
    observer.observe(host, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [root]);
}

/** A hint that changes arrives with a short fade-up, so the box reads as speaking rather than its text flickering.
 * On a switch to another conversation (`identity` changes) the old tag lifts away over the hint's start: the hint
 * waits until that tag has mostly gone, even when its text stays the same. */
function useHintFade(root: { current: HTMLElement | null }, hint: string, identity: string, seatSwitched?: boolean, tagless?: boolean) {
  const shown = useRef({ hint, identity, tagless: Boolean(tagless) });
  useLayoutEffect(() => {
    const previous = shown.current;
    if (previous.hint === hint && previous.identity === identity) { shown.current.tagless = Boolean(tagless); return; }
    shown.current = { hint, identity, tagless: Boolean(tagless) };
    const host = root.current, doc = host?.ownerDocument;
    const placeholder = host?.querySelector<HTMLElement>('[data-composer-placeholder]');
    // When the host stand-in card or reveal carries the composer, the hint is already entering on that clock;
    // re-fading the live placeholder from opacity 0 makes it blink after the composer opens.
    if (!placeholder || !doc || seatSwitched || doc.documentElement.hasAttribute('data-worka-seat-flight')
      || doc.documentElement.hasAttribute('data-worka-reveal-moving')
      || typeof placeholder.animate !== 'function' || nativeMotionPolicy.reduced(doc)) return;
    const delay = previous.identity === identity || previous.tagless ? 0 : HINT_AFTER_TAG_EXIT_MS;
    const animation = placeholder.animate([{ opacity: 0, transform: 'translateY(5px)' }, { opacity: 1, transform: 'none' }],
      { duration: 280, delay, easing: 'cubic-bezier(.2,.7,.3,1)', fill: 'backwards' });
    const unwatch = nativeMotionPolicy.onCanvas(doc, () => animation.cancel());
    const Observer = doc.defaultView?.MutationObserver;
    const flightWatch = Observer ? new Observer(() => {
      if (doc.documentElement.hasAttribute('data-worka-seat-flight') || doc.documentElement.hasAttribute('data-worka-reveal-moving')) animation.cancel();
    }) : undefined;
    flightWatch?.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-worka-seat-flight', 'data-worka-reveal-moving'] });
    return () => { flightWatch?.disconnect(); unwatch(); animation.cancel(); };
  }, [root, hint, identity, seatSwitched, tagless]);
}
/** The old tag's exit (identity-exit.ts) has faded most of the way by then. */
const HINT_AFTER_TAG_EXIT_MS = 200;

/** The circle has landed: the tag unfolds as the host ripples its colour across the glass. */
function useArrival(root: { current: HTMLElement | null }, arriving: boolean) {
  const was = useRef(arriving);
  useLayoutEffect(() => {
    const before = was.current;
    was.current = arriving;
    const host = root.current;
    // A same-origin host owns the landing paint, before its chrome message
    // arrives. Other origins keep the native handover as their fallback.
    if (!before || arriving || !host || host.ownerDocument.querySelector('style[data-worka-tag-hold]')) return;
    unfoldIdentityTag(host.querySelector('[data-worka-identity-tag]'));
  }, [root, arriving]);
}

/** Empty background: a click that lands on layout, not on a message, a control, or anything with a surface of its own. */
export function isEmptyBackground(target: EventTarget | null) {
  if (!(target instanceof Element)) return false;
  if (target.closest('button, a, input, textarea, select, summary, pre, code, img, svg, video, audio, table, [role="button"], [contenteditable], [data-conversation-region="composer"], [data-worka-reference-chips]')) return false;
  if (!target.closest('[data-conversation-scroll]')) return false;
  const selection = target.ownerDocument.defaultView?.getSelection();
  if (selection && !selection.isCollapsed) return false;
  if (Array.from(target.childNodes).some(node => node.nodeType === Node.TEXT_NODE && node.textContent?.trim())) return false;
  const style = target.ownerDocument.defaultView!.getComputedStyle(target);
  // Unset reads as '' in some engines and 'none' / transparent in others; all of them mean "nothing painted".
  const set = (value: string) => Boolean(value) && value !== 'none' && value !== 'transparent' && value !== 'rgba(0, 0, 0, 0)';
  const border = (['Top', 'Right', 'Bottom', 'Left'] as const).some(side => parseFloat(style[`border${side}Width`]) > 0 && set(style[`border${side}Style`]));
  const painted = set(style.backgroundColor) || set(style.backgroundImage) || set(style.boxShadow) || border;
  return !painted;
}

function isComposerEditor(target: EventTarget | null): target is HTMLElement {
  return target instanceof HTMLElement && Boolean(target.closest('[data-conversation-region="composer"]'))
    && !target.closest('[data-question-key]')
    && (target.isContentEditable || target.tagName === 'TEXTAREA');
}

function mascotPreviewBounds(root: Element) {
  // Resident history may be portalled beside the composer. Its current owner
  // is the only transcript whose preview can extend this interaction region.
  const owner = root.ownerDocument.querySelector('[data-worka-history-current]:not([data-worka-history-readonly])') ?? root;
  let bounds: { left: number; top: number; right: number; bottom: number } | undefined;
  for (const bubble of owner.querySelectorAll('[data-worka-mascot-message-preview] > [data-worka-mascot-message-bubble]')) {
    if (bubble.closest('[data-worka-history-readonly]')) continue;
    const rect = bubble.getBoundingClientRect();
    if (!rect.width || !rect.height) continue;
    bounds = bounds ? { left: Math.min(bounds.left, rect.left), top: Math.min(bounds.top, rect.top),
      right: Math.max(bounds.right, rect.right), bottom: Math.max(bounds.bottom, rect.bottom) } : rect;
  }
  return bounds;
}

/** The fixed native viewport is wider than the composer. Its transparent
 * gutters must end a hover, including an explicitly dismissed one. */
function hoverTargetRegion(target: EventTarget | null, clientX?: number, surface?: Element | null) {
  if (!(target instanceof Element) || target.closest('[data-worka-history-readonly], [data-question-key]')) return null;
  // Aiming at the tag's actions must not start a reveal that moves those
  // actions away before the press can even begin.
  if (target.closest('[data-worka-identity-tag]') && !target.closest('[data-worka-mascot]')) return null;
  const closedMascot = target.closest('[data-worka-mascot][data-worka-embedded="preview"]');
  if (closedMascot && target.closest('[data-conversation-region="composer"]')) {
    const restingControl = target.closest('[data-worka-identity-tag], [data-worka-home-links], [data-worka-home-link], [data-worka-home-interaction], [data-testid="todo-panel"], [data-queue-dock], [data-conversation-composer-overlay]');
    if (restingControl) return restingControl;
    const card = target.closest<HTMLElement>('[data-composer-card]');
    if (card && typeof clientX === 'number') {
      const box = card.getBoundingClientRect();
      if (box.width > 0 && Math.abs(clientX - (box.left + box.width / 2)) <= 32) return card;
    }
    return null;
  }
  const direct = target.closest('[data-conversation-region="composer"], [data-worka-messages], [data-worka-peek-trigger]');
  if (direct) return direct;
  const scroll = target.closest('[data-conversation-scroll]');
  const root = surface ?? scroll?.closest('[data-worka-embedded]');
  if (!scroll || !root?.matches('[data-worka-mascot][data-worka-mascot-messages-open]')) return null;
  if (typeof clientX === 'number') {
    const composer = root.querySelector<HTMLElement>('[data-conversation-region="composer"]')?.getBoundingClientRect();
    const preview = mascotPreviewBounds(root);
    const linksNode = root.querySelector<HTMLElement>('[data-worka-home-links]');
    const links = linksNode && linksNode.ownerDocument.defaultView?.getComputedStyle(linksNode).visibility !== 'hidden'
      ? linksNode.getBoundingClientRect() : undefined;
    if (composer && composer.width > 0) {
      let left = composer.left, right = composer.right;
      if (preview) { left = Math.min(left, preview.left); right = Math.max(right, preview.right); }
      if (links && links.width > 0) { left = Math.min(left, links.left); right = Math.max(right, links.right); }
      if (clientX < left || clientX > right) return null;
    }
  }
  return scroll;
}

function isHoverRegion(target: EventTarget | null, clientX?: number) {
  return Boolean(hoverTargetRegion(target, clientX));
}

/** Conversation palette changes belong to the composer. Inheriting them from
 * the transcript root invalidates every native turn during each tag handoff. */
function useComposerPalette(root: { current: HTMLElement | null }, accent?: string, foreground?: string, mascot?: ComposerChrome['mascot']) {
  useLayoutEffect(() => {
    const host = root.current;
    if (!host) return;
    let applied: HTMLElement | undefined;
    const apply = () => {
      const seat = host.querySelector<HTMLElement>('[data-conversation-region="composer"]');
      if (!seat) return false;
      if (seat === applied) return true;
      applied = seat;
      const palette = mascot?.palette;
      // A mascot body styles its own send button: fill, icon colour and, for a few designs, the icon itself.
      for (const [name, value] of [['--worka-accent', accent], ['--worka-foreground', foreground],
        ['--worka-mascot-send', palette?.accent], ['--worka-mascot-send-ink', palette?.accentInk], ['--worka-mascot-send-icon', palette?.sendIcon],
        ['--worka-paper', palette?.surface], ['--worka-ink', palette?.ink],
        ['--worka-muted', palette?.muted], ['--worka-muted-light', palette?.muted],
        ['--worka-composer-control-fill', palette ? 'color-mix(in srgb,var(--worka-ink) 10%,transparent)' : undefined],
        ['--worka-composer-control-hover', palette ? 'color-mix(in srgb,var(--worka-ink) 18%,transparent)' : undefined]]) {
        if (value) seat.style.setProperty(name!, value); else seat.style.removeProperty(name!);
      }
      seat.toggleAttribute('data-worka-send-icon', Boolean(palette?.sendIcon));
      return true;
    };
    apply();
    const observer = new MutationObserver(() => { if (!applied?.isConnected) apply(); });
    observer.observe(host, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [root, accent, foreground, mascot?.palette]);
}

/* A phone's composer row leaves the editor a few words: the tag beside it already names the note, so the hint is short. */
const SHORT_COMPOSER_QUERY = '(max-width: 520px)';
const subscribeShortComposer = (change: () => void) => {
  const media = window.matchMedia?.(SHORT_COMPOSER_QUERY);
  media?.addEventListener('change', change);
  return () => media?.removeEventListener('change', change);
};
const shortComposer = () => window.matchMedia?.(SHORT_COMPOSER_QUERY).matches ?? false;
function useComposerPlaceholder(chrome: ComposerChrome, hasMessages: boolean) {
  const m = useNativeCopy();
  const short = useSyncExternalStore(subscribeShortComposer, shortComposer, () => false);
  if (chrome.home) return chrome.placeholder ?? homePlaceholder(chrome.locale ?? 'zh-CN');
  // The closed box speaks for the agent: its last sentence when it has finished, the question when it waits on you.
  if ((chrome.status === 'done' || chrome.status === 'needs-you') && chrome.statusText) return chrome.statusText;
  return chrome.placeholder ?? (chrome.note ? short ? m.noteShortPlaceholder : m.notePlaceholder.replace('{title}', chrome.title) : hasMessages ? m.continuePlaceholder : m.startPlaceholder);
}

/** The whole tag opens the global recent conversations menu. */
function IdentityTag({ chrome }: { chrome: ComposerChrome }) {
  const state = useContext(Presentation)!;
  const m = useNativeCopy();
  const view = useSyncExternalStore(state.subscribe, state.getView, state.getView);
  const focusOnPress = useRef(false);
  const mascot = Boolean(chrome.mascot);
  const list = (open = true) => state.onChromeAction?.('recent', open);
  const ink = chrome.accent || 'var(--dsw-alias-state-business-primary)';
  const face = conversationFaceColor(ink, chrome.paper || 'var(--worka-paper)');
  const press = useRef<{ id: number; open: boolean; bounds: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>; accepted: boolean } | undefined>(undefined);
  return (!chrome.bare || mascot) && <button type="button" data-worka-identity-tag="" data-worka-arriving={chrome.arriving || undefined} data-worka-tag-binding={chrome.tagBinding} aria-label={mascot && view !== 'expanded' ? m.sendToWorka : `${m.recentConversations}：${chrome.title}`} aria-haspopup={mascot && view !== 'expanded' ? undefined : 'menu'} aria-expanded={chrome.switcherOpen === true} aria-keyshortcuts="ArrowDown"
    onPointerDown={event => {
      if (event.button !== 0 || !event.isPrimary) return;
      focusOnPress.current = mascot && state.getView() !== 'expanded';
      const rect = event.currentTarget.getBoundingClientRect(), x = event.screenX - event.clientX, y = event.screenY - event.clientY;
      press.current = { id: event.pointerId, open: !chrome.switcherOpen, bounds: { left: rect.left + x, right: rect.right + x, top: rect.top + y, bottom: rect.bottom + y }, accepted: false };
      // Hover can move the whole tag between down and up. Capture the pointer
      // and the selected action together. Screen coordinates stay fixed even
      // while the host moves this iframe beneath the pointer.
      event.currentTarget.setPointerCapture(event.pointerId);
      if (mascot) state.holdPointerPress(); else state.pointer(false);
    }}
    onPointerUp={event => {
      const pending = press.current;
      if (!pending || pending.id !== event.pointerId) return;
      const { left, right, top, bottom } = pending.bounds;
      pending.accepted = event.screenX >= left && event.screenX <= right && event.screenY >= top && event.screenY <= bottom;
    }}
    onPointerCancel={() => { press.current = undefined; }}
    onClick={event => {
      event.stopPropagation();
      const pending = press.current; press.current = undefined;
      if (mascot && (event.detail ? focusOnPress.current : state.getView() !== 'expanded')) {
        if (event.detail && pending && !pending.accepted) return;
        state.dispatch({ type: 'expand' });
        return;
      }
      if (event.detail && pending) { if (pending.accepted) list(pending.open); return; }
      list(!chrome.switcherOpen);
    }}
    onKeyDown={event => { if (event.key === 'ArrowDown') { event.preventDefault(); list(); } }}
    style={mascot ? undefined : { position: 'relative', display: 'inline-flex', flexShrink: 0, alignItems: 'center', gap: 8, height: 32, minWidth: 0, maxWidth: 'calc(100% - 6px)', margin: '6px 0 6px 6px', padding: '4px 12px 4px 4px', border: 0, borderRadius: 999, color: ink, background: 'color-mix(in srgb,currentColor 10%,transparent)', fontSize: 12, fontWeight: 650, cursor: 'pointer' }}>
    {mascot ? <span aria-hidden="true" /> : <>
    <span data-worka-tag-status={chrome.status} style={{ position: 'relative', display: 'grid', placeItems: 'center', width: 24, height: 24, flex: 'none', borderRadius: '50%', '--worka-identity-face': face, background: 'var(--worka-identity-face)' } as React.CSSProperties}>
      {chrome.note && chrome.status !== 'done' ? <NoteIcon icon={chrome.icon} size={14} /> :
        <ConversationIcon size={chrome.status === 'done' ? 13 : 14} diameter={24} doneLabel={chrome.status === 'done' ? m.agentDone : undefined}
          pictureTheme={!chrome.note && chrome.pictureIdentity ? face : undefined} glyph={isConversationGlyph(chrome.glyph) ? chrome.glyph : 'bubble'} />}
    </span>
    {chrome.status === 'working' && <RunningRing />}
    {/* Arrival and exit motions move the label as the tag's last child. */}
    <span title={chrome.title}>{chrome.title}</span>
    </>}
  </button>;
}

/** Semantic native inputs are independent of the frame's geometry, passive focus and view transitions. */
const NativeContent = memo(function NativeContent({ renderFactorySlot }: PropsRenderFactories) {
  const state = useContext(Presentation)!;
  const snapshot = useSyncExternalStore(state.subscribe, state.getContentSnapshot);
  const m = useNativeCopy();
  const frame = useContext(ExternalFrame);
  const placeholder = useComposerPlaceholder(snapshot.chrome, snapshot.hasMessages);
  return renderFactorySlot('conversation.content', { variant: snapshot.layout === 'window' ? 'main' : 'embedded', composerPlacement: 'fixed', phase: 'active', hero: false,
      ...(frame !== undefined ? { frame: frame.container, transcript: null, onTranscriptRenderer: frame.onTranscriptRenderer } : {}),
      composerChrome: {
        focusRequest: snapshot.composerFocus,
        ariaLabel: snapshot.chrome.note ? m.sendToNote : m.sendToWorka,
        ...(snapshot.chrome.home ? { personMode: true } : {}),
        candidate: snapshot.nextStep ? { id: snapshot.nextStep.id, text: snapshot.nextStep.command,
          sessionId: snapshot.nextStep.sessionId, revision: snapshot.nextStep.token,
          consume: () => state.consumeNextStep(snapshot.nextStep!), shown: () => state.onCandidateShown?.(snapshot.nextStep!),
          dismissed: () => state.onCandidateDismissed?.(snapshot.nextStep!) } : undefined,
        candidateBlocked: snapshot.candidateBlocked || snapshot.references.length > 0 || snapshot.chrome.annotating || snapshot.chrome.placeholder !== undefined || snapshot.chrome.status === 'working' || snapshot.chrome.status === 'needs-you',
        candidateHint: snapshot.candidateHint ? m.candidateHint : undefined,
        placeholder,
        leading: <div style={{ display: 'contents' }}><IdentityTag chrome={snapshot.chrome} /><ReferenceChips chips={snapshot.references} reply={snapshot.reply} onCancelReply={reply => state.onCancelReply?.(reply)} onAction={(action, id) => state.onReferenceAction?.(action, id)} /></div>,
        // Waiting on you: while there is nothing to send, Review takes the send button's place and opens the question.
        actions: null,
        primary: snapshot.chrome.status === 'needs-you' ? <button type="button" data-worka-review="" data-composer-primary="" aria-label={m.reviewQuestion} onClick={() => state.dispatch({ type: 'expand' })}>{m.review}</button> : undefined,
        // Annotate sits with add/command on the options row's left: both put things into the message.
        tools: snapshot.chrome.canAnnotate && <button type="button" data-worka-annotation-trigger="" aria-label={m.annotate} title={m.annotate} aria-pressed={snapshot.chrome.annotating} onClick={() => state.onChromeAction?.('annotate')} style={optionTool}><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12.034 12.681a.498.498 0 0 1 .647-.647l9 3.5a.5.5 0 0 1-.033.943l-3.444 1.068a1 1 0 0 0-.66.66l-1.067 3.443a.5.5 0 0 1-.943.033z" /><path d="M5 3a2 2 0 0 0-2 2" /><path d="M19 3a2 2 0 0 1 2 2" /><path d="M5 21a2 2 0 0 1-2-2" /><path d="M9 3h1" /><path d="M9 21h2" /><path d="M14 3h1" /><path d="M3 9v1" /><path d="M21 9v2" /><path d="M3 14v1" /></svg></button>,
      },
    }, { slots: components });
});

export function EmbeddedConversation({ renderFactorySlot, resident = false }: PropsRenderFactories & { resident?: boolean }) {
  const state = useContext(Presentation)!;
  const snapshot = useSyncExternalStore(state.subscribe, state.getSurfaceSnapshot);
  const m = useNativeCopy();
  const rootRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => observeHomeReadingPosition(rootRef.current!.ownerDocument, state), [state]);
  useEffect(() => observeMascotMessages(rootRef.current!.ownerDocument, state), [state]);
  useEffect(() => observeMascotBubbleTheme(rootRef.current!.ownerDocument, state), [state]);
  const hover = useRef<CanvasHoverIntent | null>(null);
  const hoverRegion = useRef<{ element: Element; dx: number; dy: number; frameX: number; frameY: number } | null>(null);
  const homeLinkPress = useRef<{ id: number; target: HTMLElement; bounds: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>; accepted: boolean } | undefined>(undefined);
  const keyboardDismissPress = useRef(false);
  if (!hover.current) hover.current = new CanvasHoverIntent(() => state.pointer(false));
  useEffect(() => {
    const doc = rootRef.current!.ownerDocument;
    let previous = state.getSnapshot().view;
    let previousMessagesOpen = state.getSnapshot().mascotMessagesOpen;
    const stop = state.subscribe(() => {
      const current = state.getSnapshot();
      if (!state.isHoverDismissed()) hover.current?.clearDismissal();
      else if (current.chrome.mascot && previous !== 'preview' && current.view === 'preview') {
        // Preserve the whole visible conversation, even when Esc was pressed
        // while the pointer rested over just the composer. Shrinking geometry
        // cannot count as leaving that original interaction region.
        let bounds: { left: number; top: number; right: number; bottom: number } | undefined;
        try {
          const frame = doc.defaultView?.frameElement;
          const outer = frame?.getBoundingClientRect();
          const clip = frame?.closest('.native-conversation-frame-wrap')?.getBoundingClientRect();
          const composer = rootRef.current?.querySelector<HTMLElement>('[data-conversation-region="composer"]')?.getBoundingClientRect();
          const previewVisible = current.hasMessages && previous === 'peek' && previousMessagesOpen;
          const previewBubble = previewVisible && rootRef.current ? mascotPreviewBounds(rootRef.current) : undefined;
          const saved = hoverRegion.current;
          if (outer?.width && composer?.width && saved) {
            const dx = saved.dx + outer.x - saved.frameX, dy = saved.dy + outer.y - saved.frameY;
            const clipTop = clip ? clip.top - outer.top : 0;
            let left = composer.left, right = composer.right, top = composer.top, bottom = composer.bottom;
            if (previewBubble && previewBubble.bottom > clipTop) {
              left = Math.min(left, previewBubble.left);
              right = Math.max(right, previewBubble.right);
              top = Math.min(top, Math.max(previewBubble.top, clipTop));
              bottom = Math.max(bottom, previewBubble.bottom);
            }
            bounds = { left: dx + Math.max(0, left), right: dx + Math.min(outer.width, right),
              top: dy + Math.max(0, top), bottom: dy + Math.min(outer.height, bottom) };
          }
        } catch { /* An isolated native page retains its last actual hover bounds. */ }
        hover.current?.holdDismissal(bounds);
      }
      previous = current.view;
      previousMessagesOpen = current.mascotMessagesOpen;
    });
    const move = (event: Event) => { const point = event as PointerEvent; hover.current?.canvasMove(point.screenX, point.screenY); };
    const blur = () => hover.current?.cancelSuspended();
    doc.addEventListener('pointermove', move, true);
    doc.defaultView?.addEventListener('blur', blur);
    let parent: Document | undefined;
    let parentMove: ((event: Event) => void) | undefined;
    let parentBlur: (() => void) | undefined;
    let parentDown: ((event: Event) => void) | undefined;
    try {
      const frame = doc.defaultView?.frameElement;
      const panel = frame?.closest<HTMLElement>('.native-conversation-popover');
      parent = frame?.ownerDocument;
      if (parent) {
        parentMove = (event: Event) => {
          move(event);
          if (state.getView() !== 'expanded' && !panel?.hasAttribute('data-reveal-moving')
            && !doc.documentElement.hasAttribute('data-worka-canvas-slide')
            && event.target instanceof Element && !event.target.closest('.native-conversation-popover')) {
            hover.current?.outside();
          }
        };
        parentBlur = () => { if (!doc.hasFocus()) hover.current?.cancelSuspended(); };
        parentDown = (event: Event) => {
          if (state.getView() !== 'expanded' && event.target instanceof Element && !event.target.closest('.native-conversation-popover, .native-conversation-backdrop'))
            hover.current?.cancelSuspended();
        };
        parent.addEventListener('pointermove', parentMove, true);
        parent.addEventListener('pointercancel', blur, true);
        parent.addEventListener('pointerdown', parentDown, true);
        parent.documentElement?.addEventListener('pointerleave', blur);
        parent.defaultView?.addEventListener('blur', parentBlur);
      }
    } catch { /* Cross-origin hosts retain native-document hover handling. */ }
    return () => {
      stop();
      doc.removeEventListener('pointermove', move, true);
      doc.defaultView?.removeEventListener('blur', blur);
      if (parentMove) parent?.removeEventListener('pointermove', parentMove, true);
      parent?.removeEventListener('pointercancel', blur, true);
      if (parentDown) parent?.removeEventListener('pointerdown', parentDown, true);
      parent?.documentElement?.removeEventListener('pointerleave', blur);
      if (parentBlur) parent?.defaultView?.removeEventListener('blur', parentBlur);
    };
  }, [state]);
  useEffect(() => {
    try {
      const frame = rootRef.current?.ownerDocument.defaultView?.frameElement;
      const canvas = frame?.closest('canvas.desktop-canvas');
      if (!canvas) return;
      const move = (event: Event) => { const pointer = event as PointerEvent; hover.current?.canvasMove(pointer.screenX, pointer.screenY); };
      const cancel = () => hover.current?.cancelSuspended();
      const leave = (event: Event) => { if (event.target === canvas) cancel(); else move(event); };
      canvas.addEventListener('pointermove', move, true);
      canvas.addEventListener('pointerleave', leave, true);
      canvas.addEventListener('pointercancel', cancel, true);
      frame?.ownerDocument.defaultView?.addEventListener('blur', cancel);
      const doc = rootRef.current?.ownerDocument;
      const Observer = doc?.defaultView?.MutationObserver;
      const observer = Observer && doc && new Observer(() => {
        if (doc.documentElement.hasAttribute('data-worka-canvas-slide')) return;
        const saved = hoverRegion.current, outer = frame?.getBoundingClientRect();
        if (!saved || !outer || !saved.element.isConnected) { hover.current?.finish(); return; }
        const rect = saved.element.getBoundingClientRect();
        const dx = saved.dx + outer.x - saved.frameX, dy = saved.dy + outer.y - saved.frameY;
        hover.current?.finish(rect.width && rect.height ? { left: rect.left + dx, right: rect.right + dx, top: rect.top + dy, bottom: rect.bottom + dy } : undefined);
      });
      if (observer && doc) observer.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-worka-canvas-slide'] });
      return () => {
        observer?.disconnect();
        canvas.removeEventListener('pointermove', move, true);
        canvas.removeEventListener('pointerleave', leave, true);
        canvas.removeEventListener('pointercancel', cancel, true);
        frame?.ownerDocument.defaultView?.removeEventListener('blur', cancel);
      };
    } catch { /* Cross-origin hosts keep the normal native hover behavior. */ }
  }, []);
  const pointerOver = (event: React.PointerEvent<HTMLDivElement>) => {
    const region = hoverTargetRegion(event.target, event.clientX, rootRef.current);
    if (region) {
      const rect = region.getBoundingClientRect();
      if (rect) {
        const dx = event.screenX - event.clientX, dy = event.screenY - event.clientY;
        const frame = event.currentTarget.ownerDocument.defaultView?.frameElement?.getBoundingClientRect();
        if (frame) hoverRegion.current = { element: region, dx, dy, frameX: frame.x, frameY: frame.y };
        hover.current?.inside(event.screenX, event.screenY, { left: rect.left + dx, right: rect.right + dx, top: rect.top + dy, bottom: rect.bottom + dy });
      }
      state.pointer(true);
    } else {
      hover.current?.canvasMove(event.screenX, event.screenY);
      hover.current?.outside();
    }
  };
  useEffect(() => installComposerSwipe(rootRef.current!, () => {
    const current = state.getSnapshot();
    return current.chrome.narrow === true && current.layout === 'embedded' && current.view !== 'expanded' && current.hasMessages && !current.chrome.annotating && !current.composerOverlayHeight && !(current.chrome.mascot && current.view === 'preview');
  }, gesture => state.onSheetGesture?.(gesture)), [state]);
  useLayoutEffect(() => {
    if (!snapshot.chrome.annotating) return;
    const active = rootRef.current?.ownerDocument.activeElement;
    if (active instanceof HTMLElement && rootRef.current?.contains(active)) active.blur();
  }, [snapshot.chrome.annotating]);
  const placeholder = useComposerPlaceholder(snapshot.chrome, snapshot.hasMessages);
  useScrollShadow(rootRef);
  useEffect(() => {
    const host = rootRef.current, doc = host?.ownerDocument, win = doc?.defaultView;
    if (!host || !doc || !win) return;
    const syncToBottom = () => {
      const pending = doc.documentElement.hasAttribute('data-worka-history-pending');
      state.setCanScrollToBottom(!pending && Boolean(findActiveToBottomButton(host)));
    };
    syncToBottom();
    const observer = new win.MutationObserver(syncToBottom);
    observer.observe(host, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-worka-history-current', 'data-worka-history-readonly', 'hidden'] });
    observer.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-worka-history-pending'] });
    return () => {
      observer.disconnect();
      state.setCanScrollToBottom(false);
    };
  }, [state]);
  useEffect(() => {
    const host = rootRef.current, doc = host?.ownerDocument, win = doc?.defaultView;
    if (!host || !doc || !win || snapshot.view !== 'expanded') return;
    let raf = 0;
    const wakeScrollTiles = () => {
      if (doc.visibilityState === 'hidden' || doc.documentElement.hasAttribute('data-worka-reveal-moving')) return;
      if (raf) win.cancelAnimationFrame(raf);
      const scrollers = [...host.querySelectorAll<HTMLElement>('[data-conversation-active-scroll], [data-conversation-scroll]')];
      for (const scroller of scrollers) scroller.style.transform = 'translateZ(0)';
      raf = win.requestAnimationFrame(() => {
        raf = 0;
        for (const scroller of scrollers) scroller.style.removeProperty('transform');
      });
    };
    wakeScrollTiles();
    const revealWatch = typeof win.MutationObserver === 'function' ? new win.MutationObserver(() => {
      if (!doc.documentElement.hasAttribute('data-worka-reveal-moving') && !doc.documentElement.hasAttribute('data-worka-history-pending')) {
        wakeScrollTiles();
      }
    }) : undefined;
    revealWatch?.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-worka-reveal-moving', 'data-worka-history-pending'] });
    doc.addEventListener('visibilitychange', wakeScrollTiles);
    win.addEventListener('pageshow', wakeScrollTiles);
    return () => {
      if (raf) win.cancelAnimationFrame(raf);
      revealWatch?.disconnect();
      doc.removeEventListener('visibilitychange', wakeScrollTiles);
      win.removeEventListener('pageshow', wakeScrollTiles);
    };
  }, [snapshot.view, snapshot.historySessionId, snapshot.hasMessages]);
  useEffect(() => {
    const doc = rootRef.current?.ownerDocument, win = doc?.defaultView;
    if (!doc || !win) return;
    const clampScroll = () => {
      if (win.scrollX !== 0 || win.scrollY !== 0) win.scrollTo(0, 0);
      if (doc.documentElement.scrollTop !== 0) doc.documentElement.scrollTop = 0;
      if (doc.documentElement.scrollLeft !== 0) doc.documentElement.scrollLeft = 0;
      if (doc.body && doc.body.scrollTop !== 0) doc.body.scrollTop = 0;
      if (doc.body && doc.body.scrollLeft !== 0) doc.body.scrollLeft = 0;
    };
    win.addEventListener('scroll', clampScroll, { passive: true });
    win.addEventListener('focusin', clampScroll);
    return () => { win.removeEventListener('scroll', clampScroll); win.removeEventListener('focusin', clampScroll); };
  }, []);
  useComposerPalette(rootRef, snapshot.chrome.accent, snapshot.chrome.foreground, snapshot.chrome.mascot);
  useHintFade(rootRef, placeholder, `${snapshot.chrome.tagBinding ?? ''}|${snapshot.chrome.note ? 'note' : 'desk'}|${snapshot.chrome.title}`, snapshot.chrome.seatSwitched, Boolean(snapshot.chrome.bare || snapshot.chrome.mascot));
  useArrival(rootRef, snapshot.chrome.arriving === true);
  // The host reveals this stable browsing context; the same editor and history
  // retain their layout and native state through every presentation target.
  const height = '100%';
  // The mascot's body is the composer colour; its accent belongs to the send button.
  const messageAccent = snapshot.chrome.agentBubbles
    ? snapshot.chrome.mascot?.palette.surface ?? snapshot.chrome.messageAccent ?? snapshot.chrome.accent
    : undefined;
  return <div ref={rootRef} data-worka-mascot={Boolean(snapshot.chrome.mascot) || undefined} data-worka-mascot-body={snapshot.chrome.mascot?.bubble?.paint?.kind === 'builtin' ? snapshot.chrome.mascot.bubble.paint.id : undefined} data-worka-composer-blur={snapshot.chrome.composerBlur === false ? 'false' : 'true'} data-worka-mascot-messages-open={snapshot.mascotMessagesOpen || undefined} data-worka-agent-bubbles={snapshot.chrome.agentBubbles || undefined} data-worka-embedded={snapshot.view} data-worka-window={snapshot.layout === 'window' || undefined} data-worka-bound-history={!resident || undefined} data-worka-mobile={snapshot.chrome.narrow || undefined} data-worka-tag-binding={snapshot.chrome.tagBinding} data-worka-overlay={snapshot.composerOverlayHeight > 0 || undefined} data-worka-status={snapshot.chrome.status} data-worka-bare={snapshot.chrome.bare || undefined} data-worka-arriving={snapshot.chrome.arriving || undefined} style={{ position: 'relative', display: 'flex', flexDirection: 'column', minHeight: 0, minWidth: 0, height, maxHeight: '100%', '--worka-composer-seat-height': `${snapshot.composerHeight}px`, '--worka-paper': snapshot.chrome.paper, '--worka-ink': snapshot.chrome.ink, '--worka-muted': snapshot.chrome.muted, '--worka-muted-light': snapshot.chrome.mutedLight, '--worka-surface-deep': snapshot.chrome.surfaceDeep, '--worka-font-family': snapshot.chrome.fontFamily, '--worka-agent-accent': messageAccent } as import('react').CSSProperties}
    onWheel={event => {
      if (snapshot.view !== 'expanded' || snapshot.layout === 'window' || event.defaultPrevented || event.ctrlKey || event.deltaY === 0) return;
      if (!(event.target instanceof Element)) return;
      if (event.target.closest('[data-question-key]')) return;
      const composer = event.target.closest('[data-conversation-region="composer"]');
      if (!composer || event.target.closest('[role="menu"], [role="listbox"], [role="dialog"]')) return;
      for (let node: Element | null = event.target; node && node !== composer; node = node.parentElement) {
        if (!(node instanceof HTMLElement)) continue;
        if (node.getAttribute('data-scroll-shadow') === 'horizontal' && node.scrollWidth > node.clientWidth + 1) return;
        if (node.scrollHeight <= node.clientHeight + 1) continue;
        const style = node.ownerDocument.defaultView?.getComputedStyle(node);
        if (!style || !/^(auto|scroll)$/.test(style.overflowY)) continue;
        if (style.overscrollBehaviorY === 'contain' || style.overscrollBehaviorY === 'none'
          || (event.deltaY < 0 ? node.scrollTop > 0 : node.scrollTop + node.clientHeight < node.scrollHeight - 1)) return;
      }
      const scrollport = rootRef.current?.querySelector<HTMLElement>('[data-conversation-active-scroll], [data-conversation-scroll]');
      if (!scrollport) return;
      const delta = event.deltaMode === 1 ? event.deltaY * (parseFloat(scrollport.ownerDocument.defaultView?.getComputedStyle(scrollport).lineHeight ?? '') || 16)
        : event.deltaMode === 2 ? event.deltaY * scrollport.clientHeight : event.deltaY;
      scrollport.scrollBy({ top: delta });
    }}
    onFocusCapture={event => {
      if ((event.target as Element).closest('[data-question-key]')) return;
      state.batch(() => {
        state.setComposerFocused(Boolean((event.target as Element).closest('[data-conversation-region="composer"]')));
        const target = event.target;
        // Keyboard/text-entry focus must escape the reveal clip. Pointer actions
        // already target visible controls and must not finish the animation early.
        if (target instanceof Element && target.matches(':focus-visible')
          && target.closest('[data-worka-messages]') && !target.closest('[data-worka-history-readonly]') && !state.getSnapshot().chrome.annotating) {
          // A capped hover card can contain a cropped control. Keyboard focus
          // returns it to the native flow before the host reveals that control.
          const current = state.getSnapshot();
          if (current.chrome.mascot && current.view === 'peek' && target.closest('[data-worka-mascot-message-preview]')) state.dispatch({ type: 'focus' });
          state.onContentFocus?.();
        }
        if (isComposerEditor(target)) state.dispatch({ type: 'focus' });
      });
    }}
    onBlurCapture={event => {
      state.setComposerFocused(event.relatedTarget instanceof Element && !event.relatedTarget.closest('[data-question-key]')
        && Boolean(event.relatedTarget.closest('[data-conversation-region="composer"]')));
    }}
    onPointerDownCapture={event => {
      // Touch pointers must stay uncaptured so native horizontal panning on [data-worka-home-links] works smoothly.
      if (event.pointerType === 'touch') {
        const doc = rootRef.current?.ownerDocument;
        const activeEl = doc?.activeElement ?? null;
        const editorFocused = state.getSnapshot().composerFocused || isComposerEditor(activeEl);
        const emptyTarget = event.target instanceof Element
          && ((snapshot.layout !== 'window' && event.target === rootRef.current) || isEmptyBackground(event.target));
        keyboardDismissPress.current = snapshot.view === 'expanded' && editorFocused && emptyTarget;
        homeLinkPress.current = undefined;
        return;
      }
      keyboardDismissPress.current = false;
      if (event.button !== 0 || !event.isPrimary || !(event.target instanceof Element)) {
        homeLinkPress.current = undefined;
        return;
      }
      const linkControl = snapshot.chrome.mascot
        ? event.target.closest<HTMLElement>('[data-worka-home-links] :is(a[href], button, [role="button"])')
        : null;
      if (!linkControl) { homeLinkPress.current = undefined; return; }
      const rect = linkControl.getBoundingClientRect(), dx = event.screenX - event.clientX, dy = event.screenY - event.clientY;
      homeLinkPress.current = {
        id: event.pointerId,
        target: linkControl,
        bounds: { left: rect.left + dx, right: rect.right + dx, top: rect.top + dy, bottom: rect.bottom + dy },
        accepted: false,
      };
      // Hover or reveal motion can translate a compact Home link between down and up.
      // Hold pending hover timers and capture the pointer so release still activates it.
      state.holdPointerPress();
      try { linkControl.setPointerCapture(event.pointerId); } catch {}
    }}
    onPointerUpCapture={event => {
      const pending = homeLinkPress.current;
      if (!pending || pending.id !== event.pointerId) return;
      const { left, right, top, bottom } = pending.bounds;
      const inInitial = event.screenX >= left && event.screenX <= right && event.screenY >= top && event.screenY <= bottom;
      const rect = pending.target.getBoundingClientRect(), dx = event.screenX - event.clientX, dy = event.screenY - event.clientY;
      const inCurrent = rect.width > 0 && rect.height > 0
        && event.screenX >= rect.left + dx && event.screenX <= rect.right + dx
        && event.screenY >= rect.top + dy && event.screenY <= rect.bottom + dy;
      pending.accepted = inInitial || inCurrent;
    }}
    onPointerCancelCapture={() => { homeLinkPress.current = undefined; keyboardDismissPress.current = false; }}
    onClickCapture={event => {
      const pending = homeLinkPress.current;
      if (!pending || !event.detail) return;
      homeLinkPress.current = undefined;
      if (event.target instanceof Node && pending.target.contains(event.target) && !pending.accepted) {
        event.preventDefault();
        event.stopPropagation();
      }
    }}
    onPointerEnter={event => { if (event.pointerType !== 'touch') pointerOver(event); }}
    onPointerMove={event => {
      if (event.pointerType === 'touch') return;
      pointerOver(event);
    }}
    onClick={event => {
      // Escape can collapse while the editor still owns focus. Clicking it or
      // continuing to type is a fresh intent to open, even without a focus event.
      if (event.target instanceof Element && event.target.closest('[data-composer-options-panel], [data-question-key]')) return;
      if (isComposerEditor(event.target)) { state.dispatch({ type: 'focus' }); return; }
      // Open: the empty background is the way out (no sides to tap on a phone). Closed: clicking the card or message preview opens it.
      if (snapshot.view === 'expanded') {
        if (event.target instanceof Element) {
          const card = event.target.closest<HTMLElement>('[data-composer-card]');
          if (card && !event.target.closest('button, a, input, select, summary, [role="button"], [data-worka-identity-tag], [data-worka-reference-chips]')) {
            const editor = card.querySelector<HTMLElement>('[data-composer-input][contenteditable="true"], textarea');
            if (editor && editor.ownerDocument.activeElement !== editor) editor.focus({ preventScroll: true });
            state.dispatch({ type: 'focus' });
            return;
          }
        }
        if ((snapshot.layout !== 'window' && event.target === rootRef.current) || isEmptyBackground(event.target)) {
          const doc = rootRef.current?.ownerDocument;
          const activeEl = doc?.activeElement ?? null;
          const dismissingKeyboard = keyboardDismissPress.current
            || (Boolean(doc?.defaultView?.matchMedia?.('(pointer: coarse)').matches)
              && (state.getSnapshot().composerFocused || isComposerEditor(activeEl)));
          keyboardDismissPress.current = false;
          if (dismissingKeyboard) {
            if (activeEl instanceof HTMLElement && isComposerEditor(activeEl)) activeEl.blur();
            return;
          }
          state.dispatch({ type: 'collapse' });
        }
        return;
      }
      if (!(event.target instanceof Element)) return;
      if (snapshot.chrome.mascot && snapshot.view === 'preview' && event.target.closest('[data-conversation-region="composer"]') && !isHoverRegion(event.target, event.clientX)) return;
      const inComposer = Boolean(event.target.closest('[data-conversation-region="composer"]'))
        && !event.target.closest('[data-worka-home-interactions]');
      const inPreview = Boolean(event.target.closest('[data-worka-messages], [data-worka-peek-trigger]'));
      if (!inComposer && !inPreview) return;
      // Clicking the box or message preview itself (not one of its controls) opens the conversation too.
      if (!event.target.closest('button, a, input, select, summary, [role="button"], [data-worka-reference-chips]')
        || event.target.closest('[data-worka-peek-trigger]')) state.dispatch({ type: 'expand' });
    }}
    onInputCapture={event => { if (isComposerEditor(event.target)) state.dispatch({ type: 'focus' }); }}
    onPointerLeave={event => {
      if (event.pointerType === 'touch') hover.current?.outside();
      else hover.current?.pointerLeave(Boolean(rootRef.current?.ownerDocument.documentElement.hasAttribute('data-worka-canvas-slide')), event.screenX, event.screenY);
    }}>
    <style>{LAYOUT_CSS + SCROLL_SHADOW_CSS + QUIET_TURN_CSS + BARE_CSS + NATIVE_CANVAS_MOTION_CSS + mascotComposerStyles + MASCOT_MESSAGES_CSS + mascotQuestionStyles}</style>
    {resident && state.history ? <ResidentContent renderFactorySlot={renderFactorySlot} /> : <><NativeContent renderFactorySlot={renderFactorySlot} /><div data-worka-bottom-blur="" aria-hidden="true"><span /></div></>}
    {snapshot.chrome.mascot && !snapshot.mascotMessagesOpen && snapshot.hasMessages && <button
      type="button" data-worka-peek-trigger="" data-worka-mascot-stack-trigger="" aria-label={m.expandConversation}
      tabIndex={snapshot.mascotStackHeight > 0 ? 0 : -1} aria-hidden={snapshot.mascotStackHeight === 0 || undefined}
      onClick={() => state.dispatch({ type: 'expand' })}
      style={{ '--worka-mascot-hit-bottom': `calc(${snapshot.composerHeight}px + var(--worka-composer-bottom-gap, 0px))`, '--worka-mascot-hit-width': `${snapshot.mascotStackWidth}px`,
        '--worka-mascot-hit-height': `${snapshot.mascotStackHeight}px` } as import('react').CSSProperties} />}

    {snapshot.hasMessages && snapshot.view === 'peek' && !snapshot.chrome.mascot && <button type="button" data-worka-peek-trigger="" aria-label={m.expandConversation}
      onClick={() => state.dispatch({ type: 'expand' })}
      onWheel={event => { if (event.deltaY < 0) state.dispatch({ type: 'expand' }); }}
      style={{ position: 'absolute', inset: `0 var(--worka-frame-bleed-inline, 0px) calc(${snapshot.composerHeight}px + var(--worka-composer-bottom-gap, 0px))`, border: 0, padding: 0, background: 'transparent', cursor: 'pointer' }} />}
  </div>;
}

function ResidentExternalContent({ container, onTranscriptRenderer, renderFactorySlot }: {
  container: HTMLDivElement | null;
  onTranscriptRenderer: (renderer: ConversationTranscriptRenderer) => void;
  renderFactorySlot: PropsRenderFactories['renderFactorySlot'];
}) {
  const frame = useMemo(() => ({ container, onTranscriptRenderer }), [container, onTranscriptRenderer]);
  return <ExternalFrame.Provider value={frame}><NativeContent renderFactorySlot={renderFactorySlot} /></ExternalFrame.Provider>;
}

function ResidentContent({ renderFactorySlot }: PropsRenderFactories) {
  const state = useContext(Presentation)!;
  const m = useNativeCopy();
  const history = state.history!;
  const target = useSyncExternalStore(history.subscribe, history.getSnapshot);
  const layout = useSyncExternalStore(state.subscribe, state.getContentSnapshot).layout;
  const [renderer, setRenderer] = useState<ConversationTranscriptRenderer>();
  const onTranscriptRenderer = useCallback((next: ConversationTranscriptRenderer) => setRenderer(previous => previous?.renderSlot === next.renderSlot && previous.SessionProvider === next.SessionProvider ? previous : next), []);
  const renderBody = useCallback(() => renderer ? <MessageViews renderSlot={renderer.renderSlot} /> : null, [renderer]);
  return renderFactorySlot('conversation.frame', { variant: layout === 'window' ? 'main' : 'embedded', sessionId: target.semantic?.reference.sessionId,
    children: ({ container, Viewport }: any) => <>
      <div data-worka-message-stage="">
        {renderer ? <RetainedHistory deck={history} Viewport={Viewport} SessionProvider={renderer.SessionProvider} loading={m.historyLoading} failed={m.historyOpenFailed} onPresented={state.setHistorySessionId} renderBody={renderBody} /> : <div style={{ flex: 1, minHeight: 0 }} />}
        <div data-worka-bottom-blur="" aria-hidden="true"><span /></div>
      </div>
      <ResidentExternalContent container={container} onTranscriptRenderer={onTranscriptRenderer} renderFactorySlot={renderFactorySlot} />
    </>,
  });
}

export function registerEmbeddedConversation(ctx: Context, state: NativePresentation, inputs?: Map<string, { actions: InputActions }>) {
  const sessions = ctx.sessions as unknown as ISessions;
  registerMascotQuestions(ctx, state);
  if (inputs) {
    const registry = inputs;
    function InputActionReporter({ sessionId, inputActions }: PropsRuntime<'conversation.input.dock'>) {
      useLayoutEffect(() => {
        const owner = { actions: inputActions };
        registry.set(sessionId, owner);
        return () => { if (registry.get(sessionId) === owner) registry.delete(sessionId); };
      }, [sessionId, inputActions]);
      return null;
    }
    ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({ name: 'conversation.input.dock', id: 'worka-buffer-actions', order: -100 }, InputActionReporter));
  }
  if (typeof sessions?.retain === 'function') {
    const history = new NativeHistoryDeck(sessions, typeof document === 'undefined' ? undefined : document);
    state.history = history;
    ctx.effect(() => () => { history.dispose(); if (state.history === history) state.history = undefined; });
    function ResidentConversation({ renderFactorySlot }: PropsRuntime<'main'> & PropsRenderFactories) {
      return <Presentation.Provider value={state}><EmbeddedConversation renderFactorySlot={renderFactorySlot} resident /></Presentation.Provider>;
    }
    ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'conversation', priority: -20 }, ResidentConversation));
  }
  function BoundConversation(props: PropsRuntime<'main.conversation'> & PropsRenderFactories) {
    return <Presentation.Provider value={state}><EmbeddedConversation {...props} /></Presentation.Provider>;
  }
  return ctx.slots.inject('main.conversation', () => ctx.slots.register({ name: 'main.conversation', priority: -20 }, BoundConversation));
}

export function findActiveToBottomButton(root: ParentNode | null | undefined, sessionId?: string): HTMLButtonElement | null {
  if (!root) return null;
  const doc = root instanceof Document ? root : root.ownerDocument;
  const current = doc?.querySelector<HTMLElement>('[data-worka-history-current]:not([data-worka-history-readonly])');
  const scope = current ?? (sessionId
    ? Array.from(doc?.querySelectorAll<HTMLElement>('[data-conversation-session]') ?? [])
      .find(node => node.dataset.conversationSession === sessionId && !node.closest('[data-worka-history-readonly]'))
    : undefined) ?? root;
  return scope.querySelector<HTMLButtonElement>('[class*="_toBottomSlot"] > button[class*="_toBottom"]');
}

export function scrollNativeConversationToBottom(doc: Document, sessionId?: string): boolean {
  const button = findActiveToBottomButton(doc, sessionId);
  if (button) {
    button.click();
    return true;
  }
  const scroller = doc.querySelector<HTMLElement>('[data-worka-history-current]:not([data-worka-history-readonly]) [data-conversation-scroll], [data-conversation-active-scroll], [data-conversation-scroll]');
  if (!scroller) return false;
  scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' });
  return true;
}

