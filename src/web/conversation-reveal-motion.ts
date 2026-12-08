import type { ConversationView } from './conversation-surface/controller';
import { COMPOSER_WIDTH, MASCOT_COMPOSER_WIDTH, MASCOT_FACE_HEIGHT } from '../native-conversation-contract';
import { cssDuration, smooth, springTrajectory, trajectoryAt, unit, type MotionSample, type MotionTrajectory } from './surface-motion';

type Pose = [HTMLElement, Keyframe];
type PoseSample = { height: number; width: number; shift: number; inputInk: number; focusInk: number; mascotMix: number };
type Change = { added: HTMLElement[]; composer: boolean; links: boolean };
type HomeLinkTrack = {
  link: HTMLElement;
  wingPaper?: HTMLElement;
  copy?: HTMLElement;
  aperture?: HTMLElement;
  inner?: HTMLElement;
  detail?: HTMLElement;
  peekEmpty: boolean;
  compactShift: number;
  peekShift: number;
  compactPaperShift: number;
  peekPaperShift: number;
  compactWipeShift: number;
  peekWipeShift: number;
};

/** Stable iframe geometry. A translated clipping plane and its counter-moving
 * content reveal messages while the composer stays at its exact native seat.
 * The composer's width follows its presentation (COMPOSER_WIDTH): the material's
 * two sides (plates and faces) and the native controls translate apart or together, while
 * the native card keeps one layout width per movement, so no frame lays out or
 * scales anything. That layout only changes together with the translates that
 * hide it: at the start of a narrowing (content stays inside the shrinking box)
 * and on landing for a widening. Home keeps the outgoing layout until landing,
 * with the existing editor scrollport as its closing aperture. Its native ink
 * fades on this same clock, and its closed face retains the short input layout.
 *
 * A strip at the end side can be reserved for a control beside the composer (a
 * phone's expanded note keeps its tools there). Outside the expanded view the
 * composer narrows into the rest of the frame and its centre shifts with it; the
 * shift rides the same clock and translates as the width does.
 *
 * One movement runs on one clock. A movement from rest starts when the browser
 * first paints it, in the host and the native document alike; a retarget starts
 * from the current frame. Pieces that appear while it runs (a session switch
 * replaces native controls, the loading row comes and goes) join that clock;
 * nothing already moving restarts or waits for a commit. */
export class ConversationRevealMotion {
  private panel?: HTMLElement;
  /** The movement's tracks by element. The frame clip leads. */
  private tracks = new Map<HTMLElement, Animation>();
  private lead?: Animation;
  private finishTimer?: ReturnType<typeof setTimeout>;
  private trajectory?: MotionTrajectory;
  private widthTrajectory?: MotionTrajectory;
  private canvasWidth?: number;
  private inputTrajectory?: MotionTrajectory;
  private focusTrajectory?: MotionTrajectory;
  private mascotMixTrajectory?: MotionTrajectory;
  private started?: number;
  private state: MotionSample = { x: 0, v: 0 };
  /** Visual composer width: the distance between the material's two ends. */
  private width: MotionSample = { x: 0, v: 0 };
  /** Input ink follows the same clock as the material, rather than the native
   * presentation commit that can arrive before its host bridge message. */
  private inputInk: MotionSample = { x: 0, v: 0 };
  /** Focus controls share the reveal clock, independent of recommendation width. */
  private focusInk: MotionSample = { x: 0, v: 0 };
  /** Cross-fade between a resting/returning mascot and an ordinary composer card. */
  private mascotMix: MotionSample = { x: 0, v: 0 };
  private shiftTrajectory?: MotionTrajectory;
  /** Visual offset of the composer's centre from the frame's centre. */
  private shift: MotionSample = { x: 0, v: 0 };
  /** Pixels kept free at the frame's end side outside the expanded view (setReserve). */
  private reserve = 0;
  /** Width the native card and the loading row are laid out at during this movement. */
  private layout = 0;
  private view?: ConversationView;
  private maximum = 0;
  private peek = 0;
  private seat = 48;
  private bleed = 0;
  private overlay = 0;
  private frameWidth = 0;
  private materialHeight = MASCOT_FACE_HEIGHT;
  private duration = 520;
  private closeDuration = 380;
  private wrapper?: HTMLElement;
  private content?: HTMLElement;
  private historyHeld = false;
  private sheet = false;
  private mascot = false;
  /** Recommendations can hold the short Home editor open after hover ends.
   * Its reading surface follows the native messages, not that editor width. */
  private mascotMessagesOpen = false;
  private mascotHoverBlur = true;
  /** Intrinsic width of the visible native recommendation, including its face
   * and insets. It may widen peek, but never changes the conversation view. */
  private mascotCandidateWidth = 0;
  /** The native Home rows may remain visible above a closed composer. This is
   * clipping room only; it never opens the reading material or changes a drag's
   * logical height. Geometry comes from those same native rows. */
  private stackHeight = 0;
  private stackWidth = 0;
  private readingLayers: HTMLElement[] = [];
  private domeSolid?: HTMLElement;
  private readingBridge?: 'out' | 'solid';
  private halo?: HTMLElement;
  private localGlass?: HTMLElement;
  private sheetGlass?: HTMLElement;
  private boardGlass?: HTMLElement;
  private boardEnd?: HTMLElement;
  private materialBounds?: DOMRect;
  private frameBounds?: DOMRect;
  private mascotSurface?: HTMLElement;
  private mascotCanvases: HTMLElement[] = [];
  private mascotBlurredSolid = false;
  private canvasOwned = false;
  private faces: HTMLElement[] = [];
  private returnHeader?: HTMLElement;
  private usesPeek = false;
  private readingOpen = false;
  private lastEdgeMaskShift = NaN;
  private lastCaretPercent = -1;
  private lastComposerStyles = new WeakMap<HTMLElement, { translate?: string; opacity?: string; scale?: string; transform?: string }>();
  /** The composer's sides (plates and faces), by the end each one follows. */
  private starts: HTMLElement[] = [];
  private ends: HTMLElement[] = [];
  private carrier?: HTMLElement;
  private dock?: HTMLElement;
  private dockCompactShift = 0;
  private homeLinks: HomeLinkTrack[] = [];
  private homeLinksOpen = false;
  private homeLinksMode?: 'open' | 'peek' | 'preview';
  private peekScrollLeft?: number;
  /** The native history's own clipping edge and its counter-moving plane. The fade at the moving clip belongs to the
   * history alone: on the host's frame it would cover the composer whenever the clip sits on it. */
  private edge?: HTMLElement;
  private plane?: HTMLElement;
  private edgeTop = 0;
  private historyBottom = 0;
  private edgeFade = 36;
  /** Focus inside the messages outranks the fade: the focused control stays fully visible. */
  private contentFocused = false;
  private composer?: HTMLElement;
  private input?: HTMLElement;
  private inputContent?: HTMLElement;
  /** Space lent to short-view text by the hidden native action row. */
  private inputActionSpace = 0;
  private caret?: HTMLElement;
  private accessories: HTMLElement[] = [];
  private dockMaterials: HTMLElement[] = [];
  private nativeInert = new Map<HTMLElement, boolean>();
  /** Native and host pieces that ride the composer's start (tag side) and end (send side). */
  private leading: HTMLElement[] = [];
  private trailing: HTMLElement[] = [];
  private dragging = false;
  private dragRest: 'preview' | 'peek' = 'preview';
  private observed?: Document;
  /** The native page can replace its composer or history while a movement runs. Pick the new nodes up before that
   * frame paints, not when the host next measures, or they show one untranslated frame. */
  private nativeChanged = new MutationObserver(() => this.refreshParts());
  private lastLoadingMask = '';
  private loadingHidden(node: HTMLElement) {
    const row = node.closest<HTMLElement>('.native-conversation-loading');
    if (!row) return false;
    if (node.classList.contains('native-conversation-loading-label')) {
      return row.hasAttribute('data-tag-ready') && (row.hasAttribute('data-fading') || row.hasAttribute('data-retained-paint'));
    }
    return row.hasAttribute('data-fading') || row.hasAttribute('data-retained-paint');
  }
  private currentLoadingMask() {
    const row = this.panel?.querySelector<HTMLElement>('.native-conversation-loading');
    if (!row) return '';
    return `${row.hasAttribute('data-fading') ? 1 : 0}${row.hasAttribute('data-retained-paint') ? 1 : 0}${row.hasAttribute('data-tag-ready') ? 1 : 0}`;
  }
  refreshParts() {
    if (!this.panel) return;
    const nextPresentation = this.panel.dataset.presentation;
    if (!this.dragging && this.view && ((nextPresentation && nextPresentation !== this.view)
      || this.panel.hasAttribute('data-mascot') !== this.mascot)) return;
    const change = this.collect();
    const loadingMask = this.currentLoadingMask();
    const maskChanged = loadingMask !== this.lastLoadingMask;
    this.lastLoadingMask = loadingMask;
    if (change) this.adopt(change);
    else if (maskChanged && this.bridgingMascot()) {
      const loadingNodes = [...this.leading, ...this.trailing].filter(node => Boolean(node.closest('.native-conversation-loading')));
      if (loadingNodes.length) {
        if (!this.tracks.size || this.dragging) this.paint(this.state.x, this.width.x, loadingNodes);
        else { this.read(); this.paint(this.state.x, this.width.x, loadingNodes, false); this.animate(loadingNodes); }
      }
    }
  }
  /** Called after the composer's layout width changed, in the same task as its compensating translates. */
  onLayout?: () => void;
  /** Passive illustration consumers also need poses committed without an animation. */
  onComposerPaint?: () => void;
  /** Less motion: every state is painted at once, still keeping the native card, controls and material together. */
  still = false;
  /** The host keeps the mascot mounted while its cross-fade owns the composer. */
  onMascotBridge?: (active: boolean) => void;
  private lastBridgeActive = false;

