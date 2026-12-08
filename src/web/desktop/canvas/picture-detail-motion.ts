import type { DetailMotion, DetailMotionOptions } from '../context';
import { IFRAME_BRIDGE_VERSION } from '@dsh-workbench/runtime/internal';
import { notePullPose, type NotePullPose } from '../../note-surface-motion';
import { motionTime, springTrajectory, trajectoryAt, type MotionTrajectory } from '../../surface-motion';
import { rectOf, type Rect } from './scene';

const OPEN_DURATION = 340;
const CLOSE_DURATION = 290;
const OPEN_EASING = 'cubic-bezier(0.24, 0.9, 0.28, 1)';
const CLOSE_EASING = 'cubic-bezier(0.26, 0.08, 0.22, 1)';
const PLANE_STEPS = 24;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

const HOST_VIEW = '[data-note-host-presentation="expanded"],[data-note-host-presentation="saved"],.runtime-note-error';
const readable = (shell: HTMLElement, plane?: HTMLElement | null) =>
  (shell.dataset.mode === 'expanded' && shell.dataset.measuredMode === 'expanded' && shell.dataset.contentReady === 'expanded')
  || Boolean(plane?.querySelector(HOST_VIEW));

type TrackSpec = { element: HTMLElement; keyframes: Keyframe[] };

/**
 * A 4-corner pure-`translate3d` rounded aperture reveals the fixed-size detail page above the canvas board at 120 fps
 * on Chromium's Viz GPU compositor (zero `clip-path` PaintWorklet rasterization, zero logo fallback, zero handoff flash),
 * while the clipped content glides subtly along the travel direction into its settled seat.
 */
export class PictureDetailMotion implements DetailMotion {
  private open = false;
  private closed?: () => void;
  private movement?: { lead: Animation; tracks: Animation[]; key: string; opening: boolean };
  private pull?: {
    shell?: HTMLElement;
    plane?: HTMLElement;
    modalSurface?: HTMLElement;
    toolbar?: HTMLElement;
    originBadge?: HTMLElement;
    backdrop?: HTMLElement;
    width: number;
    height: number;
    centerX: number;
    offset: number;
    origin: number;
    velocity: number;
    driftX: number;
    originDriftX: number;
    startOffsetX: number;
    hasStartX: boolean;
    rebound?: { started: number; fromOffset: number; fromDriftX: number; fromStartOffsetX: number; trajectory: MotionTrajectory; settled?: () => void };
  };
  private pullFrame = 0;
  private dim?: Animation;
  private paper?: HTMLElement;
  private previewFrame?: HTMLIFrameElement;
  private previewTimer?: ReturnType<typeof setTimeout>;
  private observed?: HTMLElement;
  private readonly changed = () => this.measure();
  private readonly resize = new ResizeObserver(() => this.measure());
  private readonly changes = new MutationObserver(() => this.measure());

  constructor(private readonly id: string,
    private readonly layer: HTMLElement, private readonly shell: () => HTMLElement | undefined,
    private readonly options: DetailMotionOptions, private readonly preview: (target: Rect) => string | undefined,
    private readonly onVisibility?: (open: boolean) => void) {
    layer.ownerDocument.defaultView?.addEventListener('blur', this.onWindowBlur);
  }

  // An autofocus inside another document blurs the parent window, even when
  // its iframe is out of the tab order.
  private readonly onWindowBlur = () => queueMicrotask(() => {
    const shell = this.shell();
    if (shell?.ariaHidden === 'true') this.returnFocus(shell);
  });

  private returnFocus(shell: HTMLElement) {
    if (shell.contains(shell.ownerDocument.activeElement)) {
      this.layer.querySelector<HTMLElement>('[data-note-return]')?.focus({ preventScroll: true });
    }
  }

  // Keep an isolated iframe in the browser's hit-test tree during the reveal.
  // Native inert on its host also disables input routing to the child process.
  // A shield above the page takes pointer input; Tab and assistive technology
  // skip the hidden page until it lands. Host-only content can use native inert.
  private detailInput(shell: HTMLElement, enabled: boolean) {
    const frame = shell.querySelector<HTMLIFrameElement>('.note-frontend-live iframe');
    if (!enabled) this.returnFocus(shell);
    shell.ariaHidden = enabled ? null : 'true';
    shell.inert = !enabled && !frame;
    if (frame && shell.dataset.mode === 'expanded') {
      if (enabled) frame.removeAttribute('tabindex');
      else frame.tabIndex = -1;
    }
  }

