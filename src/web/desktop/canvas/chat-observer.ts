/** Invalidate only changes belonging to the chat, including its native document.
 * The iframe can navigate or be replaced while the enclosing surface is retained. */
const NATIVE_VISUAL_ATTRIBUTES = [
  'class', 'style', 'hidden', 'open', 'disabled', 'checked', 'selected', 'src', 'alt', 'width', 'height',
  'aria-hidden', 'aria-expanded', 'aria-pressed', 'aria-selected',
  'data-worka-embedded', 'data-worka-mobile', 'data-worka-status', 'data-worka-overlay', 'data-worka-bare',
  'data-worka-arriving', 'data-worka-tag-released', 'data-worka-history-pending', 'data-worka-history-current',
  'data-worka-history-visible', 'data-worka-history-readonly', 'data-pending', 'data-state', 'data-open',
  'data-phase', 'data-content-phase', 'data-dragging', 'data-has-candidate', 'data-composer-running',
  'data-turn-process-messages', 'data-turn-process-tool-calls', 'data-turn-process-subagents', 'data-turn-process-hidden',
];
export function watchChatContent(element: HTMLElement, invalidate: (contentChanged?: boolean) => void) {
  const view = element.ownerDocument.defaultView!;
  type Frame = { doc: Document | null; observer?: MutationObserver; load: () => void; input: () => void };
  const frames = new Map<HTMLIFrameElement, Frame>();
  let stopped = false;
  const changed = (contentChanged = false) => {
    if (stopped) return;
    invalidate(contentChanged);
  };
  const nativeContentChanged = (record: MutationRecord) => {
    if (record.type !== 'childList' && record.type !== 'characterData') return false;
    const node = record.target.nodeType === 1 ? record.target as Element : record.target.parentElement;
    return Boolean(node && !node.closest('[data-worka-identity-tag]')
      && node.closest('[contenteditable], [data-conversation-region="composer"], [data-worka-history-owner]'));
  };
  const readDocument = (frame: HTMLIFrameElement) => {
    try { return frame.contentDocument; } catch { return null; }
  };
  function bind(frame: HTMLIFrameElement, state: Frame) {
    const doc = readDocument(frame);
    if (doc === state.doc) return;
    state.observer?.disconnect(); state.observer = undefined;
    if (state.doc) for (const event of ['input', 'pointerdown', 'focusin', 'scroll']) state.doc.removeEventListener(event, state.input, true);
    state.doc = doc;
    if (doc) {
      state.observer = new view.MutationObserver(records => changed(records.some(nativeContentChanged)));
      state.observer.observe(doc, { subtree: true, childList: true, attributes: true, attributeFilter: NATIVE_VISUAL_ATTRIBUTES, characterData: true });
      for (const event of ['input', 'pointerdown', 'focusin', 'scroll']) doc.addEventListener(event, state.input, true);
    }
  }
  function syncFrames() {
    const present = new Set(element.querySelectorAll('iframe'));
    for (const [frame, state] of frames) if (!present.has(frame)) {
      state.observer?.disconnect(); frame.removeEventListener('load', state.load); frames.delete(frame);
      if (state.doc) for (const event of ['input', 'pointerdown', 'focusin', 'scroll']) state.doc.removeEventListener(event, state.input, true);
    }
    for (const frame of present) {
      let state = frames.get(frame);
      if (!state) {
        state = { doc: null, input: () => { if (!stopped) invalidate(true); }, load: () => { const current = frames.get(frame); if (!current || stopped) return; bind(frame, current); invalidate(); } };
        frames.set(frame, state); frame.addEventListener('load', state.load);
      }
      bind(frame, state);
    }
  }
  const observer = new view.MutationObserver(records => {
    if (records.some(record => record.type === 'childList')) syncFrames();
    changed();
  });
  observer.observe(element, { subtree: true, childList: true, attributes: true, characterData: true });
  const interact = () => { if (!stopped) invalidate(true); };
  element.addEventListener('pointerdown', interact, true);
  syncFrames();
  return () => {
    stopped = true; observer.disconnect(); element.removeEventListener('pointerdown', interact, true);
    for (const [frame, state] of frames) { state.observer?.disconnect(); frame.removeEventListener('load', state.load); if (state.doc) for (const event of ['input', 'pointerdown', 'focusin', 'scroll']) state.doc.removeEventListener(event, state.input, true); }
    frames.clear();
  };
}
