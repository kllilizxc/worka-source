import type { Context } from '@deepseek-ai/cordis';
import Include from '@deepseek-ai/cordis-plugin-include';
import { registerNativeWorkerResolution } from './native-worker-resolution';

/** Preserve the installed JSONL backend's complete configuration while replacing its implementation. */
export default class NativeSessionPersistenceLoader extends Include {
  static inject = ['loader'];
  constructor(ctx: Context, config: Record<string, unknown> = {}) {
    const originals = [...ctx.loader.entries()].filter(entry => entry.options.name === '@deepseek-ai/dsh-session-persistence-jsonl');
    if (originals.some(entry => !entry.options.disabled)) {
      throw new Error('Worka paged history requires the stock session-persistence-jsonl entry to be disabled');
    }
    const original = originals.find(entry => entry.options.id === 'session-persistence-jsonl');
    registerNativeWorkerResolution(ctx);
    super(ctx, {
      path: new URL('./native-session-persistence/entries.json', import.meta.url).href,
      patches: [{ id: 'worka-native-session-persistence-module', config: {
        ...structuredClone(original?.options.config ?? {}), ...config,
      } }],
    });
  }
}
