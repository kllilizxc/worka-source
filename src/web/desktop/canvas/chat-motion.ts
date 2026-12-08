import type { IdentityMotion, IdentityMotionHooks } from '../context';
import type { CanvasDesktopHost } from './host';
import { chatLayoutRect } from './host';
import { rectOf, type Rect } from './scene';
import { cleanIdentityClone, freezeAppearance } from '../../conversation-surface/identity-exit';
import { IDENTITY_EXIT_DURATION, IDENTITY_FLIGHT_EXIT_DURATION } from '../../conversation-surface/identity-exit-motion';
import { CHAT_HANDOFF_TIMEOUT } from './chat-timing';
import { CanvasNativeMotion } from '../../canvas-native-motion';
import { cssDuration } from '../../surface-motion';
import { presentCanvasArrival } from './chat-arrival-motion';
import { followCanvasSeat, once } from './chat-seat';
import { CHAT_SWITCH_DURATION, NoteReturnSwitch } from './chat-switch';


let flightSequence = 0;
let tagSequence = 0;

/** The DOM still owns layout and the native tag; the presenter carries its pictures. */
export class CanvasIdentityMotion implements IdentityMotion {
  readonly animateHome = false;
  private active?: { id: string; previousId?: string; icon: HTMLElement; destination: Rect; hooks: IdentityMotionHooks; release: () => void; sent: boolean; segment: number; arrivals: number; progress: () => void };
  private handoffId?: string;
  /** The landed circle the worker still holds until the live chat replaces it. A seat that settles after the landing (the
   * composer's width finishing, the native page opening) moves it, so it never rests at the layout it was captured in. */
  private held?: { id: string; icon: HTMLElement; hooks: IdentityMotionHooks; destination: Rect; segment: number };
  private handoffOwner?: string;
  private handoffTimer?: ReturnType<typeof setTimeout>;
  private nativeMotion?: CanvasNativeMotion;
  private cancelArrival?: () => void;
  private replacing = false;
  private replacementSeat?: { startedAt: number };
  private preflight?: { key: string; startedAt: number; from: Rect; to: Rect };
  private readonly noteReturn = new NoteReturnSwitch();

  constructor(private readonly host: CanvasDesktopHost) {}

  captureSeat(icon: HTMLElement) { return rectOf(chatLayoutRect(icon)); }
  beginReplacement(key?: string) {
    if (this.preflight && this.preflight.key !== key) this.cancelPreflight();
    this.replacing = true;
    this.replacementSeat = this.preflight && this.preflight.key === key ? { startedAt: this.preflight.startedAt } : undefined;
    this.preflight = undefined;
  }
  endReplacement() { this.replacing = false; this.replacementSeat = undefined; }
  preflightSeat(key: string, dx: number, gestureTime?: number) {
    const active = this.active, panel = active?.icon.closest<HTMLElement>('.native-conversation-popover');
    if (this.host.disposed || !active?.sent || !panel || panel.ownerDocument.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches
      || !Number.isFinite(dx) || Math.abs(dx) < .01) return;
    if (this.preflight) { this.preflight.key = key; return; }
    const from = active.destination, to = { ...from, x: from.x + dx }, startedAt = performance.timeOrigin + (gestureTime ?? performance.now());
    active.destination = to; this.preflight = { key, startedAt, from, to };
    this.host.post({ kind: 'chat-flight-seat', id: active.id, from, to,
      duration: cssDuration(getComputedStyle(panel), '--ui-duration-conversation', 520), response: .36, startedAt });
  }
  private cancelPreflight() {
    const pending = this.preflight, active = this.active;
    this.preflight = undefined;
    if (!pending || !active?.sent || this.host.disposed) return;
    active.destination = pending.from;
    this.host.post({ kind: 'chat-flight-seat', id: active.id, from: pending.to, to: pending.from,
      duration: 380, response: .3, startedAt: performance.timeOrigin + performance.now() });
  }

