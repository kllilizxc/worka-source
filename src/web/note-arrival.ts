import { connectReplyToNote } from './note-reply-origin';
import type { NoteSummary } from './api';

/** Initial/reconnected snapshots establish a baseline; only later, newly created IDs enter. */
export class NoteArrivalTracker {
  private seen = new Set<string>();
  private initialized = false;
  constructor(private since = Date.now()) {}
  update(notes: readonly NoteSummary[], baseline: number) {
    const reset = !this.initialized || this.baseline !== baseline;
    this.initialized = true; this.baseline = baseline;
    const arrivals: string[] = [];
    for (const note of notes) {
      if (!reset && !this.seen.has(note.id) && note.createdAt && Date.parse(note.createdAt) >= this.since
        && !note.archived && !note.canvasHidden) arrivals.push(note.id);
      this.seen.add(note.id);
    }
    return arrivals;
  }
  private baseline?: number;
}

/** Decorates the existing rendered card after its runtime is ready; creates no object or focus. */
export class NoteArrivalMotion {
  private active = new Map<string, () => void>();
  cancel() { for (const cleanup of this.active.values()) cleanup(); this.active.clear(); }
  enter(root: HTMLElement, ids: readonly string[], notes: readonly NoteSummary[] = []) {
    const view = root.ownerDocument.defaultView;
    if (!view || view.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    for (const id of ids) {
      this.active.get(id)?.();
      const controller = new AbortController();
      let observer: MutationObserver | undefined, timer: ReturnType<typeof setTimeout> | undefined, animation: Animation | undefined;
      const cleanup = () => { controller.abort(); observer?.disconnect(); if (timer) clearTimeout(timer); animation?.cancel(); if (this.active.get(id) === cleanup) this.active.delete(id); };
      this.active.set(id, cleanup);
      const reveal = () => {
        const card = Array.from(root.querySelectorAll<HTMLElement>('.note-card[data-note-id]')).find(node => node.dataset.noteId === id);
        if (!card || card.querySelector('[aria-busy="true"]')) return;
        if (card.querySelector('.runtime-note-error') || !card.isConnected || card.closest('[hidden], [inert]')) { cleanup(); return; }
        const rect = card.getBoundingClientRect();
        if (!rect.width || !rect.height || rect.right <= 0 || rect.bottom <= 0 || rect.left >= view.innerWidth || rect.top >= view.innerHeight) { cleanup(); return; }
        observer?.disconnect(); if (timer) clearTimeout(timer);
        if (typeof card.animate !== 'function') { cleanup(); return; }
        try {
          animation = card.animate([{ opacity: 0, translate: '0 10px' }, { opacity: 1, translate: '0 0' }], { duration: 220, easing: 'ease-out' });
          const note = notes.find(note => note.id === id);
          void animation.finished.then(() => {
            if (note?.desktopId && note.source?.sessionId && note.source.toolCallId) {
              return connectReplyToNote(card, { desktopId: note.desktopId, sessionId: note.source.sessionId, callId: note.source.toolCallId, noteId: note.id }, controller.signal);
            }
          }).then(cleanup, cleanup);
        } catch { cleanup(); }
      };
      observer = new view.MutationObserver(reveal);
      observer.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-busy'] });
      timer = setTimeout(cleanup, 10_000);
      reveal();
    }
  }
}
