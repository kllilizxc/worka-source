const GATEWAY_POLICY_FOOTER = /\n*<data(?:Source|Policy):[^>]+>[\s\S]*$/i;

/**
 * Strips trailing `<dataSource:...>` / `<dataPolicy:...>` prompt-policy wrappers
 * injected by external MCP gateways so raw policy blocks never surface in UI copy.
 */
export function cleanGatewayText(value?: string | null): string {
  if (!value) return '';
  return value.replace(GATEWAY_POLICY_FOOTER, '').trim();
}
