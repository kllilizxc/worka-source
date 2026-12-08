import { HttpError } from './http/status-error';
import { createHash } from 'node:crypto';
import { readFile, readdir, mkdir, writeFile, rm } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { unzipSync } from 'fflate';
import * as tls from 'node:tls';
import { checkout, contained, highestReleaseTag, latestGitHubReleaseTag, remotePackageRef, parseRepository } from './git-source';

export interface GitHubHost { origin: string; clientId: string; archiveOrigins: string[]; releaseOrigins?: string[] }
export interface RepositoryAuthorization { origin: string; userCode: string; verificationUri: string; expiresAt: number }
export type AuthorizationNotice = (notice: RepositoryAuthorization | undefined) => void;
export type RepositoryCheckout = (address: string, destination: string, ref?: string, signal?: AbortSignal, notice?: AuthorizationNotice, path?: string) => ReturnType<typeof checkout>;
interface Credentials { resolve(ref: string): Promise<{value: string} | undefined>; set(ref: string, value: string): Promise<void> }
const limit = 128 * 1024 * 1024;
const accessDenied = (status: number) => status === 401 || status === 403 || status === 404;
/** Anonymous read-only access to public github.com; never authorizes or publishes. */
const PUBLIC_GITHUB: GitHubHost = {origin: 'https://github.com', clientId: 'anonymous', archiveOrigins: ['https://codeload.github.com']};
/** The external release accepts a public application ID only. GitHub hosts and redirect destinations are fixed. */
export function publicGitHubHost(clientId: unknown): GitHubHost {
  if (typeof clientId !== 'string' || !/^(?:[A-Za-z0-9]{20}|Iv1\.[a-fA-F0-9]{16})$/.test(clientId))
    throw new Error('WORKA_PUBLIC_GITHUB_CLIENT_ID 需要 github.com 注册应用的公开 Client ID');
  return {...PUBLIC_GITHUB, clientId};
}
async function publicReleaseHosts(packageRoot: string): Promise<GitHubHost[]> {
  try { return [publicGitHubHost(JSON.parse(await readFile(resolve(packageRoot, 'dist/public-github-client-id.json'), 'utf8')))]; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}
/** Keep private App-release tokens distinct from the shared GitHub account token. */
export function appUpdateCredentialRef(repository: string) {
  const url = new URL(repository);
  const parts = url.pathname.split('/');
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || parts.length !== 3
    || parts.slice(1).some(part => !/^[\w.-]+$/.test(part) || ['.', '..'].includes(part))) throw new Error('无效 App 更新源');
  return 'WORKA_GITHUB_UPDATE_' + createHash('sha256').update(url.origin + url.pathname).digest('hex');
}
function gitCredentialEnvironment(origin: string, token: string): NodeJS.ProcessEnv {
  return {GIT_CONFIG_COUNT:'1',GIT_CONFIG_KEY_0:`http.${origin}/.extraHeader`,GIT_CONFIG_VALUE_0:`Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`};
}
let systemTrustLoaded = false;
const backoff = (attempt: number) => Math.min(60_000, 1000 * 2 ** attempt);
/** How long GitHub asks us to wait, or undefined when the failure is not a rate limit. */
async function retryDelay(response: Response, attempt: number, now: number): Promise<number | undefined> {
  const after = Number(response.headers.get('retry-after'));
  if (Number.isFinite(after) && after > 0) return Math.min(after * 1000, 10 * 60_000);
  if (response.status === 429) return backoff(attempt);
  if (response.status !== 403) return undefined;
  if (response.headers.get('x-ratelimit-remaining') === '0') {
    const reset = Number(response.headers.get('x-ratelimit-reset')) * 1000;
    return Number.isFinite(reset) && reset > now ? Math.min(reset - now + 1000, 10 * 60_000) : backoff(attempt);
  }
  const text = await response.clone().text().catch(() => '');
  return /rate limit/i.test(text) ? Math.max(60_000, backoff(attempt)) : undefined;
}
function useDesktopSystemTrust() {
  if (systemTrustLoaded || process.env.WORKA_DESKTOP !== '1') return;
  // This belongs to the npm-delivered network client, including on older shells.
  tls.setDefaultCACertificates([...tls.getCACertificates('default'), ...tls.getCACertificates('system')]);
  systemTrustLoaded = true;
}
function origin(value: string) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.pathname !== '/' || url.search || url.hash) throw new Error('GitHub 授权配置必须使用 HTTPS 站点地址');
  return url.origin;
}
export function parseGitHubHosts(value: unknown): GitHubHost[] {
  const hosts = (value as {hosts?: GitHubHost[]})?.hosts;
  if (!Array.isArray(hosts)) throw new Error('GitHub 授权配置无效');
  const result = hosts.map(h => {
    if (typeof h.clientId !== 'string' || !/^[a-zA-Z0-9_]+$/.test(h.clientId) || !Array.isArray(h.archiveOrigins) || h.releaseOrigins !== undefined && !Array.isArray(h.releaseOrigins)) throw new Error('GitHub 授权配置无效');
    return {origin: origin(h.origin), clientId: h.clientId, archiveOrigins: h.archiveOrigins.map(origin), ...(h.releaseOrigins ? {releaseOrigins: h.releaseOrigins.map(origin)} : {})};
  });
  if (new Set(result.map(h => h.origin)).size !== result.length) throw new Error('GitHub 站点重复');
  return result;
}
export async function desktopGitHubHosts(packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')) {
  const desktop = process.env.WORKA_DESKTOP === '1';
  if (desktop && !process.env.WORKA_DESKTOP_RUNTIME) return [];
  if (!desktop) {
    try {
      const edition = JSON.parse(await readFile(resolve(packageRoot, 'dist/internal-release.json'), 'utf8'));
      if (edition?.edition !== 'internal') return publicReleaseHosts(packageRoot);
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return publicReleaseHosts(packageRoot); throw error; }
  }
  // Configuration follows the package actually loaded after an npm update.
  // Older Apps still carry it at the runtime root.
  for (const path of [resolve(packageRoot, 'dist/github-auth.json'), ...(desktop ? [resolve(process.env.WORKA_DESKTOP_RUNTIME!, 'github-auth.json')] : [])]) {
    try { return parseGitHubHosts(JSON.parse(await readFile(path, 'utf8'))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return desktop ? publicReleaseHosts(packageRoot) : [];
}
export class ApiError extends Error { constructor(readonly status: number) { super(status === 401 ? 'GitHub 登录已失效，请重新授权' : status === 404 ? '仓库或版本不存在，或当前账号没有访问权限' : status === 403 ? 'GitHub 拒绝访问，请检查账号权限或请求限制' : `GitHub 请求失败（HTTP ${status}）`); } }
async function publicRead(origin: string, token: string | undefined, authenticated: () => Promise<Response>, anonymous: () => Promise<Response>) {
  if (!token && origin === PUBLIC_GITHUB.origin) return anonymous();
  try { return await authenticated(); }
  catch (error) {
    if (origin !== PUBLIC_GITHUB.origin || !(error instanceof ApiError) || !accessDenied(error.status)) throw error;
    let response: Response;
    try { response = await anonymous(); }
    catch (anonymousError) {
      // Anonymous access cannot diagnose whether the saved account expired or lacks permission.
      if (anonymousError instanceof ApiError && (accessDenied(anonymousError.status) || anonymousError.status === 429)) throw error;
      throw anonymousError;
    }
    if (accessDenied(response.status) || response.status === 429) {
      if (error.status === 401) { await response.body?.cancel(); throw error; }
      if (error.status === 404 && response.status !== 404) {
        await response.body?.cancel();
        return new Response(null, {status:404});
      }
    }
    return response;
  }
}
interface RepositoryAccess { token?: string; established: boolean }
type RepositoryRead = (url: string, accept?: string, timeout?: number, allowCredential?: boolean) => Promise<Response>;
async function repositoryJson(read: RepositoryRead, url: string) {
  const response = await read(url, 'application/vnd.github+json');
  if (!response.ok) throw new ApiError(response.status);
  return response.json();
}
export interface GitHubPublicationClient { request<T>(path: string, method?: string, body?: unknown): Promise<T> }
export class GitHubRepositories {
  private authorizations = new WeakMap<AbortSignal, Map<string, Promise<string>>>();
  constructor(private readonly ports: {hosts: () => Promise<GitHubHost[]>; credentials: Credentials; remotePackageRef?: typeof remotePackageRef; fetch?: typeof fetch; now?: () => number; wait?: (ms: number, signal: AbortSignal) => Promise<void>}) {}
  private now() { return this.ports.now?.() ?? Date.now(); }
  private key(host: GitHubHost) { return 'WORKA_GITHUB_' + createHash('sha256').update(host.origin).digest('hex'); }
  /** Git and API downloads share the native credential; never persist it in Git config or argv. */
  gitEnvironment = async (repository: string): Promise<NodeJS.ProcessEnv | undefined> => {
    if (!repository.startsWith('https://')) return;
    const url = new URL(repository);
    // Previously authorized github.com credentials may be reused by the
    // desktop updater even without an edition-specific OAuth host file.
    // This lookup never starts an authorization or applies to other hosts.
    const host = (await this.ports.hosts()).find(host => host.origin === url.origin)
      ?? (url.origin === PUBLIC_GITHUB.origin ? PUBLIC_GITHUB : undefined);
    if (!host) return;
    const credential = await this.ports.credentials.resolve(this.key(host));
    if (!credential) return;
    return gitCredentialEnvironment(host.origin, credential.value);
  };
  /** Prefer the exact update repository's token; reuse an existing origin login only when absent. */
  appUpdateEnvironment = async (repository: string): Promise<NodeJS.ProcessEnv | undefined> => {
    const credential = await this.ports.credentials.resolve(appUpdateCredentialRef(repository));
    if (credential) return gitCredentialEnvironment(new URL(repository).origin, credential.value);
    return this.gitEnvironment(repository);
  };
  private async request(url: string, init: RequestInit, signal: AbortSignal, timeout = 30_000) {
    signal.throwIfAborted();
    if (!this.ports.fetch) useDesktopSystemTrust();
    try { return await (this.ports.fetch ?? fetch)(url, {...init, redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)])}); }
    catch (error) { signal.throwIfAborted(); throw new Error('无法连接 GitHub，请检查网络和系统证书', {cause: error}); }
  }
  private async json(url: string, signal: AbortSignal, token?: string) {
    const response = await this.request(url, {headers: {Accept: 'application/vnd.github+json', ...(token ? {Authorization: `Bearer ${token}`} : {})}}, signal);
    if (!response.ok) throw new ApiError(response.status);
    return response.json();
  }
  /** Cross-site public member references are checked without sending the publishing account's credential. */
  async publicGitHubMetadata(repository:string, signal:AbortSignal):Promise<{private:boolean;visibility?:string}> {
    const url=new URL(parseRepository(repository).repository);
    if (url.origin!==PUBLIC_GITHUB.origin) throw new Error('无效的公开 GitHub 仓库');
    return this.json('https://api.github.com/repos'+url.pathname,signal);
  }
  private repositoryReader(host: GitHubHost, signal: AbortSignal, access: RepositoryAccess): RepositoryRead {
    return async (url, accept, timeout, allowCredential = true) => {
      const read = async (credential?: string) => {
        const headers = new Headers();
        if (accept) headers.set('Accept', accept);
        if (credential) headers.set('Authorization', `Bearer ${credential}`);
        const response = await this.request(url, {headers}, signal, timeout);
        if (response.status >= 400) { await response.body?.cancel(); throw new ApiError(response.status); }
        return response;
      };
      if (!allowCredential) return read();
      if (access.established) return read(access.token);
      const response = await publicRead(host.origin, access.token, () => read(access.token), () => {
        access.token = undefined;
        return read();
      });
      // All subsequent refs, tree entries and archive bytes use the same access
      // that established this checkout. In particular, a branch 404 can identify a tag.
      access.established = true;
      return response;
    };
  }
  private async oauth(host: GitHubHost, path: string, body: Record<string, string>, signal: AbortSignal) {
    const response = await this.request(host.origin + path, {method: 'POST', headers: {Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded'}, body: new URLSearchParams(body)}, signal);
    if (!response.ok) throw new ApiError(response.status);
    return response.json();
  }
  private authorize(host: GitHubHost, signal: AbortSignal, notice: AuthorizationNotice) {
    let pending = this.authorizations.get(signal);
    if (!pending) { pending = new Map(); this.authorizations.set(signal, pending); }
    const previous = pending.get(host.origin); if (previous) return previous;
    const promise = this.login(host, signal, notice).finally(() => pending!.delete(host.origin));
    pending.set(host.origin, promise); return promise;
  }
  private async login(host: GitHubHost, signal: AbortSignal, notice: AuthorizationNotice) {
    const device = await this.oauth(host, '/login/device/code', {client_id: host.clientId, scope: 'repo'}, signal);
    if (device.error) throw new Error(device.error === 'device_flow_disabled' ? '此 GitHub 应用尚未启用 Device Flow' : '无法开始 GitHub 授权，请检查应用注册配置');
    const uri = new URL(device.verification_uri);
    if (uri.origin !== host.origin || uri.pathname !== '/login/device' || uri.search || uri.hash || uri.username || uri.password
      || typeof device.device_code !== 'string' || typeof device.user_code !== 'string' || !(device.expires_in > 0)) throw new Error('GitHub 授权响应无效');
    const expiresAt = this.now() + device.expires_in * 1000;
    let interval = Math.max(5, Number(device.interval) || 5) * 1000;
    notice({origin: host.origin, userCode: device.user_code, verificationUri: uri.href, expiresAt});
    try {
      while (this.now() < expiresAt) {
        await (this.ports.wait ?? ((ms, abort) => delay(ms, undefined, {signal: abort})))(Math.min(interval, expiresAt - this.now()), signal);
        signal.throwIfAborted(); if (this.now() >= expiresAt) break;
        const result = await this.oauth(host, '/login/oauth/access_token', {client_id: host.clientId, device_code: device.device_code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code'}, signal);
        if (typeof result.access_token === 'string' && result.access_token) {
          await this.json((host.origin === 'https://github.com' ? 'https://api.github.com' : host.origin + '/api/v3') + '/user', signal, result.access_token);
          signal.throwIfAborted();
          try { await this.ports.credentials.set(this.key(host), result.access_token); }
          catch { throw new Error('GitHub 凭据保存失败，请检查宿主凭据服务'); }
          return result.access_token as string;
        }
        if (result.error === 'authorization_pending') continue;
        if (result.error === 'slow_down') { interval = Math.max(interval + 5000, (Number(result.interval) || 0) * 1000); continue; }
        if (result.error === 'access_denied') throw new Error('你已拒绝 GitHub 授权');
        if (result.error === 'expired_token') break;
        throw new Error('GitHub 授权失败，请重新发起导入');
      }
      throw new Error('GitHub 授权码已过期，请重新发起导入');
    } finally { notice(undefined); }
  }
  /** Publishing uses the same credential, restricted to the configured GitHub API. */
  publishing = async (origin: string, signal: AbortSignal, notice: AuthorizationNotice): Promise<GitHubPublicationClient> => {
    const host = (await this.ports.hosts()).find(host => host.origin === origin);
    if (!host) throw new HttpError(503, '此 GitHub 站点尚未配置发布授权，请使用包含 GitHub 授权配置的发行版', 'github-publishing-unavailable');
    let token = (await this.ports.credentials.resolve(this.key(host)))?.value ?? await this.authorize(host, signal, notice);
    const base = host.origin === 'https://github.com' ? 'https://api.github.com' : host.origin + '/api/v3';
    const wait = (ms: number) => (this.ports.wait ?? ((ms, abort) => delay(ms, undefined, {signal: abort})))(ms, signal);
    return {request: async <T>(path: string, method = 'GET', body?: unknown): Promise<T> => {
      if (!path.startsWith('/') || path.startsWith('//') || new URL(base + path).origin !== new URL(base).origin || /[\\\r\n]/.test(path)) throw new Error('无效 GitHub API 路径');
      // Reads and content-addressed git objects are safe to send again after a lost response.
      const repeatable = method === 'GET' || /\/git\/(?:blobs|trees|commits)$/.test(path);
      const send = () => this.request(base + path, {method, headers: {Accept:'application/vnd.github+json', Authorization:`Bearer ${token}`, 'Content-Type':'application/json'}, ...(body === undefined ? {} : {body:JSON.stringify(body)})}, signal, method === 'GET' ? 30_000 : 300_000);
      const started = this.now();
      for (let attempt = 0; ; attempt++) {
        let response: Response;
        try { response = await send(); }
        catch (error) {
          signal.throwIfAborted();
          if (!repeatable || attempt >= 5) throw error;
          await wait(backoff(attempt)); continue;
        }
        if (response.status === 401) { token = await this.authorize(host, signal, notice); response = await send(); }
        if (response.ok) return (response.status === 204 ? undefined : await response.json()) as T;
        // GitHub rejects rate-limited requests before doing anything, so every method may wait and resend.
        const delayMs = await retryDelay(response, attempt, this.now());
        if (delayMs === undefined && !(repeatable && response.status >= 500)) throw new ApiError(response.status);
        const pause = delayMs ?? backoff(attempt);
        if (attempt >= 8 || this.now() - started + pause > 15 * 60_000) throw new ApiError(response.status);
        await wait(pause);
      }
    }};
  };
  /** Catalog and Release reads can renew a rejected account after a public read also fails. */
  private async readMarketResource(host: GitHubHost, signal: AbortSignal, notice: AuthorizationNotice | undefined,
    send: (token?: string) => Promise<Response>, direct: () => Promise<Response>) {
    const isPublic = host.origin === PUBLIC_GITHUB.origin;
    let token = (await this.ports.credentials.resolve(this.key(host)))?.value;
    if (!token && notice && !isPublic) token = await this.authorize(host, signal, notice);
    try {
      const response = await publicRead(host.origin, token, async () => {
        const result = await send(token);
        if (isPublic && accessDenied(result.status)) { await result.body?.cancel(); throw new ApiError(result.status); }
        return result;
      }, direct);
      if (!notice || !(isPublic ? !token && accessDenied(response.status) : response.status === 401)) return response;
      await response.body?.cancel();
    } catch (error) {
      if (!notice || !(error instanceof ApiError) || error.status !== 401) throw error;
    }
    return send(await this.authorize(host, signal, notice));
  }
  /** Catalog requests reuse the same exact-origin credential as repository imports. */
  fetchCatalog = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1], notice?: AuthorizationNotice, timeoutMs?: number) => {
    const url = new URL(String(input));
    const host = (await this.ports.hosts()).find(host => host.origin === url.origin);
    const signal = init?.signal ?? new AbortController().signal;
    const requestSignal = () => timeoutMs === undefined ? signal : AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    if (!host) return (this.ports.fetch ?? fetch)(input, {...init, signal: requestSignal()});
    const isPublic = host.origin === PUBLIC_GITHUB.origin;
    const send = (credential?: string) => {
      const headers = new Headers(init?.headers);
      headers.set('Accept', 'application/vnd.github.raw+json');
      if (credential) headers.set('Authorization', `Bearer ${credential}`);
      else if (isPublic) { headers.delete('Authorization'); headers.delete('Cookie'); headers.delete('Proxy-Authorization'); }
      return this.request(url.href, {...init, headers, ...(isPublic && !credential ? {credentials:'omit'} : {})}, requestSignal());
    };
    return this.readMarketResource(host, signal, notice, send, () => send());
  };
  checkout: RepositoryCheckout = (...args) => this.resolveCheckout(false, ...args);
  checkoutPackage: RepositoryCheckout = (...args) => this.resolveCheckout(true, ...args);
  private async resolveCheckout(packageLink: boolean, address: string, destination: string, explicitRef?: string, signal = new AbortController().signal, notice?: AuthorizationNotice, memberPath?: string) {
    const parsed = parseRepository(address), repoUrl = new URL(parsed.repository);
    const configured = (await this.ports.hosts()).find(h => h.origin === repoUrl.origin);
    // Signed-out package reads prefer Git refs and codeload. The API also serves hosts without Git.
    const host = configured ?? (repoUrl.origin === 'https://github.com' ? PUBLIC_GITHUB : undefined);
    if (!host) return checkout(address, destination, explicitRef, signal, packageLink, memberPath);
    const storedToken = configured ? (await this.ports.credentials.resolve(this.key(host)))?.value : undefined;
    const access: RepositoryAccess = {token:storedToken, established:false};
    const download = (session: RepositoryAccess) => this.downloadCheckout(host, parsed, destination, packageLink, explicitRef, signal, session, memberPath);
    try { return await download(access); }
    catch (error) {
      if (!(error instanceof ApiError)) throw error;
      const isPublic = host.origin === PUBLIC_GITHUB.origin;
      const needsLogin = error.status === 401 || (isPublic ? !storedToken && accessDenied(error.status) : error.status === 404 && !access.token);
      // Registering a public OAuth client must not supersede existing Git credentials.
      if (isPublic && (accessDenied(error.status) || error.status === 429)) {
        try { return await checkout(address, destination, explicitRef, signal, packageLink, memberPath); }
        catch (gitError) {
          signal.throwIfAborted();
          // A completed clone already reached the repository. Do not reprompt
          // for an invalid ref/path or extract into a partial checkout.
          const files = await readdir(destination).catch(error => { if (error.code !== 'ENOENT') throw error; return []; });
          if (files.length) throw gitError;
          if (storedToken && error.status === 404) throw new HttpError(404, error.message, 'github-repository-not-found');
          if (storedToken && error.status === 401 && !notice) throw error;
          if (!needsLogin || !configured || !notice) throw gitError;
        }
      }
      if (needsLogin) {
        if (configured && notice) return download({token:await this.authorize(host, signal, notice), established:false});
        throw new Error('请先在桌面导入中连接此 GitHub 账号');
      }
      throw error;
    }
  }
  private async downloadCheckout(host: GitHubHost, parsed: ReturnType<typeof parseRepository>, destination: string, packageLink: boolean,
    explicitRef: string | undefined, signal: AbortSignal, access: RepositoryAccess, memberPath?: string) {
    const repoUrl = new URL(parsed.repository), read = this.repositoryReader(host, signal, access);
    const candidateCommit = explicitRef ?? parsed.tree[0];
    const pinnedCommit = /^[a-f0-9]{40}$/i.test(candidateCommit ?? '') ? candidateCommit!.toLowerCase() : undefined;
    if (repoUrl.origin === 'https://github.com' && pinnedCommit && host.archiveOrigins.includes('https://codeload.github.com')) {
      // Explicit commits go straight to codeload.
      const [owner, repo] = repoUrl.pathname.slice(1).split('/');
      const archive = await this.archive(`https://codeload.github.com/${owner}/${repo}/zip/${pinnedCommit}`, host, read);
      // An explicit ref selects the repository root, matching the git/API checkout contract.
      // Directory imports carry their pinned ref and path together in the tree URL.
      const path = memberPath ?? (explicitRef ? '.' : parsed.tree.slice(1).join('/') || '.');
      return this.extract(archive, destination, path, {repository: parsed.repository, commit: pinnedCommit, path, ref: pinnedCommit, pinned: true}, signal);
    }
    if (!access.token && packageLink && !parsed.tree.length && repoUrl.origin === PUBLIC_GITHUB.origin && host.archiveOrigins.includes('https://codeload.github.com')) {
      let remote;
      try { remote = await (this.ports.remotePackageRef ?? remotePackageRef)(parsed.git, explicitRef, signal); }
      catch { signal.throwIfAborted(); } // Git can be unavailable, or the repo may need the interactive API flow.
      if (remote) {
        const archive = await this.archive('https://codeload.github.com'+repoUrl.pathname+'/zip/'+remote.commit, host, read);
        const path = memberPath ?? '.';
        return this.extract(archive,destination,path,{repository:parsed.repository,path,...remote},signal);
      }
    }
    const api = (host.origin === 'https://github.com' ? 'https://api.github.com' : host.origin + '/api/v3') + '/repos' + repoUrl.pathname;
    const json = (url: string) => repositoryJson(read, url);
    const repository = await json(api);
    let ref = explicitRef ?? repository.default_branch, path = memberPath ?? '.', commit: string | undefined;
    const explicitTag = packageLink && explicitRef && highestReleaseTag([explicitRef],true);
    let trackTags = false;
    if (packageLink && !explicitRef && !parsed.tree.length) {
      const latest = await latestGitHubReleaseTag(page => json(api + '/tags?per_page=100&page=' + page));
      if (latest) { ref = latest.name; commit = latest.commit.sha; trackTags = true; }
    }
    if (!explicitRef && parsed.tree.length) {
      for (let count = parsed.tree.length; count > 0; count--) {
        const candidate = parsed.tree.slice(0, count).join('/');
        try { commit = (await json(api + '/commits/' + encodeURIComponent(candidate))).sha; ref = candidate; path = parsed.tree.slice(count).join('/') || '.'; break; }
        // GitHub returns 422 when a candidate ref does not name a commit.
        catch (error) { if (!(error instanceof ApiError) || ![404, 422].includes(error.status)) throw error; }
      }
      if (!commit) throw new Error('找不到指定分支或版本');
    } else if (!commit) commit = (await json(api + '/commits/' + encodeURIComponent(explicitTag ? 'tags/'+explicitTag : ref))).sha;
    if (!commit || !/^[a-f0-9]{40}$/i.test(commit)) throw new Error('GitHub 返回的提交无效');
    let pinned = !trackTags;
    if (!trackTags && !pinnedCommit && !explicitTag) {
      try { await json(api + '/branches/' + encodeURIComponent(ref)); pinned = false; }
      catch (error) { if (!(error instanceof ApiError) || error.status !== 404) throw error; }
    }
    if (path !== '.') return this.directory(api, destination, {repository: parsed.repository, commit, path, ref, pinned, ...(packageLink && !explicitRef && !parsed.tree.length ? {trackTags:true as const} : {})}, read, signal);
    const archive = await this.archive(api + '/zipball/' + commit, host, read);
    return this.extract(archive, destination, path, {repository: parsed.repository, commit, path, ref, pinned, ...(packageLink && !explicitRef && !parsed.tree.length ? {trackTags: true} : {})}, signal);
  }
  /** A directory source downloads only its pinned tree, never sibling releases. */
  private async directory(api: string, destination: string, source: Awaited<ReturnType<typeof checkout>>['source'], read: RepositoryRead, signal: AbortSignal) {
    const validPath = (path: unknown): path is string => typeof path === 'string' && !!path
      && !path.includes('\\') && !path.startsWith('/') && path.split('/').every(part => part && part !== '.' && part !== '..');
    const validSha = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{40}$/i.test(value);
    if (!validPath(source.path)) throw new Error('代码目录越界');
    const tree = async (sha: string, recursive = false) => {
      if (!validSha(sha)) throw new Error('GitHub 返回的目录标识无效');
      const value = await repositoryJson(read, `${api}/git/trees/${sha}${recursive ? '?recursive=1' : ''}`);
      if (value.truncated || !Array.isArray(value.tree)) throw new Error('GitHub 目录清单不完整');
      return value.tree as {path: string; type: string; mode: string; sha: string; size?: number}[];
    };
    const commit = await repositoryJson(read, `${api}/git/commits/${source.commit}`);
    let selected = commit.tree?.sha;
    for (const part of source.path.split('/')) {
      const entry = (await tree(selected)).find(item => item.path === part && item.type === 'tree');
      if (!entry) throw new Error('找不到指定代码目录');
      selected = entry.sha;
    }
    const entries = await tree(selected, true);
    let total = 0;
    const seen = new Set<string>();
    for (const entry of entries) {
      if (!validPath(entry.path) || seen.has(entry.path)) throw new Error('目录文件路径越界或重复');
      seen.add(entry.path);
      if (entry.type === 'tree' && entry.mode === '040000') continue;
      if (entry.type !== 'blob' || !['100644','100755'].includes(entry.mode) || !validSha(entry.sha)
        || !Number.isSafeInteger(entry.size) || entry.size! < 0) throw new Error('目录包含不支持的文件类型');
      total += entry.size!;
      if (total > limit) throw new Error('选定目录超过 128 MB');
    }
    try {
      const root = resolve(destination, source.path);
      await mkdir(root, {recursive: true});
      for (const entry of entries) {
        signal.throwIfAborted();
        if (entry.type === 'tree') continue;
        const response = await read(`${api}/git/blobs/${entry.sha}`, 'application/vnd.github.raw+json', 300_000);
        if (!response.ok) throw new ApiError(response.status);
        if (!response.body) throw new Error('文件响应为空');
        const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
        try {
          for (;;) {
            const {done,value} = await reader.read(); if (done) break;
            size += value.length;
            if (size > entry.size!) throw new Error('文件大小与固定版本不一致');
            chunks.push(value);
          }
        } finally { await reader.cancel(); }
        const bytes = Buffer.concat(chunks);
        if (size !== entry.size || createHash('sha1').update(`blob ${size}\0`).update(bytes).digest('hex') !== entry.sha.toLowerCase())
          throw new Error('文件内容与固定版本不一致');
        const file = resolve(root, entry.path);
        await mkdir(dirname(file), {recursive: true});
        await writeFile(file, bytes, {mode: entry.mode === '100755' ? 0o755 : 0o644});
      }
      return {root: await contained(destination, source.path), source};
    } catch (error) { await rm(destination, {recursive: true, force: true}); throw error; }
  }
  private async archive(start: string, host: GitHubHost, read: RepositoryRead) {
    const apiOrigin = new URL(start).origin;
    let url = start;
    for (let redirects = 0; redirects < 5; redirects++) {
      const target = new URL(url);
      if (target.protocol !== 'https:' || target.username || target.password || ![apiOrigin, ...host.archiveOrigins].includes(target.origin)) throw new Error('归档下载跳转到了未配置的站点');
      const response = await read(url, undefined, 300_000, target.origin === apiOrigin);
      if ([301,302,303,307,308].includes(response.status)) {
        const location = response.headers.get('location'); if (!location) throw new Error('归档跳转地址缺失');
        url = new URL(location, url).href; continue;
      }
      if (!response.ok) throw new ApiError(response.status);
      if (!response.body) throw new Error('归档响应为空');
      const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
      try { for (;;) { const {done,value} = await reader.read(); if (done) break; size += value.length; if (size > limit) throw new Error('仓库归档超过 128 MB'); chunks.push(value); } }
      finally { await reader.cancel(); }
      return Buffer.concat(chunks);
    }
    throw new Error('归档跳转次数过多');
  }
  private async extract(archive: Uint8Array, destination: string, path: string, source: Awaited<ReturnType<typeof checkout>>['source'], signal: AbortSignal) {
    let total = 0;
    const files = unzipSync(archive, {filter: entry => { total += entry.originalSize; if (total > 512 * 1024 * 1024) throw new Error('仓库解压大小超过 512 MB'); return true; }});
    const roots = new Set(Object.keys(files).map(name => name.split('/')[0]));
    if (roots.size !== 1) throw new Error('仓库归档根目录无效');
    try {
      await mkdir(destination, {recursive: true});
      for (const [name, bytes] of Object.entries(files)) {
        signal.throwIfAborted();
        if (name.includes('\\') || name.startsWith('/') || name.split('/').some(p => p === '..' || p === '.')) throw new Error('归档文件路径越界');
        const relative = name.split('/').slice(1).join('/');
        if (!relative || name.endsWith('/')) continue;
        const file = resolve(destination, relative); await mkdir(dirname(file), {recursive: true}); await writeFile(file, bytes);
      }
      return {root: await contained(destination, path), source};
    } catch (error) { await rm(destination, {recursive: true, force: true}); throw error; }
  }
}
