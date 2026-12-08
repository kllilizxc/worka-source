/** Own textures displaced by an upload until the last displayed frame no
 * longer refers to them. A snapshot taken on interruption consumes them first. */
export class RetiredTextures<Texture> {
  private readonly pending = new Set<Texture>();
  constructor(private readonly referenced: (texture: Texture) => boolean, private readonly release: (texture: Texture) => void) {}
  retire(texture: Texture) {
    if (this.pending.has(texture)) return;
    if (this.referenced(texture)) this.pending.add(texture);
    else this.release(texture);
  }
  collect() {
    for (const texture of this.pending) if (!this.referenced(texture)) { this.pending.delete(texture); this.release(texture); }
  }
  dispose() {
    for (const texture of this.pending) this.release(texture);
    this.pending.clear();
  }
}