  private observeShell(shell: HTMLElement) {
    if (this.observed === shell) return;
    this.observed?.removeEventListener('worka-detail-preview-change', this.changed);
    this.observed = shell;
    shell.addEventListener('worka-detail-preview-change', this.changed);
    this.changes.disconnect();
    this.changes.observe(shell, { attributes: true, subtree: true, childList: true,
      attributeFilter: ['data-mode', 'data-measured-mode', 'data-content-ready', 'data-presentation-ready'] });
  }

  private anchor() {
    return this.layer.ownerDocument.querySelector<HTMLElement>(`.note-card-anchor[data-note-id="${CSS.escape(this.id)}"]`);
  }

  private card() {
    const rect = this.anchor()?.getBoundingClientRect();
    return rect?.width && rect.height ? rectOf(rect) : undefined;
  }

  private syncPaper(shell: HTMLElement, plane: HTMLElement, target: Rect) {
    const painted = Boolean(plane.querySelector(HOST_VIEW))
      || shell.dataset.presentationReady === 'expanded' && readable(shell, plane);
    if (!painted && this.paper?.parentElement !== plane) {
      this.paper?.remove();
      const paper = this.paper = plane.ownerDocument.createElement('div');
      paper.className = 'note-picture-paper';
      paper.setAttribute('aria-hidden', 'true');
      const preview = this.preview(target);
      if (preview) paper.style.backgroundImage = `url("${preview}")`;
      else {
        const title = this.layer.querySelector('.widget-modal-title')?.cloneNode(true) as HTMLElement | undefined;
        if (title) { title.className = 'note-expand-identity'; paper.append(title); }
      }
      plane.append(paper);
    }
    // Input may be ready before a compositor paint. Leave the separate
    // backing in place until a matching receipt, then fade it off the page.
    this.paper?.toggleAttribute('data-painted', painted);
  }

  private capturePreview(start: boolean) {
    clearTimeout(this.previewTimer); this.previewTimer = undefined;
    if (!start) {
      const frame = this.previewFrame ?? this.shell()?.querySelector<HTMLIFrameElement>('.note-frontend-live iframe');
      if (!frame) return;
      const token = new URL(frame.src).searchParams.get('frontendGeneration');
      if (token) frame.contentWindow?.postMessage({ bridge: 'dsh-workbench-parent', version: IFRAME_BRIDGE_VERSION,
        token, kind: 'detail-preview-pause' }, '*');
      this.previewFrame = undefined;
      return;
    }
    if (this.layer.ownerDocument.querySelector('.native-seat-card, .native-conversation-popover:is([data-reveal-moving], [data-arriving], [data-dragging])')) {
      this.previewTimer = setTimeout(() => {
        this.previewTimer = undefined;
        if (this.open && !this.movement) this.capturePreview(true);
      }, 220);
      return;
    }
    const frame = this.shell()?.querySelector<HTMLIFrameElement>('.note-frontend-live iframe');
    if (!frame || this.previewFrame === frame) return;
    const token = new URL(frame.src).searchParams.get('frontendGeneration');
    if (!token) return;
    frame.contentWindow?.postMessage({ bridge: 'dsh-workbench-parent', version: IFRAME_BRIDGE_VERSION,
      token, kind: 'detail-preview-start' }, '*');
    this.previewFrame = frame;
  }

