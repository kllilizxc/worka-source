/** Own the last displayed picture while a replacement transition is staged. */
export class TransitionCarry<T> {
  current?: T;
  private owner?: string;
  constructor(private readonly release: (picture: T) => void) {}
  replace(picture?: T) { this.clear(); this.current = picture; }
  reserve(owner: string) { if (this.current) this.owner = owner; }
  take() { const picture = this.current; this.current = undefined; this.owner = undefined; return picture; }
  cancel(owner: string) { if (owner === this.owner) this.clear(); }
  clear() { const picture = this.take(); if (picture) this.release(picture); }
}
