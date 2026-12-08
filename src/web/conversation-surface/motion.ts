import { flightProfile, flightSamples, flightSampleAt, trailPose, FLIGHT_SAMPLE_MS, type FlightSample, type FlightProfile } from './flight-trajectory';
import type { IdentityMotionHooks } from '../desktop/context';
import type { NoteTagLaunch } from '../note-surface-motion';

type Point = { x: number; y: number };

/** Describe one two-dimensional flight; the compositor plays position, size and trail together. */
export class ConversationIdentityMotion {
  private raf = 0;
  private active = false;
  private settle?: (landed: boolean) => void;
  private retarget?: () => void;
  private plays = 0;
  private arrivals = 0;
  private icon?: HTMLElement;
  private tail?: HTMLElement;
  private poses?: Animation[];
  private samples: FlightSample[] = [];
  private started = 0;
  private duration = 0;
  private profile: FlightProfile = { lift: { x: 0, y: 0 }, swell: 0, duration: 0 };
  move(icon: HTMLElement, origin: Point, reduced: boolean, hooks: IdentityMotionHooks = {}, sourceScale = 1) {
    const displayed = this.active ? this.icon?.getBoundingClientRect() : undefined;
    const incoming = this.active ? this.current() : undefined;
    this.cancel();
    if (reduced || typeof requestAnimationFrame !== 'function') return;
    const destination = icon.getBoundingClientRect();
    if (!destination.width || !destination.height) return;
    const source = displayed ? { x: displayed.x + displayed.width / 2, y: displayed.y + displayed.height / 2 } : origin;
    if (!Number.isFinite(source.x) || !Number.isFinite(source.y) || source.x < 0 || source.y < 0 || source.x > window.innerWidth || source.y > window.innerHeight) return;
    if (!incoming) this.profile = flightProfile(source, { x: destination.x + destination.width / 2, y: destination.y + destination.height / 2 }, window.innerWidth);
    this.active = true; this.icon = icon;
    this.tail = icon.querySelector<HTMLElement>('.native-conversation-identity-tail') ?? undefined;
    this.settle = hooks.onEnd; this.retarget = hooks.retarget; this.arrivals = 0;
    hooks.onStart?.();
    icon.style.opacity = '1'; icon.style.willChange = 'transform';
    this.play(incoming ? { ...incoming, ...source } : { ...source, vx: 0, vy: 0, scale: sourceScale, vs: 0, age: 0 }, destination, incoming ? undefined : hooks.prepareLaunch?.());
  }
  /** A moved seat changes the spring's target, preserving the displayed position, velocity and size. */
  reseat(update: () => void) {
    const icon = this.icon, displayed = this.active ? icon?.getBoundingClientRect() : undefined;
    update();
    if (!icon || !displayed) return;
    const after = icon.getBoundingClientRect();
    // Rewriting a compensated layout seat can leave the visible glyph exactly
    // where it was. Its existing flight still has the right destination.
    if (Math.abs(after.x - displayed.x) < .5 && Math.abs(after.y - displayed.y) < .5
      && Math.abs(after.width - displayed.width) < .5 && Math.abs(after.height - displayed.height) < .5) return;
    const current = this.current();
    this.stop(); icon.style.transform = '';
    this.play({ ...current, x: displayed.x + displayed.width / 2, y: displayed.y + displayed.height / 2 }, icon.getBoundingClientRect());
  }
  private current(): FlightSample {
    const time = this.poses?.[0]?.currentTime ?? performance.now() - this.started;
    return flightSampleAt(this.samples, Number(time));
  }
  private play(source: FlightSample, destination: DOMRect, launch?: NoteTagLaunch) {
    const icon = this.icon!, tail = this.tail;
    this.plays++;
    const bx = destination.x + destination.width / 2, by = destination.y + destination.height / 2;
    const samples = flightSamples(source, { x: bx, y: by }, this.profile, launch);
    source = launch ? samples[launch.points.length - 1]! : source;
    this.samples = samples;
    const frames: Keyframe[] = [], trails: Keyframe[] = [];
    const transform = (sample: FlightSample) => `translate(${(sample.x - bx).toFixed(2)}px, ${(sample.y - by).toFixed(2)}px) scale(${sample.scale.toFixed(4)})`;
    let angle = Math.atan2(source.vy, source.vx);
    const ribbon = (sample: FlightSample) => {
      const trail = trailPose(sample, angle); angle = trail.angle;
      return { transform: `rotate(${angle}rad) scale(${trail.stretch.toFixed(4)}, ${trail.height.toFixed(4)})`, opacity: trail.opacity };
    };
    samples.forEach((sample, index) => {
      const offset = index / (samples.length - 1);
      frames.push({ offset, transform: transform(sample) });
      trails.push({ offset, ...ribbon(sample) });
    });
    const duration = this.duration = (samples.length - 1) * FLIGHT_SAMPLE_MS;
    this.started = performance.now();
    // Pose before the first paint, including in browsers without WAAPI.
    icon.style.transform = frames[0]!.transform as string;
    if (tail) { tail.style.transform = trails[0]!.transform as string; tail.style.opacity = String(trails[0]!.opacity); }
    if (typeof icon.animate === 'function') {
      const lead = icon.animate(frames, { duration, fill: 'both', easing: 'linear' });
      this.poses = [lead];
      if (tail) {
        const trail = tail.animate(trails, { duration, fill: 'both', easing: 'linear' });
        trail.finished.then(() => {}, () => {});
        this.poses.push(trail);
      }
      if (launch) for (const pose of this.poses) pose.startTime = launch.startTime;
      lead.finished.then(() => { if (this.poses?.[0] === lead) this.land(); }, () => {});
      return;
    }
    angle = Math.atan2(source.vy, source.vx);
    const frame = (now: number) => {
      const sample = flightSampleAt(samples, now - this.started);
      icon.style.transform = transform(sample);
      if (tail) { const pose = ribbon(sample); tail.style.transform = pose.transform; tail.style.opacity = String(pose.opacity); }
      if (now - this.started >= duration) { this.land(); return; }
      this.raf = requestAnimationFrame(frame);
    };
    this.raf = requestAnimationFrame(frame);
  }
  /** The seat is read once more on arrival. One that moved since its last read continues the flight (a reseat) instead of
   * landing beside the tag it hands over to. */
  private land() {
    const plays = this.plays;
    // A seat that keeps moving lands after a few follows rather than chasing it.
    if (this.arrivals++ < 3) this.retarget?.();
    if (this.active && plays === this.plays) this.finish(true);
  }
  private stop() {
    cancelAnimationFrame(this.raf); this.raf = 0;
    this.poses?.forEach(pose => pose.cancel()); this.poses = undefined;
  }
  private finish(landed: boolean) {
    this.stop();
    const icon = this.icon; this.icon = undefined;
    if (icon) { icon.style.opacity = ''; icon.style.transform = ''; icon.style.willChange = ''; }
    if (this.tail) { this.tail.style.transform = ''; this.tail.style.opacity = ''; this.tail = undefined; }
    this.active = false; this.retarget = undefined;
    const settle = this.settle; this.settle = undefined;
    settle?.(landed);
  }
  cancel() { if (this.active) this.finish(false); }
}

/** The canvas icon a conversation's tag flies out of dips and returns while its circle is away, as if it had lent it. */
export function dipHome(sessionId: string | undefined) {
  if (!sessionId) return;
  const icon = document.querySelector(`.conversation-bubble[data-session-id="${window.CSS.escape(sessionId)}"] .conversation-bubble-symbol`);
  if (!(icon instanceof HTMLElement) || typeof icon.animate !== 'function') return;
  icon.dispatchEvent(new CustomEvent('worka-bubble-dip', { bubbles: true }));
  icon.animate([{ transform: 'scale(1)', opacity: 1 }, { transform: 'scale(.7)', opacity: 0.3, offset: 0.25 }, { transform: 'scale(1)', opacity: 1 }], { duration: 820, easing: 'cubic-bezier(.3,.7,.2,1)' });
}
