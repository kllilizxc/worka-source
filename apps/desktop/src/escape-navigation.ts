import type { BrowserWindow, Event, Input, WebFrameMain } from 'electron';

/** Executed in the focused frame so controls and note editors keep first refusal. */
export function dispatchFrameEscape(type: 'keydown' | 'keyup' = 'keydown', init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent(type, { ...init, key: 'Escape', code: 'Escape', bubbles: true, cancelable: true, composed: true });
  let reachedWindow = false;
  const observe = (value: KeyboardEvent) => { if (value === event) reachedWindow = true; };
  window.addEventListener(type, observe);
  try {
    (document.activeElement ?? document.body).dispatchEvent(event);
    return reachedWindow && !event.defaultPrevented;
  } finally {
    window.removeEventListener(type, observe);
  }
}

/** Native fullscreen never owns Escape before the workbench has returned home. */
export function installDesktopEscape(window: BrowserWindow, admitted: (url: string) => boolean, onError: (error: unknown) => void) {
  const contents = window.webContents;
  let press: { mainFrame: WebFrameMain; frame: WebFrameMain } | undefined;
  let delivery = Promise.resolve();
  let stopped = false;
  const listener = (event: Event, input: Input) => {
    if (input.key !== 'Escape' || (input.type !== 'keyDown' && input.type !== 'keyUp')) return;
    if (input.type === 'keyDown' && !input.isAutoRepeat) {
      press = undefined;
      if (input.alt || input.control || input.meta || input.shift || input.isComposing || !window.isFullScreen() || !admitted(contents.getURL())) return;
      press = { mainFrame: contents.mainFrame, frame: contents.focusedFrame ?? contents.mainFrame };
    }
    if (!press) {
      // Orphan repeats/releases must not start a new navigation or native exit.
      if (window.isFullScreen() && admitted(contents.getURL()) && !input.alt && !input.control && !input.meta && !input.shift && !input.isComposing) event.preventDefault();
      return;
    }
    event.preventDefault();
    const owner = press;
    if (input.type === 'keyUp') press = undefined;
    const type = input.type === 'keyDown' ? 'keydown' : 'keyup';
    const init = { repeat: input.isAutoRepeat, altKey: input.alt, ctrlKey: input.control, metaKey: input.meta, shiftKey: input.shift, isComposing: input.isComposing };
    const source = `(${dispatchFrameEscape.toString()})(${JSON.stringify(type)}, ${JSON.stringify(init)})`;
    const current = () => !stopped && contents.mainFrame === owner.mainFrame && !owner.frame.detached && admitted(contents.getURL());
    // Keep the release behind the initial frame's response. If an unclaimed
    // press falls back to the host, that host also owns its repeats and release.
    delivery = delivery.then(async () => {
      if (!current()) return;
      const unhandled = await owner.frame.executeJavaScript(source, true);
      if (unhandled && type === 'keydown' && !init.repeat && owner.frame !== owner.mainFrame && current()) {
        owner.frame = owner.mainFrame;
        await owner.frame.executeJavaScript(source, true);
      }
    }).catch(onError);
  };
  contents.on('before-input-event', listener);
  return () => { stopped = true; press = undefined; contents.off('before-input-event', listener); };
}
