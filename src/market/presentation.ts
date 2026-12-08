import { selectMessages } from '@dsh-workbench/runtime/internal';
import type { MarketEntry } from './catalog';

/** Resolve at render time using the host preference; never mutate or cache a translated entry. */
export function marketEntryText(entry: Pick<MarketEntry, 'name' | 'description' | 'locales'>, locale: string) {
  return selectMessages({
    defaultLocale: 'zh-CN',
    bundles: { 'zh-CN': { name: entry.name, description: entry.description }, ...entry.locales },
  }, locale);
}