  private finish() {
    if (!this.open) {
      // Cancelling a finished fade restores the scrim's opaque base style.
      // Hide both planes before releasing it; React's presented=false commit
      // can follow the animation callback on a later frame.
      this.layer.hidden = true;
      const backdrop = this.layer.previousElementSibling;
      if (backdrop?.classList.contains('note-detail-backdrop')) (backdrop as HTMLElement).hidden = true;
    }
    if (this.movement) {
      for (const track of this.movement.tracks) track.cancel();
      this.movement = undefined;
    }
    delete this.layer.dataset.pictureMoving;
    delete this.layer.dataset.pictureClosing;
    if (this.open) this.layer.dataset.pictureSettled = '';
    else delete this.layer.dataset.pictureSettled;
    const shell = this.shell();
    if (shell) {
      delete shell.dataset.picturePinned;
      shell.style.removeProperty('--picture-span-w');
      shell.style.removeProperty('--picture-span-h');
      shell.style.removeProperty('--picture-paper');
      if (!this.open) {
        delete shell.dataset.pictureVisible;
        this.detailInput(shell, true);
      } else {
        const plane = shell.querySelector<HTMLElement>('.note-frontend-content');
        const live = readable(shell, plane);
        this.detailInput(shell, live);
        if (live && shell.hasAttribute('data-picture-visible')) {
          this.capturePreview(true);
        }
      }
    }
    if (!this.open) {
      this.paper?.remove(); this.paper = undefined;
      this.onVisibility?.(false);
      const close = this.closed; this.closed = undefined;
      this.dim?.cancel();
      this.dim = undefined;
      close?.();
    }
  }

