import { memo, useLayoutEffect, useRef, type RefObject } from 'react';
import { MASCOT_COMPOSER_WIDTH, MASCOT_FACE_HEIGHT } from '../native-conversation-contract';
import type { MascotAppearance } from '../shared/mascot/appearance';
import { MASCOT_COMPOSER_PAINT, type MascotComposerAnchor } from '../shared/mascot/composer-anchor';
import { MASCOT_THOUGHT_PAINT } from '../shared/mascot/thought-exit';
import { bodyRadius } from '../shared/mascot/builtin';
import { mascotHeadGeometry } from '../shared/mascot/head';
import { MASCOT_FACE, MascotView, type MascotColorScheme, type MascotDesignResolver } from '../shared/mascot/renderer';
import { MASCOT_SWEAT_ACTIVE_MS, MASCOT_SWEAT_INTERVAL_MS } from '../shared/mascot/sweat';
import { HOME_THOUGHT_ACTIVE_MS } from '../native-client/home-session-links';
import type { ConversationRevealMotion } from './conversation-reveal-motion';
import { MASCOT_ANSWER_DURATION_MS, MASCOT_ANSWER_HOLD_MS, MASCOT_QUESTION_LOOK_UP, mascotQuestionAnswerPose } from './mascot-question-motion';

/** A small critically-underdamped spring; the face's liveliness comes from its slight overshoot. */
class FaceSpring {
  x = 0; v = 0; t = 0;
  constructor(private readonly k: number, private readonly c: number) {}
  step(h: number) {
    if (this.settled) return;
    this.v += (-this.k * (this.x - this.t) - this.c * this.v) * h; this.x += this.v * h;
    if (Math.abs(this.x - this.t) < .002 && Math.abs(this.v) < .01) { this.x = this.t; this.v = 0; }
  }
  get settled() { return this.x === this.t && this.v === 0; }
  jump(value: number) { this.x = this.t = value; this.v = 0; }
}
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const BLINK_MS = 250, POINTER_IDLE_MS = 1500, IDLE_MS = 4500, SLEEP_MS = 60_000;
/** 0..1 eyelid over one blink: a quick close, a short hold, a softer open. */
function blinkAt(elapsed: number) {
  if (elapsed < 0 || elapsed > BLINK_MS) return 0;
  if (elapsed < 70) return (elapsed / 70) ** 2;
  if (elapsed < 105) return 1;
  const t = (elapsed - 105) / 145; return 1 - t * (2 - t);
}

/** The selected thinking pose holds still, with one small adjustment per cycle. */
function thinkingAdjustment(elapsed: number) {
  const t = Math.max(0, elapsed) % 7400;
  const ease = (value: number) => value * value * (3 - 2 * value);
  if (t < 3900) return { relax: 0, wait: 3900 - t };
  if (t < 4200) return { relax: ease((t - 3900) / 300), wait: 0 };
  if (t < 5400) return { relax: 1, wait: 5400 - t };
  if (t < 5750) return { relax: 1 - ease((t - 5400) / 350), wait: 0 };
  return { relax: 0, wait: 7400 - t + 3900 };
}

