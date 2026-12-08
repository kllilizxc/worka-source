import { freshNoteTagLaunch, noteExpandBox, notePullPose, notePullSpatialState, NOTE_COMPACT_LAUNCH_DELAY, NOTE_EXPAND_DURATION, type NotePullPose, type NoteTagLaunch } from './note-surface-motion';
import { motionTime, smooth, springTrajectory, trajectoryAt, unit, type MotionSample, type MotionTrajectory } from './surface-motion';

const motions = new Map<string, NoteExpandMotion>();
let expanding = 0;
export function syncNoteExpandFrontend(noteId: string, host: HTMLElement) { motions.get(noteId)?.syncFrontend(host); }
export function releaseNoteExpandFrontend(noteId: string, host: HTMLElement) {
  const handoff = compactCovers.get(noteId);
  if (handoff?.host === host) handoff.finish();
}
export function noteTagLaunch(noteId: string, origin: { x: number; y: number }) { return motions.get(noteId)?.tagLaunch(origin); }
type Box = { x: number; y: number; w: number; h: number };
const axes = ['x', 'y', 'w', 'h'] as const;
const lerp = (a: number, b: number, p: number) => a + (b - a) * p;
const DURATION = NOTE_EXPAND_DURATION, SAMPLE_MS = 1000 / 120;
const compactCovers = new Map<string, { finish: () => void; cover: HTMLElement; host: HTMLElement }>();
const corners = ['borderTopLeftRadius', 'borderTopRightRadius', 'borderBottomRightRadius', 'borderBottomLeftRadius'] as const;
const cornerRadii = (element: HTMLElement) => {
  const style = getComputedStyle(element);
  return corners.map(corner => {
    const [horizontal = '', vertical = horizontal] = style[corner].split(' ');
    return [parseFloat(horizontal) || 0, parseFloat(vertical) || 0] as const;
  });
};
const scaledRadius = (radii: ReturnType<typeof cornerRadii>, x: number, y: number) =>
  `${radii.map(radius => radius[0] / x + 'px').join(' ')} / ${radii.map(radius => radius[1] / y + 'px').join(' ')}`;
const identityTransform = (x: number, y: number, size = .8) => `translate(-50%, -50%) scale(${size / x}, ${size / y})`;

/** Ownership transfers to the resident host at exit, so disposing the dialog
 * cannot uncover an old expanded document or remove a pending compact paint. */
function compactHandoff(noteId: string, cover: HTMLElement, host: HTMLElement, keepBacking: boolean) {
  compactCovers.get(noteId)?.finish();
  let animation: Animation | undefined, radius: Animation | undefined, chromeArrival: Animation | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  let resize: ResizeObserver | undefined, arrivalStarted = 0, scaleX = 0, scaleY = 0;
  const planeWidth = parseFloat(cover.style.width), planeHeight = parseFloat(cover.style.height);
  let finished = false;
  const content = host.querySelector<HTMLElement>('.note-frontend-content'), originalInert = content?.inert ?? false;
  const chrome = host.querySelector<HTMLElement>('.note-frontend-compact'), chromeOpacity = chrome?.style.opacity ?? '', chromeInert = chrome?.inert ?? false;
  if (chrome) { chrome.style.opacity = '0'; chrome.inert = true; }
  const anchor = host.ownerDocument.querySelector<HTMLElement>(`.note-card-anchor[data-note-id="${window.CSS.escape(noteId)}"]`);
  const finish = () => {
    if (finished) return; finished = true;
    observer.disconnect(); resize?.disconnect(); if (timer) clearTimeout(timer); animation?.cancel(); radius?.cancel(); chromeArrival?.cancel(); cover.remove();
    if (content) content.inert = originalInert;
    if (chrome) { chrome.style.opacity = chromeOpacity; chrome.inert = chromeInert; }
    if (compactCovers.get(noteId)?.finish === finish) compactCovers.delete(noteId);
  };
  // Match the resident contour during its painted arrival, including a resize
  // or theme change while compact paint is pending.
  const roundBacking = (duration: number) => {
    if (!keepBacking || !content || !scaleX || !scaleY) return;
    const from = getComputedStyle(cover).borderRadius;
    const target = scaledRadius(cornerRadii(content), scaleX, scaleY);
    radius?.cancel(); cover.style.borderRadius = target;
    radius = cover.animate([{ borderRadius: from }, { borderRadius: target }], { duration, fill: 'both', easing: 'ease-out' });
    void radius.finished.then(() => {}, () => {});
  };
  const sizePlane = () => {
    if (finished) return;
    const x = host.offsetWidth / planeWidth, y = host.offsetHeight / planeHeight;
    if (!x || !y || x === scaleX && y === scaleY) return;
    scaleX = x; scaleY = y; cover.style.transform = `scale(${x}, ${y})`;
    const identity = cover.querySelector<HTMLElement>('.note-expand-identity');
    if (identity) identity.style.transform = identityTransform(x, y);
    if (animation) roundBacking(Math.max(1, 90 - (motionTime() - arrivalStarted)));
  };
  const reveal = () => {
    if (finished) return;
    if (!host.isConnected || host.dataset.mode === 'expanded' && !host.hasAttribute('data-note-returned')) { finish(); return; }
    if (animation || host.dataset.mode !== 'compact') return;
    if (content) content.inert = true;
    // The resident seat already follows canvas/feed scroll, zoom and resize.
    // Transfer only the inert shell into that coordinate system while compact
    // paint is pending; the live iframe stays in its original DOM seat.
    if (cover.parentElement !== host) {
      // The mode commit precedes the resident geometry RAF. Moving into an
      // expanded-size seat for that one frame would enlarge the whole plane.
      if (anchor?.offsetWidth && (host.offsetWidth !== anchor.offsetWidth || host.offsetHeight !== anchor.offsetHeight)) return;
      if (keepBacking) host.prepend(cover); else host.append(cover);
      // Retain the flight plane and counter-scale its identity in the resident
      // coordinate system, keeping the title continuous through docking.
      Object.assign(cover.style, { position: 'absolute', left: '0', top: '0', transformOrigin: 'top left' });
      sizePlane();
      if (keepBacking) cover.style.zIndex = '0';
    }
    if (host.dataset.presentationReady !== 'compact' && !host.querySelector('.runtime-note-error, .runtime-note-sleep')) return;
    if (typeof cover.animate !== 'function') { finish(); return; }
    const identity = keepBacking ? cover.querySelector<HTMLElement>('.note-expand-identity') : cover;
    arrivalStarted = motionTime(); roundBacking(90);
    animation = (identity ?? cover).animate([{ opacity: 1 }, { opacity: identity ? 0 : 1 }], { duration: 90, fill: 'both', easing: 'ease-out' });
    if (chrome) {
      chromeArrival = chrome.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 90, fill: 'both', easing: content ? getComputedStyle(content).animationTimingFunction || 'ease-out' : 'ease-out' });
    }
    // Compact content has its own painted arrival. Its backing must not fade
    // underneath that fade, or be removed before the real CSS animation ends.
    const arrivals = keepBacking ? content?.getAnimations?.().filter(animation => 'animationName' in animation && animation.animationName === 'note-compact-arrive') ?? [] : [];
    const tracks = [animation, ...arrivals, ...(chromeArrival ? [chromeArrival] : [])];
    let remaining = tracks.length;
    const arrived = () => { if (--remaining === 0) finish(); };
    for (const arrival of tracks) void arrival.finished.then(arrived, arrived);
  };
  const observer = new MutationObserver(reveal);
  observer.observe(host, { attributes: true, attributeFilter: ['data-mode', 'data-presentation-ready', 'data-note-returned'], subtree: true, childList: true });
  resize = new ResizeObserver(() => { if (cover.parentElement === host) sizePlane(); else reveal(); }); resize.observe(host);
  compactCovers.set(noteId, { finish, cover, host });
  timer = setTimeout(() => { // A removed/broken frontend must not leave a floating shell behind.
    if (!host.isConnected || host.dataset.mode !== 'compact') finish();
    else reveal();
  }, 2000);
  reveal();
}