  bindNativeFrame(frame: () => HTMLIFrameElement | null) { this.nativeMotion?.clear(); this.nativeMotion = new CanvasNativeMotion(frame); this.host.warmChatAvatars(); }
  rebindNativeFrame() { this.nativeMotion?.rebind(); }
  isSwitching(previous: { key: string; noteId?: string } | undefined, key: string, noteId?: string) { return this.noteReturn.resolve(previous, key, performance.now(), noteId); }
  switchWithoutFlight(reduced: boolean) {
    // A running switch's last frame must survive the cancelled flight until
    // the replacement picture is ready, including rapid offscreen switches.
    this.cancel(!reduced);
    if (!reduced && !this.host.disposed) this.host.transitionChat(() => {}, CHAT_SWITCH_DURATION, true);
  }
  presentArrival(tag: HTMLElement, startedAt?: number) {
    const previous = this.cancelArrival;
    const next = presentCanvasArrival(this.host, tag, startedAt, () => previous?.(), () => {
      if (this.cancelArrival === next) this.cancelArrival = previous;
    });
    if (!next) return false;
    this.cancelArrival = next;
    return true;
  }

  departIdentity: NonNullable<IdentityMotion['departIdentity']> = (element, rect, pivot, flying, onEnd, liveDuration, seat, destination) =>
    departCanvasIdentity(this.host, `chat-tag-${++tagSequence}`, element, rect, pivot, flying, onEnd, liveDuration, seat, flying ? this.visibleFlightId() : undefined, destination);

