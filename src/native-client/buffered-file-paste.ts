type State = { attachmentIds: readonly string[] };
type Input = { state: { getSnapshot(): State } };
type Resolver = (ids: readonly string[]) => readonly { file: File }[];

/** A file is dispatched at most once. An unconfirmed attempt stays pending;
 * a later retry only checks public attachment ownership, never re-pastes it. */
export class BufferedFilePaste {
  private attempts = new Map<string, { file: File; before: Set<string> }>();
  release(owner: string) { for (const key of this.attempts.keys()) if (key.startsWith(`${owner}:`)) this.attempts.delete(key); }

  async paste(key: string, editor: HTMLElement, input: Input, resolve: Resolver, file: File): Promise<'confirmed' | 'rejected' | 'pending'> {
    let attempt = this.attempts.get(key);
    if (!attempt) {
      const view = editor.ownerDocument.defaultView;
      if (!view?.DataTransfer || !view.ClipboardEvent) return 'rejected';
      attempt = { file, before: new Set(input.state.getSnapshot().attachmentIds) };
      this.attempts.set(key, attempt);
      const clipboard = new view.DataTransfer(); clipboard.items.add(file);
      const event = new view.ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: clipboard });
      try { editor.dispatchEvent(event); } catch { return 'pending'; }
      if (!event.defaultPrevented) { this.attempts.delete(key); return 'rejected'; }
      // Hidden/disposed windows may stop rAF. A timeout only means unknown;
      // it must never cause another paste of the same file.
      await new Promise<void>(done => {
        let finished = false;
        const finish = () => { if (!finished) { finished = true; done(); } };
        view.requestAnimationFrame(finish); view.setTimeout(finish, 100);
      });
    }
    const added = input.state.getSnapshot().attachmentIds.filter(id => !attempt!.before.has(id));
    try { return resolve(added).some(item => item.file === attempt!.file) ? 'confirmed' : 'pending'; }
    catch { return 'pending'; }
  }
}
