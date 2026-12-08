import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
export interface MarketSettings { catalogUrl: string }
export function parseMarketSettings(value: unknown): MarketSettings {
  const url = new URL((value as MarketSettings)?.catalogUrl);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash || !/^\/api\/v3\/repos\/[\w.-]+\/[\w.-]+\/contents\/catalog-v4\.jsonl$/.test(url.pathname)) throw new Error('内部市场必须使用企业 GitHub catalog-v4.jsonl Contents API');
  return { catalogUrl: url.href };
}
export async function bundledMarketSettings(packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')) {
  try { return parseMarketSettings(JSON.parse(await readFile(resolve(packageRoot, 'dist/market.json'), 'utf8'))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return undefined; }
}
