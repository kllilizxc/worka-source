import { IFRAME_BRIDGE_VERSION } from '../sdk/runtime/src/bridge';
import type { CommentRect } from './comment-contract';
import { DOM_SNAPSHOT_DEADLINE_MS, DOM_SNAPSHOT_ERRORS, type DomSnapshotReply, validDomSnapshotReply } from './dom-snapshot-contract';

/** One framework capture, bound to this window and cancelled by navigation. */
export function requestFrameSnapshot(frame: HTMLIFrameElement, clip: CommentRect, selectedAt: number, scale: number): Promise<Blob> {
  // The renderer may traverse a readable same-origin document. postMessage's
  // sender remains this executing realm, rather than the iframe's ownerDocument.
  const view = window;
  const source = frame.src, target = frame.contentWindow;
  const url = new URL(source || 'about:blank', frame.ownerDocument.baseURI), token = url.searchParams.get('token');
  if (!target || !token || url.searchParams.get('origin') !== view.origin)
    return Promise.reject(new Error(DOM_SNAPSHOT_ERRORS.embedded));
  const requestId = crypto.randomUUID(), deadlineAt = selectedAt + DOM_SNAPSHOT_DEADLINE_MS;
  if (Date.now() > deadlineAt) return Promise.reject(new Error(DOM_SNAPSHOT_ERRORS.changed));
  return new Promise((resolve, reject) => {
    const finish = (reply: DomSnapshotReply) => {
      clearTimeout(timer); view.removeEventListener('message', receive); frame.removeEventListener('load', navigated);
      if ('error' in reply) reject(new Error(reply.error));
      else if (!frame.isConnected || frame.src !== source) reject(new Error(DOM_SNAPSHOT_ERRORS.frameChanged));
      else if (reply.capturedAt < selectedAt - 20 || reply.capturedAt > deadlineAt) reject(new Error(DOM_SNAPSHOT_ERRORS.changed));
      else resolve(reply.png);
    };
    const navigated = () => finish({ error: DOM_SNAPSHOT_ERRORS.frameChanged });
    const receive = (event: MessageEvent) => {
      const message = event.data;
      if (event.source !== target || (event.origin !== url.origin && event.origin !== 'null')
        || message?.bridge !== 'dsh-workbench-iframe' || message.version !== IFRAME_BRIDGE_VERSION
        || message.kind !== 'snapshot' || message.token !== token || message.requestId !== requestId) return;
      if (Date.now() > deadlineAt) finish({ error: DOM_SNAPSHOT_ERRORS.changed });
      else finish(validDomSnapshotReply(message) ? message : { error: DOM_SNAPSHOT_ERRORS.failed });
    };
    const timer = setTimeout(() => finish({ error: DOM_SNAPSHOT_ERRORS.unavailable }), Math.max(0, deadlineAt - Date.now()));
    view.addEventListener('message', receive); frame.addEventListener('load', navigated, { once: true });
    try {
      target.postMessage({ bridge: 'dsh-workbench-parent', version: IFRAME_BRIDGE_VERSION, kind: 'snapshot', token,
        requestId, deadlineAt, selectedAt, scale, clip }, '*');
    } catch { finish({ error: DOM_SNAPSHOT_ERRORS.frameChanged }); }
  });
}
