import { cloneElement, isValidElement, type ReactNode } from 'react';
import { DEFAULT_LOCALE, createLocaleFormatters, selectMessages } from '@dsh-workbench/runtime/internal';
import { browserLocale } from './locale-store';
import { english, uiMessages } from './ui-messages';
import { desktopArchiveEnglish, desktopArchiveMessages } from './desktop-archive-messages';

type Key = keyof typeof english | keyof typeof desktopArchiveEnglish;
export const uiLocale = () => browserLocale?.getSnapshot() ?? DEFAULT_LOCALE;
export const uiFormat = () => createLocaleFormatters(uiLocale());
const singular: Record<string, string> = { notes: 'note', items: 'item', actions: 'action', messages: 'message', conversations: 'conversation', seconds: 'second', minutes: 'minute', hours: 'hour', days: 'day', annotations: 'annotation', connections: 'connection', runs: 'run', records: 'record', lines: 'line', settings: 'setting', updates: 'update', consumers: 'consumer', saves: 'save', places: 'place', parameters: 'parameter', times: 'time' };
const message = (key: Key, values: Record<string, unknown>) => {
  if (Object.hasOwn(desktopArchiveEnglish, key)) return selectMessages(desktopArchiveMessages, uiLocale())[key as keyof typeof desktopArchiveEnglish];
  const bundle = selectMessages(uiMessages, uiLocale());
  const template = bundle[key as keyof typeof english];
  return bundle === english ? template.replace(/\{(p\d+)\} (notes|items|actions|messages|conversations|seconds|minutes|hours|days|annotations|connections|runs|records|lines|settings|updates|consumers|saves|places|parameters|times)\b/g,
    (whole, name: string, noun: string) => Number(values[name]) === 1 ? `{${name}} ${singular[noun]}` : whole) : template;
};

let authoredEnglish: Set<string> | undefined;
const hasAuthoredEnglish = (text: string) => (authoredEnglish ??= new Set<string>([...Object.values(english), ...Object.values(desktopArchiveEnglish)])).has(text);

/** Translate authored copy at render/action time. Never use for stored titles or model text. */
export const ui = Object.assign(
  (key: Key, values: Record<string, string | number | undefined> = {}) =>
    message(key, values).replace(/\{(p\d+)\}/g, (_, name: string) => String(values[name] ?? '')),
  {
    rich(key: Key, values: Record<string, ReactNode> = {}): ReactNode {
      return message(key, values).split(/(\{p\d+\})/g).map((part, index) => {
        if (!/^\{p\d+\}$/.test(part)) return part;
        const value = values[part.slice(1, -1)];
        return isValidElement(value) ? cloneElement(value, { key: index }) : value;
      });
    },
    /** Host-authored copy that arrives as text (a reason or an error), translated when the catalog has it. */
    known(text: string): string {
      return Object.hasOwn(english, text) || Object.hasOwn(desktopArchiveEnglish, text) ? message(text as Key, {}) : text;
    },
    /** Whether text is already localized authored presentation copy rather than raw runtime output. */
    authored(text: string): boolean {
      return Object.hasOwn(english, text) || Object.hasOwn(desktopArchiveEnglish, text) || hasAuthoredEnglish(text);
    },
  },
);
