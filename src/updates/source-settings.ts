import type { UpdateConfig, UpdateItem, RepositorySource } from './types';
import { parseRepositorySource } from './repository-source';

export interface SourceSetting { id: string; name: string; ids: string[]; source?: RepositorySource; error?: string }
function sourceKey(source: RepositorySource) {
  const { repository, ref, pinned } = parseRepositorySource(source);
  const ssh = /^([^@]+)@([^:]+):(.+)$/.exec(repository);
  const url = ssh ? undefined : new URL(repository);
  const host = ssh?.[2] ?? url!.hostname;
  const path = (ssh?.[3] ?? url!.pathname).replace(/^\//, '').replace(/\.git$/, '').replace(/\/$/, '');
  return JSON.stringify([host, path, ref, !!pinned, !!source.trackTags]);
}
/** Configuration is per source, not per note instance. Never guess a custom note's repository. */
export function sourceSettings(items: UpdateItem[], config: UpdateConfig): SourceSetting[] {
  const groups = new Map<string, SourceSetting>();
  for (const item of items) {
    if (item.kind !== 'note' || item.official) continue;
    const id = item.id, ids = [id];
    const source = ids.map(key => config.repositories[key]).find(Boolean) ?? item.source;
    if (!source) continue;
    const key = source ? sourceKey(source) : id;
    const group = groups.get(key);
    if (group) { group.ids = [...new Set([...group.ids, ...ids])]; group.error ??= item.error; }
    else groups.set(key, { id, name: item.name, ids, source, error: item.error });
  }
  // Saving sources temporarily clears check results; keep configured entries visible.
  const covered = new Set([...groups.values()].flatMap(group => group.ids));
  for (const [id, source] of Object.entries(config.repositories)) {
    if (covered.has(id) || id.startsWith('plugin:')) continue;
    const key = sourceKey(source), group = groups.get(key);
    if (group) group.ids.push(id);
    else groups.set(key, { id, name: id.startsWith('plugin:') ? id.slice(7) : '已配置便笺', ids: [id], source });
  }
  return [...groups.values()];
}
