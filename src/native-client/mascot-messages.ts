/** Native until-found rows keep their DOM for search but must have no bubble chrome while folded. */
export const mascotAssistantRow = '[data-chat-flow-kind="assistant-step"]:not([data-chat-group-part="reasoning"], [hidden])';
/** Minimum time a popped mascot message remains visible before it may exit on races or acknowledgements. */
export const MASCOT_MESSAGE_MIN_VISIBLE_MS = 3000;
const assistantBubble = `${mascotAssistantRow}:not(:empty):not(:has(> [data-slot="conversation.chat.node"]:empty))`;
const bubble = `:is(${assistantBubble}, [data-chat-flow-kind="worka-home-notice"]:has([data-worka-home-notice]), [data-worka-home-failure], [data-worka-home-typing])`;
const bubblesEnabled = 'html:has([data-worka-agent-bubbles="true"])';
const hoveredAssistantRow = '[data-chat-flow-kind="assistant-step"]:not([data-chat-group-part="reasoning"], [hidden]):is(:hover, :focus-within)';
const turnTailBoundary = ':is([data-chat-flow-kind="turn-tail"], [data-chat-flow-kind="turn-error"], [data-chat-flow-kind="user"], [data-chat-flow-kind="steering"], [data-chat-flow-kind="worka-pending-steering"], [data-chat-flow-kind="worka-home-notice"], [data-chat-flow-kind="assistant-step"]:not([data-chat-group-part="reasoning"], [hidden]))';
const ownedHoveredTurnTail = `${hoveredAssistantRow} ~ [data-chat-flow-kind="turn-tail"]:not(${hoveredAssistantRow} ~ ${turnTailBoundary} ~ [data-chat-flow-kind="turn-tail"])`;

export const TURN_TAIL_HOVER_CSS = `
[data-turn-tail][data-actions-reveal="hover"] { position: relative; }
[data-turn-tail][data-actions-reveal="hover"]::before { content: ""; position: absolute; inset-inline: 0; bottom: 100%; height: var(--worka-reply-actions-gap, var(--dsh-chat-flow-gap, 6px)); }
@media (hover: hover) {
  [data-turn-tail] [class*="_endInfo"] { opacity: 0; transition: opacity .12s; }
  [data-turn-tail]:hover [class*="_endInfo"], [data-turn-tail]:focus-within [class*="_endInfo"],
  [data-chat-flow-kind="turn-tail"]:hover [data-turn-tail] [class*="_endInfo"],
  [data-chat-flow-kind="turn-tail"]:hover [data-turn-tail][data-actions-reveal="hover"] [data-clock="end"],
  ${ownedHoveredTurnTail} [data-turn-tail] [class*="_endInfo"],
  ${ownedHoveredTurnTail} [data-turn-tail][data-actions-reveal="hover"] [data-clock="end"] { opacity: 1; }
}
@media (prefers-reduced-motion: reduce) {
  [data-turn-tail] [class*="_endInfo"] { transition: none; }
}
`;

