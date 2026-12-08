/** Relay provider ids, kept free of runtime imports so the web settings forms can use them. */
export const CODEX_PROVIDER = 'relay-codex';
export const CLAUDE_PROVIDER = 'relay-claude';
export type RelayProvider = typeof CODEX_PROVIDER | typeof CLAUDE_PROVIDER;

export function isRelayProvider(provider: unknown): provider is RelayProvider {
  return provider === CODEX_PROVIDER || provider === CLAUDE_PROVIDER;
}
