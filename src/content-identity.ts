/** Non-secret, host-verified partition for saved display data. Never authorizes a request. */
export interface ContentIdentity {
  sourceId: string;
  instanceId: string;
  accountId: string;
  deviceId: string;
}
export function parseContentIdentity(value: unknown): ContentIdentity | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const row = value as Record<string, unknown>;
  const keys = ['sourceId', 'instanceId', 'accountId', 'deviceId'] as const;
  if (!keys.every(key => typeof row[key] === 'string' && row[key].length > 0 && row[key].length <= 256 && !/[\u0000-\u001f]/.test(row[key]))) return;
  return Object.fromEntries(keys.map(key => [key, row[key]])) as unknown as ContentIdentity;
}
declare global { interface Window { __WORKA_CONTENT_IDENTITY__?: ContentIdentity } }
