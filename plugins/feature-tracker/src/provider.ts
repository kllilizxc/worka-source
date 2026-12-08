import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

/** Resolve the running note's backend, not another desktop's registered tracker. */
export async function featureTrackerProvider(directory: string | undefined, enabled: string[]): Promise<string> {
  const trackers = ['feature-tracker', 'official-feature-tracker'];
  let declared: string[] = [];
  if (directory) {
    try {
      const source = JSON.parse(await readFile(resolve(directory, 'worka-source.json'), 'utf8'));
      declared = (source.capabilities ?? []).filter((name: string) => trackers.includes(name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  const candidates = declared.length ? declared : enabled.filter(name => trackers.includes(name));
  if (candidates.length !== 1) throw Error('无法唯一确定该便笺的 Feature Tracker 后台，请检查 worka-source.json 能力声明');
  const provider = candidates[0]!;
  if (!enabled.includes(provider)) throw Error(`缺少插件后台：${provider}；请安装或启用对应插件`);
  return provider;
}
