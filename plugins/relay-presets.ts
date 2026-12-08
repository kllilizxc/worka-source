import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-agent-preset-registry';
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol';

export const name = 'worka-relay-presets';
export const inject = ['loader', 'agentPresets'];
export interface RelayTerminalProvider {
  readonly id: string;
  readonly title: string;
  whenReady(): Promise<unknown>;
  request(method: string, params?: unknown, options?: unknown): Promise<any>;
  subscribeNotification(listener: (message: any) => void): () => void;
}
declare module '@deepseek-ai/cordis' {
  interface Context {
    workaRelayPresets: true;
    relayTerminalProviders?: {
      readonly apiVersion: 1;
      readonly providers: Map<string, RelayTerminalProvider>;
      register(provider: RelayTerminalProvider): () => void;
    };
  }
}

const providers = [
  { package: 'relay-dsh-plugin-codex', id: 'relay-codex', name: 'Codex', order: 2 },
  { package: 'relay-dsh-plugin-claude', id: 'relay-claude', name: 'Claude Code', order: 3 },
] as const;

/** Relay owns execution, tools and approvals; its presentation preset is
 * intentionally empty. Existing declarations win.
 */
export async function* registerRelayPresets(ctx: Context) {
  if (typeof ctx.provide === 'function' && !ctx.get?.('relayTerminalProviders')) {
    const terminalProviders = new Map<string, RelayTerminalProvider>();
    ctx.provide('relayTerminalProviders', {
      apiVersion: 1,
      providers: terminalProviders,
      register(provider: RelayTerminalProvider) {
        terminalProviders.set(provider.id, provider);
        return () => {
          if (terminalProviders.get(provider.id) === provider) terminalProviders.delete(provider.id);
        };
      },
    });
  }
  const disposers = new Set<() => unknown>();
  const pending = new Map<string, Promise<void>>();
  let closed = false;
  const register = (provider: typeof providers[number]) => {
    const existing = pending.get(provider.id);
    if (existing) return existing;
    const task = (async () => {
      try {
        await ctx.agentPresets.readDocument(provider.id);
        return;
      } catch (error) {
        if (remoteErrorOf(error)?.code !== 'agent-preset/not-found') throw error;
      }
      if (closed) return;
      try {
        const dispose = await ctx.agentPresets.register({ id: provider.id, name: provider.name, order: provider.order, plugins: [] });
        if (closed) await dispose(); else disposers.add(dispose);
      } catch (error) {
        if (!(error instanceof Error) || error.message !== `Duplicate agent preset: ${provider.id}`) throw error;
        await ctx.agentPresets.readDocument(provider.id);
      }
    })();
    pending.set(provider.id, task);
    return task;
  };
  // Let the connector finish activation and declare its own preset first.
  // Registering a fallback while it is starting can make the connector fail.
  const reconcile = async () => {
    for (const provider of providers) {
      if ([...ctx.loader.entries()].some(entry => entry.options.name === provider.package && !entry.disabled && entry.fiber?.state === 2))
        await register(provider);
    }
  };
  const off = ctx.on('internal/status', async fiber => {
    const provider = providers.find(provider => provider.package === fiber.entry?.options.name);
    if (provider && fiber.state === 2 && !fiber.entry?.disabled) await register(provider);
  });
  const dispose = async () => {
    closed = true;
    off();
    const cleanupTasks = [...disposers].map(cleanup => cleanup());
    disposers.clear();
    await Promise.allSettled([...pending.values(), ...cleanupTasks]);
  };
  try { await reconcile(); } catch (error) { await dispose(); throw error; }
  yield dispose;
}

export async function* apply(ctx: Context) {
  yield* registerRelayPresets(ctx);
  ctx.provide('workaRelayPresets', true);
}