  private elapsed() {
    const current = this.lead?.currentTime;
    if (typeof current === 'number') return current;
    return this.started === undefined ? 0 : performance.now() - this.started;
  }
  private read() {
    const elapsed = this.elapsed();
    if (this.trajectory) this.state = trajectoryAt(this.trajectory, elapsed);
    if (this.widthTrajectory) this.width = trajectoryAt(this.widthTrajectory, elapsed);
    if (this.inputTrajectory) this.inputInk = trajectoryAt(this.inputTrajectory, elapsed);
    if (this.focusTrajectory) this.focusInk = trajectoryAt(this.focusTrajectory, elapsed);
    if (this.mascotMixTrajectory) this.mascotMix = trajectoryAt(this.mascotMixTrajectory, elapsed);
    if (this.shiftTrajectory) this.shift = trajectoryAt(this.shiftTrajectory, elapsed);
    return this.state;
  }
  get closing() {
    if (!this.lead || this.view !== 'preview') return false;
    return this.read().x > 1;
  }
  height(panel: HTMLElement) {
    if (this.panel === panel) return this.read().x;
    return panel.dataset.presentation === 'expanded' ? this.measure(panel) : 0;
  }
  /** Illustration follows this same clock; no native editor or transcript is laid out per animation frame. */
  composerPose() {
    this.read();
    return { width: this.width.x, shift: this.shift.x, inputOpacity: unit(this.inputInk.x), moving: Boolean(this.lead) };
  }
  focusOpacity() {
    this.read();
    return unit(this.focusInk.x);
  }
  /** One buffer covers the entire flight, including the peak after a reversal. */
  composerCanvasWidth() {
    return this.canvasWidth;
  }
  /** Pre-write layout boxes sampled during measure(), avoiding a second forced reflow in syncReveal(). */
  composerBounds() {
    return { material: this.materialBounds, frame: this.frameBounds };
  }
  get bridging() {
    return this.bridgingMascot();
  }
  private setStyle(node: HTMLElement, key: 'translate' | 'opacity' | 'scale' | 'transform', value: string) {
    let entry = this.lastComposerStyles.get(node);
    if (!entry) { entry = {}; this.lastComposerStyles.set(node, entry); }
    if (entry[key] === value) return;
    entry[key] = value;
    node.style[key] = value;
  }
  /** Commit the composer's visual frame on the same main-thread tick as the canvas mascot, preventing compositor-vs-canvas drift. */
  paintComposerFrame() {
    this.read();
    this.syncMascotBridge();
    if (this.lead && this.composerOwnedByCanvas()) {
      const width = this.width.x, shift = this.shift.x;
      const end = (this.frameWidth - width) / 2, side = (width - this.layout) / 2;
      const closingClip = this.mascot && this.inputContent ? Math.min(0, side) * 2 : 0;
      const focusInk = unit(this.focusInk.x), mix = this.mascotMix.x;
      const bridging = this.bridgingMascot(mix);
      const actionRevealStart = .25;
      const sharedSpace = Math.max(0, this.inputActionSpace - Math.max(0, width - this.layout));
      const inputClip = closingClip - sharedSpace * smooth(unit(focusInk / actionRevealStart));
      const actionInk = this.inputActionSpace ? smooth(unit((focusInk - actionRevealStart) / (1 - actionRevealStart))) : focusInk;
      const inputOpacity = unit(this.inputInk.x), closed = 1 - inputOpacity;
      const peekWeight = Math.max(0, inputOpacity - focusInk);
      const linkCopyOpacity = String(smooth(unit((inputOpacity - .06) / .94)));
      const detailCopyOpacity = String(smooth(unit((focusInk - .06) / .94)));
      if (bridging) {
        const faceOpacity = String(unit(1 - mix));
        const materialScale = this.mascot ? (MASCOT_FACE_HEIGHT + (this.materialHeight - MASCOT_FACE_HEIGHT) * inputOpacity) / this.materialHeight : 1;
        const scaleValue = `1 ${materialScale}`;
        if (this.boardEnd) this.setStyle(this.boardEnd, 'translate', `${-2 * end}px 0px`);
        if (this.boardGlass) this.setStyle(this.boardGlass, 'translate', `${end - shift}px 0px`);
        const startTranslate = `${end + shift}px 0px`, endTranslate = `${-end + shift}px 0px`;
        for (const node of this.starts) {
          this.setStyle(node, 'translate', startTranslate);
          if (this.mascot) this.setStyle(node, 'scale', node.classList.contains('native-conversation-board-start') ? '1 1' : scaleValue);
          if (node.classList.contains('native-conversation-composer-face')) this.setStyle(node, 'opacity', faceOpacity);
        }
        for (const node of this.ends) {
          this.setStyle(node, 'translate', endTranslate);
          if (this.mascot) this.setStyle(node, 'scale', scaleValue);
          if (node.classList.contains('native-conversation-composer-face')) this.setStyle(node, 'opacity', faceOpacity);
        }
      }
      const bridgeInk = bridging ? String(smooth(unit((unit(1 - mix) - .18) / .82))) : '';
      const mascotOpacity = String(unit(mix));
      const focusOpacity = String(focusInk);
      if (bridging) {
        for (const node of this.dockMaterials) this.setStyle(node, 'opacity', this.mascot ? focusOpacity : bridgeInk);
      }
      if (this.composer) this.setStyle(this.composer, 'translate', `${shift}px 0px`);
      for (const node of this.leading) {
        const dockShift = this.homeLinksOpen && node === this.dock ? this.dockCompactShift * closed : 0;
        this.setStyle(node, 'translate', `${-side + (node === this.input ? inputClip : dockShift)}px 0px`);
        if (this.mascot && node === this.input) {
          this.setStyle(node, 'opacity', String(inputOpacity));
          const clip = this.mascotCandidateWidth > 0 ? `inset(max(0px, calc((100% - 44px) * ${1 - inputOpacity})) 0px 0px)` : 'none';
          if (node.style.clipPath !== clip) node.style.clipPath = clip;
        } else if (this.mascot && node.hasAttribute('data-worka-reference-chips')) {
          this.setStyle(node, 'opacity', focusOpacity);
        } else if (bridging && node !== this.carrier) {
          this.setStyle(node, 'opacity', this.loadingHidden(node) ? '0'
            : node === this.dock || (this.mascot && node.hasAttribute('data-worka-identity-tag')) ? mascotOpacity
            : this.mascot ? focusOpacity : bridgeInk);
        }
      }
      if (this.homeLinksOpen) {
        for (const item of this.homeLinks) {
          const wipe = item.compactWipeShift * closed + item.peekWipeShift * peekWeight;
          this.setStyle(item.link, 'transform', `translate3d(${item.compactShift * closed + item.peekShift * peekWeight}px,0,0)`);
          if (item.wingPaper) this.setStyle(item.wingPaper, 'transform', `translate3d(${item.compactPaperShift * closed + item.peekPaperShift * peekWeight}px,0,0)`);
          if (item.copy) this.setStyle(item.copy, 'opacity', item.peekEmpty ? detailCopyOpacity : linkCopyOpacity);
          if (item.detail) this.setStyle(item.detail, 'opacity', detailCopyOpacity);
          if (item.aperture) this.setStyle(item.aperture, 'transform', `translate3d(${-wipe}px,0,0)`);
          if (item.inner) this.setStyle(item.inner, 'transform', `translate3d(${wipe}px,0,0)`);
        }
      }
      const trailingTranslate = `${side}px 0px`, actionOpacity = String(actionInk);
      for (const node of this.trailing) {
        this.setStyle(node, 'translate', trailingTranslate);
        if (this.mascot) this.setStyle(node, 'opacity', this.loadingHidden(node) ? '0' : actionOpacity);
        else if (bridging) this.setStyle(node, 'opacity', this.loadingHidden(node) ? '0' : bridgeInk);
      }
      for (const node of this.accessories) this.setStyle(node, 'opacity', focusOpacity);
      if (this.inputContent) this.setStyle(this.inputContent, 'translate', `${-inputClip}px 0px`);
      if (this.caret) {
        const pct = Math.round(focusInk * 20) * 5;
        if (pct !== this.lastCaretPercent) {
          this.lastCaretPercent = pct;
          this.caret.style.caretColor = `color-mix(in srgb, currentColor ${pct}%, transparent)`;
        }
      }
      if (this.edge && !this.contentFocused && this.edgeTop <= 1 && this.panel && !this.panel.hasAttribute('data-split') && this.panel.dataset.layout !== 'window') {
        const hidden = Math.min(this.maximum, Math.max(0, this.maximum - Math.max(this.state.x, this.stackHeight)), Math.max(0, this.maximum + this.seat + this.bleed - this.overlay));
        const stackFade = this.stackHeight ? Math.min(this.edgeFade, Math.max(0, this.stackHeight + this.edgeFade - this.state.x)) : 0;
        const historyTravel = this.maximum && !this.stackHeight ? hidden * Math.max(this.maximum, this.historyBottom) / this.maximum : hidden;
        const history = Math.max(0, historyTravel - this.edgeTop - stackFade);
        const maskShift = -Math.max(0, this.edgeFade - history);
        if (Number.isNaN(this.lastEdgeMaskShift) || Math.abs(maskShift - this.lastEdgeMaskShift) > .25 || (maskShift === 0 && this.lastEdgeMaskShift !== 0)) {
          this.lastEdgeMaskShift = maskShift;
          const pos = `0px ${maskShift}px`;
          this.edge.style.setProperty('mask-position', pos);
          this.edge.style.setProperty('-webkit-mask-position', pos);
        }
      }
    }
    return { width: this.width.x, shift: this.shift.x, inputOpacity: unit(this.inputInk.x), moving: Boolean(this.lead) };
  }
  private bridgingMascot(mix = this.mascotMix.x) {
    return Boolean(this.mascotSurface) && (!this.mascot ? mix > .001 || Boolean(this.mascotMixTrajectory) : mix < .999 || Boolean(this.mascotMixTrajectory));
  }
  private syncMascotTransition(previousMascot: boolean) {
    if (previousMascot !== this.mascot) {
      if (!previousMascot && this.mascot && this.focusInk.x > .01) this.inputInk = { ...this.focusInk };
      if (this.state.x > 1) {
        if (previousMascot && !this.mascot && this.panel?.getAttribute('data-mascot-expanded-blur') !== 'false') {
          this.readingBridge = 'out';
        } else if (!previousMascot && this.mascot) {
          this.readingBridge = 'solid';
        }
      } else {
        this.readingBridge = undefined;
      }
    }
    if (this.mascot && (this.panel?.dataset.presentation ?? this.view) === 'expanded') this.readingBridge = undefined;
    if (!this.mascotSurface) this.mascotMix = { x: this.mascot ? 1 : 0, v: 0 };
  }
  private syncMascotBridge(mix = this.mascotMix.x) {
    const active = this.bridgingMascot(mix);
    if (active !== this.lastBridgeActive) {
      this.lastBridgeActive = active;
      if (!active) this.clearBridgeStyles();
      this.onMascotBridge?.(active);
    }
    if (active) {
      this.panel?.setAttribute('data-mascot-bridge', this.mascot ? 'in' : 'out');
      this.observed?.documentElement.setAttribute('data-worka-mascot-bridge', '');
      if (this.readingBridge) this.panel?.setAttribute('data-reading-bridge', this.readingBridge);
      else if (this.panel) delete this.panel.dataset.readingBridge;
      this.mascotSurface?.style.setProperty('--native-mascot-mix', String(unit(mix)));
      return;
    }
    this.readingBridge = undefined;
    this.observed?.documentElement.removeAttribute('data-worka-mascot-bridge');
    if (this.panel) {
      delete this.panel.dataset.mascotBridge;
      delete this.panel.dataset.readingBridge;
    }
    this.mascotSurface?.style.removeProperty('--native-mascot-mix');
  }
  private composerOwnedByCanvas() {
    return this.canvasOwned;
  }
  private homeLinkElements() {
    return this.homeLinks.flatMap(item => [item.link, item.wingPaper, item.copy, item.detail, item.aperture, item.inner])
      .filter((node): node is HTMLElement => Boolean(node));
  }
  private clearHomeLinkStyles() {
    for (const node of this.homeLinkElements()) {
      node.style.removeProperty('transform');
      node.style.removeProperty('opacity');
      node.style.removeProperty('will-change');
    }
  }
  private setLinksMotion(mode: 'open' | 'peek' | 'preview' | undefined) {
    if (!this.composer || !this.mascot || !mode) {
      this.homeLinksOpen = false;
      this.homeLinksMode = undefined;
      this.peekScrollLeft = undefined;
      this.dockCompactShift = 0;
      if (this.composer) delete this.composer.dataset.workaMascotLinksMotion;
      this.clearHomeLinkStyles();
      return;
    }
    if (mode === 'open') {
      if (this.homeLinksMode === 'peek') {
        this.peekScrollLeft = this.dock?.querySelector<HTMLElement>('[data-worka-home-links]')?.scrollLeft ?? 0;
      }
    } else {
      this.peekScrollLeft = undefined;
    }
    this.homeLinksMode = mode;
    if (mode === 'preview') {
      this.homeLinksOpen = false;
      this.dockCompactShift = 0;
      this.composer.dataset.workaMascotLinksMotion = 'preview';
      this.clearHomeLinkStyles();
      return;
    }
    this.homeLinksOpen = true;
    this.composer.dataset.workaMascotLinksMotion = mode;
  }
  private measureHomeLinks() {
    const rail = this.mascot && this.homeLinksOpen ? this.dock?.querySelector<HTMLElement>('[data-worka-home-links]') ?? undefined : undefined;
    const savedPeekScroll = this.peekScrollLeft;
    if (!rail || !this.dock || !this.homeLinks.length) {
      this.dockCompactShift = 0;
      for (const item of this.homeLinks) {
        item.compactShift = 0; item.peekShift = 0;
        item.compactPaperShift = 0; item.peekPaperShift = 0;
        item.compactWipeShift = 0; item.peekWipeShift = 0;
      }
      return;
    }
    const win = rail.ownerDocument.defaultView;
    const bleed = parseFloat(win?.getComputedStyle(rail).paddingLeft ?? '') || 12;
    const scrollLeft = rail.scrollLeft || 0;
    const peekScroll = savedPeekScroll ?? scrollLeft;
    const railLeft = rail.offsetLeft || 0;
    const hasInteractionCard = Boolean(this.dock.querySelector('[data-worka-home-interaction]'));
    const count = this.homeLinks.length;
    const dockRect = this.dock.getBoundingClientRect();
    const composerRect = this.composer?.getBoundingClientRect();
    const composerTx = parseFloat(this.composer?.style.translate ?? '') || 0;
    const dockTx = parseFloat(this.dock.style.translate) || 0;
    const faceCenter = 32 + (composerRect && dockRect.width > 0 && composerRect.width > 0
      ? (composerRect.left - composerTx) - (dockRect.left - dockTx) : 0);
    const firstPaper = this.homeLinks[0]!.link.querySelector<HTMLElement>('.conversation-bubble > .conversation-bubble-paper');
    const bubbleSize = firstPaper?.getBoundingClientRect().width || firstPaper?.offsetWidth || 44 * .65;
    const seat = bubbleSize;
    const step = seat / 2;
    const clusterWidth = seat + (count - 1) * step;
    this.dockCompactShift = hasInteractionCard ? 0 : Math.min(0, faceCenter - clusterWidth / 2 - bleed);
    const compactStart = hasInteractionCard
      ? (clusterWidth + 2 * bleed < 64 ? faceCenter - clusterWidth / 2 : bleed)
      : faceCenter - clusterWidth / 2 - this.dockCompactShift;
    const inPeekLayout = this.homeLinksMode === 'peek';
    let peekCursor = railLeft + bleed - peekScroll;
    this.homeLinks.forEach((item, index) => {
      const bubble = item.link.querySelector<HTMLElement>('.conversation-bubble');
      const leftPaper = bubble?.querySelector<HTMLElement>(':scope > .conversation-bubble-paper');
      const size = leftPaper?.getBoundingClientRect().width || leftPaper?.offsetWidth || bubbleSize;
      const fullWidth = Math.max(size, item.peekEmpty && inPeekLayout ? size : (bubble?.getBoundingClientRect().width || bubble?.offsetWidth || 0));
      const linkRect = item.link.getBoundingClientRect();
      const currentTx = parseFloat(item.link.style.transform.match(/translate3d\(([-\d.]+)px/)?.[1] ?? '0') || 0;
      const openLeft = dockRect.width > 0 && linkRect.width > 0
        ? linkRect.left - currentTx - dockRect.left
        : railLeft + item.link.offsetLeft - scrollLeft;
      const effectiveOpenLeft = linkRect.width > 0 || item.link.offsetWidth > 0 || index === 0 && openLeft > 0 ? openLeft : bleed + index * (140 + 12);
      let peekWidth = fullWidth;
      let peekLeft = effectiveOpenLeft;
      if (!inPeekLayout) {
        const peekSpan = bubble?.querySelector<HTMLElement>('[data-bubble-peek]');
        const copyWidth = item.copy?.getBoundingClientRect().width || item.copy?.offsetWidth || 0;
        if (item.peekEmpty) {
          peekWidth = size;
        } else if (peekSpan && item.detail && copyWidth > 0) {
          const peekTextWidth = Math.min(copyWidth, peekSpan.getBoundingClientRect().width || peekSpan.offsetWidth || 0);
          peekWidth = Math.max(size, (fullWidth - copyWidth) + peekTextWidth);
        }
        peekLeft = peekCursor;
        peekCursor += Math.max(seat, peekWidth) + 12;
      }
      item.compactShift = (compactStart + index * step) - effectiveOpenLeft;
      item.peekShift = inPeekLayout ? 0 : peekLeft - effectiveOpenLeft;
      item.compactPaperShift = item.peekEmpty && inPeekLayout ? 0 : size - fullWidth;
      item.peekPaperShift = inPeekLayout ? 0 : peekWidth - fullWidth;
      item.compactWipeShift = item.peekEmpty && inPeekLayout ? 0 : Math.max(0, fullWidth - size);
      item.peekWipeShift = inPeekLayout ? 0 : Math.max(0, fullWidth - peekWidth);
    });
  }
  private composerElements() {
    return new Set<HTMLElement>([
      this.composer, ...this.starts, ...this.ends, this.boardEnd, this.boardGlass,
      ...this.leading, ...this.homeLinkElements(), ...this.trailing, ...this.accessories, ...this.dockMaterials, this.inputContent, this.caret,
    ].filter((node): node is HTMLElement => Boolean(node)));
  }
  private measure(panel: HTMLElement) {
    const style = getComputedStyle(panel);
    const wrapper = panel.querySelector<HTMLElement>('.native-conversation-frame-wrap');
    this.seat = parseFloat(style.getPropertyValue('--native-composer-seat-height')) || 48;
    const marginBleed = wrapper ? -parseFloat(getComputedStyle(wrapper).marginBottom) : 0;
    this.bleed = Number.isFinite(marginBleed) && marginBleed > 0
      ? marginBleed : parseFloat(style.getPropertyValue('--native-frame-bleed-bottom')) || 0;
    this.maximum = Math.max(0, (wrapper?.clientHeight ?? 0) - this.seat - this.bleed);
    this.peek = Math.min(this.maximum, Math.max(0, (parseFloat(style.getPropertyValue('--native-preview-height')) || this.seat) - this.seat));
    this.overlay = parseFloat(style.getPropertyValue('--native-overlay-height')) || 0;
    this.duration = cssDuration(style, '--ui-duration-conversation', 520) || 520;
    this.closeDuration = cssDuration(style, '--ui-duration-conversation-close', 380) || 380;
    const material = panel.querySelector<HTMLElement>('.native-conversation-composer-material');
    this.materialBounds = material?.getBoundingClientRect();
    this.frameBounds = panel.querySelector<HTMLIFrameElement>('iframe')?.getBoundingClientRect();
    this.materialHeight = Math.max(MASCOT_FACE_HEIGHT, material?.clientHeight || MASCOT_FACE_HEIGHT);
    this.frameWidth = material?.clientWidth || panel.clientWidth || wrapper?.clientWidth || COMPOSER_WIDTH.expanded;
    this.mascot = panel.hasAttribute('data-mascot');
    this.mascotSurface = material?.querySelector<HTMLElement>(':scope > .native-mascot-surface') ?? undefined;
    this.mascotCanvases = Array.from(this.mascotSurface?.querySelectorAll<HTMLElement>(':scope > .mascot-body-canvas, :scope > .mascot-eyes-canvas, :scope > .mascot-sweat-canvas') ?? []);
    this.mascotBlurredSolid = panel.getAttribute('data-mascot-material') === 'solid' && panel.getAttribute('data-mascot-composer-blur') === 'true';
    this.faces = Array.from(panel.querySelectorAll<HTMLElement>('.native-conversation-composer-face[data-side]'));
    this.returnHeader = panel.querySelector<HTMLElement>('.native-conversation-header[data-home-return]:not([hidden])') ?? undefined;
    this.mascotHoverBlur = panel.getAttribute('data-mascot-hover-blur') !== 'false';
    this.mascotMessagesOpen = panel.hasAttribute('data-mascot-messages-open');
    const candidateWidth = parseFloat(style.getPropertyValue('--native-mascot-candidate-width')) || 0;
    this.mascotCandidateWidth = this.mascot && Number.isFinite(candidateWidth) && candidateWidth > 0
      ? Math.min(MASCOT_COMPOSER_WIDTH.expanded, Math.max(MASCOT_COMPOSER_WIDTH.peek, candidateWidth)) : 0;
    const stackHeight = parseFloat(style.getPropertyValue('--native-mascot-stack-height')) || 0;
    const stackWidth = parseFloat(style.getPropertyValue('--native-mascot-stack-width')) || 0;
    const stack = this.mascot && Number.isFinite(stackHeight) && Number.isFinite(stackWidth) && stackHeight > 0 && stackWidth > 0;
    this.stackHeight = stack ? Math.min(this.maximum, stackHeight) : 0;
    this.stackWidth = stack ? Math.min(this.frameWidth, stackWidth) : 0;
    panel.toggleAttribute('data-mascot-stack', this.stackHeight > 0 && this.stackWidth > 0);
    this.edgeFade = parseFloat(style.getPropertyValue('--native-edge-fade')) || 36;
    // The history's top in the frame, where the host's clip starts covering it (the frame is never transformed inside).
    this.measureHistory();
    return this.maximum;
  }
  private measureHistory() {
    const bounds = this.edge?.parentElement?.getBoundingClientRect();
    this.edgeTop = Math.max(0, bounds?.top ?? 0);
    this.historyBottom = Math.max(this.edgeTop, bounds?.bottom ?? 0);
  }
  private connect(panel: HTMLElement) {
    this.panel = panel;
    this.wrapper = panel.querySelector<HTMLElement>('.native-conversation-frame-wrap') ?? undefined;
    this.content = panel.querySelector<HTMLElement>('.native-conversation-frame-content') ?? undefined;
    this.sheet = panel.hasAttribute('data-sheet');
    this.readingLayers = Array.from(panel.querySelectorAll<HTMLElement>('.native-conversation-dome, .native-conversation-sheet-glass, .native-conversation-sheet-blur'));
    this.sheetGlass = panel.querySelector<HTMLElement>('.native-conversation-sheet-glass') ?? undefined;
    this.domeSolid = panel.querySelector<HTMLElement>('.native-conversation-dome-solid') ?? undefined;
    this.halo = panel.querySelector<HTMLElement>('.native-conversation-halo') ?? undefined;
    this.localGlass = panel.querySelector<HTMLElement>('.native-conversation-peek-glass') ?? undefined;
    this.boardGlass = panel.querySelector<HTMLElement>('.native-conversation-board-glass') ?? undefined;
    this.boardEnd = this.boardGlass?.parentElement ?? undefined;
    const sides = (side: string) => Array.from(panel.querySelectorAll<HTMLElement>(`:is(.native-conversation-composer-plate, .native-conversation-composer-face, .native-conversation-board-start)[data-side="${side}"]`));
    this.starts = sides('start'); this.ends = sides('end');
    this.carrier = panel.querySelector<HTMLElement>('.native-conversation-identity-flight') ?? undefined;
    this.measure(panel);
  }
  private target(view = this.view) {
    if (this.historyHeld) return 0;
    return view === 'expanded' ? this.maximum
      : view === 'peek' && !this.sheet && (!this.mascot || this.mascotMessagesOpen) ? this.peek : 0;
  }
  private widthTarget(view = this.view) {
    const widths = this.mascot ? MASCOT_COMPOSER_WIDTH : COMPOSER_WIDTH;
    const peek = view === 'peek' && (!this.sheet || this.mascotCandidateWidth > 0);
    const width = view === 'expanded' ? widths.expanded : peek ? this.mascotCandidateWidth || widths.peek : widths.preview;
    return Math.min(width, this.frameWidth - (view === 'expanded' ? 0 : this.reserve));
  }
  /** A centred composer that would reach into the reserved strip moves toward the start side until it clears it. */
  private shiftTarget(view = this.view) {
    return view === 'expanded' ? 0 : Math.min(0, (this.frameWidth - this.widthTarget(view)) / 2 - this.reserve);
  }
  /** Predict the leading identity's displacement using the same width and
   * reserved-space geometry as the reveal, without changing its layout. */
  seatDisplacement(view: ConversationView) {
    if (!this.panel || !this.wrapper || this.dragging) return;
    this.read();
    return this.shiftTarget(view) - this.shift.x - (this.widthTarget(view) - this.width.x) / 2;
  }
  /** Remaining displacement of the leading identity to the layout this movement settles in. */
  settledSeatShift() {
    return this.view ? this.seatDisplacement(this.view) : undefined;
  }
  private tracked() {
    return [...new Set([this.composer, ...this.leading, ...this.homeLinkElements(), ...this.trailing, ...this.accessories, ...this.dockMaterials, this.inputContent, this.caret, this.edge, this.plane])].filter((node): node is HTMLElement => Boolean(node));
  }
  /** Current native/host pieces. Session switches and native re-renders replace them, also while a movement runs.
   * Returns what changed, or nothing. */
  private collect(): Change | undefined {
    const panel = this.panel!;
    if (!this.mascot) for (const node of [...this.starts, ...this.ends]) node.style.removeProperty('scale');
    const before = this.tracked();
    const previousLinks = this.homeLinks.map(item => item.link);
    const host = (selector: string) => panel.querySelector<HTMLElement>(selector) ?? undefined;
    let native: { composer?: HTMLElement; dock?: HTMLElement; homeLinks: HomeLinkTrack[]; edge?: HTMLElement; plane?: HTMLElement; input?: HTMLElement; inputContent?: HTMLElement; caret?: HTMLElement; accessories: HTMLElement[]; dockMaterials: HTMLElement[]; leading: (HTMLElement | undefined)[]; trailing: (HTMLElement | undefined)[] } = { homeLinks: [], leading: [], trailing: [], accessories: [], dockMaterials: [] };
    try {
      const doc = panel.querySelector<HTMLIFrameElement>('iframe')?.contentDocument;
      const find = (selector: string) => doc?.querySelector<HTMLElement>(selector) ?? undefined;
      const composer = find('[data-conversation-region="composer"]');
      const dock = composer?.querySelector<HTMLElement>('[data-worka-home-interactions]') ?? undefined;
      // Link-only docks follow the face. Forms use the full, centred composer seat.
      const linkDock = dock?.querySelector('[data-worka-home-interaction]') ? undefined : dock;
      const homeLinks = this.mascot ? Array.from(dock?.querySelectorAll<HTMLElement>('[data-worka-home-links] > [data-worka-home-link]') ?? []).map((link): HomeLinkTrack => {
        const peekEmpty = Boolean(link.querySelector('.conversation-bubble[data-peek-empty]'));
        return {
          link,
          wingPaper: link.querySelector<HTMLElement>('.conversation-bubble-wing > .conversation-bubble-paper') ?? undefined,
          copy: link.querySelector<HTMLElement>('.conversation-bubble-copy') ?? undefined,
          aperture: link.querySelector<HTMLElement>('.conversation-bubble-copy-aperture') ?? undefined,
          inner: link.querySelector<HTMLElement>('.conversation-bubble-copy-inner') ?? undefined,
          detail: peekEmpty ? undefined : link.querySelector<HTMLElement>('[data-bubble-detail]') ?? undefined,
          peekEmpty,
          compactShift: 0,
          peekShift: 0,
          compactPaperShift: 0,
          peekPaperShift: 0,
          compactWipeShift: 0,
          peekWipeShift: 0,
        };
      }) : [];
      // Worker forms inside the dock can have their own input controls. They already
      // ride the dock, so only the main composer's controls need separate tracks.
      const control = (selector: string) => Array.from(composer?.querySelectorAll<HTMLElement>(selector) ?? [])
        .find(node => !dock?.contains(node));
      const input = control('[data-input-scroll]'), attachments = control('[data-composer-attachments]');
      // The attachment seat and slot are display:contents; opacity belongs to
      // their rendered rail, not to those layout-neutral wrappers.
      const attachmentRows = Array.from(attachments?.querySelectorAll<HTMLElement>(':scope > [data-slot] > *') ?? []);
      const dockMaterials = Array.from(composer?.querySelectorAll<HTMLElement>('[data-composer-dock-material]') ?? [])
        .filter(node => !dock?.contains(node));
      native = { composer, dock, homeLinks,
        edge: find('[data-worka-history-edge]'), plane: find('[data-worka-history-plane]'),
        input, inputContent: this.mascot ? input?.firstElementChild as HTMLElement | undefined : undefined,
        caret: this.mascot ? control('[data-composer-input], [contenteditable="true"], textarea') : undefined,
        accessories: this.mascot ? [control('[data-composer-options-panel]'), ...(attachmentRows.length ? attachmentRows : [attachments])].filter((node): node is HTMLElement => Boolean(node)) : [],
        dockMaterials,
        // The dock, tag, editor and reference rows share the leading edge; actions share the trailing edge.
        leading: [linkDock, ...['[data-worka-identity-tag]', '[data-worka-reference-chips]', '[data-input-scroll]'].map(control)],
        trailing: [control('[data-composer-actions]') ?? control('[data-composer-primary]')] };
    } catch { /* A navigating frame reconnects on its next geometry receipt. */ }
    const edge = native.edge && native.plane ? native.edge : undefined, plane = edge && native.plane;
    const composerChanged = native.composer !== this.composer;
    if (composerChanged && this.composer) {
      this.composer.style.removeProperty('--worka-host-composer-width');
      this.composer.style.removeProperty('--worka-host-composer-open-width');
      this.composer.style.removeProperty('--worka-host-composer-peek-width');
      delete this.composer.dataset.workaMascotMotion;
      delete this.composer.dataset.workaMascotView;
      delete this.composer.dataset.workaMascotLinksMotion;
    }
    if (edge !== this.edge) this.releaseEdge();
    this.composer = native.composer; this.dock = native.dock; this.homeLinks = native.homeLinks; this.edge = edge; this.plane = plane;
    if (this.composer && this.mascot && !this.composer.dataset.workaMascotLinksMotion) {
      this.composer.dataset.workaMascotLinksMotion = this.homeLinksMode ?? 'preview';
    }
    if (this.homeLinksOpen) this.measureHomeLinks();
    this.input = native.input; this.inputContent = native.inputContent; this.caret = native.caret; this.accessories = native.accessories; this.dockMaterials = native.dockMaterials;
    this.leading = [...native.leading, this.carrier, host('.native-conversation-loading-label'), host('.native-conversation-loading-hint')].filter((node): node is HTMLElement => Boolean(node));
    this.trailing = [...native.trailing, host('.native-conversation-loading-action')].filter((node): node is HTMLElement => Boolean(node));
    this.measureInputActionSpace();
    this.syncInert();
    const after = this.tracked();
    const added = after.filter(node => !before.includes(node)), removed = before.filter(node => !after.includes(node));
    const linksChanged = previousLinks.length !== this.homeLinks.length || this.homeLinks.some((item, index) => item.link !== previousLinks[index]);
    for (const node of removed) {
      this.tracks.get(node)?.cancel(); this.tracks.delete(node);
      for (const property of ['translate', 'transform', 'opacity', 'clip-path', 'caret-color', 'will-change']) node.style.removeProperty(property);
      this.releaseInert(node);
    }
    const doc = native.composer?.ownerDocument;
    if (doc !== this.observed) {
      this.observed?.documentElement.removeAttribute('data-worka-reveal-moving');
      this.observed?.documentElement.removeAttribute('data-worka-reading-moving');
      this.observed?.documentElement.removeAttribute('data-worka-mascot-bridge');
      this.nativeChanged.disconnect(); this.observed = doc;
      if (doc) {
        if (this.panel?.hasAttribute('data-reveal-moving')) doc.documentElement.setAttribute('data-worka-reveal-moving', '');
        if (this.panel?.hasAttribute('data-reading-moving')) doc.documentElement.setAttribute('data-worka-reading-moving', '');
        if (this.panel?.hasAttribute('data-mascot-bridge')) doc.documentElement.setAttribute('data-worka-mascot-bridge', '');
        this.nativeChanged.observe(doc.documentElement, { childList: true, subtree: true });
      }
    }
    if (edge && added.includes(edge)) this.measureHistory();
    this.paintEdge();
    return added.length || removed.length || composerChanged || linksChanged ? { added, composer: composerChanged, links: linksChanged } : undefined;
  }
  /** Pieces that appeared join the current pose, and a running movement on its own clock. */
  private adopt({ added, composer, links }: Change) {
    if (composer) this.setLayout(this.layout);
    if (this.homeLinksOpen && (composer || links)) this.measureHomeLinks();
    if (!this.tracks.size || this.dragging) this.paint(this.state.x);
    else {
      this.read();
      const targets = links && this.homeLinksOpen
        ? [...new Set([...added, ...this.homeLinkElements(), ...(this.dock ? [this.dock] : [])])]
        : added;
      this.paint(this.state.x, this.width.x, targets);
      this.animate(targets);
    }
    if (composer) this.onLayout?.();
  }
  /** The fade sits on the history's moving edge; the host's frame drops its own fade while that edge exists.
   * Split columns already carry their own scrollShadow on the native scrollport, and overlay conversations settled
   * at the top of the screen drop the fade so messages scroll cleanly off-screen. */
  private paintEdge() {
    const split = Boolean(this.panel?.hasAttribute('data-split'));
    const overlayScreenTop = this.edgeTop <= 1
      && Boolean(this.panel && !split && this.panel.dataset.layout !== 'window');
    const settledAtScreenTop = this.view === 'expanded' && !this.lead && !this.dragging && !this.historyHeld && overlayScreenTop;
    const mask = this.edge && !split && !this.contentFocused && !settledAtScreenTop ? `linear-gradient(to bottom, transparent, #000 ${this.edgeFade}px)` : '';
    this.lastEdgeMaskShift = NaN;
    if (this.edge) {
      for (const property of ['mask-image', '-webkit-mask-image']) this.edge.style.setProperty(property, mask || 'none');
      for (const property of ['mask-size', '-webkit-mask-size']) {
        if (mask && overlayScreenTop) this.edge.style.setProperty(property, `100% calc(100% + ${this.edgeFade}px)`);
        else this.edge.style.removeProperty(property);
      }
      for (const property of ['mask-repeat', '-webkit-mask-repeat']) {
        if (mask && overlayScreenTop) this.edge.style.setProperty(property, 'no-repeat');
        else this.edge.style.removeProperty(property);
      }
      if (!mask || !overlayScreenTop) {
        for (const property of ['mask-position', '-webkit-mask-position']) this.edge.style.removeProperty(property);
      }
    }
    if (!this.panel) return;
    if (this.edge) this.panel.dataset.nativeEdge = ''; else delete this.panel.dataset.nativeEdge;
  }
  private releaseEdge() {
    this.lastEdgeMaskShift = NaN;
    for (const property of ['transform', 'mask-image', '-webkit-mask-image', 'mask-size', '-webkit-mask-size', 'mask-repeat', '-webkit-mask-repeat', 'mask-position', '-webkit-mask-position', 'will-change']) this.edge?.style.removeProperty(property);
  }
  focusContent(focused: boolean) {
    if (this.contentFocused === focused) return;
    this.contentFocused = focused; this.paintEdge();
  }
  /** Lay the native card and the loading row out at `width`. Callers paint the matching translates in the same task. */
  private setLayout(width: number) {
    // The 64px face is a visible aperture, not a usable editor layout. Keeping
    // the short input's seat lets its ink fade with the shrinking material.
    // An attached Home interaction form (approval / question / plan-review)
    // needs a readable card width instead of squeezing into the 360px peek lane.
    const interactionWidth = this.composer?.querySelector('[data-worka-home-interaction]') ? COMPOSER_WIDTH.peek : 0;
    if (this.mascot) width = Math.min(this.frameWidth, Math.max(width, interactionWidth, this.mascotCandidateWidth || MASCOT_COMPOSER_WIDTH.peek));
    const changed = Math.abs(width - this.layout) > .5;
    this.layout = width;
    this.composer?.style.setProperty('--worka-host-composer-width', `${width}px`);
    if (this.composer) {
      this.composer.style.setProperty('--worka-host-composer-open-width', `${this.widthTarget('expanded')}px`);
      if (this.mascot) {
        this.composer.style.setProperty('--worka-host-composer-peek-width', `${this.widthTarget('peek')}px`);
        // Lightweight dock labels follow the target immediately; the draft's
        // retained layout below still changes only when the reveal lands.
        this.composer.dataset.workaMascotMotion = this.view ?? 'preview';
        this.composer.dataset.workaMascotLinksMotion = this.homeLinksMode ?? 'preview';
        // Height and accessory rows change only at the final layout width.
        // A multiline draft never grows at 360px and shrinks again at 1000px.
        // Narrow viewports can give both views the same width; wait for the
        // reveal to land too before returning the buttons' borrowed columns.
        if (!this.composer.dataset.workaMascotView || this.view === 'peek' && this.mascotCandidateWidth > 0 && this.composer.dataset.workaMascotView !== 'expanded'
          || this.view === 'expanded' && Math.abs(width - this.widthTarget('expanded')) < 1
          || Math.abs(this.width.x - this.widthTarget()) < .5 && Math.abs(this.state.x - this.target()) < .5)
          this.composer.dataset.workaMascotView = this.view ?? 'preview';
      } else {
        this.composer.style.removeProperty('--worka-host-composer-peek-width');
        delete this.composer.dataset.workaMascotMotion;
        delete this.composer.dataset.workaMascotView;
        delete this.composer.dataset.workaMascotLinksMotion;
      }
    }
    this.measureInputActionSpace();
    this.syncInert();
    this.panel?.style.setProperty('--native-composer-layout-width', `${width}px`);
    return changed;
  }
  private measureInputActionSpace() {
    const body = this.input?.closest<HTMLElement>('[data-composer-body]');
    const actions = this.trailing.find(node => node.hasAttribute('data-composer-actions'));
    this.inputActionSpace = this.mascot && this.inputContent && body && actions
      && this.composer?.dataset.workaMascotView !== 'expanded'
      ? actions.offsetWidth + (parseFloat(getComputedStyle(body).columnGap) || 0) : 0;
  }
  private releaseInert(node: HTMLElement) {
    const inert = this.nativeInert.get(node);
    if (inert !== undefined) { node.inert = inert; this.nativeInert.delete(node); }
  }
  private syncInert() {
    const controls = this.mascot ? [...this.trailing, ...this.accessories,
      ...this.leading.filter(node => node.hasAttribute('data-worka-reference-chips'))] : [];
    for (const node of this.nativeInert.keys()) if (!controls.includes(node)) this.releaseInert(node);
    for (const node of controls) {
      if (!this.nativeInert.has(node)) this.nativeInert.set(node, Boolean(node.inert));
      node.inert = this.nativeInert.get(node)! || this.view !== 'expanded';
    }
  }
  private currentPoseSample(height = this.state.x, width = this.width.x): PoseSample {
    return { height, width, shift: this.shift.x, inputInk: this.inputInk.x, focusInk: this.focusInk.x, mascotMix: this.mascotMix.x };
  }
  private poses(sample: PoseSample = this.currentPoseSample()): Pose[] {
    const { height, width, shift, inputInk, focusInk: focus, mascotMix: mix } = sample;
    // Springs can overshoot; the clipping plane must stay within the viewport
    // so the composer and its controls retain their full height at both ends.
    const hidden = Math.min(this.maximum, Math.max(0, this.maximum - Math.max(height, this.stackHeight)), Math.max(0, this.maximum + this.seat + this.bleed - this.overlay));
    const progress = unit(height / (this.maximum || 1));
    // A direct open/close reveals the reading surface. A local frosted
    // preview is needed only when peeking or moving through it by hand.
    const peek = this.usesPeek || this.dragging ? this.peek : 0;
    const local = peek && (!this.mascot || this.mascotHoverBlur) ? smooth(unit(height / peek)) : 0;
    const full = smooth(unit((height - peek) / (this.maximum - peek || 1)));
    // Each end sits half the width from the centre: sides from the frame's edges, controls from their layout seats.
    // Every piece is a translate, so Chromium runs them all on the same thread and they cannot drift apart.
    const end = (this.frameWidth - width) / 2, side = (width - this.layout) / 2;
    // During a Home close, keep the draft's wrapping unchanged. Its existing
    // scrollport follows the right edge and the grow plane counter-moves, so
    // the text still rides the left edge inside a narrowing aperture.
    const closingClip = this.mascot && this.inputContent ? Math.min(0, side) * 2 : 0;
    // The closed pile is fully opaque. Keep the native fade just above the
    // host's clip while that floor is holding it open; as history opens beyond
    // the pile, its ordinary fade returns on this same transform-only clock.
    const stackFade = this.stackHeight ? Math.min(this.edgeFade, Math.max(0, this.stackHeight + this.edgeFade - height)) : 0;
    // Overlay history now extends behind the absolute composer to the viewport
    // bottom. Its own edge must cover that full extent when closed, while the
    // host edge stops above the editor. Both still use this single reveal clock;
    // the counter-moving plane leaves native messages and scrolling untouched.
    // The mascot pile borrows positions outside history and keeps its own floor.
    const historyTravel = this.maximum && !this.stackHeight
      ? hidden * Math.max(this.maximum, this.historyBottom) / this.maximum : hidden;
    const history = Math.max(0, historyTravel - this.edgeTop - stackFade);
    const focusInk = unit(focus);
    const bridging = this.bridgingMascot(mix);
    const faceOpacity = unit(1 - mix);
    const bridgeInk = smooth(unit((faceOpacity - .18) / .82));
    // The short editor borrows the actions' columns. Reclaim the space before
    // revealing the actions, which stay anchored to the moving right edge.
    // Growing the card already frees some space; closingClip covers contraction.
    const actionRevealStart = .25;
    const sharedSpace = Math.max(0, this.inputActionSpace - Math.max(0, width - this.layout));
    const inputClip = closingClip - sharedSpace * smooth(unit(focusInk / actionRevealStart));
    const actionInk = this.inputActionSpace ? smooth(unit((focusInk - actionRevealStart) / (1 - actionRevealStart))) : focusInk;
    // The aperture handles the available space; ink fades with the movement
    // from its first frame, while the retained editor receives typing.
    const inputOpacity = unit(inputInk), closed = 1 - inputOpacity;
    const peekWeight = Math.max(0, inputOpacity - focusInk);
    const linkCopyOpacity = smooth(unit((inputOpacity - .06) / .94));
    const detailCopyOpacity = smooth(unit((focusInk - .06) / .94));
    // Native text keeps its final layout. The body and its text aperture grow
    // upward together, including a tall recommendation's interrupted close.
    const materialScale = this.mascot ? (MASCOT_FACE_HEIGHT + (this.materialHeight - MASCOT_FACE_HEIGHT) * inputOpacity) / this.materialHeight : 1;
    const poses: Array<[HTMLElement | undefined, Keyframe]> = [
      [this.wrapper, { transform: `translate3d(0,${hidden}px,0)` }],
      [this.content, { transform: `translate3d(0,${-hidden}px,0)` }],
      [this.edge, { transform: `translate3d(0,${history}px,0)` }],
      [this.plane, { transform: `translate3d(0,${-history}px,0)` }],
      ...this.readingLayers.map((node): [HTMLElement, Keyframe] => [node, { opacity: full }]),
      [this.domeSolid, { opacity: this.readingBridge === 'out' ? full * faceOpacity : 0 }],
      [this.returnHeader, { opacity: full }],
      [this.localGlass, { opacity: local * (1 - full) }],
      [this.boardEnd, { translate: `${-2 * end}px 0px` }],
      [this.boardGlass, { translate: `${end - shift}px 0px` }],
      ...this.starts.map((node): [HTMLElement, Keyframe] => [node, { translate: `${end + shift}px 0px`,
        ...(this.mascot ? { scale: `1 ${node.classList.contains('native-conversation-board-start') ? 1 : materialScale}` } : {}),
        ...(bridging && node.classList.contains('native-conversation-composer-face') ? { opacity: faceOpacity } : {}) }]),
      ...this.ends.map((node): [HTMLElement, Keyframe] => [node, { translate: `${-end + shift}px 0px`,
        ...(this.mascot ? { scale: `1 ${materialScale}` } : {}),
        ...(bridging && node.classList.contains('native-conversation-composer-face') ? { opacity: faceOpacity } : {}) }]),
      [this.composer, { translate: `${shift}px 0px` }],
      ...this.leading.map((node): [HTMLElement, Keyframe] => [node, { translate: `${-side + (node === this.input ? inputClip : this.homeLinksOpen && node === this.dock ? this.dockCompactShift * closed : 0)}px 0px`,
        ...(this.mascot && node === this.input ? { opacity: inputOpacity,
          clipPath: this.mascotCandidateWidth > 0 ? `inset(max(0px, calc((100% - 44px) * ${1 - inputOpacity})) 0px 0px)` : 'none' }
          : this.mascot && node.hasAttribute('data-worka-reference-chips') ? { opacity: focusInk }
          : bridging && node !== this.carrier ? { opacity: this.loadingHidden(node) ? 0
            : node === this.dock || (this.mascot && node.hasAttribute('data-worka-identity-tag')) ? unit(mix)
            : this.mascot ? focusInk : bridgeInk } : {}) }]),
      ...(this.homeLinksOpen ? this.homeLinks.flatMap((item): Array<[HTMLElement | undefined, Keyframe]> => {
        const wipe = item.compactWipeShift * closed + item.peekWipeShift * peekWeight;
        return [
          [item.link, { transform: `translate3d(${item.compactShift * closed + item.peekShift * peekWeight}px,0,0)` }],
          [item.wingPaper, { transform: `translate3d(${item.compactPaperShift * closed + item.peekPaperShift * peekWeight}px,0,0)` }],
          [item.copy, { opacity: item.peekEmpty ? detailCopyOpacity : linkCopyOpacity }],
          [item.detail, { opacity: detailCopyOpacity }],
          [item.aperture, { transform: `translate3d(${-wipe}px,0,0)` }],
          [item.inner, { transform: `translate3d(${wipe}px,0,0)` }],
        ];
      }) : []),
      ...this.trailing.map((node): [HTMLElement, Keyframe] => [node, { translate: `${side}px 0px`,
        ...(this.mascot ? { opacity: this.loadingHidden(node) ? 0 : actionInk } : bridging ? { opacity: this.loadingHidden(node) ? 0 : bridgeInk } : {}) }]),
      ...this.accessories.map((node): [HTMLElement, Keyframe] => [node, { opacity: focusInk }]),
      ...(bridging ? this.dockMaterials.map((node): [HTMLElement, Keyframe] => [node, { opacity: this.mascot ? focusInk : bridgeInk }]) : []),
      [this.inputContent, { translate: `${-inputClip}px 0px`, ...(this.inputContent === this.caret ? { caretColor: `color-mix(in srgb, currentColor ${focusInk * 100}%, transparent)` } : {}) }],
      [this.caret !== this.inputContent ? this.caret : undefined, { caretColor: `color-mix(in srgb, currentColor ${focusInk * 100}%, transparent)` }],
      [this.halo, { opacity: smooth(progress), transform: `translateX(-50%) scale(${0.86 + 0.18 * progress},${0.88 + 0.2 * progress})` }],
    ];
    return poses.filter((pose): pose is Pose => Boolean(pose[0]));
  }
  private paint(height: number, width = this.width.x, only?: HTMLElement[], notify = true) {
    this.lastCaretPercent = -1;
    this.lastComposerStyles = new WeakMap();
    this.syncMascotBridge();
    this.panel?.style.setProperty('--native-composer-shift', `${this.shift.x}px`);
    for (const [element, pose] of this.poses(this.currentPoseSample(height, width))) {
      if (only && !only.includes(element)) continue;
      for (const [key, value] of Object.entries(pose)) element.style.setProperty(key.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`), String(value));
    }
    if (notify) this.onComposerPaint?.();
  }
  /** An iframe's timeline has its own zero. Both timelines hold the same frame time, so their difference converts
   * exactly; time origins alone leave the native tracks about a millisecond behind. */
  private offset(doc: Document) {
    const host = this.panel?.ownerDocument;
    if (!host || doc === host) return 0;
    const hostNow = host.timeline?.currentTime, nativeNow = doc.timeline?.currentTime;
    return typeof hostNow === 'number' && typeof nativeNow === 'number' ? nativeNow - hostNow
      : performance.timeOrigin - (doc.defaultView?.performance.timeOrigin ?? performance.timeOrigin);
  }
  /** Tracks for the current trajectories: all of them, or only pieces that joined. A movement already on screen gives
   * them its start; otherwise they start with it, when the browser first paints them. */
  private animate(only?: HTMLElement[]) {
    const trajectory = this.trajectory, widthTrajectory = this.widthTrajectory, shiftTrajectory = this.shiftTrajectory;
    if (!trajectory || !widthTrajectory) return;
    const samples = trajectory.samples.map((sample, index) => this.poses({
      height: sample.x,
      width: widthTrajectory.samples[index]!.x,
      shift: shiftTrajectory?.samples[index]?.x ?? this.shift.x,
      inputInk: this.inputTrajectory?.samples[index]?.x ?? this.inputInk.x,
      focusInk: this.focusTrajectory?.samples[index]?.x ?? this.focusInk.x,
      mascotMix: this.mascotMixTrajectory?.samples[index]?.x ?? this.mascotMix.x,
    }));
    const start = typeof this.lead?.startTime === 'number' ? this.lead.startTime : undefined;
    const skip = this.composerOwnedByCanvas() ? this.composerElements() : undefined;
    const readingSilent = !this.panel?.hasAttribute('data-reading-moving') && this.view !== 'expanded';
    const sheetGlassActive = Boolean(this.sheetGlass?.hasAttribute('data-ready')
      && !this.panel?.ownerDocument.querySelector('.note-detail-layer:not([hidden])'));
    samples[0]!.forEach(([element], index) => {
      if (only && !only.includes(element)) return;
      // A direct open/close already paints the peek glass at zero opacity.
      if (element === this.localGlass && (!this.usesPeek || this.mascot && !this.mascotHoverBlur)) return;
      if (element === this.domeSolid && this.readingBridge !== 'out') return;
      if (readingSilent && (element === this.halo || this.readingLayers.includes(element))) return;
      this.tracks.get(element)?.cancel();
      if (sheetGlassActive && element.classList.contains('native-conversation-sheet-blur')
        || !sheetGlassActive && element === this.sheetGlass) {
        element.style.willChange = '';
        this.tracks.delete(element);
        return;
      }
      element.style.willChange = Object.keys(samples[0]![index]![1]).filter(key => ['opacity', 'transform', 'translate'].includes(key)).join(', ');
      if (skip?.has(element)) {
        this.tracks.delete(element);
        return;
      }
      const animation = element.animate(samples.map((pose, frame) => ({ offset: frame / (samples.length - 1), ...pose[index]![1] })), { duration: trajectory.duration, fill: 'both' });
      if (start !== undefined) animation.startTime = start + this.offset(element.ownerDocument);
      animation.finished.catch(() => {});
      this.tracks.set(element, animation);
    });
    if (!only && this.mascotMixTrajectory && !this.composerOwnedByCanvas()) {
      const mixSamples = this.mascotMixTrajectory.samples;
      const solidBlurOpacity = this.mascotBlurredSolid && this.panel
        ? (parseFloat(getComputedStyle(this.panel).getPropertyValue('--native-mascot-solid-blur-opacity')) || .48)
        : .48;
      for (const canvas of this.mascotCanvases) {
        this.tracks.get(canvas)?.cancel();
        canvas.style.willChange = 'opacity';
        const scale = canvas.classList.contains('mascot-body-canvas') && this.mascotBlurredSolid ? solidBlurOpacity : 1;
        const animation = canvas.animate(mixSamples.map((sample, frame) => ({
          offset: frame / (mixSamples.length - 1),
          opacity: scale * unit(sample.x),
        })), { duration: trajectory.duration, fill: 'both' });
        if (start !== undefined) animation.startTime = start + this.offset(canvas.ownerDocument);
        animation.finished.catch(() => {});
        this.tracks.set(canvas, animation);
      }
    }
  }
  move(panel: HTMLElement, view: ConversationView, animateInitial = false, historyHeld = this.historyHeld) {
    const wasHistoryHeld = this.historyHeld;
    if (this.panel !== panel) {
      this.cancel(); this.connect(panel);
      this.usesPeek = view === 'peek' && !this.sheet && (!this.mascot || this.mascotMessagesOpen);
      this.readingOpen = view === 'expanded' && !animateInitial && !historyHeld;
      this.historyHeld = historyHeld;
      this.state = { x: animateInitial ? 0 : this.target(view), v: 0 };
      this.width = { x: animateInitial ? this.widthTarget('preview') : this.widthTarget(view), v: 0 };
      this.inputInk = { x: !this.mascot || animateInitial || view === 'preview' ? 0 : 1, v: 0 };
      this.focusInk = { x: !animateInitial && view === 'expanded' ? 1 : 0, v: 0 };
      this.mascotMix = { x: this.mascot ? 1 : 0, v: 0 };
      this.shift = { x: animateInitial ? this.shiftTarget('preview') : this.shiftTarget(view), v: 0 };
      this.layout = this.width.x;
    } else {
      const previousFrameWidth = this.frameWidth, previousMaximum = this.maximum, previousSheet = this.sheet, previousMascot = this.mascot;
      const previousFloor = this.seat + this.bleed;
      const previousMessagesOpen = this.mascotMessagesOpen;
      const previousHoverBlur = this.mascotHoverBlur;
      const previousCandidateWidth = this.mascotCandidateWidth;
      const previousStackHeight = this.stackHeight, previousStackWidth = this.stackWidth;
      const wasMessagePeek = this.view === 'peek' && !previousSheet && (!previousMascot || previousMessagesOpen);
      this.sheet = panel.hasAttribute('data-sheet');
      this.collect();
      this.read();
      this.measure(panel);
      const deltaFloor = (this.seat + this.bleed) - previousFloor;
      if (this.view === 'expanded' && view === 'expanded' && !wasHistoryHeld && !historyHeld && deltaFloor !== 0 && (this.state.x > 0 || Math.abs(this.state.v) >= .1)) {
        this.state.x = Math.max(0, this.state.x - deltaFloor);
      }
      this.syncMascotTransition(previousMascot);
      this.historyHeld = historyHeld;
      const currentMessagePeek = view === 'peek' && !this.sheet && (!this.mascot || this.mascotMessagesOpen);
      const currentFull = this.usesPeek ? smooth(unit((this.state.x - this.peek) / (this.maximum - this.peek || 1))) : 1;
      // Mascot never renders .native-conversation-peek-glass; keep its reading backdrop across the full close to 0.
      const dropSilentPeekOnClose = view === 'preview' && this.mascot && currentFull > .98;
      this.usesPeek = !dropSilentPeekOnClose && (currentMessagePeek || wasMessagePeek || Boolean(this.lead) && this.usesPeek);
      if (this.view === view && previousSheet === this.sheet && previousMascot === this.mascot && previousFrameWidth === this.frameWidth && previousMaximum === this.maximum
        && previousMessagesOpen === this.mascotMessagesOpen && previousHoverBlur === this.mascotHoverBlur && previousCandidateWidth === this.mascotCandidateWidth
        && (previousStackHeight === this.stackHeight && previousStackWidth === this.stackWidth
          || Boolean(this.lead) && view === 'expanded' && this.stackHeight === 0 && this.state.x >= previousStackHeight + this.edgeFade)
        && wasHistoryHeld === historyHeld
        && (!this.still || !this.lead)) return;
    }
    this.view = view;
    if (this.mascot && view === 'expanded') this.readingBridge = undefined;
    this.play();
  }
  /** The seat flight owns the composer until landing; only history opens after it. */
  releaseHistory() {
    if (this.historyHeld && this.panel && this.view) this.move(this.panel, this.view, false, false);
  }
  /** Room at the end side for a control beside the composer. The composer moves aside (or back) on the current clock. */
  setReserve(reserve: number) {
    if (Math.abs(reserve - this.reserve) < .5) return;
    this.reserve = reserve;
    if (!this.panel) return;
    if (this.dragging) { this.shift = this.dragShift(this.state.x); this.width = this.dragWidth(this.state.x); this.paint(this.state.x); return; }
    this.read(); this.play();
  }
  /** Retarget a travelling boundary. A settled view follows its actual layout,
   * including geometry changes from native drafts and attachments. */
  refresh() {
    if (!this.panel) return;
    // When React commits a presentation switch, move() runs in a later layout effect of the same commit;
    // returning before collect()/measure() skips discarded synchronous layout flushes across both documents.
    const nextPresentation = this.panel.dataset.presentation;
    if (!this.dragging && this.view && nextPresentation && nextPresentation !== this.view) return;
    const coreGeometry = [this.maximum, this.peek, this.overlay, this.seat, this.frameWidth, this.edgeTop, this.historyBottom, this.mascot].join(',');
    const previousMaximum = this.maximum;
    const previousElapsed = this.lead ? this.elapsed() : 0;
    const previousDuration = this.trajectory?.duration;
    const previousFrameWidth = this.frameWidth;
    const previousFloor = this.seat + this.bleed;
    const previousStackHeight = this.stackHeight, previousStackWidth = this.stackWidth;
    const previousSheet = this.sheet;
    const previousMascot = this.mascot;
    const previousMessagesOpen = this.mascotMessagesOpen;
    const previousHoverBlur = this.mascotHoverBlur;
    const previousCandidateWidth = this.mascotCandidateWidth;
    const change = this.collect();
    this.sheet = this.panel.hasAttribute('data-sheet');
    this.read(); this.measure(this.panel);
    const deltaFloor = (this.seat + this.bleed) - previousFloor;
    if (!this.dragging && this.view === 'expanded' && !this.historyHeld && deltaFloor !== 0 && (this.state.x > 0 || Math.abs(this.state.v) >= .1)) {
      this.state.x = Math.max(0, this.state.x - deltaFloor);
    } else if (!this.dragging && this.lead && this.view === 'preview' && previousMaximum > 1 && this.maximum > 1 && Math.abs(this.maximum - previousMaximum) >= 2) {
      // When the soft keyboard dismisses mid-close, viewport maximum grows (e.g. 320px -> 620px).
      // Scale state proportionally so normalized progress (and dome blur opacity) stays continuous
      // and rebuild the closing clip to the new maximum so no bottom message band remains unclipped.
      const ratio = this.maximum / previousMaximum;
      this.state = { x: this.state.x * ratio, v: this.state.v * ratio };
    }
    this.syncMascotTransition(previousMascot);
    const currentMessagePeek = this.view === 'peek' && !this.sheet && (!this.mascot || this.mascotMessagesOpen);
    const wasMessagePeek = this.view === 'peek' && !previousSheet && (!previousMascot || previousMessagesOpen);
    this.usesPeek = currentMessagePeek || wasMessagePeek || Boolean(this.lead) && this.usesPeek;
    if (this.dragging) { this.width = this.dragWidth(this.state.x); this.shift = this.dragShift(this.state.x); this.setLayout(this.mascot ? this.layout : Math.min(this.layout, this.widthTarget('preview'))); this.paint(this.state.x); return; }
    const coreChanged = previousSheet !== this.sheet || coreGeometry !== [this.maximum, this.peek, this.overlay, this.seat, this.frameWidth, this.edgeTop, this.historyBottom, this.mascot].join(',');
    const stackChanged = previousStackHeight !== this.stackHeight || previousStackWidth !== this.stackWidth;
    // Clearing stack geometry once an opening reveal has already climbed above the pile floor
    // changes no remaining pose; restarting play() there would add a second full duration before landing.
    const stackClearedAboveFloor = stackChanged && !coreChanged && Boolean(this.lead) && this.view === 'expanded'
      && this.stackHeight === 0 && this.state.x >= previousStackHeight + this.edgeFade;
    if (previousMascot !== this.mascot || previousMessagesOpen !== this.mascotMessagesOpen || previousMascot && this.mascot && this.usesPeek && previousHoverBlur !== this.mascotHoverBlur || previousCandidateWidth !== this.mascotCandidateWidth) this.play();
    else if (coreChanged || stackChanged && !stackClearedAboveFloor) {
      const maximumChanged = Math.abs(this.maximum - previousMaximum) >= 2;
      const closingMinorSeatChange = Boolean(this.lead) && this.view === 'preview' && !maximumChanged && previousSheet === this.sheet && previousMascot === this.mascot && previousFrameWidth === this.frameWidth && !stackChanged;
      if (!closingMinorSeatChange) {
        const remaining = this.lead && this.view === 'preview' && maximumChanged && previousDuration !== undefined
          ? Math.max(80, previousDuration - previousElapsed)
          : undefined;
        if (this.lead) this.play(remaining); else this.settle();
      }
    }
    else if (change) this.adopt(change);
  }
  drag(panel: HTMLElement, height: number) {
    if (this.panel !== panel) { this.cancel(); this.connect(panel); this.width = { x: this.widthTarget('preview'), v: 0 }; this.shift = { x: this.shiftTarget('preview'), v: 0 }; this.layout = this.width.x; }
    if (!this.dragging) { this.read(); this.dragRest = this.mascotCandidateWidth > 0 && this.view === 'peek' ? 'peek' : 'preview'; }
    this.stop(); this.collect(); this.state = { x: height, v: 0 };
    this.width = this.dragWidth(height); this.shift = this.dragShift(height);
    this.inputInk = { x: this.mascot ? this.dragRest === 'peek' ? 1 : unit(height / (this.peek || this.maximum || 1)) : 0, v: 0 };
    this.focusInk = { x: smooth(unit((height - this.peek) / (this.maximum - this.peek || 1))), v: 0 };
    this.setLinksMotion(this.mascot ? 'open' : undefined);
    const relaid = this.setLayout(this.mascot ? this.layout : Math.min(this.layout, this.widthTarget('preview')));
    if (this.homeLinksOpen) this.measureHomeLinks();
    this.dragging = true;
    const peekFloor = this.sheet || this.mascot && !this.mascotMessagesOpen ? 0 : this.peek;
    if (height > peekFloor + .5) this.readingOpen = true;
    else if (height <= .5) this.readingOpen = false;
    this.paintEdge();
    panel.dataset.revealMotion = ''; panel.dataset.revealMoving = '';
    if (this.readingOpen) panel.dataset.readingMoving = ''; else delete panel.dataset.readingMoving;
    this.observed?.documentElement.setAttribute('data-worka-reveal-moving', '');
    this.observed?.documentElement.toggleAttribute('data-worka-reading-moving', this.readingOpen);
    this.paint(height);
    if (relaid) this.onLayout?.();
  }
  /** The sheet's width follows its height between the two presentations; the card stays at the narrower layout. */
  private dragWidth(height: number): MotionSample {
    const narrow = this.widthTarget(this.dragRest), wide = this.widthTarget('expanded');
    return { x: narrow + (wide - narrow) * unit(height / (this.maximum || 1)), v: 0 };
  }
  private dragShift(height: number): MotionSample {
    return { x: this.shiftTarget(this.dragRest) * (1 - unit(height / (this.maximum || 1))), v: 0 };
  }
  release(panel: HTMLElement, view: ConversationView, height: number, velocity: number) {
    this.usesPeek = true;
    if (this.panel !== panel) { this.cancel(); this.connect(panel); this.width = { x: this.widthTarget(view), v: 0 }; this.shift = { x: this.shiftTarget(view), v: 0 }; this.layout = this.width.x; }
    const peekFloor = this.sheet || this.mascot && !this.mascotMessagesOpen ? 0 : this.peek;
    if (view === 'expanded' || height > peekFloor + .5) this.readingOpen = true;
    this.stop(); this.state = { x: height, v: velocity }; this.view = view;
    this.dragging = false;
    this.play();
  }
  private play(overrideDuration?: number) {
    const panel = this.panel;
    if (!panel || !this.wrapper || !this.content) return;
    // A movement on screen continues from this frame. Waiting for the next commit would hold it for that long.
    const running = typeof this.lead?.startTime === 'number' ? panel.ownerDocument.timeline?.currentTime : undefined;
    const reservedWidth = this.canvasWidth ?? 0;
    this.stop();
    this.collect();
    const target = this.target(), widthTarget = this.widthTarget(), shiftTarget = this.shiftTarget(), inputTarget = this.mascot && this.view !== 'preview' ? 1 : 0;
    const focusTarget = this.view === 'expanded' ? 1 : 0;
    const mascotTarget = this.mascot ? 1 : 0;
    panel.dataset.revealMotion = '';
    // Notes narrow their layout immediately. Home lays out at the expanded width immediately on open so multiline
    // drafts grow smoothly with inputOpacity instead of snapping tall on landing, and retains the outgoing wrapping on close.
    // Lay a recommendation out at its final readable width before revealing
    // it; otherwise it first grows tall at 360px and unwraps on landing.
    // Never crush an ordinary composer to a departing 64px mascot aperture.
    const minOrdinaryLayout = this.widthTarget('preview');
    const widthAlreadyAtTarget = Math.abs(this.width.x - widthTarget) < 2 && Math.abs(this.width.v) < 25;
    const narrowLayout = this.mascot ? this.mascotCandidateWidth && this.view === 'peek' && this.composer?.dataset.workaMascotView !== 'expanded'
      ? this.widthTarget('peek') : this.layout || widthTarget
      : widthAlreadyAtTarget ? widthTarget
      : Math.min(Math.max(this.layout || widthTarget, minOrdinaryLayout), widthTarget, Math.max(this.width.x, minOrdinaryLayout));
    let relaid = false;
    const mascotSettled = !this.mascotSurface || Math.abs(this.mascotMix.x - mascotTarget) < .01 && Math.abs(this.mascotMix.v) < .1;
    const settled = Math.abs(this.state.x - target) < .01 && Math.abs(this.state.v) < .1 && Math.abs(this.width.x - widthTarget) < .01 && Math.abs(this.width.v) < .1
      && Math.abs(this.shift.x - shiftTarget) < .01 && Math.abs(this.shift.v) < .1 && Math.abs(this.inputInk.x - inputTarget) < .01 && Math.abs(this.inputInk.v) < .1
      && Math.abs(this.focusInk.x - focusTarget) < .01 && Math.abs(this.focusInk.v) < .1 && mascotSettled;
    if (settled || this.still || typeof panel.animate !== 'function') {
      this.readingOpen = this.view === 'expanded' && !this.historyHeld;
      this.setLinksMotion(this.mascot ? (this.view === 'preview' ? 'preview' : this.view === 'peek' ? 'peek' : 'open') : undefined);
      relaid = this.setLayout(narrowLayout);
      this.state = { x: target, v: 0 }; this.width = { x: widthTarget, v: 0 }; this.shift = { x: shiftTarget, v: 0 };
      this.inputInk = { x: inputTarget, v: 0 };
      this.focusInk = { x: focusTarget, v: 0 };
      this.mascotMix = { x: mascotTarget, v: 0 };
      this.clearBridgeStyles();
      relaid = this.setLayout(widthTarget) || relaid;
      if (this.homeLinksOpen) this.measureHomeLinks();
      this.paint(target);
      this.paintEdge();
      panel.style.setProperty('--native-reveal-height', `${target}px`);
      if (relaid) this.onLayout?.();
      return;
    }
    const duration = overrideDuration ?? (this.view === 'peek' ? 260 : this.view === 'preview' ? this.closeDuration : this.duration);
    const expandedLinks = this.view === 'expanded' || this.focusInk.x > .001 || Math.abs(this.focusInk.v) > .01;
    this.setLinksMotion(this.mascot ? (expandedLinks ? 'open' : 'peek') : undefined);
    relaid = this.setLayout(narrowLayout);
    if (this.homeLinksOpen) this.measureHomeLinks();
    const response = this.view === 'peek' ? .24 : this.view === 'preview' ? .3 : .36;
    this.trajectory = springTrajectory(this.state, target, duration, { response, damping: .84, overshoot: 6 });
    // The ends settle without overshoot: a box wider than its layout must not open a gap inside the card.
    this.widthTrajectory = springTrajectory(this.width, widthTarget, duration, { response, damping: 1, overshoot: 0 });
    if (this.mascot || this.mascotSurface) this.canvasWidth = this.widthTrajectory.samples.reduce((width, sample) => Math.max(width, sample.x), reservedWidth);
    this.inputTrajectory = springTrajectory(this.inputInk, inputTarget, duration, { response, damping: 1, overshoot: 0 });
    this.focusTrajectory = springTrajectory(this.focusInk, focusTarget, duration, { response, damping: 1, overshoot: 0 });
    this.mascotMixTrajectory = mascotSettled ? undefined
      : springTrajectory(this.mascotMix, mascotTarget, duration, { response: mascotTarget ? .24 : .22, damping: 1, overshoot: 0 });
    if (mascotSettled) { this.mascotMix = { x: mascotTarget, v: 0 }; this.clearBridgeStyles(); }
    this.canvasOwned = Boolean(this.mascotSurface) && (this.mascot || !mascotSettled)
      && (Math.abs(this.width.x - widthTarget) > .5 || Math.abs(this.width.v) > .1);
    // The centre moves with the width, so the start side holds still while the end side makes room.
    this.shiftTrajectory = springTrajectory(this.shift, shiftTarget, duration, { response, damping: 1, overshoot: 0 });
    // Provisional until the browser starts the lead track; browsers read that track's own clock instead.
    this.started = performance.now();
    if (this.view === 'expanded' && !this.historyHeld) this.readingOpen = true;
    const readingActive = this.readingOpen;
    if (readingActive) panel.dataset.readingMoving = ''; else delete panel.dataset.readingMoving;
    this.paint(this.state.x, this.width.x, undefined, false);
    if (relaid) this.onLayout?.();
    // From rest, every track starts pending: both documents start them on the frame that first paints them, so a long
    // commit cannot spend the start of the movement unseen.
    this.animate();
    panel.dataset.revealMoving = '';
    this.observed?.documentElement.setAttribute('data-worka-reveal-moving', '');
    this.observed?.documentElement.toggleAttribute('data-worka-reading-moving', readingActive);
    if (typeof running === 'number') for (const [element, animation] of this.tracks) animation.startTime = running + this.offset(element.ownerDocument);
    const lead = this.lead = this.tracks.get(this.wrapper)!;
    this.paintEdge();
    panel.dispatchEvent(new Event('worka-reveal-motion'));
    void lead.ready?.then(() => {
      const rawStart = lead.startTime;
      if (this.lead !== lead || typeof rawStart !== 'number') return;
      // If a heavy commit blocked BeginMainFrame after VSync, Chromium stamps pending animations
      // with the stale pre-commit VSync time; anchor fresh starts to actual ready time so the
      // opening/closing frames are never skipped unseen.
      const wallNow = performance.now();
      const timelineNow = panel.ownerDocument.timeline?.currentTime;
      const sameOrigin = typeof timelineNow !== 'number' || Math.abs(wallNow - timelineNow) < 2000;
      const start = running === undefined && sameOrigin && wallNow - rawStart > 24 && wallNow - rawStart < 2000
        ? wallNow : rawStart;
      this.started = start;
      if (start !== rawStart) lead.startTime = start;
      // A document that started its tracks on another frame joins the lead's start.
      for (const [element, animation] of this.tracks) {
        const expected = start + this.offset(element.ownerDocument);
        if (typeof animation.startTime !== 'number' || Math.abs(animation.startTime - expected) > 4) animation.startTime = expected;
      }
    }, () => {});
    const settleLead = () => {
      if (this.lead !== lead) return;
      this.state = { x: target, v: 0 }; this.width = { x: widthTarget, v: 0 }; this.shift = { x: shiftTarget, v: 0 };
      this.inputInk = { x: inputTarget, v: 0 };
      this.focusInk = { x: focusTarget, v: 0 };
      this.mascotMix = { x: mascotTarget, v: 0 };
      this.readingOpen = this.view === 'expanded' && !this.historyHeld;
      this.stop(false);
      this.clearBridgeStyles();
      this.setLinksMotion(this.mascot ? (this.view === 'preview' ? 'preview' : this.view === 'peek' ? 'peek' : 'open') : undefined);
      const relaidOnLanding = this.setLayout(widthTarget);
      if (this.homeLinksOpen) this.measureHomeLinks();
      this.paint(target);
      panel.style.setProperty('--native-reveal-height', `${target}px`);
      panel.dispatchEvent(new Event('worka-reveal-motion'));
      if (relaidOnLanding) this.onLayout?.();
    };
    void lead.finished.then(settleLead, () => {});
    this.finishTimer = setTimeout(settleLead, duration + 220);
    this.finishTimer.unref?.();
  }
  private clearBridgeStyles() {
    for (const node of this.faces) node.style.removeProperty('opacity');
    for (const node of this.mascotCanvases) node.style.removeProperty('opacity');
    for (const node of this.dockMaterials) node.style.removeProperty('opacity');
    this.domeSolid?.style.removeProperty('opacity');
    if (!this.mascot) {
      for (const node of [...this.leading, ...this.trailing]) if (node !== this.carrier) node.style.removeProperty('opacity');
    } else {
      for (const node of this.leading) {
        if (node !== this.carrier && node !== this.input && !node.hasAttribute('data-worka-reference-chips')) {
          node.style.removeProperty('opacity');
        }
      }
    }
  }
  finish() { this.settle('expanded'); }
  private settle(view = this.view, previouslyRelaid = false) {
    const wasMoving = this.tracks.size > 0;
    this.stop(false); this.view = view;
    this.readingOpen = view === 'expanded' && !this.historyHeld;
    const height = this.target(view), width = this.widthTarget(view), shift = this.shiftTarget(view);
    this.state = { x: height, v: 0 }; this.width = { x: width, v: 0 }; this.shift = { x: shift, v: 0 };
    this.inputInk = { x: this.mascot && view !== 'preview' ? 1 : 0, v: 0 };
    this.focusInk = { x: view === 'expanded' ? 1 : 0, v: 0 };
    this.mascotMix = { x: this.mascot ? 1 : 0, v: 0 };
    this.clearBridgeStyles();
    this.setLinksMotion(this.mascot ? (view === 'preview' ? 'preview' : view === 'peek' ? 'peek' : 'open') : undefined);
    const relaid = this.setLayout(width) || previouslyRelaid;
    if (this.homeLinksOpen) this.measureHomeLinks();
    this.paint(height);
    this.paintEdge();
    this.panel?.style.setProperty('--native-reveal-height', `${height}px`);
    if (wasMoving) this.panel?.dispatchEvent(new Event('worka-reveal-motion'));
    if (relaid) this.onLayout?.();
  }
  private stop(notify = true) {
    if (this.finishTimer !== undefined) { clearTimeout(this.finishTimer); this.finishTimer = undefined; }
    const wasMoving = this.tracks.size > 0;
    for (const [element, animation] of this.tracks) { animation.cancel(); element.style.willChange = ''; }
    for (const element of this.composerElements()) element.style.willChange = '';
    if (this.panel) { delete this.panel.dataset.revealMoving; delete this.panel.dataset.readingMoving; }
    this.observed?.documentElement.removeAttribute('data-worka-reveal-moving');
    this.observed?.documentElement.removeAttribute('data-worka-reading-moving');
    this.tracks = new Map(); this.lead = undefined; this.trajectory = undefined; this.widthTrajectory = undefined; this.inputTrajectory = undefined; this.focusTrajectory = undefined; this.mascotMixTrajectory = undefined; this.shiftTrajectory = undefined; this.started = undefined;
    this.canvasWidth = undefined;
    this.canvasOwned = false;
    this.lastComposerStyles = new WeakMap();
    this.paintEdge();
    if (notify && wasMoving) this.panel?.dispatchEvent(new Event('worka-reveal-motion'));
  }
  cancel(preserve = false) {
    const wasMoving = this.tracks.size > 0;
    this.read(); this.stop(!preserve);
    if (preserve) {
      this.paint(this.state.x);
      if (wasMoving) this.panel?.dispatchEvent(new Event('worka-reveal-motion'));
      return;
    }
    for (const [element] of this.poses()) { element.style.transform = ''; element.style.opacity = ''; element.style.translate = ''; element.style.scale = ''; element.style.clipPath = ''; element.style.caretColor = ''; }
    this.clearBridgeStyles();
    this.setLinksMotion(undefined);
    this.readingBridge = undefined;
    this.mascotSurface?.style.removeProperty('--native-mascot-mix');
    if (this.lastBridgeActive) { this.lastBridgeActive = false; this.onMascotBridge?.(false); }
    for (const node of this.nativeInert.keys()) this.releaseInert(node);
    this.shift = { x: 0, v: 0 };
    this.composer?.style.removeProperty('--worka-host-composer-width');
    this.composer?.style.removeProperty('--worka-host-composer-open-width');
    this.composer?.style.removeProperty('--worka-host-composer-peek-width');
    if (this.composer) { delete this.composer.dataset.workaMascotMotion; delete this.composer.dataset.workaMascotView; delete this.composer.dataset.workaMascotLinksMotion; }
    this.releaseEdge();
    if (this.panel) { delete this.panel.dataset.revealMotion; delete this.panel.dataset.readingMoving; delete this.panel.dataset.nativeEdge; delete this.panel.dataset.mascotStack; delete this.panel.dataset.mascotBridge; delete this.panel.dataset.readingBridge; this.panel.style.removeProperty('--native-reveal-height'); this.panel.style.removeProperty('--native-composer-layout-width'); this.panel.style.removeProperty('--native-composer-shift'); }
    this.observed?.documentElement.removeAttribute('data-worka-mascot-bridge');
    this.nativeChanged.disconnect(); this.observed = undefined;
    this.panel = undefined; this.view = undefined; this.composer = undefined; this.dock = undefined; this.homeLinks = []; this.dockCompactShift = 0; this.homeLinksOpen = false; this.homeLinksMode = undefined; this.peekScrollLeft = undefined; this.input = undefined; this.inputContent = undefined; this.caret = undefined; this.accessories = []; this.dockMaterials = []; this.edge = undefined; this.plane = undefined; this.leading = []; this.trailing = []; this.faces = []; this.mascotCanvases = []; this.readingLayers = []; this.sheetGlass = undefined; this.domeSolid = undefined; this.mascotSurface = undefined; this.returnHeader = undefined; this.materialBounds = undefined; this.frameBounds = undefined; this.layout = 0;
    this.inputActionSpace = 0;
    this.stackHeight = 0; this.stackWidth = 0;
    this.mascotCandidateWidth = 0;
    this.historyHeld = false;
    this.usesPeek = false; this.readingOpen = false; this.lastCaretPercent = -1; this.lastLoadingMask = '';
    this.focusInk = { x: 0, v: 0 }; this.mascotMix = { x: 0, v: 0 }; this.dragRest = 'preview';
    this.dragging = false;
  }
}