/** Document scope also reaches the resident transcript, which is a sibling of the editor. */
export const MASCOT_MESSAGES_CSS = `
/* Keep native text and links readable while replies, folded SVGs, stacks and
   their tails share the current composer/note colour. */
[data-worka-agent-bubbles="true"] {
  --worka-agent-bubble-fill: color-mix(in srgb, var(--worka-agent-accent, var(--dsw-alias-bg-module-platform, var(--background))) var(--ui-composer-tint-strength, 6%), var(--worka-paper, var(--dsw-alias-bg-module-platform, var(--background))));
}
/* The resident transcript is a sibling of the composer. Resolve its optional
   mascot tone here so plain cards, SVG bodies and source arrows stay in sync. */
html[data-worka-mascot-bubble-theme] [data-worka-messages] {
  --worka-agent-bubble-fill: var(--worka-mascot-bubble-fill);
}
html[data-worka-mascot-bubble-theme] [data-worka-messages] :where(${bubble}) {
  color: var(--worka-mascot-bubble-text);
}
/* Scope the native text token to content: the sibling fold rail retains its
   existing colours, hover paint and controls. */
html[data-worka-mascot-bubble-theme] [data-worka-messages] :where(${bubble}) > [data-slot="conversation.chat.node"],
html[data-worka-mascot-bubble-theme] [data-worka-messages] :is([data-worka-home-failure], [data-worka-home-typing]) {
  --dsw-alias-label-primary: var(--worka-mascot-bubble-text);
}
[data-worka-mascot-bubble-surface] { isolation: isolate; }
/* A readable Home reply can precede turn/end. Reserve its native action row
   immediately, then let the real footer occupy that space without shifting
   the bottom-anchored history a second time. Extra footer content still flows. */
html[data-worka-home] [data-worka-messages] {
  --worka-reply-actions-height: calc(32px + var(--dsh-content-font-delta, 0px));
  --worka-reply-actions-gap: 12px;
}
html[data-worka-home] [data-worka-messages] ${assistantBubble} {
  margin-bottom: calc(var(--worka-reply-actions-height) + var(--worka-reply-actions-gap));
}
html[data-worka-home] [data-worka-messages] [data-chat-flow-kind="turn-tail"]:has([data-clock="end"]) {
  margin-top: calc(-1 * (var(--worka-reply-actions-height) + var(--worka-reply-actions-gap))) !important;
  padding-top: var(--worka-reply-actions-gap);
}
html[data-worka-home] [data-worka-messages] [data-chat-flow-kind="turn-tail"]:not(:has(~ [data-chat-flow-kind]:not([hidden]):not([data-turn-process-hidden="true"]) > [data-slot="conversation.chat.node"]:not(:empty), ~ [data-worka-user-reply-row], ~ [data-submission-echo], ~ [data-pending-steering])) [data-turn-tail][data-actions-reveal="hover"] [data-clock="end"] {
  opacity: 1;
}
${bubblesEnabled} [data-worka-messages] :where(${bubble}),
html[data-worka-mascot-stack] [data-worka-mascot-message-bubble] {
  position: relative;
  box-sizing: border-box;
  width: fit-content;
  max-width: min(720px, calc(100% - 32px));
  margin-inline-end: auto;
  padding: 12px 16px;
  border-radius: var(--ui-radius-bubble);
  /* Match the foldable reply's SVG arcs instead of the native superellipse. */
  corner-shape: round;
  background: var(--worka-agent-bubble-fill, var(--dsw-alias-bg-module-platform, var(--background)));
  box-shadow: var(--shadow-card);
}
/* Use the bubble's reading width. The native cell minimums still set the
   scroll range when the columns cannot fit, even before hover or focus. */
${bubblesEnabled} [data-worka-messages] :where(${bubble}) .md-table-wide {
  --dsh-table-spare: 0px;
  --dsh-table-lead: 0px;
  --dsh-scrollbar-thumb: var(--muted-foreground, var(--dsw-alias-label-secondary));
  overflow-x: auto;
  padding-bottom: 0;
}
${bubblesEnabled} [data-worka-messages] :where(${bubble}) .md-table-wide > table {
  max-width: 100%;
}
/* Closed cards are the original native slots. Their flow rows keep their
   exact seats; settled open history returns entirely to its native owner.
   While the full reading reveal clip is closing with no stack flight, keep
   native messages visible behind the moving clip until the reveal lands. */
html[data-worka-mascot-collapsed]:not([data-worka-mascot-opening], [data-worka-reading-moving]:not([data-worka-mascot-stack]), :has([data-worka-embedded="expanded"])) [data-worka-messages],
html[data-worka-mascot-peek] [data-worka-messages] { visibility: hidden; }
html[data-worka-mascot-stack] [data-worka-mascot-message-seat] {
  position: relative;
  visibility: visible;
  width: var(--worka-mascot-seat-width);
  height: var(--worka-mascot-seat-height);
  max-width: none;
  padding: 0;
  background: transparent;
  box-shadow: none;
}
html[data-worka-mascot-stack] [data-worka-mascot-message-bubble] {
  position: fixed;
  top: var(--worka-mascot-slot-top, 0px);
  left: var(--worka-mascot-slot-left, 0px);
  /* Some native slots (Home notices) are inline display: contents; a card needs a box. */
  display: block !important;
  width: var(--worka-mascot-slot-width);
  height: var(--worka-mascot-slot-height);
  max-width: none;
  margin: 0;
  overflow: clip;
  transform-origin: 0 0;
  backface-visibility: hidden;
  pointer-events: none;
  container-type: inline-size;
  --dsh-chat-content-width: var(--worka-mascot-slot-width);
}
/* The material sibling supplies this fill outside the native text clip. */
html[data-worka-mascot-bubble-theme][data-worka-mascot-stack] [data-worka-mascot-bubble-underlay] {
  background: transparent;
}
html[data-worka-mascot-stack] [data-worka-mascot-message-bubble]::after { display: none; }
html[data-worka-mascot-stack]:not([data-worka-mascot-opening]) [data-worka-mascot-message-bubble][data-worka-mascot-clipped] {
  overflow-y: auto;
  overflow-x: clip;
  overscroll-behavior-y: contain;
  -webkit-overflow-scrolling: touch;
  scrollbar-width: none;
  pointer-events: auto;
  touch-action: pan-y;
}
html[data-worka-mascot-stack]:not([data-worka-mascot-opening]) [data-worka-mascot-message-bubble][data-worka-mascot-clipped]::-webkit-scrollbar {
  display: none;
}
html[data-worka-mascot-stack]:not([data-worka-mascot-opening]) [data-worka-mascot-message-bubble][data-worka-mascot-clipped]:not([data-worka-mascot-at-bottom])::after {
  content: "";
  display: block;
  position: sticky;
  bottom: -12px;
  left: 0;
  right: 0;
  height: 32px;
  margin: -32px -16px -12px;
  pointer-events: none;
  background: linear-gradient(to bottom, transparent, var(--worka-agent-bubble-fill, var(--dsw-alias-bg-module-platform, var(--background))) 82%);
}
html[data-worka-mascot-clipped-front]:not([data-worka-mascot-opening]) [data-worka-mascot-stack-trigger] {
  pointer-events: none;
}
/* Rear cards are empty surfaces while folded. Skip their content paint and
   layout, retaining the original native nodes for the next hover or focus. */
html[data-worka-mascot-stack] [data-worka-mascot-message-buried] > [data-worka-mascot-message-bubble] { content-visibility: hidden; }
/* Dim the whole rear surface, including separately painted mascot highlights
   and folded reply shells. Keep filters off the seat: its fixed children must
   retain their viewport origin. MascotMessageMotion drives brightness on the
   card's flight clock so layout measurement passes never restart CSS filters. */
html[data-worka-mascot-stack] [data-worka-mascot-message-seat][data-worka-mascot-message-dimmed] > :is([data-worka-mascot-message-bubble], [data-worka-mascot-bubble-skin][data-worka-mascot-bubble-mode="stack"], [data-worka-reply-fold-decoration][data-worka-reply-fold-stacked]) {
  filter: brightness(var(--worka-mascot-stack-brightness, 1));
}
html[data-worka-mascot-stack] [data-worka-mascot-message-buried] > [data-worka-reply-fold-decoration] > [data-worka-reply-fold-rail] > path:not([data-worka-reply-fold-body]) {
  display: none;
}
/* Hover borrows the unread native bubbles; hidden history cannot receive
   pointer or keyboard focus. Their links and disclosures remain native. */
html[data-worka-mascot-peek] [data-worka-mascot-message-seat]:not([data-worka-mascot-message-preview]) { visibility: hidden; }
html[data-worka-mascot-peek] [data-worka-mascot-message-preview] > [data-worka-mascot-message-bubble] { pointer-events: auto; }
/* The last, tiny piece of the same surface becomes a capsule and three dots.
   A fixed SVG paints the shape without taking a new seat or measuring layout. */
[data-worka-mascot-thought] {
  position: fixed;
  left: var(--worka-mascot-slot-left, 0px);
  top: var(--worka-mascot-slot-top, 0px);
  width: 1px; height: 1px;
  overflow: visible;
  pointer-events: none;
}
/* Floating cards share notification elevation; the message list keeps its card shadow. */
html[data-worka-mascot-collapsed] [data-worka-mascot-message-bubble] { box-shadow: var(--shadow-popover); }
/* The source arrow has its own tiny paint surface, so long collapsed replies
   can clip inside rounded cards without also losing their source. */
html[data-worka-mascot-stack] [data-worka-mascot-message-seat]::after {
  content: '';
  position: fixed;
  top: var(--worka-mascot-seat-y, 0px);
  bottom: auto;
  left: var(--worka-mascot-seat-x, 0px);
  width: 13px;
  height: 9px;
  translate: var(--worka-mascot-arrow-x, 0px) var(--worka-mascot-arrow-y, 0px);
  opacity: var(--worka-mascot-arrow-opacity, 1);
  scale: var(--worka-mascot-arrow-scale, 1);
  transform-origin: 0 0;
  background: var(--worka-agent-bubble-fill, var(--dsw-alias-bg-module-platform, var(--background)));
  /* The prototype's tail: a soft swoosh out of the bubble's floor, not a flat triangle. */
  clip-path: path('M0 0H13C8.5 .6 3.6 3.6 .4 9 .1 6 0 3 0 0Z');
  pointer-events: none;
}
html[data-worka-mascot-stack] [data-worka-mascot-message-bubble] :is([data-worka-home-failure], [data-worka-home-typing]) {
  width: auto;
  max-width: none;
  padding: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
}
html[data-worka-mascot-stack] [data-worka-mascot-message-bubble] :is([data-worka-home-failure], [data-worka-home-typing])::after { display: none; }
/* A bubble already pads its content; the notice renderer's own inline padding made it taller than a reply. */
${bubblesEnabled} [data-worka-messages] [data-worka-home-notice] { padding-block: 0 !important; }
html[data-worka-mascot-stack] [data-worka-mascot-message-path]:not([data-step-process-body]),
html[data-worka-mascot-stack] [data-worka-history-deck] {
  overflow: visible !important;
}
/* Returning slots can have seats below the currently scrolled window. Clip
   them at the same boundary as native history before releasing their styles. */
html[data-worka-mascot-opening]:not([data-worka-mascot-peek]) [data-worka-history-deck] {
  overflow: clip !important;
}
html[data-worka-mascot-stack]:not([data-worka-mascot-opening]) :is([data-worka-history-deck], [data-worka-history-edge], [data-worka-history-plane], [data-worka-history-owner]) {
  pointer-events: none;
}
html[data-worka-mascot-peek] [data-conversation-scroll] {
  pointer-events: auto;
}
html[data-worka-mascot-stack] [data-worka-history-edge] {
  bottom: -100vh !important;
}
html[data-worka-mascot-stack] [data-worka-history-plane] {
  bottom: 100vh !important;
}
html[data-worka-mascot-stack] [data-worka-scroll-shadow] {
  -webkit-mask-image: none !important;
  mask-image: none !important;
}
html[data-worka-mascot-peek] [data-worka-history-deck] {
  z-index: 8;
}
html[data-worka-mascot-opening] [data-worka-messages] [data-chat-flow-kind]:not([data-worka-mascot-message-seat]) {
  opacity: var(--worka-mascot-flow-opacity, 1);
}
[data-worka-mascot-stack-trigger] {
  position: absolute;
  z-index: 8;
  left: 50%;
  bottom: var(--worka-mascot-stack-bottom, var(--worka-mascot-hit-bottom));
  width: var(--worka-mascot-hit-width);
  max-width: 100%;
  height: var(--worka-mascot-stack-span, var(--worka-mascot-hit-height));
  transform: translateX(-50%);
  border: 0;
  padding: 0;
  background: transparent;
  cursor: pointer;
}
/* Keep the currently visible flight reachable while returning. The host's
   actual reveal clip continues to limit this transparent interaction surface. */
html[data-worka-mascot-opening] [data-worka-mascot-stack-trigger] {
  top: 0;
  left: 0;
  width: 100%;
  height: auto;
  transform: none;
}
`;

