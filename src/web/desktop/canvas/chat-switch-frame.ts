/** The last displayed switch frame may refer to mutable live textures. Own a
 * copy before any of those textures are replaced, and transfer it on interrupt. */
export class ChatSwitchFrame<Frame, Picture> {
  private frame?: Frame;
  private frozen?: Picture;
  constructor(private readonly snapshot: (frame: Frame) => Picture, private readonly release: (picture: Picture) => void) {}
  get current() { return this.frame; }
  displayed(frame?: Frame) { this.clear(); this.frame = frame; }
  preserve() { if (this.frame && !this.frozen) this.frozen = this.snapshot(this.frame); }
  take() {
    this.preserve();
    const picture = this.frozen; this.frame = undefined; this.frozen = undefined;
    return picture;
  }
  clear() {
    const picture = this.frozen; this.frame = undefined; this.frozen = undefined;
    if (picture) this.release(picture);
  }
}
