import { startTransition, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ComponentType, type ReactNode } from 'react';
import type { ISessions, SessionReference } from '@deepseek-ai/dsh-api-session-controller/client';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type { SessionProviderComponent } from '@deepseek-ai/dsh-client-ui-slots';
type ConversationViewportProps = { children: ReactNode; sessionId: string; active: boolean };
import { springTrajectory, trajectoryAt, type MotionTrajectory } from '../web/surface-motion';
import { HistoryImageSeats, pendingHistoryImages, waitForHistoryImagePaint } from './history-image-paint';
import { nativeMotionPolicy } from './canvas-motion';

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap { workaHistory: unknown }
}

/** A painted body owns its exact native generation until its last committed mount retires. */
export class HistoryOwner {
  mounts = 0;
  home = false;
  retired = false;
  disposed = false;
  ready = false;
  prepared = false;
  imageWaitStarted?: number;
  readonly imageSeats = new HistoryImageSeats();
  private modals = new Set<Element>();
  constructor(readonly key: number, readonly reference: SessionReference, private onDispose: () => void) {}
  mount() {
    this.mounts++;
    let mounted = true;
    return () => {
      if (!mounted) return;
      mounted = false;
      this.mounts--;
      // StrictMode replays setup before the microtask; a committed remount still owns its reference.
      queueMicrotask(() => { if (this.retired && this.mounts === 0) this.dispose(); });
    };
  }
  retire() {
    this.retired = true;
    queueMicrotask(() => { if (this.mounts === 0) this.dispose(); });
  }
  trackModal(target: EventTarget | null, body: HTMLElement) {
    if (!(target instanceof Element) || body.contains(target)) return;
    const modal = target.closest('[role="dialog"][aria-modal="true"]');
    if (modal) this.modals.add(modal);
  }
  hasModal() {
    for (const modal of this.modals) if (!modal.isConnected) this.modals.delete(modal);
    return this.modals.size > 0;
  }
  dispose() { if (!this.disposed) { this.disposed = true; this.modals.clear(); this.imageSeats.dispose(); this.reference.release(); this.onDispose(); } }
}
type Snapshot = { semantic?: HistoryOwner; current?: HistoryOwner; previous?: HistoryOwner; preparing?: HistoryOwner; cached: readonly HistoryOwner[]; epoch: number; transitioning: boolean; waiting?: boolean; failedSessionId?: string };