  private buildSpecs(shell: HTMLElement, plane: HTMLElement, target: Rect, card: Rect, opening: boolean, closePull?: NotePullPose): TrackSpec[] {
    const W = target.width, H = target.height;
    const cw = card.width, ch = card.height;
    const tx = target.x, ty = target.y;
    const cx = card.x, cy = card.y;
    const spanW = Math.ceil(Math.max(W, cw)), spanH = Math.ceil(Math.max(H, ch));
    shell.style.setProperty('--picture-span-w', `${spanW}px`);
    shell.style.setProperty('--picture-span-h', `${spanH}px`);
    const cardColor = this.anchor()?.dataset.cardColor;
    if (cardColor) shell.style.setProperty('--picture-paper', cardColor);

    const startW = !opening && closePull ? W * closePull.scaleX : W;
    const startH = !opening && closePull ? H * closePull.scaleY : H;
    const startDx = !opening && closePull ? (W - startW) / 2 + closePull.tx : 0;
    const startDy = !opening && closePull ? (H - startH) / 2 + closePull.ty : 0;

    // Expressive curved directional follow + subtle 0.90 -> 1.0 GPU depth scale (zero iframe layout reflow):
    // content sweeps in from the card's direction on a faster-settling curve `(1 - p)^1.65` with gentle zoom.
    const deltaX = (cx + cw / 2) - (tx + W / 2);
    const deltaY = (cy + ch / 2) - (ty + H / 2);
    const maxDriftX = Math.min(240, W * 0.26), maxDriftY = Math.min(160, H * 0.22);
    const drift0X = clamp(deltaX * 0.42, -maxDriftX, maxDriftX);
    const drift0Y = clamp(deltaY * 0.42, -maxDriftY, maxDriftY);

    const tl = shell.querySelector<HTMLElement>('.note-picture-aperture[data-corner="tl"]');
    const br = shell.querySelector<HTMLElement>('.note-picture-aperture[data-corner="br"]');
    const tr = shell.querySelector<HTMLElement>('.note-picture-aperture[data-corner="tr"]');
    const bl = shell.querySelector<HTMLElement>('.note-picture-aperture[data-corner="bl"]');
    const shadow = shell.querySelector<HTMLElement>('.note-picture-shadow');

    const planeFrames: Keyframe[] = Array.from({ length: PLANE_STEPS + 1 }, (_, index) => {
      const offset = index / PLANE_STEPS;
      const p = opening ? offset : 1 - offset;
      const remain = 1 - p;
      const curve = opening ? Math.pow(remain, 1.65) : Math.pow(remain, 1.35);
      const baseScaleX = !opening && closePull ? closePull.scaleX : 1;
      const baseScaleY = !opening && closePull ? closePull.scaleY : 1;
      const scaleShrink = 0.10 * Math.pow(remain, 1.45);
      const sx = Math.max(0.2, baseScaleX - scaleShrink);
      const sy = Math.max(0.2, baseScaleY - scaleShrink);
      const hasAperture = Boolean(tl && br && tr && bl);
      const baseX = hasAperture ? (tx - cx) * remain : 0;
      const baseY = hasAperture ? (ty - cy + spanH - ch) * remain + (spanH - startH) * p : 0;
      const px = baseX + drift0X * curve;
      const py = baseY + drift0Y * curve;
      const opacity = clamp((p - .58) / .32, 0, 1);
      const genie = !opening && closePull && closePull.progress > 0
        ? ` perspective(${closePull.perspective}px) rotateX(${Math.round(closePull.tiltX * p * 1000) / 1000}deg) skewX(${Math.round(closePull.skewX * p * 1000) / 1000}deg)`
        : '';
      const scalePart = !opening && closePull && closePull.progress > 0 ? `scale(${sx}, ${sy})` : `scale(${1 - scaleShrink})`;
      return { offset, transform: `translate3d(${px}px, ${py}px, 0) ${scalePart}${genie}`, opacity };
    });

    const pair = (cardFrame: Keyframe, targetFrame: Keyframe) => opening ? [cardFrame, targetFrame] : [targetFrame, cardFrame];
    const tlFrames: Keyframe[] = opening
      ? [
          { offset: 0, transform: `translate3d(${cx - tx}px, ${cy - ty}px, 0)`, opacity: 0 },
          { offset: 0.24, transform: `translate3d(${(cx - tx) * 0.76}px, ${(cy - ty) * 0.76}px, 0)`, opacity: 1 },
          { offset: 1, transform: 'translate3d(0px, 0px, 0)', opacity: 1 },
        ]
      : [
          { offset: 0, transform: `translate3d(${startDx}px, ${startDy}px, 0)`, opacity: 1 },
          { offset: 0.88, transform: `translate3d(${startDx * 0.12 + (cx - tx) * 0.88}px, ${startDy * 0.12 + (cy - ty) * 0.88}px, 0)`, opacity: 1 },
          { offset: 1, transform: `translate3d(${cx - tx}px, ${cy - ty}px, 0)`, opacity: 0 },
        ];
    const specs: TrackSpec[] = [];
    if (tl && br && tr && bl) {
      specs.push(
        { element: tl, keyframes: tlFrames },
        { element: br, keyframes: pair({ transform: `translate3d(${cw - spanW}px, ${ch - spanH}px, 0)` }, { transform: `translate3d(${startW - spanW}px, ${startH - spanH}px, 0)` }) },
        { element: tr, keyframes: pair({ transform: `translate3d(0px, ${spanH - ch}px, 0)` }, { transform: `translate3d(0px, ${spanH - startH}px, 0)` }) },
        { element: bl, keyframes: pair({ transform: `translate3d(${spanW - cw}px, ${ch - spanH}px, 0)` }, { transform: `translate3d(${spanW - startW}px, ${startH - spanH}px, 0)` }) },
        { element: plane, keyframes: planeFrames },
      );
    } else {
      specs.push({ element: plane, keyframes: planeFrames });
    }
    if (shadow) {
      const sSx = startW / W, sSy = startH / H;
      specs.push({ element: shadow, keyframes: opening
        ? [
            { offset: 0, transform: `translate3d(${cx - tx}px, ${cy - ty}px, 0) scale(${cw / W}, ${ch / H})`, opacity: 0 },
            { offset: 1, transform: 'translate3d(0px, 0px, 0) scale(1, 1)', opacity: 1 },
          ]
        : [
            { offset: 0, transform: `translate3d(${startDx}px, ${startDy}px, 0) scale(${sSx}, ${sSy})`, opacity: 1 },
            { offset: 0.88, transform: `translate3d(${startDx * 0.12 + (cx - tx) * 0.88}px, ${startDy * 0.12 + (cy - ty) * 0.88}px, 0) scale(${sSx - (sSx - cw / W) * 0.88}, ${sSy - (sSy - ch / H) * 0.88})`, opacity: 0.45 },
            { offset: 1, transform: `translate3d(${cx - tx}px, ${cy - ty}px, 0) scale(${cw / W}, ${ch / H})`, opacity: 0 },
          ],
      });
    }
    return specs;
  }

