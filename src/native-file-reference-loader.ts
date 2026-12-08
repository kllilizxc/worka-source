import type { Context } from '@deepseek-ai/cordis';
import Include from '@deepseek-ai/cordis-plugin-include';

const packageId = '@deepseek-ai/dsh-file-reference-local';

/** Replace only the disabled stock local provider, preserving custom providers. */
export default class NativeFileReferenceLoader extends Include {
  static inject = ['loader'];
  constructor(ctx: Context) {
    const entries = [...ctx.loader.entries()];
    const original = entries.find(entry => entry.options.id === 'file-reference-local' && entry.options.name === packageId);
    if (entries.some(entry => entry.options.name === packageId && !entry.options.disabled)) {
      throw new Error('Worka finite file references require the stock file-reference-local entry to be disabled');
    }
    // A guarded bundle patch leaves a custom provider alone. Never install a
    // new root filesystem provider when that exact stock entry is absent.
    const owner = ctx.fiber.entry;
    if (original && (!owner || original.parent !== owner.parent
      || original.options.isolate || original.options.intercept || original.options.inject)) {
      throw new Error('Worka finite file references do not relocate an isolated or intercepted provider');
    }
    super(ctx, {
      path: new URL('./native-file-reference/entries.json', import.meta.url).href,
      patches: [{ id: 'worka-native-file-reference-module', disabled: !original || ctx.get('fileReferences') !== undefined,
        ...(original?.options.config ? { config: structuredClone(original.options.config) } : {}),
      }],
    });
  }
}
