import { springTrajectory, trajectoryAt, type MotionTrajectory } from '../surface-motion';
import { chatArrivalTrajectory, TAG_ALPHA_SPRING, TAG_ARRIVAL_DURATION, TAG_LABEL_DURATION, TAG_LABEL_OFFSET, TAG_SLIDE_SPRING } from './tag-arrival-trajectory';
type SlidePose = { x: number; v: number; alpha: number; av: number };
type SlideMotion = { animation: Animation; x: MotionTrajectory; alpha: MotionTrajectory };
const planes = new WeakMap<HTMLElement, SlideMotion>(), labels = new WeakMap<HTMLElement, SlideMotion>();
type PresentedArrival = { startedAt: number; plane: MotionTrajectory; label: MotionTrajectory; alpha: MotionTrajectory };
const presented = new WeakMap<HTMLElement, PresentedArrival>(), presentedLabels = new WeakMap<HTMLElement, HTMLElement>();

/** Keep the DOM exit's velocity-aware handover in sync with a presenter-owned
 * arrival, even though the real tag itself has no running animation. */
export function markPresentedArrival(tag: HTMLElement, travel: number, startedAt: number) {
  const motion: PresentedArrival = { startedAt, ...chatArrivalTrajectory(travel) };
  const label = tag.lastElementChild as HTMLElement | null;
  presented.set(tag, motion); if (label) presentedLabels.set(label, tag);
  return () => { if (presented.get(tag) === motion) { presented.delete(tag); if (label) presentedLabels.delete(label); } };
}
function presentedElapsed(tag: HTMLElement, motion: PresentedArrival) {
  const clock = tag.ownerDocument.defaultView?.performance ?? performance;
  return Math.max(0, clock.timeOrigin + clock.now() - motion.startedAt);
}
const planeCSS = `[data-worka-tag-plane]{isolation:isolate;overflow:hidden;background-color:transparent!important}
[data-worka-tag-plane]::before{content:"";position:absolute;inset:0;border-radius:inherit;background:var(--worka-tag-plane-background);z-index:-1;pointer-events:none}`;

/** The rounded viewport stays fixed; its painted background moves on the compositor. */
function slide(node: HTMLElement, from: SlidePose, to: { x: number; alpha: number }, duration: number, pseudoElement?: string, keep = false): SlideMotion {
  const x = springTrajectory(from, to.x, duration, TAG_SLIDE_SPRING);
  const alpha = springTrajectory({ x: from.alpha, v: from.av }, to.alpha, duration, TAG_ALPHA_SPRING);
  const animation = node.animate(x.samples.map((pose, index) => ({ offset: index / (x.samples.length - 1), transform: `translateX(${pose.x}px)`, opacity: Math.max(0, Math.min(1, alpha.samples[index]!.x)) })),
    { pseudoElement, duration, easing: 'linear', fill: keep ? 'both' : 'backwards' });
  return { animation, x, alpha };
}
function sample(node: HTMLElement, motion?: SlideMotion, pseudoElement?: string): SlidePose {
  if (motion && typeof motion.animation.currentTime === 'number') {
    const elapsed = motion.animation.currentTime, x = trajectoryAt(motion.x, elapsed), alpha = trajectoryAt(motion.alpha, elapsed);
    return { ...x, alpha: alpha.x, av: alpha.v };
  }
  const style = node.ownerDocument.defaultView!.getComputedStyle(node, pseudoElement);
  return { x: Number(style.transform.match(/^matrix\((.+)\)$/)?.[1]?.split(',')[4]) || 0, v: 0, alpha: Number(style.opacity || 1), av: 0 };
}
function capsulePlane(tag: HTMLElement, from: SlidePose, to: { x: number; alpha: number }, duration: number, keep: boolean) {
  const doc = tag.ownerDocument;
  if (!doc.querySelector('style[data-worka-tag-plane-style]')) {
    const style = doc.createElement('style'); style.dataset.workaTagPlaneStyle = ''; style.textContent = planeCSS; doc.head.append(style);
  }
  const computed = doc.defaultView!.getComputedStyle(tag);
  const background = tag.hasAttribute('data-worka-tag-plane') ? computed.getPropertyValue('--worka-tag-plane-background') : computed.backgroundColor;
  if (computed.position === 'static' || !computed.position) tag.style.position = 'relative';
  planes.get(tag)?.animation.cancel();
  tag.style.setProperty('--worka-tag-plane-background', background);
  tag.setAttribute('data-worka-tag-plane', '');
  const cleanup = (animation?: Animation) => {
    if (animation && planes.get(tag)?.animation !== animation) return;
    planes.delete(tag); tag.removeAttribute('data-worka-tag-plane'); tag.style.removeProperty('--worka-tag-plane-background');
  };
  try {
    const motion = slide(tag, from, to, duration, '::before', keep), { animation } = motion;
    planes.set(tag, motion);
    void animation.finished?.then(() => { if (!keep) cleanup(animation); }, () => cleanup(animation));
    return animation;
  } catch { cleanup(); return undefined; }
}

