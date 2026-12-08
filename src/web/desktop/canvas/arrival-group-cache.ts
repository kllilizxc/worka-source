/** Reuse the two compositor-owned handoff targets while their pixels are
 * unchanged. Pictures and backdrop records are replaced on every upload or
 * redraw, even when their underlying WebGL texture is reused. */
export class ArrivalGroupCache<Texture> {
  private readonly identities = new WeakMap<object, number>();
  private nextIdentity = 1;
  private readonly groups = new Map<string, { key: string; texture: Texture }>();

  private identity(value: object | undefined) {
    if (!value) return 0;
    let id = this.identities.get(value);
    if (!id) { id = this.nextIdentity++; this.identities.set(value, id); }
    return id;
  }

  group(name: string, viewport: object, inputs: readonly (object | undefined)[], draws: readonly unknown[], render: () => Texture): Texture {
    const key = JSON.stringify([viewport, inputs.map(input => this.identity(input)), draws], (field, value) => {
      // Texture wrappers have no useful enumerable data; compare their GL
      // identities while comparing the draw's geometry and colours by value.
      if ((field === 'texture' || field === 'mask' || field === 'sharp') && value && typeof value === 'object') return this.identity(value);
      return value;
    });
    const cached = this.groups.get(name);
    if (cached?.key === key) return cached.texture;
    // A failed render may have partially overwritten the compositor's target.
    this.groups.delete(name);
    const texture = render();
    this.groups.set(name, { key, texture });
    return texture;
  }

  /** The compositor owns and frees these targets. Drop references before it
   * resizes or when the handoff ends; do not release its reusable textures. */
  clear() { this.groups.clear(); }
}
