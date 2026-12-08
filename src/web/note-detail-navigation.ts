import type { DetailSection } from './ui-types';
export type ManagementTab = DetailSection | 'config' | 'code' | 'schedules' | 'advanced';
type Screen = { kind: 'content'; lastTab: ManagementTab } | { kind: 'management'; tab: ManagementTab };
export type DetailNavigation = { screen: Screen; presentation: 'window' | 'fullscreen'; blocked?: 'dirty' | 'saving' };
type Initial = { showState: boolean; initialSection?: DetailSection; restored?: DetailNavigation };
export type NavigationGuard = { innerDialog: boolean; dirty: boolean; saving: boolean };
export type DetailNavigationEvent =
  | ({ type: 'reset' } & Initial)
  | { type: 'hidden' | 'enter-fullscreen' | 'exit-fullscreen' | 'clear-blocked' }
  | { type: 'report-blocked'; reason: 'dirty' | 'saving' }
  | { type: 'open-section'; tab: ManagementTab }
  | { type: 'back' | 'dismiss' | 'open-management' | 'show-content'; guard: NavigationGuard }
  | { type: 'select-tab'; tab: ManagementTab; guard: NavigationGuard };
export function managementTab(state: DetailNavigation) { return state.screen.kind === 'management' ? state.screen.tab : state.screen.lastTab; }
export function initialDetailNavigation({ showState, initialSection, restored }: Initial): DetailNavigation {
  if (restored && !showState && initialSection === undefined) return { ...restored, blocked: undefined, presentation: 'fullscreen' };
  const tab = initialSection ?? (showState ? 'state' : 'overview');
  return { screen: showState || initialSection !== undefined ? { kind: 'management', tab } : { kind: 'content', lastTab: tab }, presentation: 'fullscreen' };
}

/** One owner for navigation policy. Effects are executed by the host, never the reducer. */
export function transitionDetailNavigation(state: DetailNavigation, event: DetailNavigationEvent): { state: DetailNavigation; effect: 'none' | 'close' | 'dismiss-top' } {
  const stay = (next = state) => ({ state: next, effect: 'none' as const });
  switch (event.type) {
    case 'reset': return stay(initialDetailNavigation(event));
    case 'hidden': return stay({ ...state, presentation: 'fullscreen', blocked: undefined });
    case 'enter-fullscreen': return stay({ ...state, presentation: 'fullscreen' });
    case 'exit-fullscreen': return stay(state);
    case 'report-blocked': return stay({ ...state, blocked: event.reason });
    case 'clear-blocked': return stay({ ...state, blocked: undefined });
    case 'open-section': return stay({ ...state, screen: { kind: 'management', tab: event.tab }, blocked: undefined });
  }
  if (event.guard.innerDialog) return { state, effect: 'dismiss-top' };
  if (event.guard.saving || event.guard.dirty) return stay({ ...state, blocked: event.guard.saving ? 'saving' : 'dirty' });
  const next = { ...state, blocked: undefined };
  if (event.type === 'dismiss' || event.type === 'back' && state.screen.kind === 'content') return { state: next, effect: 'close' };
  if (event.type === 'back' && state.screen.kind === 'management') {
    const parent = ['skills', 'state', 'code'].includes(state.screen.tab) ? 'advanced' : state.screen.tab === 'setup' ? 'config' : undefined;
    if (parent) return stay({ ...next, screen: { kind: 'management', tab: parent } });
  }
  if (event.type === 'back' || event.type === 'show-content') return stay({ ...next, screen: { kind: 'content', lastTab: managementTab(state) } });
  return stay({ ...next, screen: { kind: 'management', tab: event.type === 'select-tab' ? event.tab : managementTab(state) } });
}
export function detailNavigationReducer(state: DetailNavigation, event: DetailNavigationEvent) { return transitionDetailNavigation(state, event).state; }
