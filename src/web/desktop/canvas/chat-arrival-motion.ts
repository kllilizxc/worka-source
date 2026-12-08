import { cleanIdentityClone, freezeAppearance } from '../../conversation-surface/identity-exit';
import type { CanvasDesktopHost } from './host';
import { chatLayoutRect } from './host';
import type { Rect } from './scene';
import { markPresentedArrival } from '../../conversation-surface/tag-arrival';
import { TAG_ARRIVAL_DURATION } from '../../conversation-surface/tag-arrival-trajectory';
import { followCanvasSeat, once } from './chat-seat';

let sequence = 0;

/** A small, self-contained picture lets real chat changes continue to repaint
 * while the worker unfolds the capsule. The native tag remains at its final
 * layout, hidden only until its finished picture is captured. */
export function presentCanvasArrival(host: CanvasDesktopHost, tag: HTMLElement, startedAt?: number, onStarted?: () => void, onRejected?: () => void): (() => void) | undefined {
  const clock = tag.ownerDocument.defaultView?.performance ?? performance;
  if (startedAt !== undefined && clock.timeOrigin + clock.now() - startedAt >= TAG_ARRIVAL_DURATION) return;
  const start = startedAt ?? clock.timeOrigin + clock.now();
  const icon = tag.firstElementChild, label = tag.lastElementChild;
  if (!icon || !label || icon === label || !tag.isConnected || host.disposed) return;
  const box = tag.getBoundingClientRect(), mark = icon.getBoundingClientRect(), text = label.getBoundingClientRect();
  if (!box.width || !box.height || !mark.width) return;
  const frameElement = tag.ownerDocument.defaultView?.frameElement as HTMLElement | null;
  const frame = frameElement && chatLayoutRect(frameElement);
  const dx = frame?.left ?? 0, dy = frame?.top ?? 0;
  const rect: Rect = { x: box.left + dx, y: box.top + dy, width: box.width, height: box.height };
  const relative = (r: DOMRect): Rect => ({ x: r.left - box.left, y: r.top - box.top, width: r.width, height: r.height });
  const circle = relative(mark), labelRect = relative(text), id = `arrival-${++sequence}`;
  const doc = host.canvas.ownerDocument;
  const plane = doc.createElement('div'); freezeAppearance(tag, plane);
  const content = doc.importNode(tag, true) as HTMLElement;
  const sources = [tag, ...tag.querySelectorAll('*')], copies = [content, ...content.querySelectorAll('*')];
  for (let index = 0; index < sources.length; index++) freezeAppearance(sources[index]!, copies[index]! as HTMLElement | SVGElement);
  cleanIdentityClone(content);
  for (const node of [plane, content]) {
    node.inert = true; node.setAttribute('aria-hidden', 'true');
    Object.assign(node.style, { position: 'static', width: `${box.width}px`, height: `${box.height}px`, margin: '0', transform: 'none', opacity: '1', visibility: 'visible', pointerEvents: 'none' });
    host.canvas.appendChild(node);
  }
  content.style.setProperty('background', 'transparent', 'important');
  content.style.setProperty('border-color', 'transparent', 'important');
  let releaseWash: (() => void) | undefined = host.holdWashFinish();
  const visibility = tag.style.getPropertyValue('visibility'), priority = tag.style.getPropertyPriority('visibility');
  const unmark = markPresentedArrival(tag, box.width - circle.x - circle.width, start);
  tag.setAttribute('data-worka-presenter-arrival', '');
  tag.style.setProperty('visibility', 'hidden', 'important');
  let stopped = false, handingOver = false, sent = false, accepted = false, remaining = 2, timer: ReturnType<typeof setTimeout> | undefined;
  let cancelCapture: (() => void) | undefined, cancelWashWait: (() => void) | undefined;
  const restore = () => { tag.removeAttribute('data-worka-presenter-arrival'); if (visibility) tag.style.setProperty('visibility', visibility, priority); else tag.style.removeProperty('visibility'); };
  const captured = () => {
    if (stopped || --remaining) return;
    clearTimeout(timer);
    const elapsed = Math.max(0, clock.timeOrigin + clock.now() - start);
    sent = true;
    host.post({ kind: 'chat-arrival', id, rect, circle, label: labelRect, elapsed });
    timer = setTimeout(() => { if (accepted) handover(false); else stop(); }, 1000);
  };
  const releasePlane = host.register(plane, { id, role: () => 'chat-arrival-plane', rect: () => ({ x: 0, y: 0, width: box.width, height: box.height }), captured: once(captured) });
  const releaseContent = host.register(content, { id, role: () => 'chat-arrival-content', rect: () => ({ x: 0, y: 0, width: box.width, height: box.height }), captured: once(captured) });
  const unlisten = host.onMessage(message => {
    if (message.kind !== 'chat-arrival-accepted' && message.kind !== 'chat-arrival-rejected' && message.kind !== 'chat-arrival-end') return;
    if (message.id !== id) return;
    if (message.kind === 'chat-arrival-accepted' && !accepted) { accepted = true; onStarted?.(); }
    else if (message.kind === 'chat-arrival-rejected') stop();
    else if (message.kind === 'chat-arrival-end') handover();
  });
  const undispose = host.onDispose(() => stop());
  const panel = (frameElement ?? tag).closest<HTMLElement>('.native-conversation-popover');
  const view = doc.defaultView!;
  const stopFollowing = followCanvasSeat({ view, anchor: frameElement ?? tag, panel, observed: [tag, frameElement, panel], update: () => {
    if (stopped || !tag.isConnected) return false;
    const next = tag.getBoundingClientRect(), container = frameElement && chatLayoutRect(frameElement);
    if (Math.abs(next.width - rect.width) > .5 || Math.abs(next.height - rect.height) > .5) { handover(false); return false; }
    const x = next.left + (container?.left ?? 0), y = next.top + (container?.top ?? 0);
    if (Math.abs(rect.x - x) > .01 || Math.abs(rect.y - y) > .01) {
      rect.x = x; rect.y = y;
      if (sent) host.post({ kind: 'chat-arrival-retarget', id, rect: { ...rect } });
    }
  } });
  // A real title/content update must not wait behind a stale arrival picture.
  const mutation = typeof view.MutationObserver === 'function' ? new view.MutationObserver(() => handover(false)) : undefined;
  mutation?.observe(tag, { childList: true, characterData: true, subtree: true });
  timer = setTimeout(() => stop(), 750);
  function handover(waitForWash = true) {
    if (stopped || handingOver) return;
    if (!sent) { stop(); return; }
    if (waitForWash && !cancelWashWait) {
      cancelWashWait = host.afterCurrentChatWash(() => { cancelWashWait = undefined; handover(false); });
      if (cancelWashWait) { clearTimeout(timer); timer = setTimeout(() => handover(false), 2100); return; }
    }
    handingOver = true;
    clearTimeout(timer); cancelWashWait?.(); cancelWashWait = undefined; restore();
    // The tint's own handback joins this tag's capture.
    releaseWash?.(); releaseWash = undefined;
    cancelCapture = host.afterNextChatCapture(stop, id);
    if (!cancelCapture) { stop(); return; }
    const retry = () => {
      if (stopped) return;
      if (!host.retryChatCapture()) { stop(); return; }
      timer = setTimeout(retry, 750);
    };
    timer = setTimeout(retry, 750);
  }
  function stop() {
    if (stopped) return;
    stopped = true; clearTimeout(timer); cancelCapture?.(); cancelWashWait?.(); stopFollowing(); mutation?.disconnect();
    releaseWash?.(); releaseWash = undefined;
    unmark(); restore(); unlisten(); undispose(); releasePlane(); releaseContent(); plane.remove(); content.remove();
    host.post({ kind: 'chat-arrival-cancel', id });
    if (!accepted) onRejected?.();
  }
  return stop;
}
