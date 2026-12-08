/** Consume user input aimed at the outgoing conversation until its replacement
 * owns the live panel. The captured picture stays visible and the surrounding
 * desktop continues accepting input. */
export function ignoreOutgoingChatInput(panel: HTMLElement, focusDestination?: () => void) {
  const document = panel.ownerDocument;
  // B may already have a narrower live layout than the outgoing picture. An
  // invisible target covering A's original bounds keeps those visible pixels
  // from clicking through to the board while the root slides away.
  const outgoing = panel.querySelector<HTMLElement>('.native-conversation-popover:not([hidden])');
  const box = outgoing?.getBoundingClientRect(), root = panel.getBoundingClientRect();
  let shield: HTMLElement | undefined;
  if (box && box.width > 0 && box.height > 0) {
    shield = document.createElement('div');
    shield.setAttribute('aria-hidden', 'true');
    shield.dataset.workaOutgoingShield = '';
    Object.assign(shield.style, { position: 'absolute', left: `${box.left - root.left}px`, top: `${box.top - root.top}px`,
      width: `${box.width}px`, height: `${box.height}px`, zIndex: '2147483647', pointerEvents: 'auto' });
    panel.append(shield);
  }
  const events = ['pointerdown', 'pointerup', 'pointermove', 'pointerover', 'pointerout', 'pointerenter', 'pointerleave', 'pointercancel',
    'mousedown', 'mouseup', 'mousemove', 'mouseover', 'mouseout', 'mouseenter', 'mouseleave', 'click', 'dblclick', 'auxclick',
    'contextmenu', 'wheel', 'touchstart', 'touchmove', 'touchend', 'touchcancel', 'dragstart', 'drag', 'dragover', 'dragenter', 'dragleave', 'dragend', 'drop',
    'keydown', 'keyup', 'beforeinput', 'paste', 'cut'];
  const consume = (event: Event) => {
    if (event.cancelable) event.preventDefault();
    event.stopImmediatePropagation();
    // A pointer into an iframe may move the host document's focus before its
    // inner event is delivered, even when the event's default is cancelled.
    if (['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'auxclick', 'touchstart', 'touchend'].includes(event.type)) focusDestination?.();
  };
  const hostInput = (event: Event) => consume(event);
  const hostFocus = (event: Event) => {
    const target = event.target;
    if (target instanceof document.defaultView!.HTMLElement && panel.contains(target)) {
      event.stopImmediatePropagation(); target.blur(); focusDestination?.();
    }
  };
  for (const name of events) panel.addEventListener(name, hostInput, true);
  panel.addEventListener('focusin', hostFocus, true);

  let frame: HTMLIFrameElement | null = null, inner: Document | null = null;
  const innerFocus = (event: Event) => {
    const target = event.target as HTMLElement | null;
    event.stopImmediatePropagation(); target?.blur?.(); focusDestination?.();
  };
  const bind = () => {
    const next = panel.querySelector<HTMLIFrameElement>('.native-conversation-frame-wrap iframe');
    let nextDocument: Document | null = null;
    try { nextDocument = next?.contentDocument ?? null; } catch { /* A detached frame has no accessible document. */ }
    if (next === frame && nextDocument === inner) return;
    frame?.removeEventListener('load', bind);
    for (const name of events) inner?.removeEventListener(name, consume, true);
    inner?.removeEventListener('focusin', innerFocus, true);
    frame = next; inner = nextDocument;
    frame?.addEventListener('load', bind);
    for (const name of events) inner?.addEventListener(name, consume, true);
    inner?.addEventListener('focusin', innerFocus, true);
    if (document.activeElement === frame) (inner?.activeElement as HTMLElement | null)?.blur?.();
  };
  const Observer = document.defaultView?.MutationObserver;
  const observer = Observer && new Observer(bind);
  observer?.observe(panel, { childList: true, subtree: true });
  bind();
  const active = document.activeElement;
  if (active instanceof document.defaultView!.HTMLElement && panel.contains(active)) active.blur();
  // Selection has already chosen B. Start its buffer now, including when
  // A's focused control was a button rather than an editor.
  focusDestination?.();

  return () => {
    observer?.disconnect(); frame?.removeEventListener('load', bind);
    shield?.remove();
    for (const name of events) { panel.removeEventListener(name, hostInput, true); inner?.removeEventListener(name, consume, true); }
    panel.removeEventListener('focusin', hostFocus, true);
    inner?.removeEventListener('focusin', innerFocus, true);
  };
}
