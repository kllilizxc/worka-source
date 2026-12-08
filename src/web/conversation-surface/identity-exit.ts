import { capsulePose, identityLabelPose, retractIdentityLabel, retractIdentityTag } from './tag-arrival';
import { identityExitFrames, identityReturnPoseAt, IDENTITY_EXIT_DURATION, IDENTITY_FLIGHT_EXIT_DURATION, IDENTITY_FLIGHT_EXIT_EASING } from './identity-exit-motion';
import type { IdentityExitPresenter } from '../desktop/context';
type IdentitySource = { desktopId?: string; noteId?: string; sessionId?: string };
type TagSnapshot = { element: HTMLElement; rect: DOMRect; circle: { top: number; right: number; bottom: number; left: number; width: number }; plane?: ReturnType<typeof capsulePose>; label: ReturnType<typeof identityLabelPose> };

const appearance = ['display', 'align-items', 'justify-content', 'gap', 'padding', 'border', 'border-radius', 'background-color', 'color',
  'font-family', 'font-size', 'font-weight', 'line-height', 'letter-spacing', 'white-space', 'overflow', 'overflow-wrap', 'text-overflow',
  '-webkit-box-orient', '-webkit-line-clamp',
  'flex', 'box-sizing', 'opacity', 'transform', 'clip-path', 'width', 'height', 'min-width', 'max-width'];
export function freezeAppearance(source: Element, copy: HTMLElement | SVGElement) {
  const style = source.ownerDocument.defaultView!.getComputedStyle(source);
  for (const property of appearance) copy.style.setProperty(property, style.getPropertyValue(property));
}
export function cleanIdentityClone(copy: HTMLElement) {
  for (const node of [copy, ...copy.querySelectorAll('*')]) {
    node.removeAttribute('id'); node.removeAttribute('tabindex');
    for (const attribute of [...node.attributes]) if (attribute.name.startsWith('on')) node.removeAttribute(attribute.name);
  }
}

function copyGlyph(source: Element, clone: Element) {
  const marks = clone.querySelectorAll<HTMLCanvasElement>('canvas');
  source.querySelectorAll('canvas').forEach((canvas, index) => marks[index]?.getContext('2d')?.drawImage(canvas, 0, 0));
}

/** The old capsule lifts away as one painted surface in the composer's moving
 * identity seat. A partially unfolded capsule finishes its internal movement. */