/** Three resident histories, at most two painted, and one latest pending target. */
export class NativeHistoryDeck {
  private serial = 0;
  private value: Snapshot = { cached: [], epoch: 0, transitioning: false };
  private pending?: HistoryOwner;
  private timer?: ReturnType<typeof setTimeout>;
  private listeners = new Set<() => void>();
  private owners = new Set<HistoryOwner>();
  private disposed = false;
  private preference?: MediaQueryList;
  constructor(private sessions: ISessions, private doc?: Document) {
    this.preference = doc?.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)');
    this.preference?.addEventListener('change', this.reduce);
  }
  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  getSnapshot = () => this.value;
  private emit(next: Snapshot) { this.value = next; for (const fn of this.listeners) fn(); }
  /** Native deselection retires every body, including pending and cached histories. */
  clear() {
    if (this.disposed) return;
    clearTimeout(this.timer); this.timer = undefined;
    this.pending = undefined;
    for (const owner of this.owners) this.retire(owner);
    this.emit({ cached: [], epoch: this.value.epoch + 1, transitioning: false });
  }
  setHome(sessionId: string, home: boolean) {
    if (this.disposed) return;
    let changed = false;
    for (const owner of this.owners) {
      if (owner.reference.sessionId === sessionId && owner.home !== home) {
        owner.home = home;
        changed = true;
      }
    }
    if (changed) this.emit({ ...this.value });
  }
  select(sessionId: string, home?: boolean) {
    if (this.disposed) return;
    const binding = this.sessions.binding(sessionId as SessionId);
    const reusable = [...this.owners].find(owner => !owner.retired && !owner.disposed && owner.reference.sessionId === sessionId && owner.reference.binding === binding);
    const owner: HistoryOwner = reusable ?? new HistoryOwner(++this.serial, this.sessions.retain(sessionId as SessionId, { source: 'workaHistory' }), () => this.owners.delete(owner));
    if (typeof home === 'boolean') owner.home = home;
    if (this.value.preparing && this.value.preparing !== owner) {
      const preparing = this.value.preparing;
      this.emit({ ...this.value, preparing: undefined });
      this.retire(preparing);
    }
    if (this.value.waiting && owner !== this.value.current) {
      // An unpainted image must not hold a newer selection behind its network.
      // Park that body and restore the still-painted predecessor immediately.
      clearTimeout(this.timer); this.timer = undefined;
      const parked = this.value.current, current = this.value.previous;
      if (parked) parked.imageWaitStarted = undefined;
      this.emit({ ...this.value, current, previous: undefined, waiting: false, transitioning: false,
        cached: this.limit(parked ? [...this.value.cached, parked] : [...this.value.cached], current ? 1 : 0), epoch: this.value.epoch + 1 });
    }
    const modalOwner = this.value.semantic !== owner && this.value.semantic?.hasModal() ? this.value.semantic : undefined;
    if (this.value.semantic && this.value.semantic !== owner) {
      // A parent-document selection never reaches the iframe's outside-close
      // listeners. Forward that boundary before parking the old native body,
      // so its body-portaled statistics and pinned tips close normally.
      const window = this.doc?.defaultView;
      if (window && this.doc?.body) this.doc.body.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true }));
    }
    if (!reusable) {
      this.owners.add(owner);
      void owner.reference.ready.then(() => {
        if (owner.disposed || this.disposed) return;
        owner.ready = true;
        this.presentLatest();
      }, () => {
        if (owner.disposed || this.disposed) return;
        if (this.pending === owner) this.pending = undefined;
        if (this.value.semantic === owner) this.emit({ ...this.value, semantic: undefined, failedSessionId: sessionId });
        this.retire(owner);
      });
    }
    if (this.pending && this.pending !== owner && this.pending !== this.value.current && this.pending !== this.value.previous && !this.value.cached.includes(this.pending)) this.retire(this.pending);
    this.pending = owner;
    if (modalOwner) {
      // A modal has its own document-level keyboard/focus lifetime. Retire its
      // actual React owner instead of parking it; normal unmount closes its
      // portal and releases those listeners before the next session is usable.
      clearTimeout(this.timer); this.timer = undefined;
      const current = this.value.current === modalOwner ? this.value.previous : this.value.current;
      this.emit({ ...this.value, semantic: owner, current, previous: undefined, failedSessionId: undefined,
        cached: this.value.cached.filter(item => item !== modalOwner), epoch: this.value.epoch + 1, transitioning: false, waiting: false });
      this.retire(modalOwner);
    } else this.emit({ ...this.value, semantic: owner, failedSessionId: undefined });
    this.presentLatest();
  }
  /** Portal focus bubbles through its React owner even outside the inert DOM body. */
  focus(owner: HistoryOwner, target: EventTarget | null, body: HTMLElement) {
    owner.trackModal(target, body);
    if (owner === this.value.semantic || !owner.hasModal() || owner.retired) return;
    // An asynchronous native preview can arrive after its selection has left.
    // Retire that actual owner immediately, including its portal focus effects.
    const current = this.value.current === owner ? this.value.previous : this.value.current;
    const previous = this.value.current === owner || this.value.previous === owner ? undefined : this.value.previous;
    const visible = this.value.current === owner || this.value.previous === owner;
    if (visible) { clearTimeout(this.timer); this.timer = undefined; }
    this.emit({ ...this.value, current, previous, cached: this.value.cached.filter(item => item !== owner),
      epoch: this.value.epoch + (visible ? 1 : 0), waiting: this.value.waiting && current === this.value.current, transitioning: Boolean(current) && this.value.transitioning });
    this.retire(owner);
    this.presentLatest();
  }
  private presentLatest() {
    const owner = this.pending;
    if (!owner?.ready || this.disposed) return;
    if (owner === this.value.current) { this.pending = undefined; return; }
    if (owner === this.value.previous) {
      clearTimeout(this.timer); this.timer = undefined;
      this.pending = undefined;
      this.emit({ ...this.value, current: owner, previous: this.value.current, epoch: this.value.epoch + 1, transitioning: true, waiting: false });
      return;
    }
    if (this.value.previous && !this.preference?.matches) return;
    if (!owner.prepared) {
      if (this.value.preparing !== owner) this.emit({ ...this.value, preparing: owner,
        cached: this.limit([...this.value.cached], this.value.current ? 2 : 1) });
      return;
    }
    this.pending = undefined;
    const previous = this.preference?.matches ? undefined : this.value.current;
    const cached = this.value.cached.filter(item => item !== owner);
    if (!previous && this.value.current) cached.push(this.value.current);
    // After a modal owner retires, the next body still enters through the same
    // spatial handoff. The first-ever body keeps its ordinary immediate paint.
    const transitioning = !this.preference?.matches && (Boolean(previous) || this.value.epoch > 0);
    this.emit({ ...this.value, current: owner, previous, preparing: undefined, cached: this.limit(cached, previous ? 2 : 1), epoch: this.value.epoch + 1, transitioning, waiting: false });
  }
  /** API readiness admits a shallow seat; only its committed native content can enter. */
  prepared(owner: HistoryOwner) {
    if (this.disposed || owner.disposed || owner.retired) return;
    owner.prepared = true;
    this.presentLatest();
  }
  waitForImages(owner: HistoryOwner, epoch: number) {
    if (owner !== this.value.current || epoch !== this.value.epoch || this.value.waiting) return;
    clearTimeout(this.timer); this.timer = undefined;
    owner.imageWaitStarted ??= this.doc?.defaultView?.performance.now() ?? performance.now();
    this.emit({ ...this.value, waiting: true });
  }
  imagesPainted(owner: HistoryOwner, epoch: number) {
    if (this.disposed || owner !== this.value.current || epoch !== this.value.epoch || !this.value.waiting) return;
    owner.imageWaitStarted = undefined;
    this.emit({ ...this.value, waiting: false, transitioning: this.value.transitioning || !this.preference?.matches });
  }
  /** Least recently shown bodies retire through the same committed-unmount ledger. */
  private limit(cached: HistoryOwner[], painted: number) {
    while (cached.length + painted > 3) this.retire(cached.shift()!);
    return cached;
  }
  /** The incoming body's layout commit starts the bounded handoff, not its network readiness. */
  painted(owner: HistoryOwner, epoch: number) {
    if (owner !== this.value.current || epoch !== this.value.epoch || this.timer || this.value.waiting || !this.value.transitioning) return;
    if (this.preference?.matches) { this.finish(epoch); return; }
    // Normal retirement follows the visible WAAPI endpoint. This only handles
    // interrupted/unavailable browser effects; completion never gates input.
    this.timer = setTimeout(() => this.finish(epoch), 650);
  }
  complete(owner: HistoryOwner, epoch: number) { if (owner === this.value.current && epoch === this.value.epoch && this.value.transitioning && !this.value.waiting) this.finish(epoch); }
  private finish(epoch: number) {
    if (this.disposed || epoch !== this.value.epoch) return;
    clearTimeout(this.timer); this.timer = undefined;
    const previous = this.value.previous;
    this.emit({ ...this.value, previous: undefined, cached: this.limit(previous ? [...this.value.cached, previous] : [...this.value.cached], 1), transitioning: false, waiting: false });
    this.presentLatest();
  }
  private retire(owner: HistoryOwner) { owner.retire(); }
  private reduce = () => { if (this.preference?.matches && !this.value.waiting) this.finish(this.value.epoch); };
  dispose() {
    if (this.disposed) return;
    this.disposed = true; clearTimeout(this.timer);
    this.preference?.removeEventListener('change', this.reduce);
    for (const owner of this.owners) owner.dispose();
    this.owners.clear(); this.listeners.clear();
  }
}

