import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-host-webserver';
import Include from '@deepseek-ai/cordis-plugin-include';
import { readFileSync } from 'node:fs';
import { installNativeUiAssets, type NativeUiAssets } from './native-ui-assets';

const components = [
  ['modules', 'client-modules', '@deepseek-ai/dsh-client-modules'],
  ['ui-renderer', 'renderer', '@deepseek-ai/dsh-client-ui-renderer'],
  ['ui-model-selection', 'model-selection', '@deepseek-ai/dsh-client-ui-model-selection'],
  ['ui-user-questions', 'user-questions', '@deepseek-ai/dsh-client-ui-user-questions'],
] as const;

/** Load one canonical generation of the maintained UI and preserve configured options. */
export default class NativeUiLoader extends Include {
  static inject = ['loader', 'webServer'];
  constructor(ctx: Context) {
    const originals = [...ctx.loader.entries()];
    const patches = components.flatMap(([id, component, name]) => {
      const entries = originals.filter(entry => entry.options.name === name);
      if (entries.some(entry => !entry.options.disabled)) throw new Error(`Worka native UI requires the stock ${id} entry to be disabled`);
      const original = entries.find(entry => entry.options.id === id);
      return original?.options.config ? [{ id: `worka-native-${component}`, config: {
        path: `../native-${component}/entries.json`,
        patches: [{ id: `worka-native-${component}-module`, config: structuredClone(original.options.config) }],
      } }] : [];
    });
    super(ctx, { path: new URL('./native-ui/entries.json', import.meta.url).href, patches });
    const assets = JSON.parse(readFileSync(new URL('./native-ui/assets.json', import.meta.url), 'utf8')) as NativeUiAssets;
    installNativeUiAssets(ctx, assets, import.meta.url);
  }
}
