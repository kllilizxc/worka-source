import { motionTime, springTrajectory, trajectoryAt, trajectoryFrames, type MotionTrajectory } from '../web/surface-motion';
import { nativeMotionPolicy } from './canvas-motion';
export type HistoryPose = { node: HTMLElement; x: number; v: number };
/** A fully painted transcript shifts into place. Semantic binding and the one
 * live composer never depend on animation completion or visual readiness. */
export class NativeHistoryReveal {
  private ticket?: string;
  private cleanup?: () => void;
  private preference?: MediaQueryList;
  private pose?: { node: HTMLElement; movement: MotionTrajectory; started: number };
  constructor(private doc: Document | undefined, private takePrevious?: () => HistoryPose | undefined) {
    this.preference = doc?.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)');
    this.preference?.addEventListener('change', this.cancel);
  }
  begin(sessionId: string, _after: unknown) { this.ticket = sessionId; }
  ready(sessionId: string) {
    const doc = this.doc;
    if (!doc || this.ticket !== sessionId) return;
    this.ticket = undefined;
    const previous = this.takePrevious?.() ?? this.freeze();
    this.cleanup?.();
    if (nativeMotionPolicy.reduced(doc)) {
      // freeze() preserves the sampled offset for a replacement trajectory;
      // a still handoff must instead leave the existing scrollport at rest.
      if (previous) previous.node.style.transform = '';
      return;
    }
    let observer: MutationObserver | undefined, timeout: ReturnType<typeof setTimeout> | undefined;
    let unwatchMotion: (() => void) | undefined;
    let closed = false, animation: Animation | undefined, scroll: HTMLElement | undefined;
    const cleanup = () => {
      if (closed) return; closed = true;
      observer?.disconnect(); unwatchMotion?.(); if (timeout) clearTimeout(timeout);
      animation?.cancel();
      if (scroll) scroll.style.transform = '';
      if (this.pose?.node === scroll) this.pose = undefined;
      if (this.cleanup === cleanup) this.cleanup = undefined;
    };
    this.cleanup = cleanup;
    unwatchMotion = nativeMotionPolicy.onCanvas(doc, cleanup);
    const reveal = () => {
      try {
        const surface = Array.from(doc.querySelectorAll<HTMLElement>('[data-conversation-session]')).find(node => node.dataset.conversationSession === sessionId);
        const node = surface?.querySelector<HTMLElement>(':scope > [data-conversation-scroll]');
        if (!node || !node.isConnected) return;
        observer?.disconnect(); if (timeout) clearTimeout(timeout);
        if (typeof node.animate !== 'function' || node.contains(doc.activeElement)) { cleanup(); return; }
        scroll = node;
        const movement = springTrajectory(previous ?? { x: 18, v: 0 }, 0, 180, { response: .18, damping: .86, overshoot: .6 });
        const started = motionTime();
        this.pose = { node, movement, started };
        animation = node.animate(trajectoryFrames(movement, sample => ({ transform: `translateX(${sample.x}px)` })), { duration: 180, fill: 'both' });
        animation.startTime = started;
        void animation.finished.then(cleanup, cleanup);
        // Paused or broken animation cannot retain temporary presentation state.
        timeout = setTimeout(cleanup, 650);
      } catch { cleanup(); }
    };
    const Observer = doc.defaultView?.MutationObserver;
    if (!Observer) { cleanup(); return; }
    observer = new Observer(reveal);
    observer.observe(doc.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-conversation-session'] });
    timeout = setTimeout(cleanup, 1000);
    reveal();
  }
  freeze(): HistoryPose | undefined {
    const pose = this.pose;
    if (!pose) return;
    const sample = trajectoryAt(pose.movement, motionTime() - pose.started);
    const result = { node: pose.node, ...sample };
    this.cleanup?.(); this.cleanup = undefined;
    pose.node.style.transform = `translateX(${result.x}px)`;
    return result;
  }
  cancel = () => { this.ticket = undefined; this.cleanup?.(); this.cleanup = undefined; this.takePrevious?.(); };
  dispose() { this.cancel(); this.preference?.removeEventListener('change', this.cancel); }
}
