export const isCapacityCode = (code: string | undefined) => code === 'display-capacity' || code?.startsWith('display-capacity:') === true;

export function errorCodeOf(query: { error?: Error; errorCode?: string }): string | undefined {
  if (typeof query.errorCode === 'string' && query.errorCode !== 'bridge-request-failed') return query.errorCode;
  const code = (query.error as { code?: unknown } | undefined)?.code;
  if (typeof code === 'string' && code !== 'bridge-request-failed') return code;
  const match = query.error ? /^Waiting for available resources \(([^)]+)\)$/.exec(query.error.message) : null;
  if (match) return `display-capacity:${match[1]}`;
  return typeof query.errorCode === 'string' ? query.errorCode : typeof code === 'string' ? code : undefined;
}
