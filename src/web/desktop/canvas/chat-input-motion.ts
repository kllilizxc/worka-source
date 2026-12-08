import { CHAT_SWITCH_ENTER_MS, CHAT_SWITCH_EXIT_MS, chatSwitchPose } from './chat-switch';

const bubbleMotionOwners = new WeakMap<Element, ChatInputMotion>();

/** Browser hit testing must follow the same trajectory as the presenter's
 * chat picture. An element's own transform is excluded from its canvas
 * capture, so moving the root does not force a full-surface capture per frame. */
export class ChatInputMotion {
  private animation?: Animation;
  private frame?: HTMLIFrameElement;
  private observer?: MutationObserver;
  private sliding = false;
  private readonly board?: Element | null;
  constructor(private readonly element: HTMLElement) {
    this.board = element.closest?.('.desktop-canvas');
    if (this.board) { bubbleMotionOwners.set(this.board, this); this.board.setAttribute('data-chat-transition', ''); }
  }

  private readonly frameLoaded = () => {
    try { this.frame?.contentDocument?.documentElement.toggleAttribute('data-worka-canvas-slide', this.sliding); }
    catch { /* A cross-origin frame owns its own input. */ }
  };
  private bindFrame() {
    const next = this.element.querySelector('iframe') ?? undefined;
    if (next === this.frame) return;
    try { this.frame?.contentDocument?.documentElement.toggleAttribute('data-worka-canvas-slide', false); } catch { /* Frame was detached or changed origin. */ }
    this.frame?.removeEventListener('load', this.frameLoaded);
    this.frame = next;
    this.frame?.addEventListener('load', this.frameLoaded);
    this.frameLoaded();
  }
  private mark(sliding: boolean) {
    this.sliding = sliding;
    try {
      this.bindFrame();
      if (sliding && !this.observer) {
        const Observer = this.element.ownerDocument?.defaultView?.MutationObserver;
        if (Observer) { this.observer = new Observer(() => this.bindFrame()); this.observer.observe(this.element, { childList: true, subtree: true }); }
      } else if (!sliding) {
        this.frameLoaded();
        this.observer?.disconnect(); this.observer = undefined;
        this.frame?.removeEventListener('load', this.frameLoaded); this.frame = undefined;
      }
    } catch { /* A detached or cross-origin frame keeps its own input behavior. */ }
  }

  hold(offset: number) {
    this.mark(true);
    this.animation?.cancel();
    this.animation = this.element.animate([{ transform: `translateY(${offset}px)` }, { transform: `translateY(${offset}px)` }], { duration: 1, fill: 'both' });
  }

  exit(start: number, from: number, distance: number) {
    this.animate(start, CHAT_SWITCH_EXIT_MS, time => from + (distance - from) * chatSwitchPose(time).offset);
  }

  enter(start: number, distance: number) {
    this.animate(start, CHAT_SWITCH_ENTER_MS, time => distance * chatSwitchPose(CHAT_SWITCH_EXIT_MS + time).offset);
  }

  switch(start: number, from: number, distance: number) {
    this.animate(start, CHAT_SWITCH_EXIT_MS + CHAT_SWITCH_ENTER_MS, time => {
      const pose = chatSwitchPose(time);
      return pose.phase === 'exit' ? from + (distance - from) * pose.offset : distance * pose.offset;
    });
  }

  private animate(start: number, duration: number, offset: (time: number) => number) {
    this.animation?.cancel();
    // Sampling at 240 Hz keeps compositor hit testing within a fraction of a
    // pixel of the worker spring even on a 120 Hz display.
    const frames = Math.ceil(duration / (1000 / 240));
    const keyframes = Array.from({ length: frames + 1 }, (_, i) => {
      const fraction = i / frames;
      return { offset: fraction, transform: `translateY(${offset(duration * fraction)}px)` };
    });
    const animation = this.animation = this.element.animate(keyframes, { duration, fill: 'both' });
    animation.startTime = start - this.element.ownerDocument.defaultView!.performance.timeOrigin;
  }

  clear() {
    this.animation?.cancel(); this.animation = undefined; this.mark(false);
    if (this.board && bubbleMotionOwners.get(this.board) === this) {
      bubbleMotionOwners.delete(this.board); this.board.removeAttribute('data-chat-transition');
    }
  }
}
