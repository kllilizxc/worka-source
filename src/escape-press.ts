/** Delay physical Escape until its intent is known; tap still visits the original control first.
 * Keep this function self-contained: note documents install its serialized source. */
export function installEscapePress(windowValue: Window, onHold: () => void, options: { ignore?: (event: KeyboardEvent) => boolean } = {}) {
  let press: { event: KeyboardEvent; target: EventTarget; timer: number; started: number; held: boolean } | undefined;
  let replay: KeyboardEvent | undefined;
  const plain = (event: KeyboardEvent) => !event.isComposing && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
  const connected = (target: EventTarget) => target === windowValue || target === windowValue.document || (target as Node).isConnected === true;
  // Other window-capture observers still need the press to cancel deferred clicks.
  const consume = (event: KeyboardEvent) => { event.preventDefault(); event.stopPropagation(); };
  const cancel = () => {
    if (press) windowValue.clearTimeout(press.timer);
    press = undefined;
  };
  const keydown = (event: KeyboardEvent) => {
    if (event === replay || options.ignore?.(event)) return;
    if (!plain(event)) { cancel(); return; }
    if (event.key !== 'Escape') return;
    if (event.defaultPrevented) { cancel(); return; }
    consume(event);
    if (press || event.repeat) return;
    const current = {
      event, target: event.composedPath()[0] ?? event.target ?? windowValue,
      timer: 0, started: windowValue.performance.now(), held: false,
    };
    press = current;
    current.timer = windowValue.setTimeout(() => {
      if (press !== current) return;
      if (!connected(current.target) || options.ignore?.(current.event)) { cancel(); return; }
      current.held = true;
      onHold();
    }, 500);
  };
  const keyup = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || !press) return;
    const current = press;
    consume(event);
    cancel();
    if (current.held || !plain(event) || options.ignore?.(event) || !connected(current.target)) return;
    // A busy document can receive the release before its overdue timer runs.
    if (windowValue.performance.now() - current.started >= 500) { onHold(); return; }
    replay = new (windowValue as Window & typeof globalThis).KeyboardEvent('keydown', {
      key: 'Escape', code: current.event.code || 'Escape', bubbles: true, cancelable: true, composed: true,
    });
    try { current.target.dispatchEvent(replay); }
    finally { replay = undefined; }
  };
  const visibility = () => { if (windowValue.document.hidden) cancel(); };
  windowValue.addEventListener('keydown', keydown, true);
  windowValue.addEventListener('keyup', keyup, true);
  windowValue.addEventListener('blur', cancel);
  windowValue.addEventListener('compositionstart', cancel, true);
  windowValue.document.addEventListener('visibilitychange', visibility);
  return () => {
    cancel();
    windowValue.removeEventListener('keydown', keydown, true);
    windowValue.removeEventListener('keyup', keyup, true);
    windowValue.removeEventListener('blur', cancel);
    windowValue.removeEventListener('compositionstart', cancel, true);
    windowValue.document.removeEventListener('visibilitychange', visibility);
  };
}
