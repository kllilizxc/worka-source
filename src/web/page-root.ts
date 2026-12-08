import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';

/** A discarded document must release React effects, native observers and child
 * frames. BFCache keeps the live tree so Back can restore drafts unchanged. */
export function createPageRoot(container: HTMLElement, cleanup: () => void) {
  const root = createRoot(container);
  let active = true;
  const leave = (event: PageTransitionEvent) => {
    if (event.persisted) return;
    active = false;
    window.removeEventListener('pagehide', leave);
    root.unmount();
    cleanup();
  };
  window.addEventListener('pagehide', leave);
  return {
    get active() { return active; },
    render(children: ReactNode) { if (active) root.render(children); },
  };
}
