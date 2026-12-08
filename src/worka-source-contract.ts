/** Public source metadata. Credentials remain in the owning origin's session. */
export type WorkaSourceKind = 'local' | 'cloud' | 'remote';
export interface WorkaSource {
  version: 1;
  id: string;
  name: string;
  kind: WorkaSourceKind;
  cloudEntryUrl?: string;
}
export const WORKA_CLOUD_PORTAL = 'https://cloud.wor-ka.top';
/** Marks a gateway failure document, so a same-origin host frame can tell it from the page it asked for. */
export const GATEWAY_FAILURE_ATTRIBUTE = 'data-worka-gateway-failure';
export function parseWorkaSource(value: unknown): WorkaSource | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const source = value as WorkaSource;
  if (source.version !== 1 || typeof source.id !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(source.id) || typeof source.name !== 'string' || !source.name.trim() || source.name.length > 128 || !['local', 'cloud', 'remote'].includes(source.kind)) return undefined;
  let cloudEntryUrl: string | undefined;
  if (source.cloudEntryUrl !== undefined) {
    try {
      const url = new URL(source.cloudEntryUrl);
      if (source.kind !== 'cloud' || url.origin !== WORKA_CLOUD_PORTAL || url.pathname !== '/enter' || url.username || url.password || url.hash || url.searchParams.getAll('workspace').length > 1 || url.searchParams.getAll('desktop').length > 1 || [...url.searchParams.keys()].some(key => !['workspace', 'desktop'].includes(key))) return undefined;
      cloudEntryUrl = url.href;
    } catch { return undefined; }
  }
  return { version: 1, id: source.id, name: source.name.trim(), kind: source.kind, ...(cloudEntryUrl ? { cloudEntryUrl } : {}) };
}
/** Only the non-secret target survives navigation/authentication. */
export function desktopEntryUrl(entry: string, desktopId?: string, href?: string) {
  const url = new URL(entry);
  if (desktopId) url.searchParams.set('desktop', desktopId);
  if (href !== undefined) url.hash = href === '/' ? '' : href;
  return url.href;
}
export function pairingEntry(value: string): string {
  let url: URL;
  try { url = new URL(value.trim()); }
  catch { throw new Error('请输入有效的连接链接'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/pair' || url.searchParams.getAll('desktop').length > 1 || [...url.searchParams.keys()].some(key => key !== 'desktop') || url.searchParams.has('desktop') && !validDesktopTarget(url.searchParams.get('desktop')) || !url.hash || url.href.length > 4096) throw new Error('请粘贴电脑上生成的完整连接链接');
  return url.href;
}

export function validDesktopTarget(value: unknown): value is string { return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f]/.test(value); }
export function desktopTargetQuery(url: URL): string { const value = url.searchParams.get('desktop'); return validDesktopTarget(value) ? '?desktop=' + encodeURIComponent(value) : ''; }
