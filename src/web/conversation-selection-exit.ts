/** Only note entry/return parks the old conversation; an active exit keeps
 * ownership until its pending destination has committed or been cancelled. */
export function needsConversationExit(active: boolean, current?: { noteId?: string } | null, next?: { noteId?: string } | null) {
  return active || current?.noteId !== next?.noteId;
}

/** Renderer-owned exit for the still-live conversation. */
export type ConversationExitPresenter = {
  begin(owner: string, onExited: () => void): (() => void) | undefined;
  restore(owner: string): void;
  discard(owner: string): void;
  preflight?(key: string): void;
  /** Block the old live panel while an accepted navigation is preparing its
   * destination, before the renderer can start its exit. */
  protect?(): (() => void) | undefined;
};

type Pending = {
  owner: string;
  current: string;
  next: string;
  presenter: ConversationExitPresenter;
  cancel?: () => void;
  ready: boolean;
  exited: boolean;
  rejected: boolean;
};

/** The presenter retains the outgoing picture while the destination mounts.
 * Its exit owns the input guard until the worker has displayed the last frame. */
export class ConversationSelectionExit {
  private sequence = 0;
  private pending?: Pending;
  private presenter?: ConversationExitPresenter;
  constructor(private readonly rejected?: (current: string) => void) {}
  get active() { return Boolean(this.pending); }
  get destination() { return this.pending?.next; }
  get available() { return Boolean(this.presenter); }
  preflight(key: string) { this.presenter?.preflight?.(key); }
  protect() { return this.presenter?.protect?.(); }

  setPresenter(presenter?: ConversationExitPresenter) {
    if (this.presenter === presenter) return;
    this.cancel();
    this.presenter = presenter;
  }

  request(current: string, next: string, commit: () => boolean | void) {
    if (this.pending) {
      const pending = this.pending;
      let accepted: boolean;
      try { accepted = commit() !== false; }
      catch (error) { this.cancelFailed(pending); throw error; }
      if (accepted) { pending.next = next; pending.rejected = false; }
      else this.rejected?.(current);
      return;
    }
    if (!current || current === next || !this.presenter) { commit(); return; }
    const pending: Pending = { owner: `selection-${++this.sequence}`, current, next, presenter: this.presenter, ready: false, exited: false, rejected: false };
    this.pending = pending;
    try {
      const cancel = pending.presenter.begin(pending.owner, () => this.exited(pending.owner));
      // A renderer can synchronously acknowledge, decline, or cancel its exit.
      if (this.pending !== pending) return;
      pending.cancel = cancel;
      pending.rejected = commit() === false;
    } catch (error) { this.cancelFailed(pending); throw error; }
    if (pending.rejected) this.rejected?.(current);
    pending.ready = true;
    if (pending.exited) this.exited(pending.owner);
    else if (!pending.cancel) this.pending = undefined;
  }

  private cancelFailed(pending: Pending) {
    if (this.pending !== pending) return;
    this.pending = undefined;
    try { pending.cancel?.(); } catch { /* Preserve the original failure. */ }
  }

  private exited(owner: string) {
    const pending = this.pending;
    if (!pending || pending.owner !== owner) return;
    if (!pending.ready) { pending.exited = true; return; }
    this.pending = undefined;
    // No replacement capture will arrive for a close, an abandoned request,
    // or a return to the same conversation. Restore/release the parked frame.
    if (!pending.next && !pending.rejected) pending.presenter.discard(owner);
    else if (pending.next === pending.current || pending.rejected) pending.presenter.restore(owner);
  }

  cancel() {
    const pending = this.pending;
    this.pending = undefined;
    pending?.cancel?.();
  }
}