export function capsulePose(tag: HTMLElement): SlidePose | undefined {
  const presentation = presented.get(tag);
  if (presentation) return { ...trajectoryAt(presentation.plane, presentedElapsed(tag, presentation)), alpha: 1, av: 0 };
  if (!tag.hasAttribute('data-worka-tag-plane')) return;
  return sample(tag, planes.get(tag), '::before');
}

export function retractIdentityTag(tag: HTMLElement, travel: number, from?: SlidePose) {
  return capsulePlane(tag, from ?? { x: 0, v: 0, alpha: 1, av: 0 }, { x: -travel, alpha: 0 }, 180, true);
}
export function identityLabelPose(label: HTMLElement): SlidePose {
  const tag = presentedLabels.get(label), presentation = tag && presented.get(tag);
  if (tag && presentation) {
    const elapsed = presentedElapsed(tag, presentation), alpha = trajectoryAt(presentation.alpha, elapsed);
    return { ...trajectoryAt(presentation.label, elapsed), alpha: alpha.x, av: alpha.v };
  }
  return sample(label, labels.get(label));
}
function moveLabel(label: HTMLElement, from: SlidePose, to: { x: number; alpha: number }, keep = false) {
  labels.get(label)?.animation.cancel();
  const motion = slide(label, from, to, TAG_LABEL_DURATION, undefined, keep); labels.set(label, motion);
  void motion.animation.finished?.then(() => { if (!keep && labels.get(label) === motion) labels.delete(label); }, () => { if (labels.get(label) === motion) labels.delete(label); });
  return motion.animation;
}
export function retractIdentityLabel(label: HTMLElement, from?: SlidePose) {
  return moveLabel(label, from ?? identityLabelPose(label), { x: -8, alpha: 0 }, true);
}

/** Loading and native tags share one arrival clock across the iframe handover. */
export function unfoldIdentityTag(tag: HTMLElement | null, { startedAt }: { startedAt?: number } = {}): Animation[] | undefined {
  if (!tag || typeof tag.animate !== 'function' || tag.ownerDocument.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  const clock = tag.ownerDocument.defaultView?.performance ?? performance;
  const elapsed = startedAt === undefined ? 0 : Math.max(0, clock.timeOrigin + clock.now() - startedAt);
  if (elapsed >= TAG_ARRIVAL_DURATION) return;
  const bounds = tag.getBoundingClientRect(), circle = tag.firstElementChild?.getBoundingClientRect();
  if (!circle?.width || !bounds.width) return;
  const plane = capsulePlane(tag, { x: circle.right - bounds.right, v: 0, alpha: 1, av: 0 }, { x: 0, alpha: 1 }, TAG_ARRIVAL_DURATION, false);
  const animations = plane ? [plane] : [];
  if (plane) plane.currentTime = elapsed;
  const label = tag.lastElementChild;
  if (label && label !== tag.firstElementChild && elapsed < TAG_LABEL_DURATION) {
    const animation = moveLabel(label as HTMLElement, { x: TAG_LABEL_OFFSET, v: 0, alpha: 0, av: 0 }, { x: 0, alpha: 1 });
    animation.currentTime = elapsed;
    animations.push(animation);
  }
  return animations;
}
