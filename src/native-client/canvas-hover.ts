type ScreenRect = { left: number; top: number; right: number; bottom: number };

/** Keep a hover while the presenter temporarily moves its real iframe away.
 * Only a physical move outside the last hover region dismisses it. */
export class CanvasHoverIntent {
  private point?: { x: number; y: number; rect: ScreenRect };
  private suspended = false;
  private dismissal?: ScreenRect;
  constructor(private readonly leave: () => void) {}

  inside(x: number, y: number, rect: ScreenRect) {
    this.canvasMove(x, y);
    this.point = { x, y, rect: this.dismissal ?? rect }; this.suspended = false;
  }
  outside() {
    if (this.dismissal && this.point && this.contains(this.dismissal, this.point.x, this.point.y)) return;
    this.point = undefined; this.suspended = false; this.dismissal = undefined; this.leave();
  }
  /** Esc/outside dismissal belongs to the region before it shrinks. A layout
   * pointerleave is not evidence that the user physically left that region. */
  holdDismissal(rect?: ScreenRect) { this.dismissal = this.point ? rect ?? this.point.rect : undefined; }
  clearDismissal() { this.dismissal = undefined; }
  private contains(rect: ScreenRect, x: number, y: number) { return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom; }
  pointerLeave(sliding: boolean, x: number, y: number) {
    if (this.dismissal && this.contains(this.dismissal, x, y)) return;
    this.dismissal = undefined;
    if (sliding && this.point && x === this.point.x && y === this.point.y) { this.suspended = true; return; }
    this.outside();
  }
  canvasMove(x: number, y: number) {
    if ((!this.suspended && !this.dismissal) || !this.point) return;
    const r = this.dismissal ?? this.point.rect;
    if (!this.contains(r, x, y)) { this.dismissal = undefined; this.outside(); }
    else { this.point.x = x; this.point.y = y; }
  }
  /** Recheck the settled region; the iframe can finish somewhere different
   * from the bounds at which the hover began. */
  finish(rect?: ScreenRect) {
    if (this.dismissal) return;
    if (!this.suspended || !this.point) return;
    if (!rect || this.point.x < rect.left || this.point.x > rect.right || this.point.y < rect.top || this.point.y > rect.bottom) this.outside();
    else { this.point.rect = rect; this.suspended = false; }
  }
  cancelSuspended() { if (this.suspended || this.dismissal) { this.dismissal = undefined; this.outside(); } }
}
