import type { ILayout } from '@deepseek-ai/dsh-client-ui-layout/client';
import type { ISidebarRight } from '@deepseek-ai/dsh-client-ui-sidebar-right/client';
import type { NativePresentation } from './presentation';

/** Visibility selects the host workspace. Only a side-by-side preview displaces the composer. */
export type NativeRightbarState = { shown: boolean; width: number };

/** A native preview must never be stranded below the Worka clipping plane.
 * Collapse the panel through its owner, preserving its tabs and page state. */
export function connectNativeRightbar(presentation: NativePresentation, reports: ILayout['rightbarInfo'],
  sidebar: Pick<ISidebarRight, 'isExpanded' | 'toggleExpanded'>, canReveal: () => boolean,
  onState?: (state: NativeRightbarState) => void) {
  const dismiss = () => {
    if (!sidebar.isExpanded()) return false;
    sidebar.toggleExpanded();
    return true;
  };
  const sync = () => {
    if (!canReveal() || !reports.getSnapshot().rightbarShown || !sidebar.isExpanded()) return;
    if (presentation.getSnapshot().chrome.annotating) dismiss();
    else if (presentation.getView() !== 'expanded') presentation.dispatch({ type: 'expand' });
  };
  let column: Element | null = null;
  let last: NativeRightbarState = { shown: false, width: 0 };
  const emit = (force = false) => {
    if (!canReveal()) return;
    const info = reports.getSnapshot();
    if (!column?.isConnected) {
      if (column) resize.disconnect();
      column = document.querySelector('[data-rightbar-col]');
      if (column) resize.observe(column);
    }
    const width = info.rightbarShown && !info.rightbarFullscreen && column ? Math.round(column.getBoundingClientRect().width) : 0;
    const state: NativeRightbarState = { shown: info.rightbarShown, width };
    if (!force && state.shown === last.shown && state.width === last.width) return;
    last = state;
    onState?.(state);
  };
  const resize = new ResizeObserver(() => emit());
  const stopReports = reports.subscribe(() => { sync(); emit(); });
  presentation.onCollapse = dismiss;
  return { sync() { sync(); emit(true); }, dismiss, dispose() {
    stopReports();
    resize.disconnect();
    presentation.onCollapse = undefined;
  } };
}
