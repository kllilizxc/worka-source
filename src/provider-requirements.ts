import { validRange } from 'semver';
import { parseRepository } from './git-source';
import { packageName } from './runtime/prebuilt-dependencies';

/** Authored compatibility requirement and one immutable, author-selected release. */
export interface ProviderRequirement { range: string; source: string }
export type ProviderRequirements = Record<string, ProviderRequirement>;
export interface ProviderSource { source: string; repository: string; commit: string; path: string }

/** Parsing never contacts the source. The installer applies its existing origin policy. */
export function parseProviderSource(value: unknown): ProviderSource {
  if (typeof value !== 'string' || value !== value.trim()) throw new Error('Provider 来源需要固定提交的 HTTPS Git 目录');
  const rawPath = /^https:\/\/[^/?#]+(\/[^?#]*)$/.exec(value)?.[1];
  if (!rawPath) throw new Error('Provider 来源需要固定提交的 HTTPS Git 目录');
  const parts = rawPath.slice(1).split('/').map(part => decodeURIComponent(part));
  if (!parts[1]?.replace(/\.git$/, '') || parts.some(part => !part || part === '.' || part === '..' || /[\\/\x00-\x1f]/.test(part)))
    throw new Error('Provider 来源包含无效目录');
  const parsed = parseRepository(value), [revision, ...directory] = parsed.tree;
  if (!revision || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(revision))
    throw new Error('Provider 来源必须固定到完整 Git commit，不能使用分支、标签或 latest');
  const commit = revision.toLowerCase(), path = directory.join('/') || '.';
  const source = `${parsed.repository}/tree/${commit}${directory.length ? '/' + directory.map(encodeURIComponent).join('/') : ''}`;
  return { source, repository: parsed.repository, commit, path };
}

export function parseProviderRequirements(value: unknown): ProviderRequirements | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('providers 需要以包名为键的依赖声明');
  const entries = Object.entries(value).map(([name, input]) => {
    if (!packageName(name) || !input || typeof input !== 'object' || Array.isArray(input)) throw new Error('无效 Provider 包名或依赖声明');
    const requirement = input as Record<string, unknown>;
    if (Object.keys(requirement).some(key => key !== 'range' && key !== 'source')
      || typeof requirement.range !== 'string' || !requirement.range.trim() || !validRange(requirement.range))
      throw new Error(`Provider ${name} 需要有效的 semver range 和固定来源`);
    return [name, { range: requirement.range.trim(), source: parseProviderSource(requirement.source).source }] as const;
  });
  return entries.length ? Object.fromEntries(entries) : undefined;
}
