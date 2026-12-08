/** The worker verifies WebGL and a bitmap frame on the actual display canvas. */
export function canvasDesktopEnabled() {
  return window.__WORKBENCH__?.canvasDesktop !== false
    && !window.__WORKA_NATIVE_SHELL__
    && new URLSearchParams(window.location.search).get('canvas') !== 'dom';
}
