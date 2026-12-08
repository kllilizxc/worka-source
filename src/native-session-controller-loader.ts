import type { Context } from '@deepseek-ai/cordis';
import type { TypertContribution } from '@deepseek-ai/dsh-typert-registry';
import Include from '@deepseek-ai/cordis-plugin-include';

/** Worka's assembly policy; the derived controller itself retains the upstream defaults. */
export interface NativeSessionControllerConfig {
  historyActivation?: 'observe' | 'activate';
  nativeOpen?: boolean;
  idleAgentTimeoutMs?: number;
}

/** Load one file-backed canonical controller package, preserving DSH's browser and Remote identity. */
export default class NativeSessionControllerLoader extends Include {
  static inject = ['loader', 'typert'];
  constructor(ctx: Context, config: NativeSessionControllerConfig = {}) {
    const originals = [...ctx.loader.entries()].filter(entry =>
      entry.options.name === '@deepseek-ai/dsh-api-session-controller');
    if (originals.some(entry => !entry.options.disabled)) {
      throw new Error('Worka session controller requires the stock session-controller entry to be disabled');
    }
    const original = originals.find(entry => entry.options.id === 'session-controller');
    super(ctx, {
      path: new URL('./native-session-controller/entries.json', import.meta.url).href,
      patches: [{
        id: 'worka-native-session-controller-module',
        config: {
          historyActivation: 'observe',
          idleAgentTimeoutMs: 30_000,
          ...structuredClone(original?.options.config ?? {}),
          ...config,
        },
      }],
    });
    // The stock Typert loader scans package-name entries only and deliberately
    // skips this file-backed subtree. Register its pinned generated host face
    // through the public registry, owned by the same lifetime as the Include.
    ctx.effect(async () => {
      const { TYPERT }: typeof import('@deepseek-ai/dsh-api-session-controller/typert') =
        await import(new URL('./native-session-controller/lib/typert.host.js', import.meta.url).href);
      // Generated artifacts intentionally export unknown. The build verifies their
      // complete upstream fingerprint; the registry validates each contribution.
      return ctx.typert.register(TYPERT as TypertContribution);
    }, 'worka-native-session-controller.typert');
  }
}
