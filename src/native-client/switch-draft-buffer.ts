/** Apply snapshots to one already-recovered input model. Never overwrite a
 * draft that changed since the preceding snapshot. */
export class SwitchDraftBuffer {
  private writes = new Map<string, { start: number; text: string; revision: number }>();
  position(owner: string) { return this.writes.get(owner)?.start; }
  release(owner: string) { this.writes.delete(owner); }

  apply(owner: string, text: string, actions: { captureInsertion(): { start: number; end: number; draftRev: number }; insertText(text: string, span: { start: number; end: number; draftRev: number }): boolean }) {
    const previous = this.writes.get(owner);
    const span = actions.captureInsertion();
    // An acknowledged snapshot is already present even if later user edits or
    // replayed actions advanced the revision; retrying it must not write again.
    if (previous?.text === text) return true;
    if (previous && span.draftRev !== previous.revision) return false;
    if (!previous && !text) return true;
    const replacement = previous ? { start: previous.start, end: previous.start + previous.text.length, draftRev: span.draftRev } : span;
    if (!actions.insertText(text, replacement)) return false;
    this.writes.set(owner, { start: replacement.start, text, revision: actions.captureInsertion().draftRev });
    return true;
  }
}
