import { IFRAME_BRIDGE_VERSION, NOTE_READ_LIMITS, NOTE_READ_TAGS, SAVED_IMAGE_LIMITS,
  captureSavedImage, captureNoteReadContent, observeNoteReadContent, createNoteImageCapture } from '@dsh-workbench/runtime/internal';

/** Serialized into the same host-injected helper as layout/scroll recovery,
 * so compatible activated notes gain reading recovery without a rebuild. */
export function installNoteReadProjection(protocol: number, capture: typeof captureNoteReadContent, observe: typeof observeNoteReadContent) {
  const url = new URL(location.href), token = url.searchParams.get('token'), origin = url.searchParams.get('origin');
  const generation = url.searchParams.get('frontendGeneration');
  if (!token || !origin || !generation || parent === window || !document.body
    || document.querySelector<HTMLMetaElement>('meta[name="worka-iframe-protocol"]')?.content !== String(protocol)) return;
  let route = '', key = '', mode = '', active = true, ready = false;
  const listeners = new Set<() => void>();
  const changed = () => { for (const listener of listeners) listener(); };
  const receive = (event: MessageEvent) => {
    const message = event.data;
    if (event.source !== parent || event.origin !== origin || message?.bridge !== 'dsh-workbench-parent' || message.version !== protocol || message.token !== token) return;
    if (message.kind === 'init') {
      const nextRoute = message.route ? message.route.pathname + message.route.search : '/notes/' + encodeURIComponent(message.noteId) + '/';
      const nextKey = message.route?.key ?? 'root';
      if (nextRoute !== route || nextKey !== key || message.mode !== mode) ready = false;
      route = nextRoute; key = nextKey; mode = message.mode;
      changed(); return;
    }
    if (message.kind !== 'notification') return;
    if (message.method === 'ui.displayActive' && message.params?.generation === generation) {
      active = message.params.active === true; changed(); return;
    }
    if (message.method === 'ui.readProjectionAvailability' && message.params?.generation === generation
      && message.params.route === route && message.params.key === key) {
      ready = message.params.ready === true; changed();
    }
  };
  window.addEventListener('message', receive);
  const stop = observe(document.body, {
    current: () => mode === 'expanded' && active && route ? { route, key } : undefined,
    readable: () => ready,
    subscribeReadable: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    publish: value => parent.postMessage({ bridge: 'dsh-workbench-iframe', version: protocol, token, kind: 'notification', method: 'ui.readProjection', params: { ...value, generation } }, origin),
  }, capture);
  window.addEventListener('pagehide', event => {
    if (event.persisted) return;
    stop(); window.removeEventListener('message', receive); listeners.clear();
  });
}

export function runtimeNoteReadScript() {
  // Each serialized function receives its dependencies explicitly. There are
  // no source URLs, credentials or business values in this injected program.
  return `<script data-worka-note-read>(()=>{const imageLimits=${JSON.stringify(SAVED_IMAGE_LIMITS)};const read=(${captureNoteReadContent.toString()});const image=(${captureSavedImage.toString()});const cachedImage=(${createNoteImageCapture.toString()})((element,signal)=>image(element,signal,imageLimits));const capture=(root,signal)=>read(root,signal,{limits:${JSON.stringify(NOTE_READ_LIMITS)},tags:${JSON.stringify(NOTE_READ_TAGS)},imageLimits,captureImage:cachedImage});(${installNoteReadProjection.toString()})(${IFRAME_BRIDGE_VERSION},capture,(${observeNoteReadContent.toString()}));})();</script>`;
}
