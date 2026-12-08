/** Pinned source archive fetching; no author code is executed. */
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { unzipSync } from 'fflate';
import { parseRepository } from '../src/git-source';
import { publicationFile } from '../src/note-publication';

/** A single operator-configured GitHub Enterprise origin; never infer it from a listing. */
export function trustedMarketOrigin(value?: string): string {
  if (!value) return 'https://github.com';
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.pathname !== '/' || url.search || url.hash || url.origin !== value.replace(/\/$/, '')) throw new Error('无效可信市场站点');
  return url.origin;
}
export async function pinnedMarketSource(address: string, output: string, request: typeof fetch = fetch, options: { origin?: string; token?: string; archiveOrigins?: string[] } = {}) {
  const parsed = parseRepository(address), [commit, ...parts] = parsed.tree;
  const origin = trustedMarketOrigin(options.origin), repository = new URL(parsed.repository);
  if (![origin, 'https://github.com'].includes(repository.origin) || !/^[a-f\d]{40}$/i.test(commit ?? '') || parts.some(part => !publicationFile(part))) throw new Error('CI 来源必须为受信 GitHub 完整 commit SHA');
  const allowedOrigins = new Set([origin, ...(options.archiveOrigins ?? []).map(value => {
    if (!value) throw new Error('无效源码归档站点');
    return trustedMarketOrigin(value);
  })]);
  const enterprise = repository.origin !== 'https://github.com';
  let url = enterprise ? `${origin}/api/v3/repos${repository.pathname}/zipball/${commit}` : `https://codeload.github.com/${repository.pathname.slice(1)}/zip/${commit}`;
  let response: Response | undefined;
  const signal = AbortSignal.timeout(60_000);
  if (!enterprise) response = await request(url, {signal, redirect:'error'});
  for (let i = 0; enterprise && i < 6; i++) {
    const target = new URL(url);
    if (!allowedOrigins.has(target.origin) || target.protocol !== 'https:' || target.username || target.password) throw new Error('源码归档跳转到了未配置的站点');
    response = await request(url, { signal, redirect: 'manual', credentials: 'omit', ...(target.origin === origin && options.token ? {headers: {Authorization: `Bearer ${options.token}`}} : {}) });
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    const location = response.headers.get('location'); if (!location) throw new Error('源码归档跳转缺少地址');
    url = new URL(location, url).href; response = undefined;
  }
  if (!response) throw new Error('源码归档跳转次数过多');
  if (!response.ok || !response.body) throw new Error('固定源码下载失败');
  const chunks: Uint8Array[] = []; let compressed = 0;
  for await (const chunk of response.body as any) { compressed += chunk.length; if (compressed > 128 * 1024 * 1024) throw new Error('固定源码归档过大'); chunks.push(chunk); }
  let expanded = 0;
  const files = unzipSync(Buffer.concat(chunks), { filter: entry => { expanded += entry.originalSize; if (expanded > 512 * 1024 * 1024) throw new Error('固定源码解压过大'); return true; } });
  const top = Object.keys(files)[0]?.split('/')[0]; if (!top) throw new Error('固定源码归档为空');
  const prefix = [top, ...parts].join('/') + '/', seen = new Set<string>();
  await mkdir(output, { recursive: true });
  for (const [path, bytes] of Object.entries(files)) {
    if (!path.startsWith(top + '/') || path.split('/').some(part => part === '..' || part === '.') || /[\\\0]/.test(path)) throw new Error('固定源码归档路径越界');
    if (!path.startsWith(prefix) || path.endsWith('/')) continue;
    const name = path.slice(prefix.length), key = name.normalize('NFC').toLowerCase();
    if (!name || seen.has(key) || name.startsWith('/') || name.includes(':') || name.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('固定源码归档路径重复或无效'); seen.add(key);
    const target = resolve(output, name); await mkdir(dirname(target), { recursive: true }); await writeFile(target, bytes);
  }
  return output;
}
