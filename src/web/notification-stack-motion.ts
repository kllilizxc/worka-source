import { Spring } from './spring';
import { springTrajectory, trajectoryAt, type MotionTrajectory } from './surface-motion';
import { DESKTOP_RETURN_EVENT } from './escape-navigation';
import { notificationStackCompact, notificationStackSpread, NOTIFICATION_STACK_GAP, type NotificationStackPose as Pose } from '../shared/notification-stack-layout';

const axes = ['x', 'y', 'scale', 'rotation', 'opacity'] as const;
type CompositorTrack = { animation: Animation; duration: number; trajectories: Record<keyof Pose, MotionTrajectory> };
type Card = { key: string; el: HTMLElement; springs: Record<keyof Pose, Spring>; compact: Pose; spread: Pose; height: number; track?: CompositorTrack };
type Gesture = { pointer: number; card?: Card; fold: boolean; wasExpanded: boolean; x: number; y: number; lastX: number; lastY: number; time: number; vx: number; vy: number; axis?: 'x' | 'y'; progress: number };
const mix = (a: number, b: number, p: number) => a + (b - a) * p;

/** Owns only transient geometry. React and server receipts own notification identity/read state. */
export class NotificationStackMotion {
  private cards = new Map<string, Card>();
  private exits: Card[] = [];
  private items: HTMLElement;
  private frame = 0;
  private lastFrame = 0;
  private leaveTimer: ReturnType<typeof setTimeout> | undefined;
  private expanded = false;
  private pinned = false;
  private keyboard = false;
  private gesture?: Gesture;
  private suppressClickUntil = 0;
  private reduced = matchMedia('(prefers-reduced-motion: reduce)');
  private phone = matchMedia('(max-width: 768px)');
  private abort = new AbortController();
  private resize: ResizeObserver;
  private width = 0;
  private initialized = false;
  private directions = new Map<string, number>();
  constructor(private root: HTMLElement, private dismiss: (key: string) => void) {
    this.items = root.querySelector('.notification-stack-items')!;
    this.resize = new ResizeObserver(entries => {
      if (entries.some(entry => entry.target !== root || entry.contentRect.width !== this.width)) { this.width = root.clientWidth; this.layout(); }
    });
    this.resize.observe(root);
    const listen = (target: EventTarget, name: string, fn: (event: any) => void, options: AddEventListenerOptions = {}) =>
      target.addEventListener(name, fn, { ...options, signal: this.abort.signal });
    listen(root, 'pointerenter', (e: PointerEvent) => { if (e.pointerType !== 'touch' && !this.phone.matches) { clearTimeout(this.leaveTimer); this.expand(true); } });
    listen(root, 'pointerleave', () => {
      if (this.gesture || this.phone.matches) return;
      clearTimeout(this.leaveTimer);
      this.leaveTimer = setTimeout(() => { if (!this.pinned && !(this.keyboard && root.contains(document.activeElement))) this.expand(false); }, 160);
    });
    listen(root, 'focusin', () => { if (this.keyboard) this.expand(true); });
    listen(root, 'focusout', () => queueMicrotask(() => { if (!root.contains(document.activeElement) && !this.pinned && !root.matches(':hover')) this.expand(false); }));
    listen(document, 'keydown', (e: KeyboardEvent) => {
      if (e.key === 'Tab') this.keyboard = true;
      if (e.key === 'Escape') { this.pinned = false; this.expand(false); }
    });
    listen(window, DESKTOP_RETURN_EVENT, () => { this.sync(); this.close(); });
    listen(document, 'pointerdown', (e: PointerEvent) => { this.keyboard = false; if (!root.contains(e.target as Node)) { this.pinned = false; this.expand(false); } });
    listen(root, 'pointerdown', this.begin);
    listen(root, 'pointermove', this.move, { passive: false });
    listen(root, 'pointerup', e => this.end(e, false));
    listen(root, 'pointercancel', e => this.end(e, true));
    // Taking capture from the pressed child bubbles its implicit capture loss.
    listen(root, 'lostpointercapture', e => { if (e.target === root) this.end(e, true); });
    listen(root, 'click', (e: MouseEvent) => { if (performance.now() < this.suppressClickUntil) { e.preventDefault(); e.stopImmediatePropagation(); } }, { capture: true });
    listen(window, 'resize', () => this.layout());
    if (window.visualViewport) listen(window.visualViewport, 'resize', () => this.layout());
    listen(this.reduced, 'change', () => this.wake());
    listen(this.phone, 'change', () => { this.pinned = false; this.expand(false); });
    // The composer publishes its occupied bottom seat, including keyboard/input growth.
    this.dockObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
  }
  private dockObserver = new MutationObserver(() => {
    if (this.cards.size || this.exits.length) this.layout();
  });
  toggle() { this.pinned = !this.expanded; this.expand(this.pinned); }
  close() { this.pinned = false; this.expand(false); }
  sync(ready = true) {
    // A refreshed occurrence must not inherit a gesture started on older content.
    if (this.gesture) {
      const gesture = this.gesture;
      this.gesture = undefined;
      if (gesture.card) delete gesture.card.el.dataset.dragging;
      if (gesture.axis) {
        this.suppressClickUntil = performance.now() + 450;
        this.expanded = gesture.wasExpanded;
      }
      if (this.root.hasPointerCapture(gesture.pointer)) this.root.releasePointerCapture(gesture.pointer);
    }
    const next = new Map<string, Card>();
    const elements = this.items.querySelectorAll<HTMLElement>('[data-notice-key]:not([data-leaving])');
    for (const el of elements) {
      const key = el.dataset.noticeKey!;
      const prior = this.cards.get(key);
      const card = prior?.el === el ? prior : this.create(key, el, !this.initialized);
      next.set(key, card); this.resize.observe(el);
    }
    for (const [key, card] of this.cards) if (!next.has(key)) {
      this.resize.unobserve(card.el);
      this.inheritTrack(card);
      if (!ready) continue;
      const ghost = card.el.cloneNode(true) as HTMLElement;
      ghost.dataset.leaving = 'true'; ghost.inert = true; ghost.setAttribute('aria-hidden', 'true');
      this.items.append(ghost); card.el = ghost;
      card.springs.x.t = this.directions.get(key) ? this.directions.get(key)! * (this.root.clientWidth + 64) : 60;
      card.springs.y.t = card.springs.y.x; card.springs.scale.t = .96; card.springs.opacity.t = 0;
      this.exits.push(card); this.directions.delete(key);
    }
    this.cards = next;
    if (!ready) { this.exits.forEach(card => card.el.remove()); this.exits = []; }
    if (!next.size) { this.expanded = false; this.pinned = false; }
    this.layout();
    if (!this.initialized) {
      for (const card of this.cards.values()) {
        this.inheritTrack(card);
        for (const spring of Object.values(card.springs)) spring.snap();
        const s = card.springs;
        this.paintCard(card, { x: s.x.x, y: s.y.x, scale: s.scale.x, rotation: s.rotation.x, opacity: s.opacity.x });
      }
    }
    if (ready) this.initialized = true;
  }
  private create(key: string, el: HTMLElement, initial: boolean): Card {
    const pose = { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 };
    return { key, el, height: 112, compact: pose, spread: pose, springs: {
      x: new Spring(initial ? 0 : 12, { response: .34, damping: .88 }),
      y: new Spring(initial ? 0 : 28, { response: .4, damping: .82 }),
      scale: new Spring(initial ? 1 : .97, { response: .35, damping: .88 }),
      rotation: new Spring(0, { response: .37, damping: .88 }),
      opacity: new Spring(initial ? 1 : 0, { response: .22, damping: 1 }),
    } };
  }
  private layout() {
    const cards = [...this.cards.values()];
    const empty = !cards.length && !this.exits.length;
    this.root.hidden = empty;
    if (empty) { this.root.dataset.expanded = 'false'; return; }
    this.items.style.width = `${this.root.clientWidth}px`;
    let total = 0;
    cards.forEach((card, index) => {
      const d = Math.min(index, 3);
      card.height = card.el.offsetHeight || 112;
      card.compact = notificationStackCompact(index);
      card.spread = notificationStackSpread(total);
      total += card.height + NOTIFICATION_STACK_GAP;
      card.springs.y.tune({ response: .37 + d * .028, damping: .82 });
      card.el.style.zIndex = String(cards.length - index);
      card.el.style.setProperty('--notification-shade', `${d * 24}%`);
      card.el.dataset.newest = String(index === 0);
      const buried = !this.expanded && index > 0;
      card.el.dataset.buried = String(buried); card.el.inert = buried;
      for (const axis of axes) card.springs[axis].t = (this.expanded ? card.spread : card.compact)[axis];
    });
    total = Math.max(0, total - NOTIFICATION_STACK_GAP);
    const compact = (cards[0]?.height ?? 0) + Math.min(2, Math.max(0, cards.length - 1)) * 28;
    this.root.dataset.expanded = String(this.expanded);
    if (cards.length) this.root.style.paddingTop = `${this.expanded ? total : compact}px`;
    this.wake();
  }
  private expand(value: boolean) {
    if (this.expanded === value) return;
    this.expanded = value; this.layout();
  }
  private inheritTrack(card: Card) {
    const track = card.track;
    if (!track) return;
    const elapsed = Number(track.animation.currentTime ?? 0);
    for (const axis of axes) {
      const sample = trajectoryAt(track.trajectories[axis], elapsed);
      card.springs[axis].x = sample.x;
      card.springs[axis].v = sample.v;
    }
    track.animation.cancel();
    card.track = undefined;
  }
  private paintCard(card: Card, pose: Pose) {
    card.el.style.transform = `translate3d(${pose.x}px,${pose.y}px,0) rotate(${pose.rotation}deg) scale(${pose.scale})`;
    card.el.style.opacity = String(Math.max(0, Math.min(1, pose.opacity)));
  }
  private wake() {
    if (!this.gesture && typeof this.root.animate === 'function') {
      if (this.frame) { cancelAnimationFrame(this.frame); this.frame = 0; }
      const duration = 420;
      for (const card of [...this.cards.values(), ...this.exits]) {
        this.inheritTrack(card);
        const s = card.springs;
        if (this.reduced.matches || axes.every(axis => s[axis].settled())) {
          for (const axis of axes) s[axis].snap();
          this.paintCard(card, { x: s.x.x, y: s.y.x, scale: s.scale.x, rotation: s.rotation.x, opacity: s.opacity.x });
          continue;
        }
        const trajectories = {
          x: springTrajectory({ x: s.x.x, v: s.x.v }, s.x.t, duration, { response: .34, damping: .88 }),
          y: springTrajectory({ x: s.y.x, v: s.y.v }, s.y.t, duration, { response: .4, damping: .82 }),
          scale: springTrajectory({ x: s.scale.x, v: s.scale.v }, s.scale.t, duration, { response: .35, damping: .88 }),
          rotation: springTrajectory({ x: s.rotation.x, v: s.rotation.v }, s.rotation.t, duration, { response: .37, damping: .88 }),
          opacity: springTrajectory({ x: s.opacity.x, v: s.opacity.v }, s.opacity.t, duration, { response: .22, damping: 1 }),
        };
        const count = trajectories.x.samples.length;
        const frames: Keyframe[] = Array.from({ length: count }, (_, i) => ({
          offset: i / (count - 1),
          transform: `translate3d(${trajectories.x.samples[i]!.x}px,${trajectories.y.samples[i]!.x}px,0) rotate(${trajectories.rotation.samples[i]!.x}deg) scale(${trajectories.scale.samples[i]!.x})`,
          opacity: Math.max(0, Math.min(1, trajectories.opacity.samples[i]!.x)),
        }));
        for (const axis of axes) s[axis].snap();
        this.paintCard(card, { x: s.x.x, y: s.y.x, scale: s.scale.x, rotation: s.rotation.x, opacity: s.opacity.x });
        const animation = card.el.animate(frames, { duration, easing: 'linear', fill: 'both' });
        const track: CompositorTrack = { animation, duration, trajectories };
        card.track = track;
        void animation.finished.then(() => {
          if (card.track !== track) return;
          card.track = undefined;
          animation.cancel();
          if (this.exits.includes(card)) {
            this.exits = this.exits.filter(item => item !== card);
            card.el.remove();
            if (!this.cards.size && !this.exits.length) this.root.hidden = true;
          }
        }, () => {});
      }
      this.exits = this.exits.filter(card => {
        if (card.track || !card.springs.opacity.settled(.01)) return true;
        card.el.remove();
        return false;
      });
      if (!this.cards.size && !this.exits.length) this.root.hidden = true;
      return;
    }
    for (const card of [...this.cards.values(), ...this.exits]) this.inheritTrack(card);
    if (!this.frame) { this.lastFrame = performance.now(); this.frame = requestAnimationFrame(this.tick); }
  }
  private tick = (now: number) => {
    const dt = Math.min(.05, (now - this.lastFrame) / 1000); this.lastFrame = now;
    let moving = false;
    for (const card of [...this.cards.values(), ...this.exits]) {
      for (const spring of Object.values(card.springs)) {
        if (this.reduced.matches) spring.snap(); else spring.step(dt);
        if (!spring.settled()) moving = true;
      }
      const s = card.springs;
      card.el.style.transform = `translate3d(${s.x.x}px,${s.y.x}px,0) rotate(${s.rotation.x}deg) scale(${s.scale.x})`;
      card.el.style.opacity = String(Math.max(0, Math.min(1, s.opacity.x)));
    }
    this.exits = this.exits.filter(card => { if (!card.springs.opacity.settled(.01)) return true; card.el.remove(); return false; });
    if (!this.cards.size && !this.exits.length) this.root.hidden = true;
    this.frame = moving ? requestAnimationFrame(this.tick) : 0;
  };
  private begin = (e: PointerEvent) => {
    if ((e.pointerType !== 'touch' && !this.phone.matches) || !e.isPrimary || e.button !== 0 || (e.target as Element).closest('.notification-toast-close')) return;
    const card = this.cards.get((e.target as Element).closest<HTMLElement>('[data-notice-key]')?.dataset.noticeKey ?? '');
    if (!card) return;
    this.gesture = { pointer: e.pointerId, card, fold: card === this.cards.values().next().value, wasExpanded: this.expanded,
      x: e.clientX, y: e.clientY, lastX: e.clientX, lastY: e.clientY, time: e.timeStamp, vx: 0, vy: 0, progress: this.expanded ? 1 : 0 };
    clearTimeout(this.leaveTimer);
  };
  private move = (e: PointerEvent) => {
    const g = this.gesture; if (!g || e.pointerId !== g.pointer) return;
    const dx = e.clientX - g.x, dy = e.clientY - g.y, dt = Math.max(1, e.timeStamp - g.time);
    g.vx = (e.clientX - g.lastX) / dt; g.vy = (e.clientY - g.lastY) / dt;
    g.lastX = e.clientX; g.lastY = e.clientY; g.time = e.timeStamp;
    if (!g.axis) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 9) return;
      if (Math.abs(dx) > Math.abs(dy) * 1.2 && g.card) g.axis = 'x';
      else if (Math.abs(dy) > Math.abs(dx) * 1.2 && g.fold) g.axis = 'y';
      else if (Math.abs(dy) > Math.abs(dx) * 1.2) { this.gesture = undefined; return; } else return;
      this.root.setPointerCapture(e.pointerId);
      if (g.card) g.card.el.dataset.dragging = 'true';
      if (g.axis === 'y') { this.expanded = true; this.layout(); }
    }
    e.preventDefault();
    const set = (spring: Spring, value: number) => { spring.t = value; spring.snap(); };
    if (g.axis === 'x' && g.card) {
      set(g.card.springs.x, dx); set(g.card.springs.rotation, dx / 55);
      set(g.card.springs.opacity, 1 - Math.min(.55, Math.abs(dx) / (this.root.clientWidth * 1.4)));
    } else {
      g.progress = Math.max(0, Math.min(1, (g.wasExpanded ? 1 : 0) - dy / 160));
      for (const card of this.cards.values()) for (const axis of axes) set(card.springs[axis], mix(card.compact[axis], card.spread[axis], g.progress));
    }
    this.wake();
  };
  private end(e: PointerEvent, cancelled: boolean) {
    const g = this.gesture; if (!g || g.pointer !== e.pointerId) return;
    this.gesture = undefined;
    if (this.root.hasPointerCapture(e.pointerId)) this.root.releasePointerCapture(e.pointerId);
    if (g.card) delete g.card.el.dataset.dragging;
    if (!g.axis) return;
    this.suppressClickUntil = performance.now() + 450;
    const dx = g.lastX - g.x, dy = g.lastY - g.y, recent = e.timeStamp - g.time < 100;
    if (g.axis === 'x' && g.card) {
      if (!cancelled && (Math.abs(dx) > this.root.clientWidth * .28 || (recent && Math.abs(g.vx) > .55 && Math.abs(dx) > 24))) {
        this.directions.set(g.card.key, Math.sign(dx)); this.dismiss(g.card.key);
      } else this.layout();
    } else {
      this.expanded = cancelled ? g.wasExpanded : recent && Math.abs(g.vy) > .5 && Math.abs(dy) > 24 ? g.vy < 0 : g.wasExpanded ? g.progress > .72 : g.progress > .28;
      this.pinned = this.expanded; this.layout();
    }
  }
  dispose() {
    this.abort.abort(); this.resize.disconnect(); this.dockObserver.disconnect();
    clearTimeout(this.leaveTimer); cancelAnimationFrame(this.frame);
    for (const card of [...this.cards.values(), ...this.exits]) card.track?.animation.cancel();
    this.exits.forEach(card => card.el.remove()); this.exits = []; this.cards.clear();
  }
}
