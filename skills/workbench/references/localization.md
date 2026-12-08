# Note interface language

## Language and boundaries

Views read presentation language and formatters with `useUi()`; non-React code uses `getLocale()`. The host supplies the language selected during template instantiation, or its current interface language. Do not read `navigator.language` or save a separate preference in the note. New notes default to one message pack in the requested language; in existing notes, change only the copy involved in the task. Language changes presentation only: preserve instance names, user text, history, state, IDs, action names, status enums, fields and protocols.

## One message pack

Maintain `messages.ts` in the note and include it in `worka-note.json`:

```ts
import { defineMessages } from '@realiz3r/worka-runtime';

export const messages = defineMessages('zh-CN', {
  add: '添加事项',
  empty: '还没有事项',
  count: (count: number) => `共 ${count} 项`,
});
```

```tsx
import { useUi } from '@realiz3r/worka-react';
import { messages } from './messages';

function Summary({ count, updatedAt }: { count: number; updatedAt: number }) {
  const { locale, format } = useUi();
  const text = useUi(messages);
  return <div lang={locale}>{text.count(count)} {format.dateTime(updatedAt)}</div>;
}
```

Format numbers, dates and relative times with `number`, `dateTime` and `relativeTime` from `useUi().format` (or `createLocaleFormatters(getLocale())` outside React), passing `timeZone` explicitly when required. Switching languages does not change a schedule's time zone, and relative time formatting creates no timer.

## Adding a requested language

Pass translations as the third argument to `defineMessages(defaultLocale, defaultMessages, translations)` at module scope (e.g. `{ en: { add: 'Add item', count: (n: number) => `${n} items` } }`). Matching tries the full tag, declared parent, then default (`en-US` uses `en`, not `en-GB`; `zh-TW` does not fall back to simplified Chinese unless default). Use semantic keys, complete sentences and typed parameters for visible text, labels, hints and empty states.

## Acceptance and compatibility

Check supported languages in both views with long text, parameters, dates/numbers, narrow screens, and light/dark themes. Switching preserves input and state; notes without a selected language follow the host language (defaulting to `zh-CN` on older hosts). Maintain one skill body independent of interface language. Manifest `onboarding.locales` supplies first-use instructions and top-level `locales` supplies library name/summary; a template's selected name becomes the new note's name and survives switches, while existing desktop notes use only the localized summary.
