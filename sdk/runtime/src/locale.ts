/** Presentation locale only; never an instruction to translate persisted data. */
export const DEFAULT_LOCALE = 'zh-CN';

export function normalizeLocale(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try { return Intl.getCanonicalLocales(value)[0]; } catch { return undefined; }
}

export function resolveLocale(preference: string, languages: readonly string[]): string {
  if (preference !== 'system') {
    const explicit = normalizeLocale(preference);
    if (explicit) return explicit;
  }
  for (const language of languages) {
    const locale = normalizeLocale(language);
    if (locale) return locale;
  }
  return DEFAULT_LOCALE;
}

type LocaleGlobal = typeof globalThis & { __WORKA_LOCALE__?: string };

/** Also works with older hosts, which do not supply a locale. */
export function getLocale(): string {
  return (globalThis as LocaleGlobal).__WORKA_LOCALE__ ?? DEFAULT_LOCALE;
}

/** Host/bootstrap entry point. Note views should consume getLocale/useLocale. */
export function setLocale(value: string): void {
  const locale = normalizeLocale(value);
  if (!locale) return;
  const previous = getLocale();
  (globalThis as LocaleGlobal).__WORKA_LOCALE__ = locale;
  if (typeof document !== 'undefined') document.documentElement.lang = locale;
  if (previous !== locale) globalThis.dispatchEvent(new Event('worka-locale'));
}

export function subscribeLocale(listener: () => void): () => void {
  globalThis.addEventListener('worka-locale', listener);
  return () => globalThis.removeEventListener('worka-locale', listener);
}

export type Messages = Record<string, string | ((...args: any[]) => string)>;
export interface MessageCatalog<T extends Messages> {
  defaultLocale: string;
  bundles: Readonly<Record<string, T>>;
}

/** Additional bundles have the same keys and function signatures as the default. */
export function defineMessages<T extends Messages>(defaultLocale: string, messages: T, translations: Record<string, NoInfer<T>> = {}): MessageCatalog<T> {
  const canonical = normalizeLocale(defaultLocale);
  if (!canonical) throw new Error('Invalid default message locale');
  const bundles: Record<string, T> = { [canonical]: messages };
  for (const [language, bundle] of Object.entries(translations)) {
    const locale = normalizeLocale(language);
    if (!locale || locale === canonical || bundles[locale]) throw new Error(`Invalid or duplicate message locale: ${language}`);
    for (const key of new Set([...Object.keys(messages), ...Object.keys(bundle)])) {
      if (!Object.hasOwn(messages, key) || !Object.hasOwn(bundle, key) || typeof messages[key] !== typeof bundle[key]) throw new Error(`Message key mismatch: ${language}.${key}`);
    }
    bundles[locale] = bundle;
  }
  return { defaultLocale: canonical, bundles };
}

/** Exact tag, then explicit parent tags, then the authored default. No sibling guessing. */
export function selectMessages<T extends Messages>(catalog: MessageCatalog<T>, requested: string): T {
  let locale = normalizeLocale(requested) ?? catalog.defaultLocale;
  while (locale) {
    if (Object.hasOwn(catalog.bundles, locale)) return catalog.bundles[locale]!;
    const separator = locale.lastIndexOf('-');
    locale = separator < 0 ? '' : locale.slice(0, separator);
  }
  return catalog.bundles[catalog.defaultLocale]!;
}

/** Formatting never changes the application's time zone or stored values. */
export function createLocaleFormatters(locale: string) {
  return {
    number: (value: number | bigint, options?: Intl.NumberFormatOptions) => new Intl.NumberFormat(locale, options).format(value),
    dateTime: (value: Date | number, options?: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale, options).format(value),
    relativeTime: (value: number, unit: Intl.RelativeTimeFormatUnit, options?: Intl.RelativeTimeFormatOptions) => new Intl.RelativeTimeFormat(locale, options).format(value, unit),
  };
}