export class ConversationIdentityExit {
  private previous?: { icon: HTMLElement; rect: DOMRect; source: IdentitySource; label?: string; color: string; background: string; tag?: TagSnapshot };
  private exits = new Map<HTMLElement, { animation?: Animation; label?: Animation; plane?: Animation; cancelPresenter?: () => void }>();
  remember(icon: HTMLElement, source: IdentitySource, label?: HTMLElement | null) {
    const style = icon.ownerDocument.defaultView?.getComputedStyle(icon);
    const copy = icon.cloneNode(true) as HTMLElement;
    copyGlyph(icon, copy);
    cleanIdentityClone(copy);
    copy.style.opacity = '1';
    copy.classList.remove('conversation-picture-flight');
    copy.querySelector('.native-conversation-identity-tail')?.remove();
    copy.querySelector('.conversation-picture-signal')?.remove();
    this.previous = { icon: copy, rect: icon.getBoundingClientRect(), source: { ...source }, label: (label?.querySelector('strong') ?? label)?.textContent ?? undefined, color: style?.color ?? '', background: style?.backgroundColor ?? '' };
  }
  /** Read the old native tag before its binding is hidden or replaced. No controls are copied. */
  captureTag(frame: HTMLIFrameElement | null, token?: string) {
    if (!this.previous || !frame) return;
    try {
      const tag = frame.contentDocument?.querySelector<HTMLElement>('[data-worka-identity-tag]');
      if (!tag || (token && tag.dataset.workaTagBinding !== token)) return;
      if (tag.ownerDocument.defaultView!.getComputedStyle(tag).visibility === 'hidden' && !tag.hasAttribute('data-worka-presenter-arrival')) return;
      const icon = tag.firstElementChild, label = tag.lastElementChild;
      if (!icon || !label || icon === label) return;
      const bounds = tag.getBoundingClientRect(), mark = icon.getBoundingClientRect(), seat = frame.getBoundingClientRect();
      if (!bounds.width || !bounds.height || !mark.width) return;
      const doc = frame.ownerDocument, copy = doc.createElement('div');
      freezeAppearance(tag, copy);
      const plane = capsulePose(tag);
      if (plane && tag.hasAttribute('data-worka-tag-plane')) copy.style.backgroundColor = tag.ownerDocument.defaultView!.getComputedStyle(tag).getPropertyValue('--worka-tag-plane-background');
      const circle = doc.importNode(icon, true) as HTMLElement;
      copyGlyph(icon, circle);
      freezeAppearance(icon, circle);
      const text = doc.createElement('span'); text.textContent = label.textContent;
      freezeAppearance(label, text);
      copy.append(circle, text); cleanIdentityClone(copy);
      this.previous.tag = { element: copy, plane, label: identityLabelPose(label as HTMLElement),
        rect: { left: seat.left + bounds.left, top: seat.top + bounds.top, width: bounds.width, height: bounds.height } as DOMRect,
        circle: { top: mark.top - bounds.top, right: bounds.right - mark.right, bottom: bounds.bottom - mark.bottom, left: mark.left - bounds.left, width: mark.width } };
    } catch { /* A cross-origin or unloading frame can still use the cached icon and title. */ }
  }
  depart(current: HTMLElement | null, _desktopId: string | undefined, reduced: boolean, flying = false, present?: IdentityExitPresenter, destination?: { x: number; y: number }) {
    if (reduced) this.cancel();
    const previous = this.previous; this.previous = undefined;
    if (!previous || reduced) return;
    const doc = previous.icon.ownerDocument, view = doc.defaultView;
    if (!view || typeof previous.icon.animate !== 'function') return;
    const tag = flying ? undefined : previous.tag;
    let start = tag?.rect ?? current?.getBoundingClientRect();
    if (!start?.width || !start.height) start = previous.rect;
    if (!start.width || !start.height) return;
    const carrier = flying ? previous.icon : tag?.element ?? doc.createElement('div');
    const seat = !flying && !destination ? current?.closest<HTMLElement>('.native-conversation-identity-flight') : null;
    carrier.inert = true; carrier.setAttribute('aria-hidden', 'true'); carrier.dataset.workaIdentityExit = '';
    Object.assign(carrier.style, { position: 'fixed', left: `${start.left}px`, top: `${start.top}px`, width: `${start.width}px`, height: `${start.height}px`, margin: '0', pointerEvents: 'none', zIndex: 'var(--z-conversation,40)' });
    (seat ?? doc.body).append(carrier); const exit: { animation?: Animation; label?: Animation; plane?: Animation; cancelPresenter?: () => void } = {}; this.exits.set(carrier, exit);
    try {
      // A circle replaced mid-flight has no visible capsule to retract.
      if (flying) {
        Object.assign(carrier.style, { borderRadius: '50%', color: previous.color, background: previous.background });
        if (present) {
          exit.cancelPresenter = present(carrier, { x: start.left, y: start.top, width: start.width, height: start.height }, { x: start.width / 2, y: start.height / 2 }, true, () => { this.exits.delete(carrier); carrier.remove(); }, 0, null, destination);
          return;
        }
        if (destination) {
          this.returnToBubble(carrier, { x: start.left + start.width / 2, y: start.top + start.height / 2 }, destination, exit);
          return;
        }
        const animation = carrier.animate([{ opacity: 1, transform: 'scale(1)' }, { opacity: 0, transform: 'scale(.6)' }], { duration: IDENTITY_FLIGHT_EXIT_DURATION, easing: IDENTITY_FLIGHT_EXIT_EASING, fill: 'both' });
        exit.animation = animation;
        void animation.finished.then(() => { this.remove(carrier); }, () => {});
        return;
      }
      if (!tag) {
        Object.assign(carrier.style, { display: 'inline-flex', alignItems: 'center', gap: '7px', padding: '4px 12px 4px 4px', width: 'max-content', height: `${start.height + 8}px`, left: `${start.left - 4}px`, top: `${start.top - 4}px`, borderRadius: '999px', color: previous.color, background: previous.background, fontSize: '12px', fontWeight: '650' });
        Object.assign(previous.icon.style, { position: 'relative', width: `${start.width}px`, height: `${start.height}px`, flex: 'none', borderRadius: '50%', color: previous.color, background: previous.background });
        carrier.append(previous.icon);
        const label = doc.createElement('span'); label.textContent = previous.label ?? '';
        Object.assign(label.style, { whiteSpace: 'nowrap', maxWidth: '200px', overflow: 'hidden', textOverflow: 'ellipsis' });
        carrier.append(label);
      }
      const bounds = carrier.getBoundingClientRect();
      const circle = tag?.circle ?? { top: 4, right: Math.max(0, bounds.width - start.width - 4), bottom: 4, left: 4, width: start.width };
      if (tag?.plane || tag && (Math.abs(tag.label.x) > .1 || tag.label.alpha < .999)) {
        exit.plane = retractIdentityTag(carrier, circle.right, tag.plane);
        const label = carrier.lastElementChild as HTMLElement;
        exit.label = retractIdentityLabel(label, tag.label);
        exit.label.finished.catch(() => {});
      }
      if (present) {
        exit.cancelPresenter = present(carrier, { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }, { x: circle.left + circle.width / 2, y: circle.top + circle.width / 2 }, false, () => this.remove(carrier), exit.plane || exit.label ? 180 : 0, seat, destination);
        return;
      }
      if (seat) {
        // The parent follows the native tag when width, drafts or the options
        // row move it. The outgoing capsule shares that seat without following
        // the new circle's independent flight transform.
        Object.assign(carrier.style, { position: 'absolute', left: `${-circle.left}px`, top: `${-circle.top}px` });
      }
      carrier.style.transformOrigin = `${circle.left + circle.width / 2}px ${circle.top + circle.width / 2}px`;
      if (destination) {
        this.returnToBubble(carrier, { x: bounds.x + circle.left + circle.width / 2, y: bounds.y + circle.top + circle.width / 2 }, destination, exit);
        return;
      }
      // Keep the glyph and title on one moving plane. The lift gives the new
      // identity room without animating three separate surfaces on every switch.
      const animation = carrier.animate(identityExitFrames.map((pose, index) => ({
        offset: index / (identityExitFrames.length - 1),
        transform: `translate(${pose.x}px, ${pose.y}px) rotate(${pose.rotation}deg) scale(${pose.scale})`,
        opacity: pose.opacity,
      })), { duration: IDENTITY_EXIT_DURATION, fill: 'both', easing: 'linear' });
      exit.animation = animation;
      void animation.finished.then(() => { this.remove(carrier); }, () => {});
    } catch { this.remove(carrier); }
  }
  private returnToBubble(carrier: HTMLElement, from: { x: number; y: number }, destination: { x: number; y: number }, exit: { animation?: Animation }) {
    const steps = Math.max(2, Math.ceil(IDENTITY_EXIT_DURATION / (1000 / 120)));
    const frames = Array.from({ length: steps + 1 }, (_, index) => {
      const pose = identityReturnPoseAt(IDENTITY_EXIT_DURATION * index / steps, from, destination);
      return { offset: index / steps, transform: `translate(${pose.x}px, ${pose.y}px) scale(${pose.scale})`, opacity: pose.opacity };
    });
    const animation = carrier.animate(frames, { duration: IDENTITY_EXIT_DURATION, fill: 'both', easing: 'linear' });
    exit.animation = animation;
    void animation.finished.then(() => this.remove(carrier), () => {});
  }
  private remove(carrier: HTMLElement) {
    const exit = this.exits.get(carrier); if (!exit) return;
    this.exits.delete(carrier); exit.cancelPresenter?.(); exit.label?.cancel(); exit.plane?.cancel(); exit.animation?.cancel(); carrier.remove();
  }
  cancel() { for (const carrier of this.exits.keys()) this.remove(carrier); }
  dispose() { this.cancel(); this.previous = undefined; }
}