import type { NativePresentation } from './presentation';
import { isUnreadHomeMessage } from './home-message-metadata';
import { nativeMotionPolicy } from './canvas-motion';
import { MascotMessageMotion, type MascotMessagePose } from './mascot-message-motion';
import { MASCOT_COMPOSER_PAINT, type MascotComposerAnchor } from '../shared/mascot/composer-anchor';
import { MASCOT_THOUGHT_PAINT, mascotThoughtExit } from '../shared/mascot/thought-exit';
import { NOTIFICATION_STACK_GAP, notificationStackCompact, notificationStackSpread } from '../shared/notification-stack-layout';

const obscured = '[hidden], [data-chat-motion="collapse"], [data-turn-process-hidden="true"]';
// Reserve the notification shadow's full blur outside the host's reveal clip.
const GAP = 20, SHADOW = 36;
const rowProperties = ['--worka-mascot-seat-x', '--worka-mascot-seat-y', '--worka-mascot-seat-width', '--worka-mascot-seat-height', '--worka-mascot-arrow-x', '--worka-mascot-arrow-y', '--worka-mascot-arrow-opacity', '--worka-mascot-arrow-scale', '--worka-mascot-stack-brightness', 'z-index'] as const;
const slotProperties = ['--worka-mascot-slot-top', '--worka-mascot-slot-left', '--worka-mascot-slot-width', '--worka-mascot-slot-height', 'transform', 'opacity', 'will-change'] as const;
type Rect = { x: number; y: number; width: number; height: number };
type Card = {
  row: HTMLElement; slot: HTMLElement; source: HTMLElement;
  typing?: boolean;
  shownAt?: number;
  native: Rect; seat: Rect; layout: Rect;
  pile: boolean;
  buried?: boolean;
  clipped?: boolean;
  exit?: { pose: MascotMessagePose; sourceX: number };
  thoughtActive?: boolean;
  thought?: { svg: SVGSVGElement; shell: SVGRectElement; dots: SVGCircleElement[] };
  savedInert: boolean;
  savedRow: Map<string, string>; savedSlot: Map<string, string>;
  paintedSlotHeight?: string;
  paintedRow?: { arrowX: string; arrowY: string; arrowOpacity: string; arrowScale: string; brightness: string; dimmed: boolean };
  motion?: MascotMessageMotion;
};
const rect = (box: DOMRect): Rect => ({ x: box.left, y: box.top, width: box.width, height: box.height });
const remember = (node: HTMLElement, properties: readonly string[]) => new Map(properties.map(key => [key, node.style.getPropertyValue(key)]));
const restore = (node: HTMLElement, saved: Map<string, string>) => {
  for (const [key, value] of saved) { if (value) node.style.setProperty(key, value); else node.style.removeProperty(key); }
};
function readable(node: HTMLElement) {
  return !node.closest(obscured) && Boolean(node.textContent?.trim()
    || [...node.querySelectorAll('img, video, audio, canvas')].some(media => !media.closest('[data-worka-mascot-bubble-skin]')));
}

function fixedContainingOrigin(node: HTMLElement, view: Window): { x: number; y: number } {
  for (let current = node.parentElement; current && current !== node.ownerDocument.documentElement; current = current.parentElement) {
    const style = view.getComputedStyle(current);
    const contain = style.contain || '';
    if (style.transform !== 'none' || style.translate !== 'none' || style.scale !== 'none' || style.rotate !== 'none'
      || style.perspective !== 'none' || style.filter !== 'none'
      || contain.includes('paint') || contain.includes('layout') || contain === 'strict' || contain === 'content') {
      const box = current.getBoundingClientRect();
      return { x: box.left, y: box.top };
    }
  }
  return { x: 0, y: 0 };
}

/** One document observer, no text copies, no second read watermark and no writes
 * to scrollTop. Animation state lasts only until the original slots land. */