  private animate(shell: HTMLElement, plane: HTMLElement, target: Rect, card: Rect, closePull?: NotePullPose) {
    if (!target.width || !target.height) { this.finish(); return; }
    const pullKey = closePull ? `${Math.round(closePull.tx)},${Math.round(closePull.ty)},${closePull.scaleX},${closePull.scaleY}` : '0';
    const key = `${this.movement ? this.movement.opening : this.open}|${card.x},${card.y},${card.width},${card.height}|${target.x},${target.y},${target.width},${target.height}|${pullKey}`;
    if (this.movement?.key === key) return;
    const opening = this.movement ? this.movement.opening : this.open;
    const specs = this.buildSpecs(shell, plane, target, card, opening, opening ? undefined : closePull);
    if (this.movement && specs.length === this.movement.tracks.length) {
      // Retarget in place without restarting any compositor clock.
      specs.forEach((spec, index) => (this.movement!.tracks[index]!.effect as KeyframeEffect).setKeyframes(spec.keyframes));
      this.movement.key = key;
      return;
    }
    if (this.movement) {
      for (const track of this.movement.tracks) track.cancel();
      this.movement = undefined;
    }
    shell.dataset.picturePinned = '';
    this.layer.dataset.pictureMoving = '';
    const duration = this.options.reducedMotion() ? 1 : (opening ? OPEN_DURATION : CLOSE_DURATION);
    const easing = opening ? OPEN_EASING : CLOSE_EASING;
    const timing = { duration, easing, fill: 'both' as const };
    const tracks = specs.map(spec => spec.element.animate(spec.keyframes, timing));
    const lead = tracks[0]!;
    this.movement = { lead, tracks, key, opening };
    lead.onfinish = () => { if (this.movement?.lead === lead && lead.playState === 'finished') this.finish(); };
  }

  private measure() {
    const dialog = this.layer.querySelector('dialog');
    if (!dialog?.open || (!this.open && !this.movement)) return;
    const shell = this.shell(), slot = dialog.querySelector<HTMLElement>('.note-content-slot:not([hidden])');
    const plane = shell?.querySelector<HTMLElement>('.note-frontend-content');
    if (!slot || !plane || !shell) {
      // Saved pages, management and built-in details live in the dialog.
      this.finish();
      return;
    }
    this.observeShell(shell);
    if (shell.dataset.mode !== 'expanded' || shell.dataset.measuredMode !== 'expanded') return;
    const target = rectOf(slot.getBoundingClientRect());
    const live = readable(shell, plane), visible = shell.hasAttribute('data-picture-visible');
    // React may mount a new iframe or change its compact tab stop during a flight.
    this.detailInput(shell, this.open && visible && !this.movement && live);
    if (this.open) this.syncPaper(shell, plane, target);
    if (!this.open) {
      const card = this.card();
      if (card && this.movement) this.animate(shell, plane, target, card);
      return;
    }
    if (!this.movement && visible) {
      if (live) {
        this.capturePreview(true);
      }
      return;
    }
    const card = this.card();
    // Showing and pinning must reach style resolution together. Otherwise
    // the opening starts by fading out the settled window shadow.
    shell.dataset.pictureVisible = '';
    if (!card) { this.finish(); return; }
    this.animate(shell, plane, target, card);
  }

  go(open: boolean, closed?: () => void, prepared?: () => void) {
    const wasOpen = this.open;
    this.readPull();
    const pulledOffset = !open && this.pull ? this.pull.offset : 0;
    const pulledPose = pulledOffset > 0 && this.pull
      ? notePullPose(pulledOffset, {
          width: this.pull.width,
          height: this.pull.height,
          driftX: this.pull.driftX,
          startOffsetX: this.pull.startOffsetX,
          reduced: this.options.reducedMotion(),
        })
      : undefined;
    const startBackdropOpacity = pulledOffset > 0 ? this.pullOpacity(pulledOffset) : 1;
    this.clearPull();
    this.open = open; this.closed = closed;
    delete this.layer.dataset.pictureSettled;
    this.layer.toggleAttribute('data-picture-closing', !open);
    const backdrop = this.layer.previousElementSibling;
    if (open) {
      this.layer.hidden = false;
      if (backdrop?.classList.contains('note-detail-backdrop')) (backdrop as HTMLElement).hidden = false;
      this.onVisibility?.(true);
    }
    const shell = this.shell(), dialog = this.layer.querySelector('dialog');
    // Reverse active GPU clocks once per input when interrupted mid-flight.
    if (open !== wasOpen && this.movement) {
      for (const track of this.movement.tracks) track.reverse();
      this.dim?.reverse();
      if (shell) {
        if (!open) this.capturePreview(false);
        this.detailInput(shell, false);
      }
      if (open) { prepared?.(); this.measure(); }
      return;
    }
    if (shell) {
      this.detailInput(shell, false);
      this.observeShell(shell);
    }
    if (backdrop?.classList.contains('note-detail-backdrop')) {
      this.dim?.cancel();
      const dim = this.dim = backdrop.animate(open ? [{ opacity: 0 }, { opacity: 1 }] : [{ opacity: startBackdropOpacity }, { opacity: 0 }], {
        duration: this.options.reducedMotion() ? 1 : (open ? OPEN_DURATION : CLOSE_DURATION),
        easing: open ? OPEN_EASING : CLOSE_EASING,
        fill: 'both',
      });
      dim.onfinish = () => {
        if (this.dim === dim && dim.playState === 'finished' && this.open) {
          dim.cancel();
          this.dim = undefined;
        }
      };
    }
    const slot = dialog?.querySelector<HTMLElement>('.note-content-slot:not([hidden])');
    if (open) {
      if (dialog) this.resize.observe(dialog);
      if (slot) this.resize.observe(slot);
      prepared?.();
      this.measure();
    } else {
      this.capturePreview(false);
      const plane = shell?.querySelector<HTMLElement>('.note-frontend-content'), card = this.card();
      if (!plane || !shell?.hasAttribute('data-picture-visible') || !slot || !card) { this.finish(); return; }
      this.animate(shell, plane, rectOf(slot.getBoundingClientRect()), card, pulledPose);
    }
  }