  move(icon: HTMLElement, origin: { x: number; y: number }, reduced: boolean, hooks: IdentityMotionHooks = {}) {
    this.replacing = false;
    const replacementSeat = this.replacementSeat; this.replacementSeat = undefined;
    if (this.host.disposed) return;
    // A view change of the same conversation is the DOM reveal's alone: the
    // worker never captures, moves or clips its picture.
    if (hooks.inPlace) return;
    this.cancelArrival?.(); this.cancelArrival = undefined;
    // Replacements keep the worker's old pose until the new pictures arrive.
    const previous = this.active;
    const previousId = previous ? (previous.sent ? previous.id : previous.previousId) : undefined;
    const landedId = this.handoffId;
    // Keep a landed predecessor visible until its replacement is activated.
    // The new preparation has its own timeout, so pause the old handoff timer.
    clearTimeout(this.handoffTimer); this.handoffTimer = undefined;
    this.held = undefined;
    if (previous) {
      this.active = undefined; previous.release(); previous.hooks.onEnd?.(false);
    }
    const box = chatLayoutRect(icon), view = icon.ownerDocument.defaultView!;
    if (reduced || !box.width || !box.height || (!previousId && (!Number.isFinite(origin.x) || !Number.isFinite(origin.y)
      || origin.x < 0 || origin.y < 0 || origin.x > view.innerWidth || origin.y > view.innerHeight))) {
      this.nativeMotion?.end();
      if (previous || landedId) {
        const owner = previous?.id ?? this.handoffOwner ?? landedId!;
        if (previousId && !this.handoffId) this.deferFlightEnd(owner, previousId);
        else {
          if (previous) this.host.post({ kind: 'chat-flight-end', id: previous.id });
          if (previousId && previousId !== previous?.id && previousId !== this.handoffId) this.host.post({ kind: 'chat-flight-end', id: previousId });
          this.host.endChatMotion(owner);
        }
      }
      if (hooks.switching && !reduced) this.host.transitionChat(() => {}, CHAT_SWITCH_DURATION, true);
      return;
    }
    if (previous && !previous.sent) this.host.post({ kind: 'chat-flight-end', id: previous.id });
    const id = `conversation-${++flightSequence}`;
    // Sample the note's own launch at selection time, before GPU captures or
    // the outgoing conversation's slide can make that launch stale.
    const launch = previousId ? undefined : hooks.prepareLaunch?.();
    const startedAt = performance.timeOrigin + (launch?.startTime ?? hooks.startedAt ?? performance.now());
    const panel = icon.closest<HTMLElement>('.native-conversation-popover');
    icon.style.opacity = '0';
    const picture = icon.cloneNode(false) as HTMLElement;
    cleanIdentityClone(picture);
    const tailSource = icon.querySelector<HTMLElement>('.native-conversation-identity-tail');
    const tail = tailSource ? tailSource.cloneNode(true) as HTMLElement : undefined;
    /** (Re)build both small pictures from the icon as it looks now. The flying identity stays live: the palette and icon of
     * a new conversation resolve after takeoff, and the DOM renderer shows that in flight. */
    const paint = () => {
      const live = icon.cloneNode(true) as HTMLElement;
      cleanIdentityClone(live);
      live.querySelector('.native-conversation-identity-tail')?.remove();
      for (const { name, value } of Array.from(live.attributes)) if (name !== 'style') picture.setAttribute(name, value);
      picture.replaceChildren(...Array.from(live.childNodes));
      picture.inert = true; picture.setAttribute('aria-hidden', 'true');
      const style = getComputedStyle(icon);
      freezeAppearance(icon, picture);
      Object.assign(picture.style, { width: `${box.width}px`, height: `${box.height}px`, display: 'grid', placeItems: 'center', pointerEvents: 'none', opacity: '1', transform: 'none' });
      const current = icon.querySelector<HTMLElement>('.native-conversation-identity-tail');
      if (tail && current) {
        const tailStyle = getComputedStyle(current);
        tail.className = current.className;
        tail.inert = true; tail.setAttribute('aria-hidden', 'true');
        tail.style.cssText = `position:static;left:auto;top:auto;display:block;width:${tailStyle.width};height:${tailStyle.height};pointer-events:none;opacity:1;transform:none`;
        tail.style.background = style.background;
        tail.style.clipPath = tailStyle.clipPath;
      }
    };
    if (tail) cleanIdentityClone(tail);
    paint();
    let remaining = tail ? 2 : 1;
    let chatReady = false;
    const activateChat = () => {
      if (!chatReady || this.active?.id !== id || !this.active.sent) return;
      chatReady = false;
      this.host.post({ kind: 'chat-flight-chat', id, switching: hooks.switching });
      this.host.activateChatMotion(id);
    };
    const captured = () => {
      if (--remaining || this.active?.id !== id) return;
      this.active.sent = true;
      this.active.destination = this.settledSeat(this.active);
      this.active.progress();
      const reveal = hooks.reveal && panel?.dataset.presentation === 'expanded' ? { rect: rectOf(chatLayoutRect(panel)) } : undefined;
      const seatBefore = hooks.seatBefore;
      const seatMotion = reveal && seatBefore?.width && seatBefore.height
        && (seatBefore.x !== this.active.destination.x || seatBefore.y !== this.active.destination.y)
        ? { from: seatBefore, duration: cssDuration(getComputedStyle(panel!), '--ui-duration-conversation', 520),
          startedAt: replacementSeat?.startedAt ?? performance.timeOrigin + performance.now(), replacement: Boolean(replacementSeat) } : undefined;
      this.host.post({ kind: 'chat-flight', id, segment: this.active.segment, previousId, from: origin, to: this.active.destination, noteId: hooks.noteId,
        launch: launch && { ...launch, startTime: performance.timeOrigin + launch.startTime }, startedAt, reveal, seatMotion, switching: hooks.switching });
      activateChat();
    };
    let releasePicture: (() => void) | undefined;
    let releaseTail: (() => void) | undefined;
    let stopWatching: (() => void) | undefined;
    let landing = false;
    const exitProgress = new Set<'chat-exit-start' | 'chat-enter-start' | 'chat-switch-rebase'>();
    const unlisten = this.host.onMessage(message => {
      // The first watchdog bounds a worker that never activates. Once the
      // worker actually starts, give its full trajectory a fresh deadline.
      if (message.kind === 'chat-motion-activated' && message.id === id && this.active?.id === id) { this.active.progress(); return; }
      // A flight may wait for an owned exit and its subsequent entrance. Renew
      // once per actual phase or switch rebase, never for stale owners or repeats.
      if ((message.kind === 'chat-exit-start' || message.kind === 'chat-enter-start' || message.kind === 'chat-switch-rebase')
        && this.active?.id === id && !exitProgress.has(message.kind) && this.host.ownsConversationExit(message.id)) {
        exitProgress.add(message.kind); this.active.progress(); return;
      }
      // Staged before touchdown, so what must start with the landing needs no capture after it.
      if (message.kind === 'chat-flight-landing' && message.id === id && this.active?.id === id && message.segment === this.active.segment && !landing) {
        landing = true; this.host.landingFlight = id;
        try { hooks.onLanding?.(); } finally { this.host.landingFlight = undefined; }
        return;
      }
      if (message.kind !== 'chat-flight-end' || message.id !== id || this.active?.id !== id) return;
      if (message.segment !== this.active.segment) return;
      if (!message.landed) { this.finish(false); return; }
      const segment = this.active.segment;
      if (this.active.arrivals++ < 3) {
        hooks.retarget?.();
        // Follow a moved seat only during the same three arrivals as the DOM motion.
        if (this.active?.id === id) this.reseat(() => {});
      }
      if (this.active?.id === id && this.active.segment === segment) this.finish(true);
    });
    // Exit has its own watchdog; capture gets its full deadline only after
    // the host actually starts staging, even under a backlogged worker.
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const exitWait = setTimeout(() => { if (this.active?.id === id && !this.active.sent) this.finish(false); }, 2600);
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    // A valid retarget starts a new bounded segment; preparation has its own deadline.
    const progress = () => { clearTimeout(watchdog); watchdog = setTimeout(() => { if (this.active?.id === id) this.finish(false); }, 1500); };
    const undispose = this.host.onDispose(() => this.cancel());
    const release = () => { clearTimeout(exitWait); clearTimeout(timeout); clearTimeout(watchdog); undispose(); unlisten(); stopWatching?.(); releasePicture?.(); releaseTail?.(); picture.remove(); tail?.remove(); icon.style.opacity = ''; };
    this.active = { id, previousId, icon, destination: rectOf(box), hooks, release, sent: false, segment: 0, arrivals: 0, progress };
    this.nativeMotion?.begin();
    hooks.onStart?.();
    if (this.handoffId) this.handoffOwner = id;
    this.host.beginChatMotion(id, () => { chatReady = true; activateChat(); }, () => {
      clearTimeout(exitWait);
      timeout = setTimeout(() => { if (this.active?.id === id && !this.active.sent) this.finish(false); }, CHAT_HANDOFF_TIMEOUT);
    });
    // The idle cache contains the destination's exact small pictures. When it
    // is ready, move its owned stage to this flight before posting the start;
    // a miss continues through the ordinary paint-driven capture path.
    const attach = (onCaptured?: () => void) => {
      if (releasePicture) return;
      this.host.canvas.appendChild(picture);
      if (tail) this.host.canvas.appendChild(tail);
      releasePicture = this.host.register(picture, { id: 'conversation', flightId: id, flightTransient: true, role: () => 'chat-identity', rect: () => ({ x: 0, y: 0, width: box.width, height: box.height }), captured: onCaptured && once(onCaptured) });
      releaseTail = tail && this.host.register(tail, { id: 'conversation', flightId: id, flightTransient: true, role: () => 'chat-tail', rect: () => ({ x: 0, y: 0, width: tail.offsetWidth, height: tail.offsetHeight }), captured: onCaptured && once(onCaptured) });
    };
    // The idle cache contains the destination's exact small pictures. When it
    // is ready, move its owned stage to this flight before posting the start;
    // a miss continues through the ordinary paint-driven capture path.
    if (!hooks.noteId && hooks.sessionId && this.host.takeChatAvatar(hooks.sessionId, icon, id)) {
      remaining = 1; captured();
    } else attach(captured);
    // Keep the flying identity live: when the icon, its colour or background changes in flight, repaint the small pictures
    // and recapture them. The worker swaps to the new picture in place, so the landed tag is the last thing flown.
    const signature = () => {
      const style = getComputedStyle(icon), mark = icon.querySelector<HTMLElement>('.native-conversation-identity-tail');
      return [icon.innerHTML, style.backgroundColor, style.backgroundImage, style.color, style.borderColor, mark && getComputedStyle(mark).clipPath].join('|');
    };
    let seen = signature();
    const refresh = () => {
      if (this.active?.id !== id || this.host.disposed) return;
      const next = signature();
      if (next === seen) return;
      seen = next;
      paint();
      // A cached avatar flew without own pictures; the first change gives the flight its own.
      if (!releasePicture) attach();
      this.host.invalidate(picture);
      if (tail) this.host.invalidate(tail);
    };
    const watch = typeof view.MutationObserver === 'function' ? new view.MutationObserver(refresh) : undefined;
    watch?.observe(icon, { attributes: true, childList: true, subtree: true, characterData: true });
    if (panel) watch?.observe(panel, { attributes: true, attributeFilter: ['class', 'style'] });
    stopWatching = () => watch?.disconnect();
  }

