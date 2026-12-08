import { isRelayProvider } from './relay-context';

/** Read-only update gate: opening the configured backend must have a usable preset. */
export async function assertNativePreset(
  registry: { resolve(id: string): Promise<{broken?: string}> } | undefined,
  provider: string,
) {
  if (!isRelayProvider(provider)) return;
  if (!registry) throw new Error(`对话预设注册表不可用：${provider}`);
  const preset = await registry.resolve(provider);
  if (preset.broken) throw new Error(`对话预设不可用：${provider}：${preset.broken}`);
}
