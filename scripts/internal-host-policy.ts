import { repositoryIdentity } from './release/git';

/** Exact, administrator-configured internal hosts; public services are never internal. */
export function assertInternalHost(host: string, allowed: readonly string[] | undefined) {
  const publicHost = /(^|\.)(github\.com|githubusercontent\.com|githubassets\.com|npmjs\.org|npmjs\.com)$/i;
  if (publicHost.test(host) || !Array.isArray(allowed) || !allowed.includes(host))
    throw new Error('内版目标必须位于仓库外配置的受信内部站点');
}

export function internalRuntimeRegistry(value: string | undefined, allowed: readonly string[] | undefined) {
  if (!value) throw new Error('内版运行时需要配置 internalRegistry 或 publication.registry');
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('内版运行时 registry 需要无凭据 HTTPS 地址');
  assertInternalHost(url.hostname, allowed);
  return url.href;
}

export function assertInternalMarketHosts(market: { catalogUrl: string }, hosts: { origin: string; archiveOrigins: string[]; releaseOrigins?: string[] }[], allowed: readonly string[] | undefined) {
  for (const value of [market.catalogUrl, ...hosts.flatMap(host => [host.origin, ...host.archiveOrigins, ...(host.releaseOrigins ?? [])])])
    assertInternalHost(new URL(value).hostname, allowed);
}

/** Overrides containing private code must be local archives or trusted Git sources. */
export function assertInternalPackageSources(packages: Record<string, string>, allowed: readonly string[] | undefined) {
  for (const source of Object.values(packages)) {
    if (source.startsWith('file:')) continue;
    const repository = source.replace(/^git\+/, '').split('#')[0]!;
    assertInternalHost(repositoryIdentity(repository).split('/')[0]!, allowed);
  }
}
