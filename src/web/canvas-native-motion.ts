/** Marks only the native document whose motion is being carried by Canvas.
 * Content and input remain live; native visual transitions consult this flag. */
export class CanvasNativeMotion {
  private active = false;
  private root?: HTMLElement;
  private timer?: ReturnType<typeof setTimeout>;
  constructor(private readonly frame: () => HTMLIFrameElement | null) {}

  begin() { clearTimeout(this.timer); this.timer = undefined; this.active = true; this.rebind(); }
  rebind() {
    let root: HTMLElement | undefined;
    try { root = this.frame()?.contentDocument?.documentElement; } catch { /* A navigating frame can be unavailable. */ }
    if (root !== this.root) { this.root?.removeAttribute('data-worka-canvas-motion'); this.root = root; }
    if (this.active) this.root?.setAttribute('data-worka-canvas-motion', '');
    else this.root?.removeAttribute('data-worka-canvas-motion');
  }
  end(duration = 0) {
    clearTimeout(this.timer); this.timer = undefined;
    if (duration > 0 && this.active) this.timer = setTimeout(() => this.clear(), duration);
    else this.clear();
  }
  clear() {
    clearTimeout(this.timer); this.timer = undefined; this.active = false;
    this.root?.removeAttribute('data-worka-canvas-motion'); this.root = undefined;
  }
}
