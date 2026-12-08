/** `session.prepare` context: which link, relation or run the user asked about. */
export function conversationOpenContext(value: unknown): { linkFrom?: string; linkTo?: string; connectionId?: string; runId?: string; failureFingerprint?: string } | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const source = value as Record<string, unknown>;
  const context = Object.fromEntries((['linkFrom', 'linkTo', 'connectionId', 'runId', 'failureFingerprint'] as const)
    .filter(key => typeof source[key] === 'string' && (source[key] as string).length > 0 && (source[key] as string).length <= 200).map(key => [key, source[key] as string]));
  return Object.keys(context).length ? context : undefined;
}