type BodyProps = {
  owner: HistoryOwner; current: boolean; visible: boolean; active: boolean; preparing: boolean; transitioning: boolean; waiting?: boolean; epoch: number; deck: NativeHistoryDeck;
  Viewport: ComponentType<ConversationViewportProps>; SessionProvider: SessionProviderComponent;
  renderBody: () => ReactNode;
};
function animationStartTime(doc: Document) {
  const perfNow = doc.defaultView?.performance.now() ?? performance.now();
  const timelineNow = doc.timeline?.currentTime;
  // Within an awake frame, document.timeline can hold the preceding frame timestamp while a heavy native body commits.
  // After iOS WKWebView lock/background suspension, performance.now() and document.timeline can diverge by many seconds;
  // clamping to document.timeline prevents scheduling fill:'backwards' animations far in the future at opacity:0.
  return typeof timelineNow === 'number' && timelineNow >= 0 && Math.abs(perfNow - timelineNow) > 2000
    ? timelineNow : perfNow;
}

function HistoryBody({ owner, current, visible, active, preparing, transitioning, waiting, epoch, deck, Viewport, SessionProvider, renderBody }: BodyProps) {
  const root = useRef<HTMLDivElement>(null);
  const motion = useRef<{ x: MotionTrajectory; alpha: MotionTrajectory; started: number } | undefined>(undefined);
  const animation = useRef<Animation | undefined>(undefined);
  const fresh = useRef(true);
  const [content, setContent] = useState(!preparing);
  useLayoutEffect(() => owner.mount(), [owner]);
  // External-store selections are synchronous. Admit the shell first so its
  // reference is owned, then let React yield while building an uncached body.
  // Superseding selection unmounts this shell and cancels that pending work.
  useEffect(() => {
    if (!preparing) return;
    startTransition(() => setContent(true));
    const timer = setTimeout(() => setContent(true), 240);
    return () => clearTimeout(timer);
  }, [preparing]);
  useLayoutEffect(() => { if (content && preparing) deck.prepared(owner); }, [content, preparing, deck, owner]);
  // DSH also runs React 18, where boolean JSX inert is not serialized.
  useLayoutEffect(() => { root.current!.inert = !active; }, [active]);
  useLayoutEffect(() => {
    const node = root.current!;
    const now = animationStartTime(node.ownerDocument);
    const before = motion.current;
    const visibleTime = animation.current?.currentTime;
    const elapsed = typeof visibleTime === 'number' ? visibleTime : now - (before?.started ?? now);
    const newlyVisible = fresh.current;
    const x = before ? trajectoryAt(before.x, elapsed) : { x: newlyVisible && current ? 18 : 0, v: 0 };
    const alpha = before ? trajectoryAt(before.alpha, elapsed) : { x: newlyVisible && current ? 0 : 1, v: 0 };
    fresh.current = false;
    const previousEffect = animation.current;
    animation.current = undefined; previousEffect?.cancel();
    if (!visible) {
      motion.current = undefined; fresh.current = true;
      node.style.transform = 'none'; node.style.opacity = '0';
      return;
    }
    const needsImages = current && newlyVisible && pendingHistoryImages(node).length > 0;
    if (waiting || needsImages) {
      const still = ({ x }: { x: number }): MotionTrajectory => ({ duration: 180, samples: [{ x, v: 0 }, { x, v: 0 }] });
      motion.current = { x: still(x), alpha: still(alpha), started: now };
      node.style.transform = `translateX(${x.x}px)`; node.style.opacity = String(alpha.x);
      if (needsImages) deck.waitForImages(owner, epoch);
      return;
    }
    const reduced = nativeMotionPolicy.reduced(node.ownerDocument);
    const targetX = current ? 0 : -18, targetAlpha = current ? 1 : 0;
    motion.current = { x: springTrajectory(x, targetX, 180, { response: 0.22, damping: 0.86, overshoot: 2 }), alpha: springTrajectory(alpha, targetAlpha, 180, { response: 0.22, damping: 1, overshoot: 0 }), started: now };
    node.style.transform = `translateX(${targetX}px)`;
    node.style.opacity = String(targetAlpha);
    // The host keeps a different session's transcript covered until the new
    // owner is presented. Finish behind that cover as soon as it can paint.
    const covered = node.ownerDocument.documentElement.hasAttribute('data-worka-history-pending');
    if (!transitioning || reduced || covered || !node.animate) {
      motion.current = undefined;
      node.style.transform = 'none';
      if (current && transitioning) deck.complete(owner, epoch);
      return;
    }
    const xs = motion.current.x.samples, as = motion.current.alpha.samples;
    animation.current = node.animate(xs.map((sample, index) => ({ offset: index / (xs.length - 1), transform: `translateX(${sample.x}px)`, opacity: Math.min(1, Math.max(0, as[index]!.x)) })), { duration: 180, fill: 'backwards', easing: 'linear' });
    const effect = animation.current;
    effect.startTime = now;
    void effect.finished.then(() => { if (animation.current === effect && current) deck.complete(owner, epoch); }, () => {});
    const unwatch = nativeMotionPolicy.onCanvas(node.ownerDocument, () => {
      if (animation.current !== effect) return;
      animation.current = undefined; effect.cancel(); motion.current = undefined;
      node.style.transform = 'none'; node.style.opacity = String(targetAlpha);
      if (current) deck.complete(owner, epoch);
    });
    if (current) deck.painted(owner, epoch);
    return unwatch;
  }, [owner, current, visible, transitioning, waiting, epoch, deck]);
  useLayoutEffect(() => {
    if (current && waiting) return waitForHistoryImagePaint(root.current!, () => deck.imagesPainted(owner, epoch), owner.imageSeats, owner.imageWaitStarted);
  }, [current, waiting, deck, owner, epoch]);
  useLayoutEffect(() => () => animation.current?.cancel(), []);
  // Native reading policy owns retained scrollports too: resize compensation
  // must reach its new tail before this history becomes interactive again.
  return <div ref={root} data-worka-history-owner={owner.key} data-worka-history-home={owner.home || undefined} data-worka-history-current={current || undefined}
    data-worka-history-visible={visible || undefined}
    data-worka-history-readonly={!active || undefined} aria-hidden={!active || undefined}
    onFocusCapture={event => { if (root.current) deck.focus(owner, event.target, root.current); }}
    style={{ position: 'absolute', inset: 0, contain: active ? undefined : 'layout paint', visibility: visible ? undefined : 'hidden', pointerEvents: active ? undefined : 'none' }}>
    <Viewport sessionId={owner.reference.sessionId} active={active}>
      <SessionProvider session={owner.reference}>{content && renderBody()}</SessionProvider>
    </Viewport>
  </div>;
}
function HistoryLoading({ entering, children }: { entering: boolean; children: ReactNode }) {
  const root = useRef<HTMLDivElement>(null), previous = useRef(entering);
  useLayoutEffect(() => {
    const node = root.current!;
    const was = previous.current; previous.current = entering;
    if (!entering || was || !node.animate || nativeMotionPolicy.reduced(node.ownerDocument)) return;
    const animation = node.animate([{ opacity: .65 }, { opacity: 0 }], { duration: 120, fill: 'backwards', easing: 'ease-out' });
    animation.startTime = animationStartTime(node.ownerDocument);
    void animation.finished.catch(() => {});
    const unwatch = nativeMotionPolicy.onCanvas(node.ownerDocument, () => animation.cancel());
    return () => { unwatch(); animation.cancel(); };
  }, [entering]);
  return <div ref={root} role={entering ? undefined : 'status'} aria-hidden={entering || undefined} data-worka-history-loading=""
    style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', fontSize: 13, opacity: entering ? 0 : .65 }}>{children}</div>;
}

