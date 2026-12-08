import { IFRAME_BRIDGE_VERSION } from '../sdk/runtime/src/bridge';
import { compactCardPictures } from './runtime-card-picture';
import { detailPreviews } from './runtime-detail-preview';
import { previewPresentation } from './detail-preview-contract';
import { renderDomSnapshot, snapshotBlob } from './dom-snapshot';
import { DOM_SNAPSHOT_DEADLINE_MS, DOM_SNAPSHOT_ERRORS } from './dom-snapshot-contract';

/** Host-injected capability. Note source and the public SDK never import this. */
const url = new URL(location.href);
const token = url.searchParams.get('token');
const origin = url.searchParams.get('origin');
if (parent !== window && token && origin) {
  // Only the direct parent owns this compact surface; ancestors may still
  // request an annotation capture of an embedded document.
  const cards = compactCardPictures(token, picture => parent.postMessage({
    bridge: 'dsh-workbench-iframe', version: IFRAME_BRIDGE_VERSION, kind: 'card-picture', token, picture,
    transient: document.documentElement.hasAttribute('data-worka-card-hover'),
  }, origin === 'null' ? '*' : origin), () => parent.postMessage({
    bridge: 'dsh-workbench-iframe', version: IFRAME_BRIDGE_VERSION, kind: 'card-picture-error', token, reason: 'capture',
  }, origin === 'null' ? '*' : origin));
  const previews = detailPreviews(preview => parent.postMessage({
    bridge: 'dsh-workbench-iframe', version: IFRAME_BRIDGE_VERSION, kind: 'detail-preview', token, ...preview,
  }, origin === 'null' ? '*' : origin));
  let mode: 'compact' | 'expanded' = 'compact', route: { pathname?: string; search?: string } | undefined;
  let locale: string | undefined, theme: unknown;
  let busy = false;
  const isAncestor = (source: MessageEventSource | null) => {
    for (let ancestor = parent; ; ancestor = ancestor.parent) {
      if (source === ancestor) return true;
      if (ancestor === ancestor.parent) return false;
    }
  };
  window.addEventListener('message', event => {
    const message = event.data;
    if (event.source === parent && event.origin === origin && message?.bridge === 'dsh-workbench-parent'
      && message.version === IFRAME_BRIDGE_VERSION && message.token === token) {
      if (message.kind === 'card-hover') {
        const hover = mode === 'compact' && message.hovered === true && document.querySelector('[data-worka-compact-hover]') !== null;
        document.documentElement.toggleAttribute('data-worka-card-hover', hover);
        return;
      }
      if (message.kind === 'card-picture') { cards.setScale(message.scale, message.epoch ?? 0); return; }
      if (message.kind === 'card-click-cancel') { cards.cancelClick(); return; }
      if (message.kind === 'card-click') {
        if (message.whenReady === true) {
          cards.clickWhenReady(message.pictureVersion, message.regionId, message.controlKey, message.point);
          return;
        }
        const handled = cards.click(message.pictureVersion, message.regionId, message.controlKey, message.point);
        if (typeof message.requestId === 'string' && message.requestId.length <= 200) parent.postMessage({
          bridge: 'dsh-workbench-iframe', version: IFRAME_BRIDGE_VERSION, kind: 'card-click-result', token,
          requestId: message.requestId, handled,
        }, origin === 'null' ? '*' : origin);
        return;
      }
      if (message.kind === 'detail-preview-start') { previews.start(); return; }
      if (message.kind === 'detail-preview-pause') { previews.pause(); return; }
      if (message.kind === 'theme') {
        theme = message.theme;
        previews.mode(mode, previewPresentation(route, locale, theme));
      }
      if (message.kind === 'init' && (message.mode === 'expanded' || message.mode === 'compact')) {
        mode = message.mode; route = message.route; locale = message.locale;
        cards.setMode(mode);
        previews.mode(mode, previewPresentation(route, locale, theme));
        if (mode === 'expanded') {
          document.documentElement.removeAttribute('data-worka-card-hover');
          cards.setScale(0);
        }
      }
    }
    const now = Date.now();
    const clip = message?.clip;
    if (!isAncestor(event.source) || event.origin !== origin || message?.bridge !== 'dsh-workbench-parent'
      || message.version !== IFRAME_BRIDGE_VERSION || message.kind !== 'snapshot' || message.token !== token
      || typeof message.requestId !== 'string' || message.requestId.length > 200
      || !Number.isFinite(message.deadlineAt) || message.deadlineAt < now || message.deadlineAt > now + DOM_SNAPSHOT_DEADLINE_MS
      || !Number.isFinite(message.selectedAt)
      || !Number.isFinite(message.scale) || message.scale <= 0 || message.scale > 4
      || !clip || ![clip.x, clip.y, clip.width, clip.height].every(Number.isFinite)
      || clip.x < 0 || clip.y < 0 || clip.width <= 0 || clip.height <= 0
      || clip.x + clip.width > innerWidth + 1 || clip.y + clip.height > innerHeight + 1) return;
    const reply = (result: Record<string, unknown>) => (event.source as Window).postMessage({
      bridge: 'dsh-workbench-iframe', version: IFRAME_BRIDGE_VERSION, kind: 'snapshot', token,
      requestId: message.requestId, ...result,
    }, origin === 'null' ? '*' : origin);
    if (now - message.selectedAt > DOM_SNAPSHOT_DEADLINE_MS || message.selectedAt > now + 20) {
      reply({ error: DOM_SNAPSHOT_ERRORS.changed }); return;
    }
    if (busy) { reply({ error: DOM_SNAPSHOT_ERRORS.busy }); return; }
    busy = true;
    const viewport = { x: 0, y: 0, width: innerWidth, height: innerHeight };
    void renderDomSnapshot(document.documentElement, viewport, { selectedAt: message.selectedAt, scale: message.scale, captureClip: clip })
      .then(async ({ canvas, capturedAt }) => {
        const png = await snapshotBlob(canvas);
        if (innerWidth !== viewport.width || innerHeight !== viewport.height || Date.now() > message.deadlineAt)
          throw new Error(DOM_SNAPSHOT_ERRORS.viewport);
        reply({ png, width: canvas.width, height: canvas.height, capturedAt });
      }).catch(error => reply({ error: error instanceof Error ? error.message : DOM_SNAPSHOT_ERRORS.failed }))
      .finally(() => { busy = false; });
  });
}
