import { normalizeLocale } from '@dsh-workbench/runtime/internal';
import { parseRepository } from '../git-source';
import type { NoteIcon } from '@dsh-workbench/runtime/internal';

export const MARKET_CATALOG_URL = 'https://raw.githubusercontent.com/kllilizxc/worka-market/main/catalog-v4.jsonl';
export const MARKET_CACHE_MS = 6 * 60 * 60 * 1000;
export const MARKET_CATALOG_BYTES = 32 * 1024 * 1024;
export type MarketKind = 'note' | 'desktop' | 'mascot';
export interface MarketEntry {
  kind: MarketKind;
  id: string; name: string; author: string; description: string; repository: string; path: string;
  /** Optional listing translations; identity and installed user data stay unchanged. */
  locales?: Record<string, { name: string; description: string }>;
  tags: string[]; icon?: NoteIcon; screenshots: string[];
  /** Editorial copy for the store's front page; entries with a story lead it in catalog order. */
  story?: { title: string; text: string };
  /** The entry's line in the catalog: the curator's order, which the front page keeps. */
  order?: number;
}
export interface MarketCatalog { schemaVersion: 4; entries: MarketEntry[] }
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
function text(value: unknown, field: string, limit = 300): string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) throw new Error(`市场字段 ${field} 无效`);
  return value.trim();
}
function parseLocales(value: unknown): MarketEntry['locales'] {
  if (value === undefined) return undefined;
  if (!object(value)) throw new Error('无效市场语言声明');
  const locales: NonNullable<MarketEntry['locales']> = {};
  for (const [tag, bundle] of Object.entries(value)) {
    const locale = normalizeLocale(tag);
    if (!locale || Object.hasOwn(locales, locale) || !object(bundle)) throw new Error('无效市场语言声明');
    locales[locale] = { name: text(bundle.name, 'locales.name', 100), description: text(bundle.description, 'locales.description') };
  }
  return locales;
}
export function packageFolder(value: unknown): string {
  const path = text(value, 'path', 2048);
  if (path !== '.' && (/[\\:\0]/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..'))) throw new Error('无效 GitHub 目录');
  return path;
}
export function packageAddress(value: unknown, origins: string[] = [], folder?: string): string {
  const source = text(value, 'source', 2048), parsed = parseRepository(source);
  if (new URL(parsed.repository).hostname !== 'github.com' && !origins.includes(new URL(parsed.repository).origin)) throw new Error('便笺市场目前支持 github.com HTTPS 来源');
  if (parsed.tree.some(part => !part || part === '.' || part === '..' || /[\\\0]/.test(part))) throw new Error('无效 GitHub 目录');
  if (folder !== undefined && parsed.tree.length) throw new Error('仓库目录须通过根链接和 path，或单独使用 /tree/ 链接');
  const ref = parsed.tree[0];
  if (ref && /^[a-f0-9]{40}$/i.test(ref)) parsed.tree[0] = ref.toLowerCase();
  return parsed.repository + (parsed.tree.length ? `/tree/${parsed.tree.map(encodeURIComponent).join('/')}` : '');
}
function asset(value: unknown, base: string): string {
  const path = text(value, 'asset', 500);
  if (!/^assets\/[\w./-]+$/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('市场图片必须在 assets 目录中');
  const catalog = new URL(base), url = new URL(path, catalog);
  // Contents API resolves all files in a repository at its selected ref. URL
  // resolution drops the query, which would otherwise read assets from the
  // default branch even when the catalog was read from another branch.
  if (/^\/(?:api\/v3\/)?repos\/[\w.-]+\/[\w.-]+\/contents\/catalog-v4\.jsonl$/.test(catalog.pathname)) {
    for (const ref of catalog.searchParams.getAll('ref')) url.searchParams.append('ref', ref);
  }
  return url.href;
}
/** Bad rows do not remove healthy listings; duplicate identities invalidate the entire catalog. */
export function parseCatalog(value: unknown, base = MARKET_CATALOG_URL, origins: string[] = [], onError: (error: Error) => void = error => console.warn(error.message)): MarketCatalog {
  if (typeof value !== 'string') throw new Error('市场目录必须为 v4 JSONL');
  if (Buffer.byteLength(value) > MARKET_CATALOG_BYTES) throw new Error('市场目录过大');
  const lines = value.split(/\r?\n/).filter(line => line.trim());
  if (lines.length > 50_000) throw new Error('市场目录超过 50000 行');
  const ids = new Set<string>(), entries: MarketEntry[] = [];
  for (const [index, input] of lines.entries()) {
    let row: unknown;
    try { row = typeof input === 'string' ? JSON.parse(input) : input; }
    catch { onError(new Error(`市场目录第 ${index + 1} 行不是有效 JSON，已跳过`)); continue; }
    if (object(row) && typeof row.id === 'string') {
      const id = row.id.trim();
      if (ids.has(id)) throw new Error('市场 ID 无效或重复');
      ids.add(id);
    }
    try {
      if (!object(row) || row.schemaVersion !== 4 || !['note', 'desktop', 'mascot'].includes(String(row.kind))) throw new Error('市场条目版本或类型无效');
      const id = text(row.id, 'id', 100);
      if (!/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/.test(id)) throw new Error('市场 ID 无效');
      const repository = packageAddress(row.repository, origins), path = packageFolder(row.path);
      if (parseRepository(repository).tree.length) throw new Error('市场条目需要仓库根地址和独立的目录');
      if (['version','source','commit','artifact','permissions','blocked'].some(key => Object.hasOwn(row, key))) throw new Error('市场条目只能描述仓库位置和展示信息');
      let icon: NoteIcon | undefined;
      if (row.icon !== undefined) {
        if (typeof row.icon === 'string') icon = {type:'emoji',value:text(row.icon,'icon',32)};
        else if (!object(row.icon)) throw new Error('无效市场图标');
        else if (row.icon.type === 'emoji') icon = { type: 'emoji', value: text(row.icon.value, 'icon', 32) };
        else if (row.icon.type === 'svg' && (row.icon.monochrome === undefined || typeof row.icon.monochrome === 'boolean')) { const src = asset(row.icon.path, base); if (!new URL(src).pathname.endsWith('.svg')) throw new Error('市场 SVG 图标需要 .svg 文件'); icon = { type: 'svg', src, monochrome: row.icon.monochrome === true }; }
        else throw new Error('无效市场图标');
      }
      if (row.tags !== undefined && (!Array.isArray(row.tags) || row.tags.length > 10)) throw new Error('无效市场标签');
      if (row.screenshots !== undefined && (!Array.isArray(row.screenshots) || row.screenshots.length > 5)) throw new Error('无效市场截图');
      const locales = parseLocales(row.locales);
      let story: MarketEntry['story'];
      if (row.story !== undefined) {
        if (!object(row.story)) throw new Error('无效市场推荐语');
        story = { title: text(row.story.title, 'story.title', 40), text: text(row.story.text, 'story.text', 120) };
      }
      entries.push({ ...(locales ? { locales } : {}), kind: row.kind as MarketKind, id, name: text(row.name, 'name', 100), author: text(row.author, 'author', 100), description: text(row.description, 'description'), repository, path,
        tags: (row.tags as unknown[] | undefined ?? []).map(tag => text(tag, 'tag', 30)), ...(icon ? { icon } : {}), screenshots: (row.screenshots as unknown[] | undefined ?? []).map(path => asset(path, base)), ...(story ? { story } : {}), order: index });
    } catch (cause) { onError(new Error(`市场目录第 ${index + 1} 行无效，已跳过：${cause instanceof Error ? cause.message : String(cause)}`)); }
  }
  return { schemaVersion: 4, entries: entries.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.id.localeCompare(b.id)) };
}