  /** The icon's seat in the composer's settled layout: a reveal still widening shifts the measured pose by what is left of its travel. */
  private settledSeat(active: { icon: HTMLElement; hooks: IdentityMotionHooks }) {
    const seat = rectOf(chatLayoutRect(active.icon)), shift = active.hooks.seatShift?.();
    return shift && Number.isFinite(shift) ? { ...seat, x: seat.x + shift } : seat;
  }

  visibleFlightId() { return this.active?.sent ? this.active.id : undefined; }

  reseat(update: () => void) {
    update();
    const active = this.active;
    if (!active) { this.reseatHeld(); return; }
    const next = this.settledSeat(active), before = active.destination;
    if (next.x === before.x && next.y === before.y && next.width === before.width && next.height === before.height) return;
    active.destination = next;
    if (this.replacing) {
      const panel = active.icon.closest<HTMLElement>('.native-conversation-popover');
      if (active.sent && panel) {
        const startedAt = performance.timeOrigin + performance.now();
        this.replacementSeat = { startedAt };
        const view = panel.dataset.presentation;
        const duration = view === 'peek' ? 260 : view === 'preview'
          ? cssDuration(getComputedStyle(panel), '--ui-duration-conversation-close', 380)
          : cssDuration(getComputedStyle(panel), '--ui-duration-conversation', 520);
        this.host.post({ kind: 'chat-flight-seat', id: active.id, from: before, to: next,
          duration, response: view === 'peek' ? .24 : view === 'preview' ? .3 : .36, startedAt });
      }
      return;
    }
    if (active.sent) { active.progress(); this.host.post({ kind: 'chat-flight-retarget', id: active.id, segment: ++active.segment, to: next }); }
  }

