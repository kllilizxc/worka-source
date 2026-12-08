import type { Context } from '@deepseek-ai/cordis';
import Include from '@deepseek-ai/cordis-plugin-include';

/** Use the host's public file-backed entry tree so the client module keeps its canonical identity. */
export default class NativeConversationLoader extends Include {
  constructor(ctx: Context) {
    const original = [...ctx.loader.entries()].find(entry => entry.options.id === 'ui-conversation'
      && entry.options.name === '@deepseek-ai/dsh-client-ui-conversation');
    const locale = [...ctx.loader.entries()].find(entry => entry.options.id === 'locale'
      && entry.options.name === '@deepseek-ai/dsh-client-locale');
    const references = [...ctx.loader.entries()].filter(entry => entry.options.name === '@deepseek-ai/dsh-client-ui-reference');
    if (references.some(entry => !entry.options.disabled)) throw new Error('Worka native reference UI requires the stock ui-reference entry to be disabled');
    const reference = references.find(entry => entry.options.id === 'ui-reference');
    const patches = [
      ...(reference?.options.config ? [{ id: 'worka-native-reference', config: { path: '../native-reference/entries.json', patches: [{ id: 'worka-native-reference-module', config: structuredClone(reference.options.config) }] } }] : []),
      ...(original?.options.config ? [{id:'worka-native-conversation-module',config:structuredClone(original.options.config)}] : []),
      ...(locale?.options.config ? [{id:'worka-native-locale-module',config:structuredClone(locale.options.config)}] : []),
    ];
    super(ctx, { path: new URL('./native-conversation/entries.json', import.meta.url).href,
      ...(patches.length ? { patches } : {}),
    });
  }
}
