import type { IdentityMotionHooks } from '../context';
import { ConversationIdentityMotion } from '../../conversation-surface/motion';
import { conversationTailPath } from '../../conversation-glyph';
import type { FlightPoint } from '../../conversation-surface/flight-trajectory';

function stamp(doc: Document, width: number, height: number) {
  const canvas = doc.createElement('canvas'), density = Math.max(3, doc.defaultView!.devicePixelRatio || 1);
  canvas.width = Math.ceil(width * density); canvas.height = Math.ceil(height * density);
  canvas.style.width = `${width}px`; canvas.style.height = `${height}px`;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.scale(canvas.width / width, canvas.height / height);
  return { canvas, ctx };
}

/** The circle already exists at the tag's moving seat. Its original carrier
 * sits above the iframe and follows the same reveal, so touchdown and the
 * native handover have one screen position even partway through a reveal. */
export class PictureIdentityMotion extends ConversationIdentityMotion {
  override move(icon: HTMLElement, origin: FlightPoint, reduced: boolean, hooks: IdentityMotionHooks = {}) {
    const face = icon.querySelector<HTMLCanvasElement>('canvas[data-conversation-face]');
    const tail = icon.querySelector<HTMLElement>('.native-conversation-identity-tail');
    const ribbon = face && tail && !reduced && !hooks.noteId ? stamp(icon.ownerDocument, 54, 36) : undefined;
    if (!face || !tail || !ribbon) { super.move(icon, origin, reduced, hooks); return; }

    const view = icon.ownerDocument.defaultView!;
    ribbon.ctx.fillStyle = view.getComputedStyle(face).borderTopColor;
    ribbon.ctx.fill(new Path2D(conversationTailPath));
    const home = hooks.sessionId ? icon.ownerDocument.querySelector<HTMLElement>(`.conversation-bubble[data-session-id="${view.CSS.escape(hooks.sessionId)}"] .conversation-bubble-symbol`) : null;
    const sourceScale = (home?.getBoundingClientRect().width || 24) / 24;
    // A visible dot leaves with its source. The destination has its own live
    // state, so the outgoing dot fades independently without repainting.
    const dot = home?.querySelector<HTMLCanvasElement>('canvas[data-conversation-state]');
    const dotStyle = dot ? view.getComputedStyle(dot) : undefined;
    const opacity = Number(dotStyle?.opacity ?? 0), side = parseFloat(dotStyle?.width ?? '') || 12;
    const signal = opacity > 0 && dot ? stamp(icon.ownerDocument, side, side) : undefined;
    if (signal && dot) {
      signal.ctx.drawImage(dot, 0, 0, side, side);
      signal.canvas.className = 'conversation-picture-signal'; signal.canvas.style.opacity = String(opacity);
    }
    super.move(icon, origin, reduced, {
      ...hooks,
      onStart: () => {
        icon.classList.add('conversation-picture-flight');
        tail.append(ribbon.canvas);
        if (signal) { home?.setAttribute('data-lent-signal', ''); icon.append(signal.canvas); }
        hooks.onStart?.();
      },
      onEnd: landed => {
        icon.classList.remove('conversation-picture-flight');
        ribbon.canvas.remove(); signal?.canvas.remove();
        if (signal) home?.removeAttribute('data-lent-signal');
        hooks.onEnd?.(landed);
      },
    }, sourceScale);
    if (signal?.canvas.isConnected) {
      const duration = icon.getAnimations?.()[0]?.effect?.getTiming().duration;
      if (typeof duration === 'number') signal.canvas.animate([{ opacity }, { opacity: 0 }], { duration, fill: 'forwards' });
      else signal.canvas.style.opacity = '0';
    }
  }
}