  /** The worker's landed circle follows a seat that settled after it landed. */
  private reseatHeld() {
    const held = this.held;
    if (!held || this.host.disposed || this.handoffId !== held.id || !held.icon.isConnected) return;
    const next = this.settledSeat(held), before = held.destination;
    if (Math.abs(next.x - before.x) < .5 && Math.abs(next.y - before.y) < .5) return;
    held.destination = next;
    this.host.post({ kind: 'chat-flight-retarget', id: held.id, segment: ++held.segment, to: next });
  }

  private finish(landed: boolean, replacing = false) {
    const active = this.active;
    if (!active) return;
    this.active = undefined;
    active.release();
    const panel = active.icon.closest<HTMLElement>('.native-conversation-popover');
    this.nativeMotion?.end(landed && panel ? cssDuration(getComputedStyle(panel), '--ui-duration-composer-tint', 280) : 0);
    active.hooks.onEnd?.(landed);
    if (landed) {
      this.handoffId = active.id; this.handoffOwner = active.id;
      this.held = active.sent ? { id: active.id, icon: active.icon, hooks: active.hooks, destination: active.destination, segment: active.segment } : undefined;
      this.retryHandoff(active.id);
      this.host.endChatMotion(active.id, () => { if (this.handoffId === active.id) this.endHandoff(false); });
    }
    else {
      // An unsent replacement leaves its predecessor on the worker; keep that
      // picture until the fallback chat has actually arrived.
      if (!active.sent && active.previousId && !this.handoffId) this.deferFlightEnd(active.id, active.previousId);
      else this.endFlight(active.id, active.previousId, replacing);
    }
  }
  private deferFlightEnd(owner: string, predecessor: string) {
    if (owner !== predecessor) this.host.post({ kind: 'chat-flight-end', id: owner });
    this.handoffId = predecessor; this.handoffOwner = owner;
    this.retryHandoff(predecessor);
    this.host.endChatMotion(owner, () => { if (this.handoffId === predecessor) this.endHandoff(false); });
  }
  private retryHandoff(id: string) {
    clearTimeout(this.handoffTimer);
    this.handoffTimer = setTimeout(() => {
      if (this.handoffId !== id) return;
      if (!this.host.retryChatCapture()) { this.endHandoff(); return; }
      this.retryHandoff(id);
    }, CHAT_HANDOFF_TIMEOUT);
  }
  private endFlight(id: string, previousId?: string, replacing = false) {
    this.host.post({ kind: 'chat-flight-end', id, ...(replacing ? { replacing: true } : {}) });
    if (previousId && previousId !== id) this.host.post({ kind: 'chat-flight-end', id: previousId });
    this.host.endChatMotion(id);
  }
  private endHandoff(endMotion = true) {
    const id = this.handoffId, owner = this.handoffOwner ?? id;
    this.handoffOwner = undefined; this.held = undefined;
    clearTimeout(this.handoffTimer); this.handoffTimer = undefined; this.handoffId = undefined;
    if (!id) return;
    this.host.post({ kind: 'chat-flight-end', id });
    if (endMotion) this.host.endChatMotion(owner!);
  }
  cancel(replacing = false) {
    this.replacing = false;
    this.replacementSeat = undefined;
    this.preflight = undefined; this.held = undefined;
    this.cancelArrival?.(); this.cancelArrival = undefined;
    if (this.active) this.finish(false, replacing);
    else if (this.handoffId) {
      clearTimeout(this.handoffTimer); this.handoffTimer = undefined;
      this.host.endChatMotion(this.handoffOwner ?? this.handoffId);
    }
    this.nativeMotion?.clear();
  }
}


