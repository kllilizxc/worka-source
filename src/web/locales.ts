import { useSyncExternalStore } from 'react';
import { DEFAULT_LOCALE, selectMessages, type MessageCatalog, type Messages } from '@dsh-workbench/runtime/internal';
import { browserLocale } from './locale-store';

export const hostLocale = browserLocale!;
const serverSelection = {locale:DEFAULT_LOCALE,preference:'system'};
const subscribe = (listener:()=>void) => browserLocale?.subscribe(listener) ?? (()=>{});
const snapshot = () => browserLocale?.getSnapshot() ?? DEFAULT_LOCALE;
const selection = () => browserLocale?.getSelection() ?? serverSelection;

export function useHostLocale(): string {
  return useSyncExternalStore(subscribe, snapshot, () => DEFAULT_LOCALE);
}
export function useHostLocaleSelection() {
  return useSyncExternalStore(subscribe, selection, () => serverSelection);
}
export function useHostMessages<T extends Messages>(catalog: MessageCatalog<T>): T {
  return selectMessages(catalog, useHostLocale());
}