export function observeMascotMessages(document: Document, state: NativePresentation): () => void {
  const view = document.defaultView;
  if (!view) return () => {};
  const html = document.documentElement;
  const cards = new Map<HTMLElement, Card>();
  let path: HTMLElement[] = [], owner: HTMLElement | undefined, root: HTMLElement | undefined;
  let clippedMessagesHost: { element: HTMLElement; savedInert: boolean } | undefined;
  let frame: number | undefined, dirty = true, disposed = false, opened = false, peeking = false, initialized = false;
  let scrolled = false, flow: MascotMessageMotion | undefined;
  let composerAnchor: MascotComposerAnchor | undefined, hostAnchor: MascotComposerAnchor | undefined;
  let dockClearance = 0;
  let viewport = html.clientWidth || view.innerWidth, bleedInline = 0;
  let stackHeight = 0, stackWidth = 0, pileOpen = false, latestHeadPresent = false;
  let holdExitExtent = false, lastThought = 0;
  let readyCandidate = false;
  let wantedRows = new Set<HTMLElement>();
  let cancelHold: (() => void) | undefined;
  const liveReplies = new Set<HTMLElement>();
  const observed = new Set<Element>();
  const observedSizes = new WeakMap<Element, { width: number; height: number }>();
  let dockNode: Element | null = null;
  let lastFlowOpacity = '';
  let lastSession: string | undefined;
  let seenFloor = 0, lastSeenReplyAt = 0;
  const preference = view.matchMedia?.('(prefers-reduced-motion: reduce)');
  const now = () => view.performance.now();
  const clearHoldTimer = () => { cancelHold?.(); cancelHold = undefined; };
  const isHeld = (card: Card, at: number) =>
    !card.typing && card.shownAt !== undefined && at - card.shownAt < MASCOT_MESSAGE_MIN_VISIBLE_MS;

  const publishThought = (amount: number) => {
    if (amount === lastThought) return;
    lastThought = amount;
    document.dispatchEvent(new view.CustomEvent(MASCOT_THOUGHT_PAINT, { detail: amount }));
  };
  const release = (card: Card) => {
    card.thought?.svg.remove(); card.thought = undefined;
    card.row.removeAttribute('data-worka-mascot-message-seat');
    card.row.removeAttribute('data-worka-mascot-message-preview');
    card.row.removeAttribute('data-worka-mascot-message-buried');
    card.row.removeAttribute('data-worka-mascot-message-dimmed');
    card.row.inert = card.savedInert;
    card.slot.removeAttribute('data-worka-mascot-message-bubble');
    card.slot.removeAttribute('data-worka-mascot-clipped');
    card.slot.removeAttribute('data-worka-mascot-at-bottom');
    if (card.slot.scrollTop) card.slot.scrollTop = 0;
    card.clipped = false;
    card.paintedSlotHeight = undefined;
    card.paintedRow = undefined;
    restore(card.row, card.savedRow); restore(card.slot, card.savedSlot);
  };
  const restoreClippedMessagesHost = () => {
    if (!clippedMessagesHost) return;
    if (clippedMessagesHost.element.isConnected && !opened && !peeking) {
      clippedMessagesHost.element.inert = clippedMessagesHost.savedInert;
    }
    clippedMessagesHost = undefined;
  };
  const releasePaths = () => {
    for (const node of path) node.removeAttribute('data-worka-mascot-message-path');
    path = [];
  };
  const clearCards = () => { restoreClippedMessagesHost(); for (const card of cards.values()) release(card); cards.clear(); releasePaths(); };
  const clear = () => {
    clearHoldTimer();
    clearCards(); publishThought(0); owner = undefined; root = undefined; flow = undefined; initialized = false;
    composerAnchor = undefined; dockClearance = 0;
    stackHeight = stackWidth = 0; pileOpen = false; holdExitExtent = false; latestHeadPresent = false; lastSession = undefined; readyCandidate = false;
    seenFloor = lastSeenReplyAt = 0; liveReplies.clear();
    resize?.disconnect(); observed.clear(); dockNode = null; lastFlowOpacity = ''; wantedRows.clear();
    for (const key of ['data-worka-mascot-stack', 'data-worka-mascot-pile', 'data-worka-mascot-opening', 'data-worka-mascot-collapsed', 'data-worka-mascot-peek', 'data-worka-mascot-clipped-front']) html.removeAttribute(key);
    for (const key of ['--worka-mascot-flow-opacity', '--worka-mascot-stack-bottom', '--worka-mascot-stack-span']) html.style.removeProperty(key);
    state.setMascotMessages({ height: 0, width: 0, ready: false, pileOpen: false });
  };
  const markPath = (row: HTMLElement) => {
    const messages = row.closest('[data-worka-messages]');
    for (let node = row.parentElement; node && messages?.contains(node); node = node.parentElement) {
      if (node.hasAttribute('data-conversation-scroll')) break;
      if (!path.includes(node)) { node.setAttribute('data-worka-mascot-message-path', ''); path.push(node); }
      if (node === messages) break;
    }
  };
  const place = (pose: MascotMessagePose) => {
    const composer = hostAnchor
      ? { left: hostAnchor.left, top: hostAnchor.top - dockClearance, width: hostAnchor.width }
      : composerAnchor;
    if (!composer) return;
    const center = composer.left + composer.width / 2, sourceX = composer.left + 32;
    const centred = center - pose.width / 2;
    // Keep the card near the face within the visible composer, then clamp to
    // the viewport. This is geometry on the current frame, not a flight target.
    const inset = 12 + bleedInline;
    const hang = Math.max(inset, Math.min(viewport - pose.width - inset,
      Math.max(Math.min(composer.left, centred), Math.min(Math.max(composer.left + composer.width - pose.width, centred), sourceX - pose.width / 2))));
    return { left: pose.x + hang * pose.attachment, top: pose.y + composer.top * pose.attachment, sourceX };
  };
  const paintThought = (card: Card, phase: ReturnType<typeof mascotThoughtExit>, x: number, y: number, width: number, height: number, opacity: number) => {
    if (!phase.crossfade || !phase.fade) { card.thought?.svg.remove(); card.thought = undefined; return; }
    if (!card.thought) {
      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('data-worka-mascot-thought', '');
      svg.setAttribute('aria-hidden', 'true');
      svg.setAttribute('viewBox', '0 0 1 1');
      const shell = document.createElementNS(ns, 'rect');
      const dots = [-1, 1].map(() => document.createElementNS(ns, 'circle'));
      svg.append(shell, ...dots); card.row.append(svg);
      card.thought = { svg, shell, dots };
    }
    const { svg, shell, dots } = card.thought;
    const w = Math.max(0, (width * (1 - phase.morph) + 12 * phase.morph) * phase.fade);
    const h = Math.max(0, (height * (1 - phase.morph) + 12 * phase.morph) * phase.fade);
    const attr = (node: Element, values: Record<string, number>) => {
      for (const [name, value] of Object.entries(values)) node.setAttribute(name, String(value));
    };
    svg.style.left = card.slot.style.getPropertyValue('--worka-mascot-slot-left');
    svg.style.top = card.slot.style.getPropertyValue('--worka-mascot-slot-top');
    svg.style.transform = `translate3d(${x}px,${y}px,0)`;
    svg.style.opacity = String(phase.crossfade * phase.fade * opacity);
    svg.style.fill = `color-mix(in srgb, var(--worka-agent-bubble-fill, var(--dsw-alias-bg-module-platform, var(--background))) ${100 - phase.morph * 65}%, var(--worka-mascot-bubble-text, var(--dsw-alias-label-primary, currentColor)))`;
    attr(shell, { x: -w / 2, y: -h / 2, width: w, height: h, rx: Math.min(w / 2, h / 2, 8 + phase.morph * 6) });
    dots.forEach((dot, i) => attr(dot, { cx: (i ? 1 : -1) * 19 * phase.split, cy: 0, r: 6 * phase.fade * phase.morph }));
  };
  const paint = (card: Card, time: number) => {
    const pose = card.motion?.sample(time);
    const position = pose && place(pose);
    if (!pose || !position || !card.layout.width || !card.layout.height) return;
    // Keep the ordinary stack geometry and bottom-centre rotation, but apply
    // exit scaling uniformly about the card's own (possibly rotated) centre.
    const scale = Math.max(0, Math.min(1, pose.scale));
    const angle = pose.rotation * Math.PI / 180;
    const width = pose.width * scale, height = pose.height * scale;
    const left = position.left + (1 - scale) * (pose.width / 2 + Math.sin(angle) * pose.height / 2);
    const top = position.top + (1 - scale) * (pose.height - Math.cos(angle) * pose.height / 2);
    const tail = Math.max(16, Math.min(pose.width - 24, (card.exit?.sourceX ?? position.sourceX) - position.left)) * scale;
    const x = left - card.layout.x, y = top - card.layout.y;
    const widthRatio = Math.max(.001, pose.width / card.layout.width);
    const sx = widthRatio * scale;
    let sy = Math.max(.001, pose.height / card.layout.height) * scale;
    if (!card.buried && !card.exit) {
      const uncroppedHeight = Math.max(1, pose.height / widthRatio);
      const nextSlotHeight = `${uncroppedHeight}px`;
      if (card.paintedSlotHeight !== nextSlotHeight) {
        card.paintedSlotHeight = nextSlotHeight;
        card.slot.style.setProperty('--worka-mascot-slot-height', nextSlotHeight);
      }
      sy = sx;
    }
    card.slot.style.transform = `translate3d(${x}px,${y}px,0) translate(${width / 2}px,${height}px) rotate(${pose.rotation}deg) translate(${-width / 2}px,${-height}px) scale(${sx},${sy})`;
    const phase = card.thoughtActive ? mascotThoughtExit(scale) : undefined;
    const opacity = Math.max(0, Math.min(1, pose.opacity));
    const ink = opacity * (1 - (phase?.crossfade ?? 0));
    card.slot.style.opacity = String(ink);
    if (phase) {
      paintThought(card, phase, x + width / 2 + Math.sin(angle) * height / 2,
        y + height - Math.cos(angle) * height / 2, width, height, 1);
      if (!card.exit && scale >= .9999) { card.thought?.svg.remove(); card.thought = undefined; card.thoughtActive = false; }
    }
    card.slot.style.willChange = card.motion?.moving ? 'transform, opacity' : '';
    const arrowOpacityNum = Math.max(0, Math.min(1, ink * pose.anchor));
    const arrowOpacity = String(arrowOpacityNum);
    const arrowScale = String(scale);
    const brightnessNum = Math.max(0, Math.min(1, pose.brightness));
    const brightness = String(brightnessNum);
    const dimmed = brightnessNum < .999;
    const prev = card.paintedRow;
    const skipHiddenArrowMove = opened && arrowOpacityNum === 0 && prev !== undefined;
    const arrowX = skipHiddenArrowMove ? prev.arrowX : `${left - card.seat.x + tail}px`;
    const arrowY = skipHiddenArrowMove ? prev.arrowY : `${top - card.seat.y + height - scale}px`;
    if (prev?.arrowX !== arrowX) card.row.style.setProperty('--worka-mascot-arrow-x', arrowX);
    if (prev?.arrowY !== arrowY) card.row.style.setProperty('--worka-mascot-arrow-y', arrowY);
    if (prev?.arrowOpacity !== arrowOpacity) card.row.style.setProperty('--worka-mascot-arrow-opacity', arrowOpacity);
    if (prev?.arrowScale !== arrowScale) card.row.style.setProperty('--worka-mascot-arrow-scale', arrowScale);
    if (prev?.brightness !== brightness) card.row.style.setProperty('--worka-mascot-stack-brightness', brightness);
    if (prev?.dimmed !== dimmed) card.row.toggleAttribute('data-worka-mascot-message-dimmed', dimmed);
    card.paintedRow = { arrowX, arrowY, arrowOpacity, arrowScale, brightness, dimmed };
  };

  const refresh = (time: number) => {
    dirty = false; readyCandidate = false;
    const snapshot = state.getSnapshot();
    const nextRoot = document.querySelector<HTMLElement>('[data-worka-embedded][data-worka-mascot="true"][data-worka-agent-bubbles="true"]');
    const unread = snapshot.chrome.mascotUnread;
    const current = document.querySelector<HTMLElement>('[data-worka-history-current]:not([data-worka-history-readonly])');
    const nextOwner = current ?? (!document.querySelector('[data-worka-history-deck]') && nextRoot?.hasAttribute('data-worka-bound-history') ? nextRoot : undefined);
    const sessionId = snapshot.historySessionId;
    // The live question owns the space above the face. Return borrowed rows to
    // their native seats without advancing the host's unread cursor.
    if (!nextRoot || !nextOwner || snapshot.mascotQuestionPending || html.hasAttribute('data-worka-history-pending')
      || snapshot.layout === 'window' || snapshot.chrome.annotating || !sessionId || unread?.sessionId !== sessionId) { clear(); return; }
    const composer = nextRoot.querySelector<HTMLElement>('[data-conversation-region="composer"]');
    if (!composer) { clear(); return; }
    if (owner !== nextOwner || root !== nextRoot || lastSession !== sessionId) {
      clear(); owner = nextOwner; root = nextRoot; lastSession = sessionId;
    }
    const nextOpen = snapshot.mascotMessagesOpen && snapshot.view === 'expanded';
    const nextPeek = snapshot.mascotMessagesOpen && !nextOpen;
    const wasOpened = opened;
    const wasPeeking = peeking;
    const modeChanged = nextOpen !== opened || nextPeek !== peeking;
    opened = nextOpen; peeking = nextPeek;
    html.toggleAttribute('data-worka-mascot-collapsed', !opened);
    html.toggleAttribute('data-worka-mascot-peek', peeking);
    // Metadata uses the exact native key, not text or a position in a retained cache.
    const rows = Array.from(owner.querySelectorAll<HTMLElement>(`${mascotAssistantRow}, [data-worka-home-notice], [data-worka-home-failure]`))
      .filter(readable).map(source => {
        const row = source.closest<HTMLElement>('[data-chat-flow-kind]') ?? source;
        return { source: row.dataset.chatFlowKind === 'worka-home-notice' ? row : source, row };
      })
      .filter((item, index, all) => all.findIndex(other => other.row === item.row) === index);
    const metadata = (row: HTMLElement) => state.messageMetadata.get(sessionId, row.dataset.chatNodeKey ?? row.dataset.chatFlowKey ?? '');
    if (unread.seenReplyAt < lastSeenReplyAt) seenFloor = unread.seenReplyAt;
    lastSeenReplyAt = unread.seenReplyAt;
    if (unread.lastReplyAt <= unread.seenReplyAt) {
      seenFloor = Math.max(seenFloor, unread.seenReplyAt);
      if (unread.lastReplyRequestId) {
        for (const { row } of rows) {
          const data = metadata(row);
          if (data?.kind === 'reply' && data.requestIds.includes(unread.lastReplyRequestId)) {
            seenFloor = Math.max(seenFloor, data.time);
          }
        }
      }
    } else if (unread.seenReplyAt > seenFloor) {
      seenFloor = unread.seenReplyAt;
    }
    const effectiveUnread = seenFloor > unread.seenReplyAt ? { ...unread, seenReplyAt: seenFloor } : unread;
    const expectedHead = unread.lastReplyAt > unread.seenReplyAt ? unread.lastReplyRequestId : undefined;
    // An acknowledgement or newer server cut cannot delete a card in mid-flight.
    // Once open and settled, normal native history owns all interaction again.
    // The current native turn owns a live card from typing through its first
    // readable answer, and bridges that answer across turn/end until the host's
    // unread projection catches up so completed bubbles never collapse and re-pop.
    const typing = owner.querySelector<HTMLElement>('[data-worka-home-typing-row] > [data-worka-home-typing]');
    const turnRows = [...owner.querySelectorAll<HTMLElement>('[data-chat-flow-kind][data-chat-turn]')];
    const currentTurn = turnRows.at(-1)?.dataset.chatTurn;
    const lastInputRow = currentTurn === undefined ? undefined : turnRows.findLast(row =>
      row.dataset.chatTurn === currentTurn
      && (row.dataset.chatFlowKind === 'user' || row.dataset.chatFlowKind === 'steering' || row.dataset.chatFlowKind === 'turn-trigger'
        || (row.dataset.chatFlowKind === 'context' && !row.hasAttribute('hidden'))));
    const currentTurnClosed = currentTurn !== undefined && turnRows.some(row =>
      row.dataset.chatTurn === currentTurn
      && (row.dataset.chatFlowKind === 'turn-tail' || row.dataset.chatFlowKind === 'turn-error'));
    const openAnswer = currentTurn !== undefined && !currentTurnClosed
      ? rows.findLast(({ row }) => row.matches(mascotAssistantRow) && row.dataset.chatTurn === currentTurn && !metadata(row)
        && (!lastInputRow || Boolean(lastInputRow.compareDocumentPosition(row) & 4)))
      : undefined;
    if (openAnswer) liveReplies.add(openAnswer.row);
    const rowSet = new Set(rows.map(item => item.row));
    for (const row of liveReplies) {
      const data = metadata(row);
      const rowTurn = row.dataset.chatTurn;
      const rowTurnErrored = rowTurn !== undefined && turnRows.some(item =>
        item.dataset.chatTurn === rowTurn && item.dataset.chatFlowKind === 'turn-error');
      const rowTurnClosed = Boolean(data) || (rowTurn !== undefined && turnRows.some(item =>
        item.dataset.chatTurn === rowTurn && item.dataset.chatFlowKind === 'turn-tail'));
      if (!row.isConnected || !owner.contains(row) || !rowSet.has(row) || rowTurnErrored
        || (!rowTurnClosed && row !== openAnswer?.row)) {
        liveReplies.delete(row);
        continue;
      }
      if (data && (data.kind !== 'reply'
        || data.time <= effectiveUnread.seenReplyAt
        || data.time <= unread.lastReplyAt
        || Boolean(unread.lastReplyRequestId && data.requestIds.includes(unread.lastReplyRequestId)))) {
        liveReplies.delete(row);
      }
    }
    const rawUnreadRows = rows.filter(({ row }) => {
      const data = metadata(row);
      return isUnreadHomeMessage(data, effectiveUnread)
        || Boolean(expectedHead && data?.kind === 'reply' && data.time > effectiveUnread.seenReplyAt && data.requestIds.includes(expectedHead))
        || (liveReplies.has(row) && (!data || (data.kind === 'reply' && data.time > effectiveUnread.seenReplyAt)));
    });
    const latestRow = rows.at(-1)?.row;
    const unreadRows = latestRow && rawUnreadRows.at(-1)?.row === latestRow ? rawUnreadRows : [];
    const replyPresent = unread.lastReplyAt <= unread.seenReplyAt
      || rows.some(({ row }) => {
        const data = metadata(row);
        return data?.kind === 'reply' && (expectedHead
          ? (data.requestIds.includes(expectedHead) || data.time >= unread.lastReplyAt)
          : isUnreadHomeMessage(data, effectiveUnread));
      });
    const pendingLiveHead = unread.lastReplyAt <= unread.seenReplyAt && liveReplies.size > 0;
    latestHeadPresent = !pendingLiveHead && replyPresent && unread.noticeIds.every(id => rows.some(({ row }) => {
      const data = metadata(row); return data?.kind === 'notice' && data.id === id;
    }));
    const liveHeld = (row: HTMLElement, card: Card) => row.isConnected && owner!.contains(row) && rowSet.has(row) && isHeld(card, time);
    const hasHeld = !opened && [...cards.entries()].some(([row, card]) => liveHeld(row, card));
    const typingDeferred = !openAnswer && hasHeld && Boolean(typing);
    const typingItem = !openAnswer && !hasHeld && typing ? { row: typing.parentElement!, source: typing } : undefined;
    const live = typingItem ? [typingItem] : [];
    // Spread this unread cut on hover, preserving the latest-reply fallback
    // when there is no unread pile. Native history is revealed only on focus.
    const previewItems = typingItem ? [typingItem] : unreadRows.length ? unreadRows : rows.slice(-1);
    const previews = peeking ? previewItems : [];
    const previewRows = new Set(previews.map(({ row }) => row));
    const pileItems = [...unreadRows, ...live];
    const pileRows = new Set(pileItems.map(({ row }) => row));
    const items = [...pileItems];
    for (const preview of previews) if (!items.some(({ row }) => row === preview.row)) items.push(preview);
    const wanted = new Set(items.map(({ row }) => row));
    wantedRows = wanted;
    const availableRows = new Set([...rows, ...live].map(({ row }) => row));
    for (const [row, card] of cards) if (!row.isConnected || !owner.contains(row) || !availableRows.has(row)
      || (!wanted.has(row) && !isHeld(card, time) && !card.motion?.moving && !opened && !modeChanged
        && (!card.motion || card.motion.sample(time).opacity <= .01))) { release(card); cards.delete(row); }
    const borrowing = !opened || (modeChanged && initialized) || cards.size > 0;
    if (borrowing) {
      for (const { row, source } of items) {
        const existing = cards.get(row);
        if (existing) {
          existing.pile = pileRows.has(row) || isHeld(existing, time)
            || Boolean(existing.pile && (opened || existing.exit) && existing.motion?.moving);
          continue;
        }
        const slot = source === typing ? typing : row.querySelector<HTMLElement>(':scope > [data-slot="conversation.chat.node"]');
        if (!slot) continue;
        cards.set(row, { row, slot, source,
          typing: source === typing,
          native: { x: 0, y: 0, width: 0, height: 0 }, seat: { x: 0, y: 0, width: 0, height: 0 }, layout: { x: 0, y: 0, width: 0, height: 0 },
          pile: pileRows.has(row),
          savedInert: row.inert,
          savedRow: remember(row, rowProperties), savedSlot: remember(slot, slotProperties) });
      }
      for (const [row, card] of cards) {
        if (!items.some(item => item.row === row)) {
          card.pile = pileRows.has(row) || isHeld(card, time)
            || Boolean(card.pile && (opened || card.exit) && card.motion?.moving);
        }
      }
    }
    // Measure the native layout in a single read pass per geometry/content event,
    // never interleaving style/attribute mutations between reads.
    for (const card of cards.values()) release(card);
    releasePaths();
    html.toggleAttribute('data-worka-mascot-stack', cards.size > 0);
    for (const card of cards.values()) {
      const previous = card.native;
      card.seat = rect(card.row.getBoundingClientRect());
      card.native = rect(card.source.getBoundingClientRect());
      if (scrolled && opened) card.motion?.scroll(card.native.x - previous.x, card.native.y - previous.y, time);
    }
    scrolled = false;
    const hasMeasurablePile = borrowing && [...cards.values()].some(card =>
      card.pile && card.native.width > 0 && card.native.height > 0);
    const composerBox = composer.getBoundingClientRect();
    const cardElement = composer.querySelector<HTMLElement>('[data-composer-card]');
    const cardBox = cardElement?.getBoundingClientRect();
    let floorTop = cardBox?.height ? cardBox.top : composerBox.top;
    // The unread/thinking pile owns the activity-links band (mascot-composer.css hides
    // [data-worka-home-links] via a fading visibility transition). Exclude those links
    // immediately so the closing flight targets the real resting seat without a landing snap.
    const dockSelector = hasMeasurablePile
      ? '[data-worka-home-interaction], [data-testid="todo-panel"], [data-queue-dock], [data-conversation-composer-overlay]'
      : '[data-worka-home-links], [data-worka-home-interaction], [data-testid="todo-panel"], [data-queue-dock], [data-conversation-composer-overlay]';
    for (const item of composer.querySelectorAll<HTMLElement>(dockSelector)) {
      if (view.getComputedStyle(item).visibility === 'hidden') continue;
      const box = item.getBoundingClientRect();
      if (box.width > 0 && box.height > 0) floorTop = Math.min(floorTop, box.top);
    }
    const dock = composer.querySelector('[data-worka-home-interactions]');
    const dockBox = dock?.getBoundingClientRect();
    const previousDockClearance = dockClearance;
    dockClearance = cardBox?.height ? Math.max(0, cardBox.top - floorTop) : 0;
    const face = composer.querySelector<HTMLElement>('[data-worka-identity-tag]')?.getBoundingClientRect();
    const center = composerBox.left + composerBox.width / 2;
    // A native-only or newly mounted surface can paint before the host's first
    // sample. Once available, its sampled geometry owns the visible anchor.
    const previousComposerTop = composerAnchor?.top;
    const leading = face?.width ? face.left : center - 32;
    composerAnchor = { left: leading, top: floorTop, width: 2 * (center - leading) };
    const anchorTopShift = initialized
      ? hostAnchor ? dockClearance - previousDockClearance
        : previousComposerTop !== undefined ? previousComposerTop - floorTop : 0
      : 0;
    if (anchorTopShift) for (const card of cards.values()) card.motion?.shiftAnchor(anchorTopShift, time);
    viewport = html.clientWidth || view.innerWidth;
    bleedInline = Math.max(0, parseFloat(document.body?.style.getPropertyValue('--worka-frame-bleed-inline') ?? '') || 0);
    const viewportHeight = html.clientHeight || view.innerHeight;
    const fixedOrigin = fixedContainingOrigin(owner, view);
    html.toggleAttribute('data-worka-mascot-pile', hasMeasurablePile);
    // Rest and hover share one reading measure; only the arrangement changes.
    // Let short cards keep their natural height before sharing the remaining
    // viewport among long cards. Focus restores the complete native history.
    const heightRows = new Set(previewItems.map(({ row }) => row));
    if (!opened) for (const [row, card] of cards) if (isHeld(card, time)) heightRows.add(row);
    const previewHeights = [...heightRows].flatMap(row => cards.has(row) ? [cards.get(row)!.native.height] : [])
      .sort((a, b) => a - b);
    const topClearance = Math.max(SHADOW, parseFloat(document.body?.style.getPropertyValue('--worka-host-top-clearance') ?? '') || 0);
    let remainingHeight = Math.max(1, floorTop - GAP - topClearance
      - Math.max(0, previewHeights.length - 1) * NOTIFICATION_STACK_GAP);
    let previewMaxHeight = remainingHeight;
    for (const [index, height] of previewHeights.entries()) {
      previewMaxHeight = remainingHeight / (previewHeights.length - index);
      if (height >= previewMaxHeight) break;
      remainingHeight -= height;
    }
    const collapsedCap = Math.max(180, Math.min(280, Math.round(viewportHeight * 0.38)));
    const cardMaxHeight = peeking ? previewMaxHeight : Math.min(previewMaxHeight, collapsedCap);
    const ordered = [...new Set([...rows, ...live].flatMap(({ row }) => cards.has(row) ? [cards.get(row)!] : []))];
    for (const card of ordered) {
      const { row, slot, native, seat } = card;
      if (!native.width || !native.height) {
        card.layout = { x: native.x, y: native.y, width: 0, height: 0 };
        continue;
      }
      row.style.setProperty('--worka-mascot-seat-x', `${seat.x - fixedOrigin.x}px`);
      row.style.setProperty('--worka-mascot-seat-y', `${seat.y - fixedOrigin.y}px`);
      row.style.setProperty('--worka-mascot-seat-width', `${seat.width}px`);
      row.style.setProperty('--worka-mascot-seat-height', `${seat.height}px`);
      row.setAttribute('data-worka-mascot-message-seat', '');
      row.toggleAttribute('data-worka-mascot-message-preview', peeking && (previewRows.has(row) || isHeld(card, time)));
      slot.setAttribute('data-worka-mascot-message-bubble', '');
      const width = native.width;
      slot.style.setProperty('--worka-mascot-slot-left', `${native.x - fixedOrigin.x}px`);
      slot.style.setProperty('--worka-mascot-slot-top', `${native.y - fixedOrigin.y}px`);
      slot.style.setProperty('--worka-mascot-slot-width', `${width}px`);
      const height = opened ? native.height : Math.min(native.height, cardMaxHeight);
      card.clipped = !opened && native.height > height + 2;
      const nextSlotHeight = `${height}px`;
      slot.style.setProperty('--worka-mascot-slot-height', nextSlotHeight);
      card.paintedSlotHeight = nextSlotHeight;
      card.layout = { x: native.x, y: native.y, width, height };
      markPath(row);
    }
    const paintedOrdered = ordered.filter(card => card.layout.width > 0 && card.layout.height > 0);
    html.toggleAttribute('data-worka-mascot-stack', paintedOrdered.length > 0);
    html.toggleAttribute('data-worka-mascot-pile', borrowing && paintedOrdered.some(card => card.pile));
    const typingCard = typingItem && cards.get(typingItem.row);
    const naturalShown = peeking ? ordered.filter(card => previewRows.has(card.row))
      : typingCard ? [typingCard] : ordered.filter(card => wanted.has(card.row));
    const shown = opened ? naturalShown : ordered.filter(card => naturalShown.includes(card) || isHeld(card, time));
    if (!opened) {
      for (const card of shown) {
        if (!card.typing && card.pile && card.layout.width > 0 && card.layout.height > 0
          && (card.shownAt === undefined || openAnswer?.row === card.row)) {
          card.shownAt = time;
        }
      }
    }
    clearHoldTimer();
    if (!opened) {
      let nextRelease = Infinity;
      for (const card of shown) {
        if (!isHeld(card, time)) continue;
        if (typingDeferred || !naturalShown.includes(card)) {
          nextRelease = Math.min(nextRelease, card.shownAt! + MASCOT_MESSAGE_MIN_VISIBLE_MS - time);
        }
      }
      if (Number.isFinite(nextRelease)) {
        cancelHold = state.scheduleTimer(() => { cancelHold = undefined; schedule(); }, Math.max(1, Math.ceil(nextRelease)));
      }
    }
    pileOpen = !opened && shown.length > 0;
    const newest = shown.at(-1);
    const frontHeight = newest?.layout.height ?? 0;
    const frontWidth = newest?.layout.width ?? 0;
    const spreadCards = shown.length ? shown : ordered;
    const spreadOffsets = new Map<Card, number>();
    let spreadOffset = 0;
    for (const card of [...spreadCards].reverse()) {
      spreadOffsets.set(card, spreadOffset);
      spreadOffset += card.layout.height + NOTIFICATION_STACK_GAP;
    }
    let closedWidth = 0, closedHeight = 0;
    ordered.forEach((card, index) => {
      const shownIndex = shown.indexOf(card);
      const depth = shownIndex < 0 ? 0 : shown.length - shownIndex - 1;
      const stack = peeking ? notificationStackSpread(spreadOffsets.get(card) ?? 0) : notificationStackCompact(depth);
      // The folded rear layers only express depth. Their shell dimensions
      // match the front; spreading restores each original bubble's own size.
      const width = (peeking ? card.native.width : frontWidth) * stack.scale;
      const height = (peeking ? card.layout.height : frontHeight) * stack.scale;
      const exiting = !opened && shownIndex < 0;
      const buried = !opened && !peeking && (depth > 0 || exiting && card.buried === true);
      const brightness = buried ? 1 - Math.min(depth, 3) * .24 : 1;
      const collapsed: MascotMessagePose = !shown.length
        ? { x: 0, y: -GAP - card.layout.height - (spreadOffsets.get(card) ?? 0) + 10, width: card.native.width, height: card.layout.height,
          rotation: 0, opacity: 0, attachment: 1, anchor: 0, brightness: 1 }
        : shownIndex < 0
          // Initial hidden geometry, superseded by the sampled pose on exit.
          ? { x: 0, y: -6, width: width * .35, height: 24, rotation: 0, opacity: 0, attachment: 1, anchor: 0, brightness }
          : { x: stack.x, y: -GAP - height + stack.y, width, height,
            rotation: stack.rotation, opacity: stack.opacity, attachment: 1, anchor: depth === 0 ? 1 : 0, brightness };
      // Only a card resting on the composer has the anchor; in the list it is an ordinary bubble.
      let target: MascotMessagePose = opened
        ? { ...card.native, rotation: 0, opacity: 1, attachment: 0, anchor: 0, brightness: 1 } : collapsed;
      if (!card.motion) {
        const origin = !initialized
          ? (opened ? target : collapsed)
          : opened ? collapsed
          : wasOpened ? { ...card.native, rotation: 0, opacity: 1, attachment: 0, anchor: 0, brightness: 1 }
          : { ...collapsed, y: collapsed.y + 10, opacity: 0 };
        card.motion = new MascotMessageMotion(origin);
      }
      if (exiting) {
        if (!card.exit) {
          // Detach at the current painted screen position, not at a new
          // composer-relative destination. Further layout/hover events cannot
          // shift the exit or restart its clock. A reversal can grow from here.
          const pose = card.motion.sample(time);
          const position = place(pose)!;
          if (pose.opacity > .01 && !card.buried && !nativeMotionPolicy.reduced(document)) card.thoughtActive = true;
          const resting = { ...pose, x: position.left, y: position.top, attachment: 0, scale: pose.opacity === 0 ? 0 : pose.scale };
          card.motion = new MascotMessageMotion(resting);
          card.exit = { pose: { ...resting, scale: 0, opacity: 0 }, sourceX: position.sourceX };
        }
        target = card.exit.pose;
        if (peeking) card.row.setAttribute('data-worka-mascot-message-preview', '');
      } else card.exit = undefined;
      card.motion.move(target, time, nativeMotionPolicy.reduced(document) || !initialized && !opened);
      card.buried = buried;
      card.row.style.zIndex = String(Math.min(19, index + 1));
      card.row.toggleAttribute('data-worka-mascot-message-buried', buried);
      card.row.inert = card.savedInert || !opened && (buried || shownIndex < 0);
      const interactiveClip = !opened && !buried && shownIndex >= 0 && Boolean(card.clipped);
      card.slot.toggleAttribute('data-worka-mascot-clipped', interactiveClip);
      if (interactiveClip) {
        card.slot.toggleAttribute('data-worka-mascot-at-bottom', height >= card.native.height - 4);
      } else {
        card.slot.removeAttribute('data-worka-mascot-at-bottom');
      }
      if (shownIndex >= 0 && stack.opacity > 0) {
        const angle = Math.abs(stack.rotation) * Math.PI / 180;
        closedHeight = Math.max(closedHeight, -collapsed.y - height * (1 - Math.cos(angle)) + width / 2 * Math.sin(angle));
        closedWidth = Math.max(closedWidth, width + 2 * Math.abs(stack.x) + 2 * height * Math.sin(angle));
      }
      paint(card, time);
    });
    const clippedFront = !opened && !peeking && Boolean(newest?.clipped);
    html.toggleAttribute('data-worka-mascot-clipped-front', clippedFront);
    const messagesHost = newest?.row.closest<HTMLElement>('[data-worka-messages]') ?? undefined;
    if (clippedFront && messagesHost) {
      if (clippedMessagesHost && clippedMessagesHost.element !== messagesHost) restoreClippedMessagesHost();
      if (!clippedMessagesHost) clippedMessagesHost = { element: messagesHost, savedInert: messagesHost.inert };
      messagesHost.inert = false;
    } else {
      restoreClippedMessagesHost();
    }
    // Keep the previous clip extent until departing cards have finished,
    // even if the new unread/live stack needs less room.
    holdExitExtent = ordered.some(card => card.exit && card.motion?.moving);
    if (shown.length) {
      const span = Math.ceil(closedHeight + SHADOW);
      const extentWidth = Math.ceil(closedWidth + SHADOW * 2);
      stackHeight = holdExitExtent ? Math.max(stackHeight, span) : span;
      stackWidth = holdExitExtent ? Math.max(stackWidth, extentWidth) : extentWidth;
      if (cardBox?.height) {
        html.style.setProperty('--worka-mascot-stack-bottom', `${Math.max(0, Math.round(viewportHeight - floorTop))}px`);
        html.style.setProperty('--worka-mascot-stack-span', `${stackHeight}px`);
      } else {
        html.style.removeProperty('--worka-mascot-stack-bottom');
        html.style.removeProperty('--worka-mascot-stack-span');
      }
    } else if (!ordered.some(card => card.motion?.moving)) {
      stackHeight = stackWidth = 0;
      html.style.removeProperty('--worka-mascot-stack-bottom');
      html.style.removeProperty('--worka-mascot-stack-span');
    }
    if (modeChanged || !flow) {
      const base = { x: opened ? 1 : 0, y: 0, width: 1, height: 1, rotation: 0, opacity: 1, attachment: 0, anchor: 0 };
      const needsFlowFade = ordered.length > 0 || wasPeeking;
      flow ??= new MascotMessageMotion({ ...base, x: initialized && needsFlowFade ? Number(!opened) : base.x });
      flow.move(base, time, !needsFlowFade || nativeMotionPolicy.reduced(document) || !initialized && !opened);
    }
    initialized = true;
    const nextObserved = new Set<Element>([composer, html, owner]);
    if (cardElement) nextObserved.add(cardElement);
    dockNode = dock;
    if (dock && dockBox) {
      observedSizes.set(dock, { width: dockBox.width, height: dockBox.height });
      nextObserved.add(dock);
    }
    for (const card of cards.values()) if (card.slot.firstElementChild) nextObserved.add(card.slot.firstElementChild);
    for (const node of observed) if (!nextObserved.has(node)) { resize?.unobserve(node); observed.delete(node); }
    for (const node of nextObserved) if (!observed.has(node)) { resize?.observe(node); observed.add(node); }
  };

  const tick = () => {
    frame = undefined;
    if (disposed) return;
    const time = now();
    const refreshed = dirty;
    if (dirty) refresh(time);
    if (!root || !owner) return;
    let moving = false;
    let thought = 0;
    for (const card of cards.values()) {
      if (!refreshed) paint(card, time);
      moving ||= Boolean(card.motion?.moving);
      if (card.thoughtActive && card.motion) thought = Math.max(thought, mascotThoughtExit(card.motion.sample(time).scale).face);
    }
    publishThought(nativeMotionPolicy.reduced(document) ? 0 : thought);
    const exposure = flow?.sample(time).x ?? Number(opened);
    moving ||= Boolean(flow?.moving);
    const nextFlowOpacity = String(Math.max(0, Math.min(1, exposure)));
    if (nextFlowOpacity !== lastFlowOpacity) {
      lastFlowOpacity = nextFlowOpacity;
      html.style.setProperty('--worka-mascot-flow-opacity', nextFlowOpacity);
    }
    // The preview stops hiding the other rows on this very frame. Apply the
    // history fade from zero, before any of those rows can paint at full opacity.
    html.toggleAttribute('data-worka-mascot-opening', moving && (opened || exposure > .001));
    if (opened && !moving) {
      clearCards();
      html.removeAttribute('data-worka-mascot-stack');
      html.removeAttribute('data-worka-mascot-pile');
      html.removeAttribute('data-worka-mascot-opening');
      html.removeAttribute('data-worka-mascot-clipped-front');
      html.style.removeProperty('--worka-mascot-stack-bottom');
      html.style.removeProperty('--worka-mascot-stack-span');
      // Keep the last closed extent until the card flight finishes, then let
      // the ordinary reading surface and native row renderers take over.
      stackHeight = stackWidth = 0; pileOpen = false;
    }
    const ready = opened && !moving && latestHeadPresent;
    state.setMascotMessages({ height: stackHeight, width: stackWidth, ready: ready && readyCandidate, pileOpen });
    const paintBeforeRead = ready && !readyCandidate;
    readyCandidate = ready;
    // A concurrent read may arrive while closing. Keep its card through the
    // flight, then reconcile at landing without waiting for another DOM event.
    const retireAfterLanding = !opened && !moving && [...cards.entries()].some(([row, card]) => !wantedRows.has(row) && !isHeld(card, time));
    const reconcileExitExtent = holdExitExtent && ![...cards.values()].some(card => card.exit && card.motion?.moving);
    if (retireAfterLanding || reconcileExitExtent) dirty = true;
    if (moving || paintBeforeRead || retireAfterLanding || reconcileExitExtent) frame = view.requestAnimationFrame(tick);
  };
  const schedule = () => {
    if (disposed) return;
    dirty = true;
    if (frame === undefined) frame = view.requestAnimationFrame(tick);
  };
  const scroll = (event: Event) => {
    const target = event.target as HTMLElement | null;
    if (target?.nodeType === 1 && target.hasAttribute('data-worka-mascot-clipped')) {
      target.toggleAttribute('data-worka-mascot-at-bottom', target.scrollTop + target.clientHeight >= target.scrollHeight - 4);
      return;
    }
    scrolled = true; schedule();
  };
  const resize = typeof view.ResizeObserver === 'function' ? new view.ResizeObserver(entries => {
    // Activity-link pill width transitions run horizontally inside [data-worka-home-interactions]
    // without changing vertical dock clearance; ignore dock inline-only resizes so open/close never reflows per frame.
    if (entries.length && entries.every(entry => {
      if (entry.target !== dockNode) return false;
      const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height;
      const previous = observedSizes.get(entry.target);
      observedSizes.set(entry.target, { width: entry.contentRect.width, height });
      return previous !== undefined && Math.abs(height - previous.height) < .5;
    })) return;
    schedule();
  }) : undefined;
  const ignoredSubtree = '[data-worka-mascot-thought], [data-worka-mascot-bubble-skin], [data-worka-reply-fold-decoration], [data-worka-dom-stack-chrome], [data-chat-running], [data-worka-working], [data-chat-flow-kind="model-retry"], [data-composer-input], [data-composer-placeholder]';
  const observer = new view.MutationObserver(records => {
    // Passive materials, live elapsed/retry clocks, and inactive retained histories
    // have no bearing on readable Home content, seats or receipts.
    const contentChanged = records.some(record => {
      const target = record.target.nodeType === 1 ? record.target as Element : record.target.parentElement;
      if (!target || target.closest(ignoredSubtree)) return false;
      const readonlyOwner = target.closest('[data-worka-history-readonly]');
      if (readonlyOwner && (record.type !== 'attributes' || target !== readonlyOwner)) return false;
      const nodes = [...record.addedNodes, ...record.removedNodes];
      return !nodes.length || nodes.some(node => node.nodeType !== 1 || !(node as Element).matches(ignoredSubtree));
    });
    if (contentChanged) schedule();
  });
  observer.observe(html, { subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: ['data-worka-embedded', 'data-worka-mascot', 'data-worka-agent-bubbles',
      'data-worka-history-current', 'data-worka-history-readonly', 'data-worka-history-pending',
      'data-worka-bound-history', 'data-chat-node-key', 'data-chat-flow-key', 'data-chat-flow-kind', 'data-chat-turn',
      'data-chat-group-part', 'data-chat-motion', 'data-turn-process-hidden', 'hidden'],
  });
  // Geometry emissions must not become a self-scheduling loop. Only an input
  // projection, mode or owner change can retarget this presentation.
  let inputs = '';
  const unsubscribe = state.subscribe(() => {
    const value = state.getSnapshot();
    const next = JSON.stringify([value.view, value.layout, value.mascotMessagesOpen, value.mascotQuestionPending, value.historySessionId, value.chrome.mascot,
      value.chrome.agentBubbles, value.chrome.annotating, value.chrome.mascotUnread]);
    if (inputs !== next) { inputs = next; schedule(); }
  });
  const stopMetadata = state.messageMetadata.subscribe(schedule);
  const composerPaint = (event: Event) => {
    const anchor = (event as CustomEvent<MascotComposerAnchor>).detail;
    if (hostAnchor?.left === anchor.left && hostAnchor.top === anchor.top && hostAnchor.width === anchor.width) return;
    hostAnchor = anchor;
    // Host paint and bubble paint complete in one task. Content and native
    // seats stay cached; only the live anchor changes, so no flight restarts.
    const time = now();
    for (const card of cards.values()) paint(card, time);
  };
  document.addEventListener(MASCOT_COMPOSER_PAINT, composerPaint);
  const reduce = () => { if (nativeMotionPolicy.reduced(document)) { for (const card of cards.values()) card.motion?.finish(now()); flow?.finish(now()); } schedule(); };
  const stopCanvas = nativeMotionPolicy.onCanvas(document, reduce);
  preference?.addEventListener('change', reduce);
  view.addEventListener('resize', schedule);
  document.addEventListener('scroll', scroll, true);
  document.addEventListener('load', schedule, true);
  tick();
  return () => {
    disposed = true; unsubscribe(); stopMetadata(); stopCanvas();
    document.removeEventListener(MASCOT_COMPOSER_PAINT, composerPaint);
    observer.disconnect(); resize?.disconnect();
    if (frame !== undefined) view.cancelAnimationFrame(frame);
    preference?.removeEventListener('change', reduce);
    view.removeEventListener('resize', schedule); document.removeEventListener('scroll', scroll, true); document.removeEventListener('load', schedule, true);
    clear();
  };
}