/** A separate, bounded picture keeps a departing tag out of the chat capture. */
export function departCanvasIdentity(host: CanvasDesktopHost, id: string, element: HTMLElement, rect: Rect, pivot: { x: number; y: number }, flying: boolean, onEnd: () => void, liveDuration = 0, seat?: HTMLElement | null, flightId?: string, destination?: { x: number; y: number }) {
  // An acknowledged parked exit has already moved the old composer below
  // the viewport. It has no visible capsule left to retract; a flying circle
  // is independent of that DOM position and must still reach the presenter.
  if (!flying && host.isConversationParked?.() && rect.y >= 2 * element.ownerDocument.defaultView!.innerHeight + Math.hypot(rect.width, rect.height) + 16) {
    let cancelled = false;
    element.remove();
    queueMicrotask(() => { if (!cancelled) onEnd(); });
    return () => { cancelled = true; };
  }
  let stopped = false, sent = false;
  const liveUntil = performance.now() + liveDuration;
  const followUntil = liveUntil + (flying ? IDENTITY_FLIGHT_EXIT_DURATION : IDENTITY_EXIT_DURATION);
  const view = element.ownerDocument.defaultView!, origin = seat && chatLayoutRect(seat);
  let seatX = origin?.x, seatY = origin?.y;
  let currentRect = rect;
  const panel = seat?.closest<HTMLElement>('.native-conversation-popover');
  const stopFollowing = followCanvasSeat({ view, anchor: seat, panel, observed: [seat, panel], until: followUntil, watchAttributes: true, update: () => {
    if (stopped) return false;
    if (origin && seat?.isConnected) {
      const next = chatLayoutRect(seat);
      const x = rect.x + (next.x - origin.x), y = rect.y + (next.y - origin.y);
      if (Math.abs(next.x - seatX!) > .01 || Math.abs(next.y - seatY!) > .01) {
        seatX = next.x; seatY = next.y;
        currentRect = { ...rect, x, y };
        if (sent) host.post({ kind: 'chat-tag-retarget', id, rect: currentRect });
      }
    }
  } });
  element.inert = true; element.setAttribute('aria-hidden', 'true');
  Object.assign(element.style, { width: `${rect.width}px`, height: `${rect.height}px`, pointerEvents: 'none' });
  host.canvas.appendChild(element);
  const release = host.register(element, { id, role: () => stopped || (sent && performance.now() >= liveUntil) ? undefined : 'chat-tag', rect: () => ({ x: 0, y: 0, width: rect.width, height: rect.height }), captured: () => {
    if (stopped || sent) return;
    sent = true;
    host.post({ kind: 'chat-tag-exit', id, rect: currentRect, pivot, flying, flightId, destination });
  } });
  const unlisten = host.onMessage(message => { if (message.kind === 'chat-tag-end' && message.id === id) stop(false); });
  const timeout = setTimeout(() => stop(true, true), 2000);
  function stop(cancel: boolean, notify = !cancel) {
    if (stopped) return;
    stopped = true; stopFollowing(); clearTimeout(timeout); unlisten(); release(); element.remove();
    // Acknowledge normal expiry too, after unregistering, so the worker can
    // retire any queued late capture and then release its expiry marker.
    if (sent) host.post({ kind: 'chat-tag-cancel', id });
    if (notify) onEnd();
  }
  return () => stop(true);
}
