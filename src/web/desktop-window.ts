import './desktop-window.css';

// A presentation capability from the admitted native window, never a user-agent
// guess: browser and iOS installations retain their existing controls.
if (window.workaWindow?.titleBarStyle === 'hiddenInset' || window.workaWindow?.titleBarStyle === 'overlay') {
  document.documentElement.dataset.workaTitlebar = window.workaWindow.titleBarStyle === 'overlay' ? 'windows' : 'macos';
  if (window.workaWindow.titleBarStyle === 'hiddenInset') {
    // Fail safe to windowed spacing when the native bridge predates this API.
    // Native full screen does not trigger the browser Fullscreen API.
    const native = window.workaWindow as typeof window.workaWindow & {
      isFullScreen?: () => boolean;
      onFullScreenChange?: (listener: (value: boolean) => void) => () => void;
    };
    const syncFullScreen = (value: boolean) => document.documentElement.toggleAttribute('data-worka-fullscreen', value);
    syncFullScreen(native.isFullScreen?.() === true);
    native.onFullScreenChange?.(syncFullScreen);
  }
  // Electron applies drag/no-drag rectangles in document order. Register the
  // empty titlebar first so later controls can exclude their own hit areas.
  const dragRegion = document.createElement('div');
  dragRegion.className = 'desktop-window-drag-region';
  dragRegion.setAttribute('aria-hidden', 'true');
  document.body.prepend(dragRegion);
  // The canvas desktop prepends its canvas after startup; keep native drag
  // rectangles before its controls so their no-drag regions win.
  const order = new MutationObserver(() => {
    if (!dragRegion.isConnected) order.disconnect();
    else if (document.body.firstElementChild !== dragRegion) document.body.prepend(dragRegion);
  });
  order.observe(document.body, { childList: true });
}

if (window.workaWindow?.titleBarStyle === 'overlay') {
  const syncTheme = () => window.workaWindow?.setTitlebarTheme?.(document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');
  new MutationObserver(syncTheme).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  syncTheme();
}