  get pullDistance() { this.readPull(); return this.pull?.offset ?? 0; }

  beginPull() {
    if (!this.open || this.movement) return false;
    if (this.pull) {
      this.readPull(); this.stopPullFrame();
      this.pull.rebound = undefined;
      this.pull.origin = this.pull.offset;
      this.pull.originDriftX = this.pull.driftX;
      this.pull.hasStartX = false;
      this.paintPull(); return true;
    }
    const dialog = this.layer.querySelector('dialog');
    const shell = this.shell();
    const isContent = Boolean(dialog?.classList.contains('is-content'));
    const plane = isContent ? shell?.querySelector<HTMLElement>('.note-frontend-content') ?? undefined : undefined;
    const modalSurface = dialog?.querySelector<HTMLElement>('.widget-modal-surface') ?? undefined;
    const measured = plane ?? modalSurface;
    if (!measured) return false;
    const view = this.layer.ownerDocument.defaultView;
    const rect = measured.getBoundingClientRect();
    const width = rect.width || view?.innerWidth || 800;
    const height = rect.height || view?.innerHeight || 800;
    const centerX = rect.width > 0 ? rect.left + rect.width / 2 : width / 2;
    const sibling = this.layer.previousElementSibling;
    const backdrop = sibling?.classList.contains('note-detail-backdrop') ? sibling as HTMLElement : undefined;
    const toolbar = this.layer.querySelector<HTMLElement>('.widget-modal-toolbar') ?? undefined;
    const originBadge = this.layer.querySelector<HTMLElement>('.note-detail-origin') ?? undefined;
    delete this.layer.dataset.pictureSettled;
    if (plane && shell) shell.dataset.picturePulling = '';
    if (plane) plane.style.willChange = 'transform';
    if (modalSurface) modalSurface.style.willChange = 'transform';
    this.pull = {
      shell, plane, modalSurface, toolbar, originBadge, backdrop,
      width, height, centerX,
      offset: 0, origin: 0, velocity: 0,
      driftX: 0, originDriftX: 0, startOffsetX: 0, hasStartX: false,
    };
    return true;
  }

  movePull(distance: number, velocity: number, driftX = 0, startX?: number) {
    const pull = this.pull;
    if (!pull) return;
    if (startX !== undefined && !pull.hasStartX) {
      pull.hasStartX = true;
      if (pull.origin === 0) pull.startOffsetX = startX - pull.centerX;
    }
    pull.offset = Math.max(0, pull.origin + distance);
    pull.velocity = velocity;
    pull.driftX = pull.originDriftX + driftX;
    this.paintPull();
  }

  resetPull() { this.clearPull(); }

