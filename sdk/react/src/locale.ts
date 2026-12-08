import { useMemo, useSyncExternalStore } from 'react';
import { createLocaleFormatters, getLocale, selectMessages, subscribeLocale, type MessageCatalog, type Messages } from '@dsh-workbench/runtime/view';

export type UiFormatters = ReturnType<typeof createLocaleFormatters>;

export interface UiLocaleContext {
  locale: string;
  format: UiFormatters;
}

export function useLocale(): string {
  return useSyncExternalStore(subscribeLocale, getLocale, getLocale);
}

export function useMessages<T extends Messages>(catalog: MessageCatalog<T>): T {
  return selectMessages(catalog, useLocale());
}

export function useLocaleFormatters(): UiFormatters {
  const locale = useLocale();
  return useMemo(() => createLocaleFormatters(locale), [locale]);
}

/**
 * Single public localization & formatting hook for note views:
 * - `const t = useUi(ui)` — subscribes to locale changes and returns `ui`;
 * - `const text = useUi(messages)` — selects active bundle from `defineMessages(...)`;
 * - `const { locale, format } = useUi()` — returns active locale and `Intl` formatters.
 */
export function useUi(): UiLocaleContext;
export function useUi<Ui extends (...args: never[]) => unknown>(ui: Ui): Ui;
export function useUi<T extends Messages>(catalog: MessageCatalog<T>): T;
export function useUi<Ui extends (...args: never[]) => unknown, T extends Messages>(
  target?: Ui | MessageCatalog<T>,
): Ui | T | UiLocaleContext {
  const locale = useLocale();
  const format = useMemo(() => createLocaleFormatters(locale), [locale]);
  if (typeof target === 'function') return target;
  if (target && typeof target === 'object' && 'bundles' in target) {
    return selectMessages(target, locale);
  }
  return { locale, format };
}