/** A material behind the existing native editor. It owns no input, draft or conversation state. */
export const MascotComposerSurface = memo(function MascotComposerSurface({ appearance, resolver, colorScheme, panel, frame, motion, presentation, ready = true, attention = false, thinking = false, runningSessionCount = 0, questionPending = false, questionAnswerReceipt, stackHeight = 0, messagesOpen = false }: {
  appearance: MascotAppearance;
  /** Built-in and installed designs; packs draw in their sandbox. */
  resolver?: MascotDesignResolver;
  colorScheme: MascotColorScheme;
  panel: RefObject<HTMLElement | null>;
  frame: HTMLIFrameElement | null;
  motion: ConversationRevealMotion;
  presentation: string;
  /** Cold startup shares the resting face until the native composer is ready. */
  ready?: boolean;
  /** Visible work, unread replies or a request for input keep the face awake. */
  attention?: boolean;
  /** Home is working: the resting face tilts thoughtfully beneath its existing bubble. */
  thinking?: boolean;
  /** Actual running sessions in the current desktop resource, including background work. */
  runningSessionCount?: number;
  /** A real native question is waiting above the face. */
  questionPending?: boolean;
  /** A successful native answer receipt, never inferred from a question disappearing. */
  questionAnswerReceipt?: string;
  /** Closed unread pile height; growth means something just arrived. */
  stackHeight?: number;
  messagesOpen?: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<MascotView | null>(null);
  const face = useRef<{ repaint(): void; arrive(): void; answer(): void } | undefined>(undefined);
  const seenQuestionAnswers = useRef(new Set(questionAnswerReceipt ? [questionAnswerReceipt] : []));
  const sweating = runningSessionCount > 5;
  const latest = useRef({ appearance, colorScheme, ready, attention, thinking, sweating, questionPending, resolver, presentation, messagesOpen });
  latest.current = { appearance, colorScheme, ready, attention, thinking, sweating, questionPending, resolver, presentation, messagesOpen };
  useLayoutEffect(() => {
    const element = host.current, region = panel.current, material = element?.parentElement;
    if (!element || !region || !material) return;
    const doc = element.ownerDocument, win = doc.defaultView!;
    if (!doc.createElement('canvas').getContext?.('2d')) return;
    const createRenderer = (surface: HTMLElement) => new MascotView(surface, {
      ...latest.current.appearance, appearance: latest.current.colorScheme, faceHeight: MASCOT_FACE_HEIGHT,
      resolver: latest.current.resolver, manualSize: true, padEyes: true,
    });
    const renderer = createRenderer(element);
    view.current = renderer;
    let request = 0, disposed = false, nativeDocument: Document | undefined, last = 0;
    let frameSurface: HTMLDivElement | undefined, frameRenderer: MascotView | undefined;
    let nativeMutation: MutationObserver | undefined;
    let pointer: { x: number; y: number } | undefined, pointerAt = -Infinity, typingAt = -Infinity, glance = { x: 0, y: 0 };
    let blinkStart = -Infinity, blinkTimer = 0, glanceTimer = 0, ambientTimer = 0, sleepTimer = 0;
    let secondBlinkTimer = 0, arrivalBlinkTimer = 0;
    let sleeping = !latest.current.ready, activeAt = win.performance.now(), ambientTime = 0;
    let thinkingAt: number | undefined, answeredAt: number | undefined, sweatAt: number | undefined;
    let relay: { target: HTMLElement; x: number; until: number } | undefined;
    let exitThought = 0;
    let expandedInFrame = latest.current.presentation === 'expanded';
    let height = material.clientHeight || MASCOT_FACE_HEIGHT;
    let peakReserveWidth = Math.min(MASCOT_COMPOSER_WIDTH.expanded, material.clientWidth || MASCOT_COMPOSER_WIDTH.expanded);
    let peakReserveHeight = height;
    let cachedBounds: DOMRect | undefined, cachedNativeOffset: DOMRect | undefined, cachedCardBounds: { width: number; height: number } | undefined, wasMovingPose = false, wasKeyboardMoving = false;
    let lastInFrame: boolean | undefined;
    let lastAnchorLeft = NaN, lastAnchorTop = NaN, lastAnchorWidth = NaN, cachedSolidBlur = NaN;
    const appliedStyles = new WeakMap<HTMLElement, Record<string, string>>();
    const applySurfaceStyles = (node: HTMLElement, widthPx: string, heightPx: string, radiusPx: string, translateVal: string, rotateVal: string, transformVal: string) => {
      let prev = appliedStyles.get(node);
      if (!prev) { prev = {}; appliedStyles.set(node, prev); }
      if (prev.width !== widthPx) { prev.width = widthPx; node.style.width = widthPx; }
      if (prev.height !== heightPx) { prev.height = heightPx; node.style.height = heightPx; }
      if (prev.radius !== radiusPx) { prev.radius = radiusPx; node.style.setProperty('--ui-radius-composer', radiusPx); }
      if (prev.translate !== translateVal) { prev.translate = translateVal; node.style.translate = translateVal; }
      if (prev.rotate !== rotateVal) { prev.rotate = rotateVal; node.style.rotate = rotateVal; }
      if (prev.transform !== transformVal) { prev.transform = transformVal; node.style.transform = transformVal; }
    };
    const invalidateLayoutCache = () => { cachedBounds = undefined; cachedNativeOffset = undefined; cachedCardBounds = undefined; cachedSolidBlur = NaN; };
    const gx = new FaceSpring(360, 21), gy = new FaceSpring(360, 21), near = new FaceSpring(200, 22);
    const headX = new FaceSpring(160, 25), headY = new FaceSpring(160, 25);
    const surprise = new FaceSpring(320, 14), hop = new FaceSpring(520, 17), lean = new FaceSpring(160, 16);
    const eyelid = new FaceSpring(180, 26);
    const ponder = new FaceSpring(180, 26);
    const awaiting = new FaceSpring(180, 26);
    const relayFace = new FaceSpring(180, 26);
    const settledCardHeight = new FaceSpring(420, 41);
    let settledHeightInit = false;
    eyelid.jump(sleeping ? 1 : 0);
    const springs = [gx, gy, near, headX, headY, surprise, hop, lean, eyelid, ponder, awaiting, relayFace, settledCardHeight];
    const now = () => win.performance.now();
    const reduced = () => motion.still || Boolean(win.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
    const lively = () => !disposed && !doc.hidden && !sleeping && !reduced();
    const stopIdleTimers = () => {
      win.clearTimeout(blinkTimer); blinkTimer = 0;
      win.clearTimeout(glanceTimer); glanceTimer = 0;
      win.clearTimeout(ambientTimer); ambientTimer = 0;
      win.clearTimeout(secondBlinkTimer); secondBlinkTimer = 0;
      win.clearTimeout(arrivalBlinkTimer); arrivalBlinkTimer = 0;
    };
    const syncSleep = () => {
      if (disposed) return;
      const state = latest.current, time = now();
      const occupied = exitThought > 0 || state.thinking || state.sweating || state.questionPending || state.attention || state.messagesOpen || state.presentation !== 'preview'
        || region.hasAttribute('data-composer-focused') || motion.composerPose().moving;
      if (occupied || !state.ready) activeAt = time;
      const next = !state.ready || !occupied && time - activeAt >= SLEEP_MS;
      if (next !== sleeping) {
        sleeping = next;
        if (sleeping) {
          answeredAt = undefined;
          stopIdleTimers(); blinkStart = -Infinity; pointer = undefined;
          glance = { x: 0, y: 0 };
        }
      }
      element.toggleAttribute('data-sleeping', sleeping);
      frameSurface?.toggleAttribute('data-sleeping', sleeping);
      if (disposed || doc.hidden || occupied || sleeping) {
        win.clearTimeout(sleepTimer); sleepTimer = 0;
      } else if (!sleepTimer) {
        sleepTimer = win.setTimeout(() => { sleepTimer = 0; syncSleep(); schedule(); }, Math.max(0, activeAt + SLEEP_MS - time));
      }
    };
    const activity = () => { activeAt = now(); syncSleep(); schedule(); };
    const destroyFrameSurface = () => {
      frameRenderer?.destroy(); frameRenderer = undefined;
      frameSurface?.remove(); frameSurface = undefined;
      lastInFrame = undefined;
      nativeDocument?.documentElement?.removeAttribute('data-worka-mascot-in-frame');
      element.removeAttribute('data-shadow-only');
    };
    const syncFrameAttrs = () => {
      if (!frameSurface || !frameRenderer) return;
      const { appearance: app, colorScheme: scheme, resolver: res } = latest.current;
      if (res) frameRenderer.setResolver(res);
      frameRenderer.setBody(app.bodyId).setEyes(app.eyesId).setAppearance(scheme);
      frameSurface.dataset.mascotBody = app.bodyId;
      frameSurface.dataset.mascotMaterial = frameRenderer.getPalette().material;
      frameSurface.dataset.mascotComposerBlur = app.composerBlur === false ? 'false' : 'true';
      frameSurface.toggleAttribute('data-composer-focused', region.hasAttribute('data-composer-focused'));
      frameSurface.toggleAttribute('data-sleeping', sleeping);
      const accent = region.style.getPropertyValue('--note-accent') || win.getComputedStyle(region).getPropertyValue('--note-accent');
      if (accent) frameSurface.style.setProperty('--note-accent', accent.trim());
    };
    const ensureFrameSurface = () => {
      ensureNativeBinding();
      if (!nativeDocument || !region.hasAttribute('data-mascot')) { destroyFrameSurface(); return; }
      const card = nativeDocument.querySelector<HTMLElement>('[data-composer-card]');
      if (!card) { destroyFrameSurface(); return; }
      if (frameSurface?.parentElement === card) return;
      destroyFrameSurface();
      if (!nativeDocument.createElement('canvas').getContext?.('2d')) return;
      const node = nativeDocument.createElement('div');
      node.className = 'native-mascot-surface';
      node.dataset.inFrame = '';
      node.setAttribute('aria-hidden', 'true');
      node.style.visibility = 'hidden';
      card.prepend(node);
      frameSurface = node;
      frameRenderer = createRenderer(node);
      syncFrameAttrs();
    };
    const showInFrame = (moving: boolean) => {
      if (latest.current.presentation === 'expanded') expandedInFrame = true;
      else if (!moving && motion.height(region) <= .5) expandedInFrame = false;
      return region.hasAttribute('data-mascot') && expandedInFrame
        && !region.hasAttribute('data-mascot-bridge')
        && !latest.current.questionPending && answeredAt === undefined
        && !region.hasAttribute('data-split') && !region.hasAttribute('data-seat-flight') && !region.hasAttribute('data-seat-switching')
        && Boolean(frameSurface && nativeDocument?.body?.contains(frameSurface));
    };
    const syncVisibility = (inFrame: boolean) => {
      if (lastInFrame === inFrame) return;
      lastInFrame = inFrame;
      if (frameSurface) frameSurface.style.visibility = inFrame ? 'visible' : 'hidden';
      nativeDocument?.documentElement?.toggleAttribute('data-worka-mascot-in-frame', inFrame);
      element.toggleAttribute('data-shadow-only', inFrame);
    };
    const paint = () => {
      request = 0;
      if (disposed || doc.hidden) return;
      win.clearTimeout(ambientTimer); ambientTimer = 0;
      const time = now(), dt = Math.min(.05, last ? (time - last) / 1000 : 0); last = time;
      const still = reduced(), working = latest.current.thinking;
      const busy = latest.current.sweating && !sleeping;
      if (!busy || still) sweatAt = undefined;
      else sweatAt ??= time;
      // Both surfaces share this clock, so reveal/skin changes never restart a burst.
      const sweatTime = busy ? still ? 280 : time - sweatAt! : undefined;
      const sweatPhase = sweatTime === undefined || still ? undefined : sweatTime % MASCOT_SWEAT_INTERVAL_MS;
      if (answeredAt !== undefined && time - answeredAt >= MASCOT_ANSWER_DURATION_MS) {
        for (const spring of [gx, gy, headX, headY]) spring.jump(0);
        answeredAt = undefined;
      }
      if (still || sleeping) answeredAt = undefined;
      ensureFrameSurface();
      const previewPose = motion.composerPose();
      const inFrame = showInFrame(previewPose.moving);
      const keyboardMoving = region.hasAttribute('data-keyboard-moving');
      if (wasKeyboardMoving && !keyboardMoving) invalidateLayoutCache();
      wasKeyboardMoving = keyboardMoving;
      // Reuse geometry measured before reveal or keyboard translation during flight;
      // refresh once settled or resized so keyboard slides never force cross-document reflows.
      const motionBounds = previewPose.moving && !keyboardMoving ? motion.composerBounds?.() : undefined;
      if (motionBounds?.material) {
        cachedBounds = motionBounds.material;
        if (motionBounds.frame) cachedNativeOffset = motionBounds.frame;
      }
      if ((!previewPose.moving && !keyboardMoving) || !cachedBounds) {
        cachedBounds = material.getBoundingClientRect();
        cachedNativeOffset = nativeDocument ? frame?.getBoundingClientRect() : undefined;
      } else if (nativeDocument && !cachedNativeOffset) {
        cachedNativeOffset = frame?.getBoundingClientRect();
      }
      wasMovingPose = previewPose.moving;
      const bounds = cachedBounds;
      const nativeOffset = nativeDocument ? cachedNativeOffset : undefined;
      if (inFrame && !previewPose.moving && (!keyboardMoving || !cachedCardBounds)) {
        const rect = frameSurface?.parentElement?.getBoundingClientRect();
        cachedCardBounds = rect && rect.width > 0 && rect.height > 0 ? { width: rect.width, height: rect.height } : undefined;
      }
      const cardBounds = inFrame && !previewPose.moving ? cachedCardBounds : undefined;
      const pose = motion.paintComposerFrame ? motion.paintComposerFrame() : previewPose;
      if (pose.moving) activeAt = time;
      const width = pose.width || MASCOT_COMPOSER_WIDTH.preview;
      const visibleHeight = MASCOT_FACE_HEIGHT + (height - MASCOT_FACE_HEIGHT) * pose.inputOpacity;
      const faceX = bounds.left + (bounds.width - width) / 2 + pose.shift + MASCOT_FACE.width / 2;
      const faceAtTop = true;
      const faceY = bounds.bottom - (visibleHeight - MASCOT_FACE.height / 2);
      const answerElapsed = answeredAt === undefined ? 0 : time - answeredAt;
      const answerPose = answeredAt === undefined ? undefined : mascotQuestionAnswerPose(answerElapsed);
      const questionFace = latest.current.questionPending && !sleeping && !answerPose;
      const showThinkingBubble = working && !sleeping && latest.current.presentation !== 'expanded';
      const rest = clamp((120 - width) / (120 - MASCOT_COMPOSER_WIDTH.preview), 0, 1);
      const exitAmount = still || sleeping || questionFace || answerPose || latest.current.presentation === 'expanded' ? 0 : exitThought * rest;
      const eyeResidual = (1 - rest * .18) * (1 - exitAmount);
      if (working && !sleeping && thinkingAt === undefined) thinkingAt = time;
      if ((!working || sleeping) && ponder.settled && ponder.x === 0) thinkingAt = undefined;
      const thought = thinkingAdjustment(still ? 0 : time - (thinkingAt ?? time));
      // A question/receipt leads; otherwise interaction takes precedence over thought.
      let tx = 0, ty = 0, closeness = 0;
      const distance = pointer ? Math.hypot(pointer.x - faceX, pointer.y - faceY) : Infinity;
      const idle = time - pointerAt >= POINTER_IDLE_MS;
      const typing = time - typingAt <= IDLE_MS;
      const tracking = !still && !sleeping && !questionFace && !answerPose && pointer && (!idle || typing);
      // Retain the last thought in the quiet interval, rather than dropping the
      // eyes to centre every time a chip lands. Input and receipts still win.
      const relayPose = !still && !sleeping && relay && relay.target.isConnected
        && relay.target.matches('[data-worka-thought-relay][data-status="running"]')
        && !nativeDocument?.documentElement?.hasAttribute('data-worka-mascot-pile') ? relay : undefined;
      if (!relayPose) relay = undefined;
      const followingThought = Boolean(relayPose && !questionFace && !answerPose && !tracking && !typing && !exitAmount);
      const movingThought = followingThought && time < relayPose!.until;
      const thoughtLift = movingThought ? Math.sin(Math.PI * clamp(1 - (relayPose!.until - time) / HOME_THOUGHT_ACTIVE_MS, 0, 1)) ** 2 : 0;
      const thinkingFace = showThinkingBubble && rest > 0 && !questionFace && !answerPose && !tracking && !followingThought && (still || !typing);
      if (sleeping) { /* centred */ }
      else if (answerPose) { ty = answerPose.gazeY / eyeResidual; }
      else if (questionFace) { ty = MASCOT_QUESTION_LOOK_UP.gazeY / eyeResidual; }
      else if (tracking) {
        // tracking already establishes that a pointer exists.
        const point = pointer!;
        const dx = point.x - faceX, dy = point.y - faceY;
        // Each direction can reach its full pose even when the face sits near
        // the viewport's bottom edge. Native-frame coordinates are already in host space.
        tx = clamp(dx / Math.max(1, (dx < 0 ? faceX : win.innerWidth - faceX) - 12), -1, 1);
        ty = clamp(dy / Math.max(1, (dy < 0 ? faceY : win.innerHeight - faceY) - 12), -1, 1);
        if (!idle) closeness = clamp(1 - distance / 150, 0, 1);
      } else if (!still && typing) {
        tx = .55; ty = .05;
      } else if (followingThought) {
        tx = relayPose!.x * (.78 + .22 * thoughtLift);
        ty = -.60 - .34 * thoughtLift;
      } else if (thinkingFace) {
        tx = .04; ty = -.14;
      } else if (!still) ({ x: tx, y: ty } = glance);
      gx.t = tx; gy.t = ty; near.t = closeness;
      headX.t = thinkingFace || questionFace || answerPose || still ? 0 : tx;
      headY.t = answerPose ? answerPose.pitch : thinkingFace || questionFace || still ? 0 : ty;
      eyelid.t = sleeping ? 1 : 0;
      ponder.t = thinkingFace ? 1 : 0;
      awaiting.t = questionFace ? 1 : 0;
      relayFace.t = followingThought ? 1 : 0;
      lean.t = still || thinkingFace || questionFace || answerPose ? 0 : tx * rest;
      // The authored receipt curve already includes easing. Sampling it through
      // another spring would soften the two nods and extend their accepted timing.
      if (answerPose) for (const spring of [gx, gy, headX, headY, near, lean, ponder, awaiting, relayFace]) spring.jump(spring.t);
      if (still) for (const spring of springs) spring.jump(spring.t);
      else { const steps = Math.max(1, Math.ceil(dt * 240)); for (let i = 0; i < steps; i++) for (const spring of springs) spring.step(dt / steps); }
      const head = { x: clamp(headX.x, -1, 1) * rest * (1 - exitAmount), y: clamp(headY.x, -1, 1) * rest * (1 - exitAmount) };
      const { yaw, pitch } = mascotHeadGeometry(head);
      const relayAmount = clamp(relayFace.x, 0, 1);
      // Follow the gaze with the same smoothed head/body pose, adding a tiny
      // upward lift only to the compact mascot. A wide editor stays anchored.
      const bodyY = hop.x - 1.8 * relayAmount * clamp(-head.y, 0, 1);
      const eyeHeadWeight = Math.max(rest, .4 * relayAmount) * (1 - exitAmount);
      const eyeHead = { x: clamp(headX.x, -1, 1) * eyeHeadWeight, y: clamp(headY.x, -1, 1) * eyeHeadWeight };
      const thinkingAmount = clamp(ponder.x, 0, 1) * rest * (1 - exitAmount);
      // Centre the thought roll on the face (32, height - 26), inside the
      // existing centering/head-follow transform rather than rotating that offset.
      const thoughtPivot = MASCOT_FACE.width / 2 - width / 2;
      const thoughtTransform = thinkingAmount || exitAmount ? ` translate(${thoughtPivot - 1.2 * thinkingAmount}px, ${-26 + .3 * thinkingAmount}px) rotate(${(-8.5 + .65 * thought.relax) * thinkingAmount - 8 * exitAmount}deg)${exitAmount ? ` scale(${1 - .025 * exitAmount}, ${1 + .035 * exitAmount})` : ''} translate(${-thoughtPivot}px, 26px)` : '';
      const answerTransform = answerPose ? ` translate(${thoughtPivot}px, ${-26 + answerPose.headY * rest}px) perspective(420px) rotateX(${pitch}deg) scale(${1 + (answerPose.scaleX - 1) * rest}, ${1 + (answerPose.scaleY - 1) * rest}) translate(${-thoughtPivot}px, 26px)` : '';
      const radius = `${bodyRadius(width, visibleHeight)}px`;
      const hostWidthPx = `${width}px`, hostHeightPx = `${visibleHeight}px`;
      const hostTranslate = `${pose.shift}px ${bodyY}px`, hostRotate = `${lean.x * 4 * (1 - exitAmount)}deg`;
      const hostTransform = answerPose ? `translateX(-50%)${answerTransform}`
        : `translateX(-50%) perspective(420px) rotateY(${yaw}deg) rotateX(${pitch}deg)${thoughtTransform}`;
      applySurfaceStyles(element, hostWidthPx, hostHeightPx, radius, hostTranslate, hostRotate, hostTransform);
      if (nativeDocument && nativeOffset) {
        const anchorLeft = bounds.left + (bounds.width - width) / 2 + pose.shift - nativeOffset.left;
        const anchorTop = bounds.bottom - visibleHeight + bodyY - nativeOffset.top;
        if (anchorLeft !== lastAnchorLeft || anchorTop !== lastAnchorTop || width !== lastAnchorWidth) {
          lastAnchorLeft = anchorLeft; lastAnchorTop = anchorTop; lastAnchorWidth = width;
          const anchor: MascotComposerAnchor = { left: anchorLeft, top: anchorTop, width };
          // The bubbles borrow this frame's anchor directly; another rAF or a
          // spring aimed at the moving face would leave them trailing behind it.
          nativeDocument.dispatchEvent(new CustomEvent(MASCOT_COMPOSER_PAINT, { detail: anchor }));
        }
      }
      if (!inFrame || pose.moving || still) {
        settledCardHeight.jump(visibleHeight);
        settledHeightInit = inFrame;
      } else {
        const targetCardHeight = cardBounds?.height || visibleHeight;
        if (!settledHeightInit) {
          settledCardHeight.jump(targetCardHeight);
          settledHeightInit = true;
        } else {
          settledCardHeight.t = targetCardHeight;
          settledCardHeight.step(dt);
        }
      }
      const blinking = !answerPose && !exitAmount && time - blinkStart < BLINK_MS;
      const movingFace = Boolean(pose.moving || blinking || (answerPose && answerElapsed >= MASCOT_ANSWER_HOLD_MS)
        || movingThought || (thinkingFace && !still && thought.wait === 0) || springs.some(spring => !spring.settled));
      const movingSweat = sweatPhase !== undefined && sweatPhase < MASCOT_SWEAT_ACTIVE_MS;
      // A local sweat-only frame must not promote ambient skins/pack workers to display refresh rate.
      if (!sleeping && !still && (!movingSweat || movingFace || time - ambientTime >= 66)) ambientTime = time;
      const frameState = {
        faceAtTop,
        // The renderer curves only the eye layer, so a wide composer can keep
        // the full nod while its enclosing body remains flat.
        head: answerPose ? { x: 0, y: answerPose.pitch } : eyeHead,
        thought: exitAmount || undefined,
        expression: thinkingAmount || awaiting.x || answerPose || exitAmount || relayAmount ? {
          x: .8 * thinkingAmount - 3 * exitAmount,
          y: -.6 * thinkingAmount - 6 * exitAmount - relayAmount * (2.6 + 1.4 * clamp(-gy.x, 0, 1)) + MASCOT_QUESTION_LOOK_UP.eyesY * awaiting.x + (answerPose?.eyesY ?? 0),
          rotate: (5.2 - .3 * thought.relax) * thinkingAmount + 2 * exitAmount,
          scaleY: 1 - (.13 - .02 * thought.relax) * thinkingAmount + (answerPose ? answerPose.eyeScaleY - 1 : 0),
        } : undefined,
        gaze: { x: gx.x * eyeResidual, y: gy.x * eyeResidual, vx: gx.v * eyeResidual, vy: gy.v * eyeResidual, near: near.x, surprise: surprise.x },
        blink: Math.max(eyelid.x, still || answerPose ? 0 : blinkAt(time - blinkStart) * (1 - exitAmount)), time: still ? 0 : ambientTime,
        sweatTime,
      };
      const reserveWidth = motion.composerCanvasWidth();
      peakReserveWidth = Math.max(peakReserveWidth, width, reserveWidth ?? 0, Math.min(MASCOT_COMPOSER_WIDTH.expanded, bounds.width || MASCOT_COMPOSER_WIDTH.expanded));
      peakReserveHeight = Math.max(peakReserveHeight, visibleHeight, height);
      const reserve = { width: peakReserveWidth, height: peakReserveHeight };
      if (inFrame && frameSurface && frameRenderer) {
        const fw = pose.moving ? width : cardBounds?.width || width;
        const fh = pose.moving ? visibleHeight : still ? (cardBounds?.height || visibleHeight) : settledCardHeight.x;
        const has3dHead = pose.moving && (Boolean(answerPose) || Boolean(thoughtTransform) || Math.abs(yaw) >= .001 || Math.abs(pitch) >= .001);
        const settled = !pose.moving && !has3dHead && Math.abs(hop.x) < .005 && Boolean(cardBounds && Math.abs(fw - cardBounds.width) < .5);
        frameSurface.toggleAttribute('data-settled', settled);
        const bodyCanvas = frameSurface.querySelector<HTMLElement>(':scope > .mascot-body-canvas');
        if (bodyCanvas) {
          if (pose.moving && latest.current.appearance.composerBlur !== false && frameRenderer.getPalette().material === 'solid') {
            if (Number.isNaN(cachedSolidBlur)) {
              cachedSolidBlur = parseFloat(win.getComputedStyle(region).getPropertyValue('--native-mascot-solid-blur-opacity')) || .48;
            }
            const focusOpacity = motion.focusOpacity ? motion.focusOpacity() : 1;
            bodyCanvas.style.opacity = String(cachedSolidBlur + (1 - cachedSolidBlur) * focusOpacity);
          } else if (bodyCanvas.style.opacity) {
            bodyCanvas.style.removeProperty('opacity');
          }
        }
        applySurfaceStyles(
          frameSurface,
          `${fw}px`,
          `${fh}px`,
          pose.moving ? radius : `${bodyRadius(fw, fh)}px`,
          pose.moving ? hostTranslate : Math.abs(hop.x) >= .005 ? `0px ${hop.x}px` : 'none',
          pose.moving ? hostRotate : 'none',
          has3dHead ? hostTransform : settled ? 'none' : 'translateX(-50%)',
        );
        frameRenderer.renderFrame({ ...frameState, width: fw, height: fh, reserve });
      } else {
        renderer.renderFrame({ ...frameState, width, height: visibleHeight, reserve });
      }
      syncVisibility(inFrame);
      if (movingFace || movingSweat) {
        if (!request) request = win.requestAnimationFrame(paint);
      } else {
        last = 0;
        // One sparse timer owns ambient paint, held question/receipt poses,
        // thought adjustments, sweat bursts and the pointer/typing idle deadline.
        let wait = renderer.ambient && lively() ? 66 : Infinity;
        if (sweatPhase !== undefined) wait = Math.min(wait, MASCOT_SWEAT_INTERVAL_MS - sweatPhase);
        if (thinkingFace && !still) wait = Math.min(wait, thought.wait);
        if (answerPose) wait = Math.min(wait, MASCOT_ANSWER_HOLD_MS - answerElapsed);
        if (lively() && tracking && !typing) wait = Math.min(wait, pointerAt + POINTER_IDLE_MS - time);
        if (lively() && typing) wait = Math.min(wait, typingAt + IDLE_MS - time + 1);
        if (Number.isFinite(wait)) ambientTimer = win.setTimeout(schedule, Math.max(1, wait));
      }
    };
    // Blinks and idle glances are sparse timeouts; between them nothing runs.
    const planBlink = () => {
      win.clearTimeout(blinkTimer); blinkTimer = 0;
      if (!lively()) return;
      blinkTimer = win.setTimeout(() => {
        blinkTimer = 0;
        if (!lively()) return;
        blinkStart = now(); schedule();
        // About one blink in five is a double blink.
        if (Math.random() < .2) secondBlinkTimer = win.setTimeout(() => { secondBlinkTimer = 0; if (lively()) { blinkStart = now(); schedule(); } }, 260);
        planBlink();
      }, 2200 + Math.random() * 3400);
    };
    const planGlance = () => {
      win.clearTimeout(glanceTimer); glanceTimer = 0;
      if (!lively()) return;
      const wait = Math.max(0, Math.max(pointerAt, typingAt) + IDLE_MS - now());
      glanceTimer = win.setTimeout(() => {
        glanceTimer = 0;
        if (!lively()) return;
        if (now() - Math.max(pointerAt, typingAt) >= IDLE_MS) { glance = { x: (Math.random() * 2 - 1) * .75, y: (Math.random() * 2 - 1) * .5 - .1 }; schedule(); }
        planGlance();
      }, wait + 900 + Math.random() * 1600);
    };
    const ensureTimers = () => {
      if (!blinkTimer && lively()) planBlink();
      if (!glanceTimer && lively()) planGlance();
    };
    const schedule = () => {
      if (disposed || doc.hidden) return;
      ensureTimers();
      if (!request) {
        if (!last) last = now();
        request = win.requestAnimationFrame(paint);
      }
    };
    const syncReveal = () => {
      if (disposed || doc.hidden) return;
      syncSleep();
      ensureTimers();
      if (request) { win.cancelAnimationFrame(request); request = 0; }
      paint();
    };
    const handleRevealMotion = () => {
      if (motion.composerPose().moving) syncReveal();
    };
    face.current = {
      repaint() { ensureFrameSurface(); syncFrameAttrs(); syncVisibility(showInFrame(motion.composerPose().moving)); activity(); },
      arrive() {
        activity();
        if (!lively() || latest.current.questionPending || answeredAt !== undefined) return;
        hop.v -= 150; surprise.v += 4;
        win.clearTimeout(arrivalBlinkTimer);
        arrivalBlinkTimer = win.setTimeout(() => { arrivalBlinkTimer = 0; if (lively()) { blinkStart = now(); schedule(); } }, 240);
      },
      answer() {
        activity();
        if (!lively()) return;
        answeredAt = now(); blinkStart = -Infinity;
        pointer = undefined; pointerAt = typingAt = -Infinity; glance = { x: 0, y: 0 };
        hop.jump(0); surprise.jump(0);
        syncVisibility(false);
        schedule();
      },
    };
    const previousPaint = motion.onComposerPaint;
    const composerPaint = () => {
      previousPaint?.();
      syncSleep();
      if (motion.still) pointer = undefined;
      if (motion.composerPose().moving) {
        syncReveal();
        return;
      }
      ensureFrameSurface();
      syncVisibility(showInFrame(false));
      schedule();
    };
    motion.onComposerPaint = composerPaint;
    const move = (event: PointerEvent) => {
      if (event.pointerType === 'touch' || reduced() && !sleeping) return;
      const pose = motion.composerPose();
      const bounds = cachedBounds ?? material.getBoundingClientRect();
      const offset = event.currentTarget === nativeDocument ? (cachedNativeOffset ?? frame?.getBoundingClientRect()) : undefined;
      const point = { x: event.clientX + (offset?.left ?? 0), y: event.clientY + (offset?.top ?? 0) };
      const faceX = bounds.left + (bounds.width - pose.width) / 2 + pose.shift + MASCOT_FACE.width / 2;
      const visibleHeight = MASCOT_FACE_HEIGHT + (height - MASCOT_FACE_HEIGHT) * pose.inputOpacity;
      const faceY = bounds.bottom - (visibleHeight - MASCOT_FACE.height / 2);
      if (Math.hypot(point.x - faceX, point.y - faceY) < 150) activity();
      if (sleeping || reduced()) return;
      pointer = point;
      pointerAt = now();
      schedule(); planGlance();
    };
    const type = (event: Event) => {
      const keyEvent = event as KeyboardEvent;
      if ('key' in event && (keyEvent.metaKey || keyEvent.ctrlKey || keyEvent.altKey || keyEvent.key === 'Escape' || keyEvent.key === 'Tab')) return;
      const target = event.target as HTMLElement | null;
      if (!target || target.nodeType !== 1 || !(target.isContentEditable || target.tagName === 'TEXTAREA' || target.tagName === 'INPUT')) return;
      activity();
      if (reduced()) return;
      typingAt = now();
      schedule(); planGlance();
    };
    const reset = () => { pointer = undefined; schedule(); };
    // The same CSS animation that lifts the thought supplies the gaze cue.
    // No second looping clock or per-frame scan of the native document.
    const thoughtRelay = (event: AnimationEvent) => {
      if (event.animationName !== 'home-thought-lift') return;
      const target = event.target as HTMLElement | null;
      if (!target || target.nodeType !== 1) return;
      if (event.type === 'animationcancel') {
        if (relay?.target === target) { relay = undefined; schedule(); }
        return;
      }
      if (!lively() || !target.matches('[data-worka-thought-relay][data-status="running"]')) return;
      const remaining = HOME_THOUGHT_ACTIVE_MS - (event.type === 'animationstart' ? event.elapsedTime * 1000 : 0);
      if (remaining <= 0) return; // Initial negative-delay events in the quiet portion.
      const rail = target.parentElement;
      if (!rail) return;
      const peers = [...rail.querySelectorAll(':scope > [data-worka-thought-relay][data-status="running"]')];
      const index = peers.indexOf(target);
      if (index < 0) return;
      const bounds = target.getBoundingClientRect(), clip = rail.getBoundingClientRect();
      if (bounds.right <= clip.left || bounds.left >= clip.right) return;
      relay = { target, x: peers.length === 1 ? 0 : .48 * (2 * index / (peers.length - 1) - 1), until: now() + remaining };
      schedule();
    };
    const thoughtPaint = (event: Event) => {
      const amount = (event as CustomEvent<number>).detail;
      const next = reduced() || !Number.isFinite(amount) ? 0 : clamp(amount, 0, 1);
      if (exitThought === next) return;
      exitThought = next;
      // Native message motion is the sole clock; the existing owner paints
      // its latest sample, without a second animation or React state update.
      if (next > 0) activity(); else schedule();
    };
    function observeNativeTree() {
      if (nativeMutation || !nativeDocument?.documentElement) return;
      const NativeObserver = nativeDocument.defaultView?.MutationObserver ?? win.MutationObserver;
      if (!NativeObserver) return;
      nativeMutation = new NativeObserver(() => {
        if (relay && (!relay.target.isConnected || !relay.target.matches('[data-worka-thought-relay][data-status="running"]')
          || nativeDocument?.documentElement.hasAttribute('data-worka-mascot-pile'))) {
          relay = undefined; schedule();
        } else if (!frameSurface || !nativeDocument?.contains(frameSurface)) schedule();
      });
      nativeMutation.observe(nativeDocument.documentElement, { childList: true, subtree: true, attributes: true,
        attributeFilter: ['data-status', 'data-worka-thought-relay', 'data-worka-mascot-pile'] });
    }
    function bindNative() {
      nativeMutation?.disconnect(); nativeMutation = undefined;
      nativeDocument?.removeEventListener('pointermove', move);
      nativeDocument?.removeEventListener('keydown', type, true);
      nativeDocument?.removeEventListener('input', type, true);
      nativeDocument?.removeEventListener('pointerdown', activity, true);
      nativeDocument?.removeEventListener('focusin', activity);
      nativeDocument?.removeEventListener('animationstart', thoughtRelay);
      nativeDocument?.removeEventListener('animationiteration', thoughtRelay);
      nativeDocument?.removeEventListener('animationcancel', thoughtRelay);
      nativeDocument?.removeEventListener(MASCOT_THOUGHT_PAINT, thoughtPaint);
      destroyFrameSurface();
      nativeDocument = undefined; relay = undefined;
      exitThought = 0;
      lastAnchorLeft = lastAnchorTop = lastAnchorWidth = NaN;
      invalidateLayoutCache();
      try { nativeDocument = frame?.contentDocument ?? undefined; } catch { /* A navigating frame binds on load. */ }
      nativeDocument?.addEventListener('pointermove', move, { passive: true });
      nativeDocument?.addEventListener('keydown', type, true);
      nativeDocument?.addEventListener('input', type, true);
      nativeDocument?.addEventListener('pointerdown', activity, true);
      nativeDocument?.addEventListener('focusin', activity);
      nativeDocument?.addEventListener('animationstart', thoughtRelay);
      nativeDocument?.addEventListener('animationiteration', thoughtRelay);
      nativeDocument?.addEventListener('animationcancel', thoughtRelay);
      nativeDocument?.addEventListener(MASCOT_THOUGHT_PAINT, thoughtPaint);
      observeNativeTree();
    }
    function ensureNativeBinding() {
      let liveDocument: Document | undefined;
      try { liveDocument = frame?.contentDocument ?? undefined; } catch { liveDocument = undefined; }
      if (liveDocument !== nativeDocument) bindNative();
      else observeNativeTree();
    }
    const nativeLoaded = () => { bindNative(); schedule(); };
    const visibility = () => {
      if (doc.hidden) {
        if (request) win.cancelAnimationFrame(request);
        request = 0; pointer = undefined; answeredAt = undefined; sweatAt = undefined; relay = undefined; exitThought = 0;
        stopIdleTimers();
        win.clearTimeout(sleepTimer); sleepTimer = 0;
      } else { activity(); }
    };
    // A preference change may keep the same static pose, so clear an old gaze too.
    const reducedMotion = win.matchMedia?.('(prefers-reduced-motion: reduce)');
    const preference = () => { if (reduced()) exitThought = 0; reset(); planBlink(); planGlance(); };
    reducedMotion?.addEventListener('change', preference);
    const regionMutation = new MutationObserver(records => {
      ensureFrameSurface();
      syncFrameAttrs();
      syncVisibility(showInFrame(motion.composerPose().moving));
      if (records.some(record => record.attributeName === 'data-composer-focused')) activity();
      if (records.some(record => record.attributeName === 'data-mascot-candidate' || record.attributeName === 'data-presentation')) schedule();
    });
    regionMutation.observe(region, { attributes: true, attributeFilter: ['data-mascot', 'data-mascot-bridge', 'data-mascot-candidate', 'data-composer-focused', 'data-presentation', 'data-split', 'data-seat-flight', 'data-seat-switching', 'style'] });
    const observer = new ResizeObserver(() => { invalidateLayoutCache(); height = material.clientHeight || MASCOT_FACE_HEIGHT; schedule(); });
    observer.observe(material);
    doc.addEventListener('pointermove', move, { passive: true });
    doc.addEventListener('pointerleave', reset);
    doc.addEventListener('visibilitychange', visibility);
    win.addEventListener('blur', reset);
    win.addEventListener('resize', invalidateLayoutCache);
    win.visualViewport?.addEventListener('resize', invalidateLayoutCache);
    region.addEventListener('worka-reveal-motion', handleRevealMotion);
    region.addEventListener('pointerdown', activity, true);
    region.addEventListener('focusin', activity);
    region.addEventListener('keydown', type, true);
    region.addEventListener('input', type, true);
    frame?.addEventListener('load', nativeLoaded);
    bindNative();
    syncSleep();
    paint();
    planBlink(); planGlance();
    return () => {
      disposed = true;
      if (request) win.cancelAnimationFrame(request);
      stopIdleTimers(); win.clearTimeout(sleepTimer);
      regionMutation.disconnect();
      nativeMutation?.disconnect();
      observer.disconnect();
      nativeDocument?.removeEventListener('pointermove', move);
      nativeDocument?.removeEventListener('keydown', type, true);
      nativeDocument?.removeEventListener('input', type, true);
      nativeDocument?.removeEventListener('pointerdown', activity, true);
      nativeDocument?.removeEventListener('focusin', activity);
      nativeDocument?.removeEventListener('animationstart', thoughtRelay);
      nativeDocument?.removeEventListener('animationiteration', thoughtRelay);
      nativeDocument?.removeEventListener('animationcancel', thoughtRelay);
      nativeDocument?.removeEventListener(MASCOT_THOUGHT_PAINT, thoughtPaint);
      doc.removeEventListener('pointermove', move);
      doc.removeEventListener('pointerleave', reset);
      doc.removeEventListener('visibilitychange', visibility);
      win.removeEventListener('blur', reset);
      win.removeEventListener('resize', invalidateLayoutCache);
      win.visualViewport?.removeEventListener('resize', invalidateLayoutCache);
      region.removeEventListener('worka-reveal-motion', handleRevealMotion);
      region.removeEventListener('pointerdown', activity, true);
      region.removeEventListener('focusin', activity);
      region.removeEventListener('keydown', type, true);
      region.removeEventListener('input', type, true);
      reducedMotion?.removeEventListener('change', preference);
      frame?.removeEventListener('load', nativeLoaded);
      if (motion.onComposerPaint === composerPaint) motion.onComposerPaint = previousPaint;
      destroyFrameSurface();
      view.current = null;
      face.current = undefined;
      renderer.destroy();
    };
  }, [panel, frame, motion]);
  useLayoutEffect(() => {
    if (resolver) view.current?.setResolver(resolver);
    view.current?.setBody(appearance.bodyId).setEyes(appearance.eyesId).setAppearance(colorScheme);
    face.current?.repaint();
  }, [appearance.bodyId, appearance.eyesId, appearance.composerBlur, colorScheme, resolver]);
  useLayoutEffect(() => { face.current?.repaint(); }, [presentation, ready, attention, thinking, sweating, questionPending, messagesOpen]);
  useLayoutEffect(() => {
    if (!questionAnswerReceipt || seenQuestionAnswers.current.has(questionAnswerReceipt)) return;
    seenQuestionAnswers.current.add(questionAnswerReceipt);
    face.current?.answer();
  }, [questionAnswerReceipt]);
  const previousStack = useRef(stackHeight);
  const returningFromOpen = useRef(messagesOpen || presentation === 'expanded');
  useLayoutEffect(() => {
    const region = panel.current;
    if (!region) return;
    const update = () => { if (!motion.composerPose().moving && !messagesOpen && presentation !== 'expanded') returningFromOpen.current = false; };
    region.addEventListener('worka-reveal-motion', update);
    return () => region.removeEventListener('worka-reveal-motion', update);
  }, [panel, motion, messagesOpen, presentation]);
  useLayoutEffect(() => {
    if (messagesOpen || presentation === 'expanded') {
      returningFromOpen.current = true;
      previousStack.current = Math.max(previousStack.current, stackHeight);
      return;
    }
    if (returningFromOpen.current) {
      // Returning an already-present thinking/unread stack during close is not a new arrival.
      if (motion.composerPose().moving || thinking && previousStack.current === 0) {
        previousStack.current = Math.max(previousStack.current, stackHeight);
        if (!motion.composerPose().moving) returningFromOpen.current = false;
        return;
      }
      returningFromOpen.current = false;
    }
    if (stackHeight > previousStack.current + 1) face.current?.arrive();
    previousStack.current = stackHeight;
  }, [stackHeight, messagesOpen, presentation, motion, thinking]);
  return <div ref={host} className="native-mascot-surface" data-loading={!ready || undefined} aria-hidden="true">
    <span className="native-mascot-loading">
      <span className="native-mascot-loading-wheel">
        {Array.from({ length: 12 }, (_, index) => <span key={index} style={{ transform: `rotate(${index * 30}deg)`, opacity: .12 + index * .08 }} />)}
      </span>
    </span>
  </div>;
});


