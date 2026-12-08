type PicturePolicy = { transient?: boolean; preservePrevious?: boolean };
type Entry<T> = { picture: T; policy: PicturePolicy };

/** Staged pictures are owned by their flight, independently of surface role or id. */
export class ChatPictures<T> {
  private readonly staged = new Map<string, Map<string, Entry<T>>>();
  private active?: { owner: string; entries: Map<string, Entry<T>> };
  private readonly retained = new Map<string, Map<string, Entry<T>>>();
  readonly previous = new Map<string, T>();
  constructor(private readonly pictures: Map<string, T>, private readonly release: (picture: T) => void) {}
  prepare(owner: string) { if (owner !== this.active?.owner && !this.staged.has(owner)) this.staged.set(owner, new Map()); }
  /** Move already uploaded speculative pictures into a prepared flight. */
  adopt(owner: string, cached: string) {
    const target = this.staged.get(owner), source = this.staged.get(cached);
    if (!target || !source || target.size || owner === cached) return false;
    for (const [key, entry] of source) target.set(key, entry);
    this.staged.delete(cached);
    return true;
  }
  accepts(owner: string) { return owner === this.active?.owner || this.staged.has(owner); }
  isActive(owner: string) { return owner === this.active?.owner; }
  picture(owner: string, key: string) { return owner === this.active?.owner ? this.pictures.get(key) : this.staged.get(owner)?.get(key)?.picture; }
  update(owner: string, key: string, picture: T, policy: PicturePolicy = {}) {
    if (owner === this.active?.owner) {
      this.pictures.set(key, picture);
      this.active.entries.set(key, { picture, policy });
      return;
    }
    const entries = this.staged.get(owner);
    if (entries) entries.set(key, { picture, policy }); else this.release(picture);
  }
  activate(owner: string, reveal: boolean, retainTransientOwner?: string) {
    const entries = this.staged.get(owner);
    if (!entries) return false;
    this.releasePrevious();
    // A replacement may not contain all transient surfaces of its predecessor.
    if (this.active) for (const [key, entry] of this.active.entries) {
      if (entry.policy.transient && !entries.has(key) && this.pictures.get(key) === entry.picture) {
        if (this.active.owner === retainTransientOwner) {
          let saved = this.retained.get(this.active.owner);
          if (!saved) this.retained.set(this.active.owner, saved = new Map());
          saved.set(key, entry);
        } else {
          this.pictures.delete(key); this.release(entry.picture);
        }
      }
    }
    for (const [key, entry] of entries) {
      const old = this.pictures.get(key);
      if (old) {
        if (reveal && entry.policy.preservePrevious) this.previous.set(key, old);
        else this.release(old);
      }
      this.pictures.set(key, entry.picture);
    }
    this.staged.delete(owner);
    this.active = { owner, entries };
    return true;
  }
  /** Publish a delayed chat capture into the already active flight. Its
   * identity pictures remain owned by the flight throughout the handoff. */
  merge(owner: string, stage: string, reveal: boolean) {
    const entries = this.staged.get(stage);
    if (!entries || this.active?.owner !== owner) return false;
    this.releasePrevious();
    for (const [key, entry] of entries) {
      const old = this.pictures.get(key);
      if (old) {
        if (reveal && entry.policy.preservePrevious) this.previous.set(key, old);
        else this.release(old);
      }
      this.pictures.set(key, entry.picture);
      this.active.entries.set(key, entry);
    }
    this.staged.delete(stage);
    return true;
  }
  cancel(owner: string) {
    for (const { picture } of this.staged.get(owner)?.values() ?? []) this.release(picture);
    this.staged.delete(owner);
    for (const [key, entry] of this.retained.get(owner) ?? []) if (this.pictures.get(key) === entry.picture) {
      this.pictures.delete(key); this.release(entry.picture);
    }
    this.retained.delete(owner);
    if (owner === this.active?.owner) {
      for (const [key, entry] of this.active.entries) if (entry.policy.transient && this.pictures.get(key) === entry.picture) {
        this.pictures.delete(key); this.release(entry.picture);
      }
      this.active = undefined;
      this.releasePrevious();
    }
  }
  releasePrevious() {
    for (const picture of this.previous.values()) this.release(picture);
    this.previous.clear();
  }
}

/** The page names its visible predecessor, even if its landing message is still in transit. */
export function continuesFlight(current: { id: string } | undefined, previousId?: string) {
  return Boolean(current && previousId === current.id);
}

/** Continue only from pixels that were actually presented. A replacement can
 * be superseded before it gets a frame; then `displayed` still describes the
 * earlier flight the user can see. */
export function displayedFlightContinuation<T>(current: { id: string } | undefined, previousId: string | undefined, displayed: T | undefined) {
  return continuesFlight(current, previousId) ? displayed : undefined;
}