type Playback = { trajectory: MotionTrajectory; started: number; delay: number; duration: number;
  contentFrom: number; contentTo: number; contentStart: number; contentDuration: number; foldFrom: number; foldTo: number; compactFrom: number; chromeFrom: number };
type Pull = {
  surface: HTMLElement;
  toolbar?: HTMLElement;
  originBadge?: HTMLElement;
  mobileBack?: HTMLElement;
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
const round3 = (value: number) => Math.round(value * 1000) / 1000;

/** A light identity shell carries the spatial spring; the one live document
 * prepares at its final layout and joins near landing, never scales in flight. */
export class NoteExpandMotion {
  private position = 0;
  private velocity = 0;
  private contentAlpha = 0;
  private fold = 1;
  private compactAlpha = 1;
  private compact_?: HTMLElement;
  private compactChrome?: HTMLElement;
  private chromeAlpha = 1;
  private preparation?: ReturnType<typeof setTimeout>;
  private preparationReady?: () => void;
  private target = 0;
  private raf = 0;
  private marked = false;
  private frontend?: HTMLElement;
  private closing?: () => void;
  private base?: Box;
  private final?: Box;
  private viewport?: { w: number; h: number };
  private geometry?: { started: number; axes: Record<keyof Box, MotionTrajectory> };
  private geometryFrame = 0;
  private exitFrame = 0;
  private resize = () => {
    if (!this.marked || this.geometryFrame) return;
    this.geometryFrame = requestAnimationFrame(() => { this.geometryFrame = 0; this.refreshGeometry(); });
  };
  private cardColor?: string;
  private transparentCompact = false;
  private backdrop?: HTMLElement;
  private cover?: HTMLElement;
  private plane?: { w: number; h: number };
  private radii?: { compact: ReturnType<typeof cornerRadii>; expanded: ReturnType<typeof cornerRadii> };
  private compactScale = 1;
  private identity?: HTMLElement;
  private document_?: HTMLElement;
  private toolbar?: HTMLElement;
  private originBadge?: HTMLElement;
  private poses?: Animation[];
  private playback?: Playback;
  private handoff?: Animation;
  private handoffPose?: { started: number; from: number };
  private waitingPaint = false;
  private statusVisible = false;
  private launch?: { startTime: number; trajectory: MotionTrajectory; delay: number };
  private pull?: Pull;
  private pullFrame = 0;
  private closingPull = 0;
  private closingPullPose?: NotePullPose;
  private closingBackdrop = 1;
  private readonly noteId: string;
  constructor(private readonly layer: HTMLElement, private readonly reduced: () => boolean) {
    this.noteId = layer.querySelector<HTMLElement>('dialog')?.dataset.commentNoteId ?? '';
    motions.set(this.noteId, this);
    window.addEventListener('resize', this.resize);
    window.visualViewport?.addEventListener('resize', this.resize);
  }
  get progress() { this.readPose(); return this.position; }
  get pullDistance() { this.readPull(); return this.pull?.offset ?? 0; }
  /** The live document moves inside its stable geometry seat. In particular,
   * moving the dialog/slot as well would make the separate iframe move twice
   * the next time its geometry owner measures a resize or scroll. */
  beginPull() {
    if (!this.target || this.marked) return false;
    if (this.pull) {
      this.readPull(); this.stopPullFrame();
      this.pull.rebound = undefined;
      this.pull.origin = this.pull.offset;
      this.pull.originDriftX = this.pull.driftX;
      this.pull.hasStartX = false;
      this.paintPull(); return true;
    }
    const dialog = this.layer.querySelector('dialog');
    const surface = dialog?.classList.contains('is-content')
      ? this.shell()?.querySelector<HTMLElement>('.note-frontend-content') ?? dialog.querySelector<HTMLElement>('.widget-modal-surface')
      : dialog?.querySelector<HTMLElement>('.widget-modal-surface');
    if (!surface) return false;
    const rect = surface.getBoundingClientRect();
    const width = rect.width || this.final?.w || window.innerWidth;
    const height = rect.height || this.final?.h || window.innerHeight;
    const centerX = rect.width > 0 ? rect.left + rect.width / 2 : (this.final ? this.final.x + this.final.w / 2 : window.innerWidth / 2);
    const sibling = this.layer.previousElementSibling;
    this.pull = {
      surface,
      toolbar: this.layer.querySelector<HTMLElement>('.widget-modal-toolbar') ?? undefined,
      originBadge: this.layer.querySelector<HTMLElement>('.note-detail-origin') ?? undefined,
      mobileBack: this.layer.querySelector<HTMLElement>('.note-detail-mobile-back') ?? undefined,
      backdrop: sibling?.classList.contains('note-detail-backdrop') ? sibling as HTMLElement : undefined,
      width,
      height,
      centerX,
      offset: 0,
      origin: 0,
      velocity: 0,
      driftX: 0,
      originDriftX: 0,
      startOffsetX: 0,
      hasStartX: false,
    };
    surface.style.willChange = 'transform';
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
    if (this.reduced() || pull.offset < .1) { this.clearPull(); settled?.(); return; }
    pull.rebound = {
      started: motionTime(),
      fromOffset: pull.offset,
      fromDriftX: pull.driftX,
      fromStartOffsetX: pull.startOffsetX,
      trajectory: springTrajectory({ x: pull.offset, v: velocity }, 0, 300, { response: .28, damping: .9, overshoot: 2 }),
      settled,
    };
    const tick = () => {
      if (this.pull !== pull || !pull.rebound) return;
      this.readPull(); this.paintPull();
      if (motionTime() - pull.rebound.started >= pull.rebound.trajectory.duration) {
        const settled = pull.rebound.settled; this.clearPull(); settled?.();
      }
      else this.pullFrame = requestAnimationFrame(tick);
    };
    this.pullFrame = requestAnimationFrame(tick);
  }
  private readPull() {
    const pull = this.pull;
    if (!pull?.rebound) return;
    const sample = trajectoryAt(pull.rebound.trajectory, motionTime() - pull.rebound.started);
    pull.offset = Math.max(0, sample.x); pull.velocity = sample.v;
    const ratio = pull.rebound.fromOffset > .1 ? pull.offset / pull.rebound.fromOffset : 0;
    pull.driftX = pull.rebound.fromDriftX * ratio;
    pull.startOffsetX = pull.rebound.fromStartOffsetX * ratio;
  }
  private paintPull() {
    const pull = this.pull;
    if (!pull) return;
    const reduced = this.reduced();
    const pose = notePullPose(pull.offset, {
      width: pull.width,
      height: pull.height,
      driftX: pull.driftX,
      startOffsetX: pull.startOffsetX,
      reduced,
    });
    pull.surface.style.transform = pose.transform;
    const chromeTransform = reduced
      ? pose.transform
      : pose.progress > 0 ? `translate3d(${round3(pose.tx * 0.5)}px, ${pose.topShiftY}px, 0)` : '';
    const chromeOpacity = reduced || pose.progress <= 0 ? '' : String(pose.chromeOpacity);
    if (pull.toolbar) { pull.toolbar.style.transform = chromeTransform; pull.toolbar.style.opacity = chromeOpacity; }
    if (pull.originBadge) { pull.originBadge.style.transform = chromeTransform; pull.originBadge.style.opacity = chromeOpacity; }
    if (pull.mobileBack) { pull.mobileBack.style.opacity = chromeOpacity; }
    if (pull.backdrop) pull.backdrop.style.opacity = String(this.pullOpacity(pull.offset));
  }
  private pullOpacity(offset: number) { return 1 - Math.min(.75, Math.max(0, offset) / Math.max(1, this.final?.h ?? window.innerHeight)); }
  private stopPullFrame() { if (this.pullFrame) cancelAnimationFrame(this.pullFrame); this.pullFrame = 0; }
  private clearPull() {
    this.stopPullFrame();
    const pull = this.pull; this.pull = undefined;
    if (!pull) return;
    pull.surface.style.transform = ''; pull.surface.style.willChange = '';
    if (pull.toolbar) { pull.toolbar.style.transform = ''; pull.toolbar.style.opacity = ''; }
    if (pull.originBadge) { pull.originBadge.style.transform = ''; pull.originBadge.style.opacity = ''; }
    if (pull.mobileBack) { pull.mobileBack.style.opacity = ''; }
    if (pull.backdrop) pull.backdrop.style.opacity = '';
  }
  tagLaunch(origin: { x: number; y: number }): NoteTagLaunch | undefined {
    const launch = this.launch, from = this.base, to = this.final;
    const time = motionTime();
    if (!launch || !from || !to || !this.marked || !this.target || !freshNoteTagLaunch(time, launch.startTime)) return;
    const x = origin.x - from.x - from.w / 2, y = origin.y - from.y - from.h / 2;
    const point = (milliseconds: number) => {
      const p = trajectoryAt(launch.trajectory, Math.max(0, milliseconds - launch.delay)).x, box = this.box(p, launch.startTime + milliseconds);
      return { x: box.x + box.w / 2 + x * box.w / from.w, y: box.y + box.h / 2 + y * box.h / from.h };
    };
    const initial = point(0), points: NoteTagLaunch['points'] = [];
    for (let i = 0; i <= 8; i++) {
      const at = i * SAMPLE_MS, p = point(at), before = point(Math.max(0, at - .1)), after = point(at + .1);
      const interval = at === 0 ? .1 : .2;
      points.push({ x: origin.x + p.x - initial.x, y: origin.y + p.y - initial.y, vx: (after.x - before.x) / interval * 1000, vy: (after.y - before.y) / interval * 1000 });
    }
    return { startTime: launch.startTime, points };
  }
  private anchor() { return this.layer.ownerDocument.querySelector<HTMLElement>(`.note-card-anchor[data-note-id="${window.CSS.escape(this.noteId)}"]`); }
  private host() { return this.layer.ownerDocument.querySelector<HTMLElement>(`.note-frontend-host[data-frontend-note-id="${window.CSS.escape(this.noteId)}"]`); }
  private measure() {
    this.viewport = { w: window.innerWidth, h: window.innerHeight };
    const anchor = this.anchor(), rect = anchor?.getBoundingClientRect();
    const target = this.layer.querySelector<HTMLElement>('.widget-modal-surface')?.getBoundingClientRect();
    this.final = target ? { x: target.left, y: target.top, w: target.width, h: target.height } : { x: 0, y: 0, w: window.innerWidth, h: window.innerHeight };
    const view = this.final;
    this.cardColor = anchor?.dataset.cardColor;
    this.compactScale = rect?.width && anchor?.offsetWidth ? rect.width / anchor.offsetWidth : 1;
    this.transparentCompact = Boolean(this.host()?.querySelector('.runtime-note-frame[data-compact-surface="transparent"]'));
    this.base = rect && rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0 && rect.left < window.innerWidth && rect.top < window.innerHeight
      ? { x: rect.left, y: rect.top, w: rect.width, h: rect.height }
      : { x: view.x + view.w / 2 - 155, y: view.y + view.h / 2 - 100, w: 310, h: 200 };
  }
  go(open: boolean, afterClose?: () => void, prepared?: () => void) {
    this.readPose(); this.stopPoses(); this.handoff?.cancel(); this.handoff = undefined; this.handoffPose = undefined;
    this.readPull();
    const pulled = this.pull && !open
      ? { offset: this.pull.offset, velocity: this.pull.velocity, driftX: this.pull.driftX, startOffsetX: this.pull.startOffsetX }
      : undefined;
    this.clearPull();
    if (this.preparation) clearTimeout(this.preparation); this.preparation = undefined; this.preparationReady = undefined;
    this.waitingPaint = false; this.target = open ? 1 : 0;
    if (this.statusVisible) { this.contentAlpha = 1; this.statusVisible = false; }
    this.closing = open ? undefined : afterClose;
    if (open) window.dispatchEvent(new Event('worka-note-open'));
    this.layer.hidden = false; this.layer.inert = !open; this.layer.style.pointerEvents = open ? '' : 'none';
    const changedGeometry = this.viewport?.w !== window.innerWidth || this.viewport?.h !== window.innerHeight;
    const priorPose = !pulled && this.base ? this.spatialPose() : undefined;
    if (!this.base || changedGeometry) this.measure();
    const pullState = pulled && this.final
      ? notePullSpatialState(this.final, pulled.offset, pulled.velocity, {
          driftX: pulled.driftX,
          startOffsetX: pulled.startOffsetX,
          reduced: this.reduced(),
        })
      : undefined;
    const displayed = pullState ? { box: pullState.box, velocity: pullState.velocity } : priorPose;
    this.closingPull = pulled?.offset ?? 0;
    this.closingPullPose = pullState && pullState.pose.progress > 0 ? pullState.pose : undefined;
    this.closingBackdrop = pulled ? this.pullOpacity(pulled.offset) : 1;
    if (displayed && (pulled || this.geometry || changedGeometry)) this.retargetGeometry(displayed);
    const backdrop = this.layer.previousElementSibling;
    this.backdrop = backdrop?.classList.contains('note-detail-backdrop') ? backdrop as HTMLElement : undefined;
    if (this.backdrop) this.backdrop.hidden = false;
    if (!this.marked) { this.marked = true; expanding++; document.documentElement.setAttribute('data-note-expanding', ''); }
    if (this.reduced()) { if (open) prepared?.(); compactCovers.get(this.noteId)?.finish(); this.position = this.target; this.contentAlpha = this.target; this.settle(); return; }
    const compactHost = this.frontend?.isConnected ? this.frontend : this.host();
    if (open && prepared && compactHost?.dataset.mode === 'compact') {
      if (!this.compact_) {
        this.compact_ = compactHost.querySelector<HTMLElement>('.note-frontend-content') ?? undefined;
        this.compactChrome = compactHost.querySelector<HTMLElement>('.note-frontend-compact') ?? undefined;
        if (this.compactChrome) this.chromeAlpha = Number(getComputedStyle(this.compactChrome).opacity);
        const returned = compactCovers.get(this.noteId)?.cover;
        const returningIdentity = !this.transparentCompact ? returned?.querySelector<HTMLElement>('.note-expand-identity') : undefined;
        this.fold = returned ? Number(getComputedStyle(returningIdentity ?? returned).opacity) : this.compact_ ? 0 : 1;
        if (this.compact_) { const alpha = parseFloat(getComputedStyle(this.compact_).opacity); this.compactAlpha = Number.isFinite(alpha) ? alpha : 1; this.compact_.style.animation = 'none'; }
      }
      if (this.compact_) {
        this.compact_.inert = true;
        this.preparationReady = prepared;
        this.preparation = setTimeout(() => this.activatePreparation(), 60);
      } else prepared();
    } else if (open) prepared?.();
    this.prepare(); compactCovers.get(this.noteId)?.finish();
    // Retiring the old compact handoff restores its own inert value. The new
    // preparation owns this same live content now and must keep it blocked.
    if (this.compact_) this.compact_.inert = true;
    if (this.compactChrome) this.compactChrome.inert = true;
    this.apply(); this.play();
  }
  syncFrontend(host: HTMLElement) {
    this.frontend = host;
    if (this.marked && (this.viewport?.w !== window.innerWidth || this.viewport?.h !== window.innerHeight)) this.refreshGeometry();
    if (this.waitingPaint) {
      if (host.dataset.presentationReady === 'expanded') { this.waitingPaint = false; this.finish(host); }
      else this.showStatus(host);
      return;
    }
    if (!this.marked || this.handoff) return;
    const current = host.querySelector<HTMLElement>('.note-frontend-content');
    const changed = current && current !== this.document_ && this.layer.querySelector('dialog')?.classList.contains('is-content');
    const becameReady = this.target && host.dataset.presentationReady === 'expanded' && this.playback?.contentStart === Infinity;
    if (changed || becameReady) {
      this.readPose(); this.stopPoses(false); this.prepare();
      if (this.playback && becameReady) this.playback.contentStart = Math.max(240, motionTime() - this.playback.started);
      this.installTracks();
    }
    host.inert = true; host.style.pointerEvents = 'none';
  }
  private shell() {
    const host = this.frontend?.isConnected ? this.frontend : this.host();
    if (host) this.frontend = host;
    return host?.dataset.mode === 'expanded' ? host : undefined;
  }
  private prepare() {
    const doc = this.layer.ownerDocument, host = this.shell(), dialog = this.layer.querySelector('dialog');
    if (!this.cover) {
      const returned = compactCovers.get(this.noteId)?.cover;
      this.plane = returned ? { w: parseFloat(returned.style.width), h: parseFloat(returned.style.height) } : this.final;
      this.cover = doc.createElement('div'); this.cover.className = 'note-expand-card'; this.cover.setAttribute('aria-hidden', 'true');
      this.cover.style.background = this.cardColor ?? 'var(--background)';
      const identity = this.layer.querySelector<HTMLElement>('.widget-modal-title')?.cloneNode(true) as HTMLElement | undefined;
      if (identity) {
        identity.className = 'note-expand-identity'; this.cover.append(identity); this.identity = identity;
        for (const name of ['--note-accent', '--note-accent-pale']) this.cover.style.setProperty(name, dialog?.style.getPropertyValue(name) ?? '');
      }
      (this.layer.parentElement ?? doc.body).append(this.cover);
      const compact = this.frontend?.querySelector<HTMLElement>('.note-frontend-compact .note-card');
      const expanded = dialog?.querySelector<HTMLElement>('.widget-modal-surface') ?? this.frontend?.querySelector<HTMLElement>('.note-frontend-content');
      this.radii = { compact: cornerRadii(compact ?? this.cover), expanded: cornerRadii(expanded ?? this.cover) };
    }
    this.cover.style.width = `${this.plane!.w}px`; this.cover.style.height = `${this.plane!.h}px`;
    if (this.identity) this.identity.style.width = `${Math.min(this.base!.w / this.compactScale, this.final!.w)}px`;
    if (host) {
      host.removeAttribute('data-note-returned'); host.toggleAttribute('data-opening', host.dataset.presentationReady !== 'expanded');
      host.setAttribute('data-growing', ''); host.inert = true; host.style.pointerEvents = 'none';
    }
    const isContent = dialog?.classList.contains('is-content');
    const resident = isContent ? host?.querySelector<HTMLElement>('.note-frontend-content') : undefined;
    const surface = dialog?.querySelector<HTMLElement>('.widget-modal-surface');
    const next = resident ?? (isContent && surface?.querySelector('.note-frontend-slot') ? undefined : surface);
    if (this.compact_ && this.compact_ === next) {
      this.compact_.style.animation = ''; this.compact_.inert = false; this.compact_ = undefined;
      if (this.compactChrome) { this.compactChrome.style.opacity = ''; this.compactChrome.style.willChange = ''; this.compactChrome.inert = false; this.compactChrome = undefined; }
    }
    if (this.document_ && this.document_ !== next) { this.document_.style.opacity = ''; this.document_.style.transform = ''; }
    this.document_ = next ?? undefined;
    this.toolbar = isContent ? this.layer.querySelector<HTMLElement>('.widget-modal-toolbar') ?? undefined : undefined;
    this.originBadge = isContent ? this.layer.querySelector<HTMLElement>('.note-detail-origin') ?? undefined : undefined;
  }
  private box(p: number, at = motionTime()): Box {
    if (this.geometry) {
      const geometry = this.geometry;
      return Object.fromEntries(axes.map(axis => { const value = trajectoryAt(geometry.axes[axis], at - geometry.started).x; return [axis, axis === 'w' || axis === 'h' ? Math.max(1, value) : value]; })) as Box;
    }
    return noteExpandBox(this.base!, this.final!, p);
  }
  private spatialPose() {
    const at = motionTime(), delta = .05;
    const before = this.box(this.position - this.velocity * delta / 1000, at - delta), after = this.box(this.position + this.velocity * delta / 1000, at + delta);
    return { box: this.box(this.position, at), velocity: Object.fromEntries(axes.map(axis => [axis, (after[axis] - before[axis]) / (2 * delta) * 1000])) as Box };
  }
  private retargetGeometry(from: ReturnType<NoteExpandMotion['spatialPose']>) {
    const target = this.target ? this.final! : this.base!;
    this.geometry = { started: motionTime(), axes: Object.fromEntries(axes.map(axis => [axis,
      springTrajectory({ x: from.box[axis], v: from.velocity[axis] }, target[axis], DURATION, { response: .32, damping: .84, overshoot: 6 })])) as Record<keyof Box, MotionTrajectory> };
  }
  private refreshGeometry() {
    if (!this.marked || !this.base) return;
    this.readPose(); const from = this.spatialPose(); this.stopPoses(); this.measure(); this.retargetGeometry(from);
    this.prepare(); this.apply(); this.play();
  }
  private transform(box: Box) {
    const plane = this.plane!;
    return `translate3d(${box.x + box.w / 2 - plane.w / 2}px, ${box.y + box.h / 2 - plane.h / 2}px, 0) scale(${box.w / plane.w}, ${box.h / plane.h})`;
  }
  private sample(elapsed: number): { motion: MotionSample; alpha: number; fold: number; compact: number; chrome: number } {
    const playback = this.playback!;
    return { motion: trajectoryAt(playback.trajectory, Math.max(0, elapsed - playback.delay)),
      alpha: lerp(playback.contentFrom, playback.contentTo, smooth((elapsed - playback.contentStart) / playback.contentDuration)),
      fold: lerp(playback.foldFrom, playback.foldTo, smooth(elapsed / 60)),
      compact: lerp(playback.compactFrom, this.target ? 0 : 1, smooth(elapsed / 60)),
      chrome: lerp(playback.chromeFrom, this.target ? 0 : 1, smooth(elapsed / 60)) };
  }
  private elements(p: number, alpha: number, fold = this.fold, compact = this.compactAlpha, at = motionTime(), chrome = this.chromeAlpha): Array<[HTMLElement, Keyframe]> {
    const box = this.box(p, at), plane = this.plane!, phase = unit(p);
    const scaleX = box.w / plane.w, scaleY = box.h / plane.h;
    const radii = this.radii!;
    const coarsePointer = typeof window !== 'undefined' && Boolean(window.matchMedia?.('(pointer: coarse)')?.matches);
    const radius = radii.compact.map((corner, i) => corner.map((value, axis) => lerp(value * this.compactScale, radii.expanded[i]![axis]!, phase)) as [number, number]);
    const identitySize = lerp(.8 * this.compactScale, 1, phase);
    const pullPose = this.closingPullPose;
    const geniePhase = pullPose ? smooth(p) : 0;
    const genieSuffix = pullPose && (pullPose.tiltX !== 0 || pullPose.skewX !== 0)
      ? ` perspective(${pullPose.perspective}px) rotateX(${round3(pullPose.tiltX * geniePhase)}deg) skewX(${round3(pullPose.skewX * geniePhase)}deg)`
      : '';
    const docDx = round3(box.x + box.w / 2 - (this.final!.x + this.final!.w / 2));
    const docDy = round3(box.y + box.h / 2 - (this.final!.y + this.final!.h / 2) + 14 * (1 - alpha));
    const docSx = round3(box.w / Math.max(1, this.final!.w));
    const docSy = round3(box.h / Math.max(1, this.final!.h));
    const docTransform = pullPose
      ? `translate3d(${docDx}px, ${docDy}px, 0) scale(${docSx}, ${docSy})${genieSuffix}`
      : `translate3d(0,${14 * (1 - alpha) + (this.closingPull ? box.y - this.final!.y : 0)}px,0)`;
    const chromePose = this.toolbar && pullPose
      ? { opacity: smooth(p) * pullPose.chromeOpacity, transform: `translate3d(${round3(docDx * 0.5)}px, ${round3(12 * (1 - unit(p)) + (box.y - this.final!.y))}px, 0)` }
      : { opacity: smooth(p), transform: `translate3d(0,${12 * (1 - unit(p)) + (this.toolbar && this.closingPull ? box.y - this.final!.y : 0)}px,0)` };
    const elements: Array<[HTMLElement | undefined, Keyframe]> = [
      // The cover is below the live document. Fading both opaque surfaces
      // together exposes the canvas at mid-handoff; keep the backing surface
      // solid and fade only its identity. Explicit transparent compact notes
      // retain their existing surface handoff instead of gaining an opaque base.
      // Only this empty colour surface changes its contour. The live iframe
      // keeps its fixed layout; glyphs cancel the carrier's unequal X/Y scale.
      // On touch WebKit, keep borderRadius off per-frame keyframes so CoreAnimation
      // runs the full-screen cover purely on the 120Hz compositor thread.
      [this.cover, { transform: this.transform(box) + genieSuffix, ...(coarsePointer ? {} : { borderRadius: scaledRadius(radius, scaleX, scaleY) }), opacity: this.transparentCompact ? fold * (1 - alpha) : 1 }],
      [this.toolbar ?? this.layer, chromePose],
      [this.originBadge, chromePose],
      [this.backdrop, { opacity: smooth(p) * this.closingBackdrop }],
      [this.document_, { opacity: alpha, transform: docTransform }],
      [this.compact_, { opacity: compact }],
      [this.identity, { transform: identityTransform(scaleX, scaleY, identitySize), opacity: this.transparentCompact ? 1 : fold * (1 - alpha) }],
      [this.compactChrome, { opacity: chrome }],
    ];
    return elements.filter((element): element is [HTMLElement, Keyframe] => Boolean(element[0]));
  }
  private apply() {
    for (const [element, pose] of this.elements(this.position, this.contentAlpha)) Object.assign(element.style, pose);
  }
  private play() {
    const foldTarget = this.compact_ ? this.target : 1;
    if (!this.geometry && Math.abs(this.position - this.target) < .00001 && Math.abs(this.velocity) < .0001 && Math.abs(this.fold - foldTarget) < .00001) { this.settle(); return; }
    const duration = this.compact_ && !this.target ? 60 : DURATION;
    const delay = this.compact_ && this.target || !this.target && this.position >= .9999 && Math.abs(this.velocity) < .001 ? NOTE_COMPACT_LAUNCH_DELAY : 0;
    const extent = Math.max(this.final!.w, this.final!.h, Math.abs(this.final!.x - this.base!.x), Math.abs(this.final!.y - this.base!.y));
    const trajectory = springTrajectory({ x: this.position, v: this.velocity }, this.target, Math.max(1, duration - delay),
      { response: this.target ? .32 : .28, damping: .8, overshoot: 6 / extent });
    const started = motionTime();
    this.playback = { trajectory, started, delay, duration, foldFrom: this.fold, foldTo: foldTarget, compactFrom: this.compactAlpha, chromeFrom: this.chromeAlpha,
      contentFrom: this.contentAlpha, contentTo: this.target, contentStart: this.target ? this.shell()?.dataset.presentationReady === 'expanded' ? this.position > .92 ? 0 : 240 : Infinity : 0,
      contentDuration: this.target ? 160 : 60 };
    this.launch = this.target ? { startTime: started, trajectory, delay } : undefined;
    this.installTracks();
  }
  private installTracks() {
    const playback = this.playback;
    if (!playback) return;
    const elapsed = Math.max(0, motionTime() - playback.started), duration = Math.max(1, playback.duration - elapsed);
    if (typeof this.layer.animate !== 'function') {
      const frame = () => {
        if (motionTime() - playback.started >= 60) this.activatePreparation();
        if (this.playback !== playback) return;
        this.readPose(); this.apply();
        if (motionTime() - playback.started >= playback.duration) { this.position = this.target; this.playback = undefined; this.raf = 0; this.settle(); }
        else this.raf = requestAnimationFrame(frame);
      };
      this.raf = requestAnimationFrame(frame); return;
    }
    const count = Math.max(1, Math.ceil(duration / SAMPLE_MS));
    // Sample the shared pose once per instant. Every element uses the same
    // spatial/content clock; rebuilding that entire pose for each track repeats
    // the shell geometry and transform work without changing any keyframe.
    const points = Array.from({ length: count + 1 }, (_, i) => {
      const at = elapsed + i / count * duration;
      const { motion, alpha, fold, compact, chrome } = this.sample(at);
      return this.elements(motion.x, alpha, fold, compact, playback.started + at, chrome);
    });
    if (this.cover && this.radii && this.plane && typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)')?.matches) {
      const endBox = this.target ? this.final! : this.base!;
      const endRadii = this.target
        ? this.radii.expanded
        : this.radii.compact.map(corner => [corner[0] * this.compactScale, corner[1] * this.compactScale] as [number, number]);
      this.cover.style.borderRadius = scaledRadius(endRadii, endBox.w / this.plane.w, endBox.h / this.plane.h);
    }
    this.poses = this.elements(this.position, this.contentAlpha).map(([element, pose], index) => {
      element.style.willChange = pose.transform === undefined ? 'opacity' : 'transform, opacity';
      const animation = element.animate(points.map((point, i) => ({ offset: i / count, ...point[index]![1] })), { duration, fill: 'both' });
      animation.finished.then(() => {}, () => {}); animation.startTime = playback.started + elapsed; return animation;
    });
    const lead = this.poses[0]!;
    lead.finished.then(() => {
      if (this.poses?.[0] !== lead) return;
      this.readPose(); this.position = this.target; this.velocity = 0; this.stopPoses(); this.apply(); this.settle();
    }, () => {});
  }
  private activatePreparation() {
    const ready = this.preparationReady; this.preparationReady = undefined;
    if (this.preparation) clearTimeout(this.preparation); this.preparation = undefined;
    ready?.();
  }
  private readPose() {
    if (this.handoffPose) this.contentAlpha = lerp(this.handoffPose.from, 1, smooth((motionTime() - this.handoffPose.started) / 120));
    if (!this.playback) return;
    const sample = this.sample(motionTime() - this.playback.started);
    this.position = sample.motion.x; this.velocity = sample.motion.v; this.contentAlpha = sample.alpha; this.fold = sample.fold; this.compactAlpha = sample.compact; this.chromeAlpha = sample.chrome;
  }
  private stopPoses(clearPlayback = true) {
    if (this.exitFrame) cancelAnimationFrame(this.exitFrame); this.exitFrame = 0;
    if (this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
    this.poses?.forEach(pose => pose.cancel()); this.poses = undefined;
    if (clearPlayback) this.playback = undefined;
  }
  private unmark() {
    if (this.marked) { this.marked = false; expanding--; document.documentElement.toggleAttribute('data-note-expanding', expanding > 0); }
  }
  private unpose(host?: HTMLElement) {
    this.stopPoses(); host?.removeAttribute('data-growing');
    if (this.document_) { this.document_.style.opacity = ''; this.document_.style.transform = ''; this.document_.style.willChange = ''; this.document_ = undefined; }
    if (host) { host.style.pointerEvents = ''; host.inert = false; }
  }
  private clear() {
    this.clearPull(); this.closingPull = 0; this.closingPullPose = undefined; this.closingBackdrop = 1;
    if (this.preparation) clearTimeout(this.preparation); this.preparation = undefined; this.preparationReady = undefined;
    if (this.compact_) { this.compact_.closest<HTMLElement>('.note-frontend-host')?.removeAttribute('data-note-returned'); this.compact_.style.opacity = ''; this.compact_.style.willChange = ''; this.compact_.style.animation = ''; this.compact_.inert = false; this.compact_ = undefined; }
    if (this.compactChrome) { this.compactChrome.style.opacity = ''; this.compactChrome.style.willChange = ''; this.compactChrome.inert = false; this.compactChrome = undefined; }
    this.fold = 1;
    this.unmark(); this.layer.style.opacity = ''; this.layer.style.transform = ''; this.layer.style.pointerEvents = ''; this.layer.inert = this.target === 0;
    if (this.toolbar) { this.toolbar.style.opacity = ''; this.toolbar.style.transform = ''; this.toolbar.style.willChange = ''; this.toolbar = undefined; }
    if (this.originBadge) { this.originBadge.style.opacity = ''; this.originBadge.style.transform = ''; this.originBadge.style.willChange = ''; this.originBadge = undefined; }
    if (this.backdrop) { this.backdrop.style.opacity = ''; this.backdrop.style.willChange = ''; this.backdrop = undefined; }
    this.unpose(this.frontend); this.frontend?.removeAttribute('data-opening');
    this.cover?.remove(); this.cover = undefined; this.identity = undefined; this.plane = undefined; this.radii = undefined;
    if (!this.target) { this.base = undefined; this.final = undefined; this.viewport = undefined; }
    this.waitingPaint = false; this.launch = undefined;
    this.geometry = undefined;
    if (this.geometryFrame) cancelAnimationFrame(this.geometryFrame); this.geometryFrame = 0;
  }
  private settle() {
    if (this.target) {
      const host = this.shell();
      if (host && this.document_?.classList.contains('note-frontend-content') && host.dataset.presentationReady !== 'expanded' && !this.reduced()) {
        this.waitingPaint = true; host.removeAttribute('data-growing'); this.unmark(); this.showStatus(host); return;
      }
      if (this.contentAlpha < .999 && !this.reduced()) { this.finish(host); return; }
      this.contentAlpha = 1; this.clear(); return;
    }
    if (this.reduced()) { this.finishClose(); return; }
    // WAAPI finishes before the terminal frame is necessarily painted. Keep the
    // expanded tree and its final pose through that paint; compact reflow and
    // controller teardown belong to the following frame. stopPoses cancels this
    // handoff if the same note reopens, retargets or is disposed meanwhile.
    this.exitFrame = requestAnimationFrame(() => {
      this.exitFrame = requestAnimationFrame(() => {
        this.exitFrame = 0;
        this.finishClose();
      });
    });
  }
  private finishClose() {
    this.layer.hidden = true;
    if (this.backdrop) this.backdrop.hidden = true;
    if (this.frontend?.dataset.mode === 'expanded' && !this.reduced()) {
      this.frontend.setAttribute('data-note-returned', '');
      if (this.cover) { compactHandoff(this.noteId, this.cover, this.frontend, !this.transparentCompact); this.cover = undefined; }
    }
    const done = this.closing; this.closing = undefined;
    this.clear(); this.layer.style.pointerEvents = 'none'; done?.();
  }
  private finish(host?: HTMLElement) {
    if (!this.cover || typeof this.cover.animate !== 'function') { this.contentAlpha = 1; this.clear(); return; }
    const from = this.statusVisible ? 1 : this.contentAlpha;
    const shellFrom = Number(getComputedStyle(this.cover).opacity);
    this.statusVisible = false;
    this.handoffPose = { started: motionTime(), from };
    const firstPoses = this.elements(1, from).filter(([element]) => element !== this.backdrop && element !== this.toolbar);
    const lastPoses = this.elements(1, 1).filter(([element]) => element !== this.backdrop && element !== this.toolbar);
    const animations = firstPoses.map(([element, first], i) => {
      if (element === this.cover) first.opacity = shellFrom;
      const last = lastPoses[i]![1];
      const animation = element.animate(Array.from({ length: 16 }, (_, index) => {
        const p = smooth(index / 15);
        return { offset: index / 15, opacity: lerp(Number(first.opacity), Number(last.opacity), p),
          ...(element === this.cover ? { transform: last.transform } : element === this.document_ ? { transform: `translate3d(0,${14 * (1 - lerp(from, 1, p))}px,0)` } : {}) };
      }), { duration: 120, fill: 'both' });
      animation.finished.then(() => {}, () => {}); return animation;
    });
    this.poses = animations; const handoff = this.handoff = animations[0];
    handoff?.finished.then(() => {
      if (this.handoff !== handoff) return;
      this.handoff = undefined; this.handoffPose = undefined; this.contentAlpha = 1; this.clear();
    }, () => {});
    if (host) { host.inert = true; host.style.pointerEvents = 'none'; }
  }
  private showStatus(host: HTMLElement) {
    if (host.querySelector('.runtime-note-loading, .runtime-note-error, .runtime-note-sleep') && this.document_) {
      this.statusVisible = true;
      this.document_.style.opacity = '1'; this.document_.style.transform = '';
      host.inert = false; host.style.pointerEvents = '';
    }
  }
  dispose() {
    window.removeEventListener('resize', this.resize); window.visualViewport?.removeEventListener('resize', this.resize);
    this.readPose(); this.stopPoses(); this.handoff?.cancel(); this.handoff = undefined; this.closing = undefined;
    this.clear(); this.base = undefined; this.final = undefined; this.viewport = undefined;
    if (motions.get(this.noteId) === this) motions.delete(this.noteId);
  }
}
