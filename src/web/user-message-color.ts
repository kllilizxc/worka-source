import { useSyncExternalStore } from 'react';
import { normalizeUserMessageColor, type UserMessageColor } from '../shared/desktop-appearance';

export { USER_MESSAGE_COLORS, type UserMessageColor } from '../shared/desktop-appearance';
export const USER_MESSAGE_COLOR_KEY = 'worka:user-message-color';

const browser = typeof window === 'undefined' ? undefined : window;
const read = () => {
  try { return normalizeUserMessageColor(browser?.localStorage.getItem(USER_MESSAGE_COLOR_KEY)); }
  catch { return 'gray' as const; }
};
let legacyColor = read();
let desktopColor: UserMessageColor | undefined;
let selected = legacyColor;
const listeners = new Set<() => void>();
function apply(next: UserMessageColor) {
  if (browser) {
    if (next === 'gray') delete browser.document.documentElement.dataset.userMessageColor;
    else browser.document.documentElement.dataset.userMessageColor = next;
  }
  if (next === selected) return;
  selected = next;
  for (const listener of listeners) listener();
}
apply(selected);
browser?.addEventListener('storage', event => {
  if (event.key === USER_MESSAGE_COLOR_KEY || event.key === null) {
    legacyColor = read();
    apply(desktopColor ?? legacyColor);
  }
});
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
export const getLegacyUserMessageColor = () => legacyColor;
export function applyDesktopUserMessageColor(value: UserMessageColor | undefined) {
  desktopColor = value;
  apply(desktopColor ?? legacyColor);
}
export function setUserMessageColor(value: UserMessageColor): boolean {
  legacyColor = normalizeUserMessageColor(value);
  apply(desktopColor ?? legacyColor);
  try {
    if (!browser) return false;
    browser.localStorage.setItem(USER_MESSAGE_COLOR_KEY, legacyColor);
    return true;
  } catch { return false; }
}
export function useUserMessageColor() {
  return useSyncExternalStore(subscribe, () => selected, () => 'gray' as UserMessageColor);
}