  cancelPull(velocity = 0, settled?: () => void) {
    const pull = this.pull;
    if (!pull) return;
    this.readPull(); this.stopPullFrame();
    if (this.options.reducedMotion() || pull.offset < 0.1) {
      this.clearPull(); settled?.(); return;
    }
    pull.rebound = {
      started: motionTime(),
      fromOffset: pull.offset,
      fromDriftX: pull.driftX,
      fromStartOffsetX: pull.startOffsetX,
      trajectory: springTrajectory({ x: pull.offset, v: velocity }, 0, 300, { response: 0.28, damping: 0.9, overshoot: 2 }),
      settled,
    };
    const tick = () => {
      if (this.pull !== pull || !pull.rebound) return;
      this.readPull(); this.paintPull();
      if (motionTime() - pull.rebound.started >= pull.rebound.trajectory.duration) {
        const done = pull.rebound.settled; this.clearPull(); done?.();
      } else {
        this.pullFrame = requestAnimationFrame(tick);
      }
    };
    this.pullFrame = requestAnimationFrame(tick);
  }

  private readPull() {
    const pull = this.pull;
    if (!pull?.rebound) return;
    const sample = trajectoryAt(pull.rebound.trajectory, motionTime() - pull.rebound.started);
    pull.offset = Math.max(0, sample.x); pull.velocity = sample.v;
    const ratio = pull.rebound.fromOffset > 0.1 ? pull.offset / pull.rebound.fromOffset : 0;
    pull.driftX = pull.rebound.fromDriftX * ratio;
    pull.startOffsetX = pull.rebound.fromStartOffsetX * ratio;
  }

  private paintPull() {
    const pull = this.pull;
    if (!pull) return;
    const reduced = this.options.reducedMotion();
    const pose = notePullPose(pull.offset, {
      width: pull.width,
      height: pull.height,
      driftX: pull.driftX,
      startOffsetX: pull.startOffsetX,
      reduced,
    });
    if (pull.plane) pull.plane.style.transform = pose.transform;
    if (pull.modalSurface) pull.modalSurface.style.transform = pose.transform;
    const chromeTransform = reduced
      ? pose.transform
      : pose.progress > 0 ? `translate3d(${Math.round(pose.tx * 500) / 1000}px, ${pose.topShiftY}px, 0)` : '';
    const chromeOpacity = reduced || pose.progress <= 0 ? '' : String(pose.chromeOpacity);
    if (pull.toolbar) { pull.toolbar.style.transform = chromeTransform; pull.toolbar.style.opacity = chromeOpacity; }
    if (pull.originBadge) { pull.originBadge.style.transform = chromeTransform; pull.originBadge.style.opacity = chromeOpacity; }
    if (pull.backdrop) pull.backdrop.style.opacity = String(this.pullOpacity(pull.offset));
  }

  private pullOpacity(offset: number) {
    const viewHeight = this.layer.ownerDocument.defaultView?.innerHeight || 800;
    return 1 - Math.min(0.75, Math.max(0, offset) / Math.max(1, viewHeight));
  }

  private stopPullFrame() {
    if (this.pullFrame) cancelAnimationFrame(this.pullFrame);
    this.pullFrame = 0;
  }

  private clearPull() {
    this.stopPullFrame();
    const pull = this.pull; this.pull = undefined;
    if (!pull) return;
    if (pull.shell) delete pull.shell.dataset.picturePulling;
    if (pull.plane) { pull.plane.style.transform = ''; pull.plane.style.willChange = ''; }
    if (pull.modalSurface) { pull.modalSurface.style.transform = ''; pull.modalSurface.style.willChange = ''; }
    if (pull.toolbar) { pull.toolbar.style.transform = ''; pull.toolbar.style.opacity = ''; }
    if (pull.originBadge) { pull.originBadge.style.transform = ''; pull.originBadge.style.opacity = ''; }
    if (pull.backdrop) pull.backdrop.style.opacity = '';
    if (this.open && !this.movement) this.layer.dataset.pictureSettled = '';
  }

  dispose() {
    this.clearPull();
    clearTimeout(this.previewTimer); this.previewTimer = undefined;
    this.layer.ownerDocument.defaultView?.removeEventListener('blur', this.onWindowBlur);
    this.observed?.removeEventListener('worka-detail-preview-change', this.changed);
    if (this.previewFrame) this.capturePreview(false);
    this.resize.disconnect(); this.changes.disconnect();
    this.open = false; this.closed = undefined;
    this.finish();
  }
}
