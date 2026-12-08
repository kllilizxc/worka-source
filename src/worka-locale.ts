import type { CoreStore } from './core/store';
import { readProfile } from './profile';
import { DEFAULT_LOCALE, normalizeLocale } from '@dsh-workbench/runtime/internal';

/** Worka ships Chinese and English; keep generation and visible UI in the same language. */
export function resolveWorkaLocale(preference:string,languages:readonly string[]):string {
  const supported=(value:string) => {
    const locale=normalizeLocale(value);
    return locale && /^(en|zh)(-|$)/.test(locale) ? locale : undefined;
  };
  if(preference!=='system')return supported(preference) ?? DEFAULT_LOCALE;
  for(const language of languages) { const locale=supported(language);if(locale)return locale; }
  return DEFAULT_LOCALE;
}

/** The latest resolved Worka setting reported by the UI. */
export async function readWorkaLocale(core: Pick<CoreStore, 'readRecord'>): Promise<string> {
  return resolveWorkaLocale((await readProfile(core)).locale ?? 'system', []);
}
