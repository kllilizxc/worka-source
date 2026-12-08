import { NATIVE_ENVELOPE, validNativeMessage } from '../native-conversation-contract';
export type ReplyOriginRequest = { desktopId: string; sessionId: string; callId: string; noteId?: string };
export type ReplyOriginPoint = { x: number; y: number };
type Resolver = (request: ReplyOriginRequest, signal: AbortSignal) => Promise<ReplyOriginPoint | undefined> | undefined;
const resolvers = new Set<Resolver>();
export function registerReplyOriginResolver(resolver: Resolver) { resolvers.add(resolver); return () => { resolvers.delete(resolver); }; }
export async function requestReplyOrigin(request: ReplyOriginRequest, signal: AbortSignal) {
  if (signal.aborted) return;
  for (const resolve of resolvers) {
    const result = resolve(request, signal);
    if (result) return result;
  }
}
/** Bounded, source/token/session/call-checked native-frame geometry exchange. */
export function frameReplyOrigin(frame: HTMLIFrameElement, token: string, request: ReplyOriginRequest, signal: AbortSignal) {
  return new Promise<ReplyOriginPoint | undefined>(resolve => {
    const view = frame.ownerDocument.defaultView;
    if (!view || !frame.contentWindow || signal.aborted || !frame.isConnected) { resolve(undefined); return; }
    const requestId = crypto.randomUUID();
    const origin = view.location.origin;
    const finish = (point?: ReplyOriginPoint) => {
      clearTimeout(timer); view.removeEventListener('message', receive); signal.removeEventListener('abort', abort); resolve(point);
    };
    const abort = () => finish();
    const receive = (event: MessageEvent) => {
      const data = event.data;
      if (event.source !== frame.contentWindow || event.origin !== origin || !validNativeMessage(data, 'native-to-host')
        || data.type !== 'reply-origin' || data.token !== token || data.requestId !== requestId
        || data.sessionId !== request.sessionId || data.callId !== request.callId || data.noteId !== request.noteId) return;
      if (!data.rect || !frame.isConnected || frame.closest('[hidden]') || frame.clientWidth <= 0 || frame.clientHeight <= 0) { finish(); return; }
      const box = frame.getBoundingClientRect();
      const style = view.getComputedStyle(frame);
      if (box.width <= 0 || box.height <= 0 || style.visibility === 'hidden' || style.opacity === '0') { finish(); return; }
      const sx = box.width / frame.clientWidth, sy = box.height / frame.clientHeight;
      const x = box.left + (data.rect.left + data.rect.width / 2) * sx;
      const y = box.top + (data.rect.top + data.rect.height / 2) * sy;
      finish(x >= 0 && x <= view.innerWidth && y >= 0 && y <= view.innerHeight ? { x, y } : undefined);
    };
    const timer = setTimeout(abort, 1200);
    view.addEventListener('message', receive); signal.addEventListener('abort', abort, { once: true });
    frame.contentWindow.postMessage({ ...NATIVE_ENVELOPE, type: 'reply-origin-request', token, requestId, sessionId: request.sessionId, callId: request.callId, noteId: request.noteId }, origin);
  });
}

/** One decorative connector between two real, visible objects; owns no navigation or note state. */
export async function connectReplyToNote(card: HTMLElement, request: ReplyOriginRequest, signal: AbortSignal): Promise<void> {
  const view = card.ownerDocument.defaultView;
  if (!view || signal.aborted || view.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  const before = card.getBoundingClientRect();
  const source = await requestReplyOrigin(request, signal);
  if (!source || signal.aborted || !card.isConnected || card.closest('[hidden], [inert]')) return;
  const target = card.getBoundingClientRect();
  if (Math.abs(before.left - target.left) > 1 || Math.abs(before.top - target.top) > 1 || target.width <= 0 || target.height <= 0
    || target.right <= 0 || target.bottom <= 0 || target.left >= view.innerWidth || target.top >= view.innerHeight) return;
  const svg = card.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const path = card.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'path');
  const x = Math.max(0, Math.min(view.innerWidth, target.left + target.width / 2));
  const y = Math.max(0, Math.min(view.innerHeight, target.top + target.height / 2));
  svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('inert', ''); svg.dataset.noteReplyConnection = '';
  svg.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:10000;overflow:hidden';
  path.setAttribute('d', `M ${source.x} ${source.y} Q ${source.x} ${y} ${x} ${y}`);
  path.setAttribute('fill', 'none'); path.setAttribute('stroke', 'var(--primary, currentColor)'); path.setAttribute('stroke-width', '2');
  path.setAttribute('pathLength', '1'); path.setAttribute('stroke-dasharray', '1');
  svg.append(path);
  let animation: Animation | undefined;
  const cleanup = () => { animation?.cancel(); svg.remove(); };
  try {
    card.ownerDocument.body.append(svg);
    if (typeof path.animate !== 'function') return;
    signal.addEventListener('abort', cleanup, { once: true });
    animation = path.animate([{ strokeDashoffset: 1, opacity: 0 }, { strokeDashoffset: 0, opacity: .6, offset: .65 }, { strokeDashoffset: 0, opacity: 0 }], { duration: 420, easing: 'ease-out' });
    await animation.finished.catch(() => {});
  } finally { signal.removeEventListener('abort', cleanup); cleanup(); }
}
