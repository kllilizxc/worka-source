import { DOM_SNAPSHOT_ERRORS, NOTE_SNAPSHOT_ASSET } from './dom-snapshot-contract';
import { IFRAME_BRIDGE_VERSION } from '../sdk/runtime/src/bridge';

/** Stay inert until an authenticated capture request. The renderer installs its
 * own validator before load fires, then receives the original request once. */
function lazySnapshot(asset: string, version: number, busy: string, unavailable: string) {
  const url = new URL(location.href), token = url.searchParams.get('token'), origin = url.searchParams.get('origin');
  if (parent === window || !token || !origin) return;
  let loading = false, reportedCardFailure = false, retryAt = 0, retryDelay = 2000;
  let annotation: MessageEvent | undefined, card: MessageEvent | undefined;
  let init: MessageEvent | undefined, theme: MessageEvent | undefined, preview: MessageEvent | undefined;
  const replay = (event: MessageEvent) => window.dispatchEvent(new MessageEvent('message', {
    data: event.data, origin: event.origin, source: event.source,
  }));
  const fail = (event: MessageEvent, error: string) => (event.source as Window).postMessage({
    bridge: 'dsh-workbench-iframe', version, kind: 'snapshot', token, requestId: event.data.requestId, error,
  }, origin === 'null' ? '*' : origin);
  const load = () => {
    if (loading || (!annotation && !card && !preview)) return;
    loading = true;
    const script = document.createElement('script');
    const relayed = (globalThis as { __WORKA_SNAPSHOT_SOURCE__?: unknown }).__WORKA_SNAPSHOT_SOURCE__;
    const blobUrl = typeof relayed === 'string' && relayed.length > 0
      ? URL.createObjectURL(new Blob([relayed], { type: 'text/javascript' }))
      : undefined;
    script.src = blobUrl ?? new URL(asset, location.href).href;
    script.onload = () => {
      if (blobUrl) URL.revokeObjectURL(blobUrl);
      window.removeEventListener('message', receive);
      window.removeEventListener('online', load);
      if (theme) replay(theme);
      if (init) replay(init);
      if (annotation) replay(annotation);
      if (card) replay(card);
      if (preview) replay(preview);
    };
    script.onerror = () => {
      if (blobUrl) {
        URL.revokeObjectURL(blobUrl);
        delete (globalThis as { __WORKA_SNAPSHOT_SOURCE__?: unknown }).__WORKA_SNAPSHOT_SOURCE__;
      }
      script.remove(); loading = false;
      if (annotation) fail(annotation, unavailable);
      annotation = undefined;
      if (card && !reportedCardFailure) {
        parent.postMessage({ bridge: 'dsh-workbench-iframe', version, kind: 'card-picture-error', token, reason: 'asset' }, origin === 'null' ? '*' : origin);
        reportedCardFailure = true;
        // Repeated same-request syncs during an outage retry with backoff.
        retryAt = Date.now() + retryDelay; retryDelay = Math.min(retryDelay * 2, 60_000);
      }
      if (card || preview) window.addEventListener('online', load, { once: true });
    };
    document.head.appendChild(script);
  };
  const receive = (event: MessageEvent) => {
    const message = event.data;
    if (event.origin !== origin || message?.bridge !== 'dsh-workbench-parent'
      || message.version !== version || message.token !== token) return;
    if (event.source === parent && message.kind === 'card-picture') {
      if (!Number.isFinite(message.scale) || message.scale < 0 || message.scale > 4) return;
      const same = message.scale === (card?.data.scale ?? 0) && (message.epoch ?? 0) === (card?.data.epoch ?? 0);
      if (same && !(message.scale > 0 && reportedCardFailure && Date.now() >= retryAt)) return;
      reportedCardFailure = false;
      card = message.scale ? event : undefined;
    } else if (event.source === parent && message.kind === 'init' && (message.mode === 'expanded' || message.mode === 'compact')) {
      init = event;
      if (message.mode === 'expanded') card = undefined;
      else preview = undefined;
      return;
    } else if (event.source === parent && message.kind === 'theme') {
      theme = event;
      return;
    } else if (event.source === parent && message.kind === 'detail-preview-pause') {
      preview = undefined;
      return;
    } else if (event.source === parent && message.kind === 'detail-preview-start') {
      if (init?.data.mode !== 'expanded') return;
      preview = event;
      load();
      return;
    } else {
      if (message.kind !== 'snapshot' || !Number.isFinite(message.deadlineAt) || message.deadlineAt < Date.now()) return;
      let ancestor = parent;
      while (event.source !== ancestor && ancestor !== ancestor.parent) ancestor = ancestor.parent;
      if (event.source !== ancestor) return;
      if (annotation) { fail(event, busy); return; }
      annotation = event;
    }
    load();
  };
  window.addEventListener('message', receive);
}

/** Framework capability shared by note and component HTML, independent of authored code. */
export function injectRuntimeSnapshot(html: string, enabled = true): string {
  // Author-provided <base> must not redirect the framework script.
  const tag = enabled ? `<script data-dsh-workbench-snapshot>(${lazySnapshot.toString()})(${JSON.stringify(NOTE_SNAPSHOT_ASSET)},${IFRAME_BRIDGE_VERSION},${JSON.stringify(DOM_SNAPSHOT_ERRORS.busy)},${JSON.stringify(DOM_SNAPSHOT_ERRORS.unavailable)})</script>` : '';
  if (html.includes('data-dsh-workbench-snapshot')) return html.replace(/<script\b[^>]*data-dsh-workbench-snapshot[^>]*>[\s\S]*?<\/script>/, () => tag);
  if (!enabled) return html;
  const end = html.lastIndexOf('</body>');
  return end < 0 ? `${html}\n${tag}` : `${html.slice(0, end)}${tag}\n${html.slice(end)}`;
}
