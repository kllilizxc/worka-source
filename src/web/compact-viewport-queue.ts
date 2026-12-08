import type { CompactEvent } from './surface-pool';

/** Admit frames from the settled viewport, not every region crossed during a pan. */
export function createCompactViewportQueue(report: (event: CompactEvent) => void, delayMs = 180) {
  const pending = new Map<string, CompactEvent>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settle = () => {
    clearTimeout(timer);
    if (!pending.size) return;
    timer = setTimeout(() => {
      timer = undefined;
      const events = [...pending.values()];
      pending.clear();
      for (const next of events) report(next);
    }, delayMs);
  };
  return {
    moving: settle,
    report(event: CompactEvent) {
      if (event.type !== 'near' && event.type !== 'visible') {
        if (event.type === 'remove') {
          pending.delete(`near:${event.noteId}`);
          pending.delete(`visible:${event.noteId}`);
        } else if (event.type === 'reset') pending.clear();
        report(event);
        return;
      }
      pending.set(`${event.type}:${event.noteId}`, event);
      settle();
    },
    close() { clearTimeout(timer); pending.clear(); },
  };
}
