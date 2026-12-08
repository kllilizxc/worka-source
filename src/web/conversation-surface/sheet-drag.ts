/** Sheet geometry only; the retained native page continues to own its messages
 * and editor. A drag never creates a second conversation presentation state. */
export class ConversationSheetDrag {
  height: number;
  private lastY: number;
  private lastTime: number;
  private velocity = 0;
  private distance = 0;
  constructor(private readonly startY: number, private readonly startHeight: number, readonly maximum: number, time: number, readonly expanded = startHeight > maximum / 2) {
    this.height = startHeight;
    this.lastY = startY;
    this.lastTime = time;
  }
  move(y: number, time: number) {
    const elapsed = time - this.lastTime;
    if (elapsed > 0) this.velocity = (this.lastY - y) / elapsed;
    this.distance = Math.max(this.distance, Math.abs(y - this.startY));
    this.height = Math.max(0, Math.min(this.maximum, this.startHeight + this.startY - y));
    this.lastY = y;
    this.lastTime = time;
    return this.height;
  }
  finish(time: number, y = this.lastY) {
    if (y !== this.lastY) this.move(y, time);
    if (this.distance < 8) return !this.expanded;
    if (this.height === 0 || this.height === this.maximum) return this.height > 0;
    if (time - this.lastTime < 100 && this.distance >= 12 && Math.abs(this.velocity) >= .5) return this.velocity > 0;
    return this.height >= this.maximum / 2;
  }
  releaseVelocity(time: number) { return time - this.lastTime < 100 ? this.velocity * 1000 : 0; }
}