export function presentedHistorySession(value: Snapshot) {
  return value.current && value.current === value.semantic && !value.transitioning && !value.waiting
    ? value.current.reference.sessionId : undefined;
}

export function RetainedHistory({ deck, Viewport, SessionProvider, renderBody, loading, failed, onPresented }: Omit<BodyProps, 'owner' | 'current' | 'visible' | 'active' | 'preparing' | 'transitioning' | 'waiting' | 'epoch'> & { loading?: ReactNode; failed?: ReactNode; onPresented?: (sessionId: string | undefined) => void }) {
  const value = useSyncExternalStore(deck.subscribe, deck.getSnapshot);
  useLayoutEffect(() => {
    // Child layout effects can discover undecoded images during this commit.
    // Report the live deck, rather than admitting that earlier render snapshot.
    onPresented?.(presentedHistorySession(deck.getSnapshot()));
  }, [deck, value, onPresented]);
  const imageWaitEpoch = useRef<number | undefined>(undefined);
  if (value.waiting) imageWaitEpoch.current = value.epoch;
  const imageHandoff = value.transitioning && imageWaitEpoch.current === value.epoch;
  return <>{value.failedSessionId && <div role="alert" style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', fontSize: 13, opacity: 0.65 }}>{failed}</div>}
  <div data-worka-history-deck="" data-pending={!presentedHistorySession(value) || undefined} style={{ position: 'relative', flex: 1, minHeight: 0, overflow: 'hidden' }}>
    {/* A previous session's history hides at once; the next one fades in when it is ready.
        Inactive histories are already inert and excluded from native find.
        Their searchable folds still build layout/style trees in WebKit unless
        removed from layout. Keep the native DOM and restore its until-found
        behaviour as soon as this history becomes interactive. */}
    <style>{`[data-worka-history-readonly] [role="tooltip"], [data-worka-history-readonly] [hidden="until-found"]{display:none}
      [data-worka-history-deck]{transition:opacity var(--ui-duration, 180ms) ease-out}
      html[data-worka-mascot-stack] [data-worka-history-deck]{transition:none}
      [data-worka-history-pending] [data-worka-history-deck], [data-worka-history-deck][data-pending]{opacity:0;pointer-events:none;transition:none}
      html[data-worka-split]:is([data-worka-history-pending],[data-worka-seat-flight]) [data-worka-history-deck],
      html[data-worka-split] [data-worka-history-deck][data-pending]{opacity:0;pointer-events:none;transition:none}
      html:not([data-worka-reveal-moving],[data-worka-split]) [data-worka-embedded="expanded"] :is([data-worka-history-edge],[data-worka-history-plane]){transform:none !important}
      @media (prefers-reduced-motion: reduce){html[data-worka-split] [data-worka-embedded] [data-worka-history-deck],[data-worka-history-deck]{transition:none}}`}</style>
    {/* A same-origin host reveals the history with a moving clip. It moves this edge (and its fade) with that clip and
        counter-moves the plane, so only the history fades at the clip; the composer below it never does. */}
    <div data-worka-history-edge="" style={{ position: 'absolute', inset: 0 }}><div data-worka-history-plane="" style={{ position: 'absolute', inset: 0 }}>
      {value.semantic && (!value.current || value.waiting || imageHandoff || value.transitioning && !value.previous) && <HistoryLoading entering={Boolean(value.current) && !value.waiting}>{loading}</HistoryLoading>}
      {[value.current, value.previous, value.preparing, ...value.cached].filter((owner): owner is HistoryOwner => Boolean(owner)).sort((left, right) => left.key - right.key).map(owner =>
        <HistoryBody key={owner.key} {...{ deck, Viewport, SessionProvider, renderBody }} owner={owner}
          current={owner === value.current} visible={owner === value.current || owner === value.previous} preparing={owner === value.preparing} transitioning={value.transitioning} waiting={value.waiting}
          active={owner === value.semantic && owner === value.current && !value.transitioning && !value.waiting} epoch={value.epoch} />)}
    </div></div>
  </div></>;
}
