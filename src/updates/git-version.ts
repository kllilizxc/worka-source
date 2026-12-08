import { allowedRepository, command } from './sources';
import type { RepositorySource, UpdateConfig } from './types';
import { withRepositoryCache } from './git-cache';

export type GitVersionRelation = 'same' | 'ahead' | 'behind' | 'diverged';

/** Commit hashes identify versions; ancestry, rather than hash inequality, orders them. */
export async function gitVersionRelation(root: string, source: RepositorySource, current: string, target: string,
  config: UpdateConfig, run = command, path?: string, newerTag = false): Promise<GitVersionRelation> {
  if (![current, target].every(commit => /^[a-f0-9]{40,64}$/.test(commit))) throw new Error('缺少可靠的本机或远端提交，无法判断版本新旧');
  if (current === target) return 'same';
  const repository = allowedRepository(source.repository, config);
  return withRepositoryCache(root, repository, [current, target], args => run('git', args), async repo => {
    if (path) {
      const treeAt = (commit: string) => run('git', ['-C', repo, 'rev-parse', '--verify', '--end-of-options', path === '.' ? commit+'^{tree}' : commit+':'+path]);
      const [installed, incoming] = await Promise.all([treeAt(current),treeAt(target)]);
      if (installed === incoming) return 'same';
    }
    if (newerTag) return 'behind';
    if (await run('git', ['-C', repo, 'rev-parse', '--is-shallow-repository']) === 'true') {
      await run('git', ['-c', 'http.followRedirects=false', '-C', repo, 'fetch', '--unshallow', '--no-tags', '--filter=blob:none', 'origin']);
    }
    const counts = (await run('git', ['-C', repo, 'rev-list', '--left-right', '--count', `${current}...${target}`])).split(/\s+/).map(Number);
    if (counts.length !== 2 || counts.some(value => !Number.isSafeInteger(value) || value < 0)) throw new Error('无法读取提交的版本关系');
    const [local, remote] = counts;
    return local === 0 ? remote === 0 ? 'same' : 'behind' : remote === 0 ? 'ahead' : 'diverged';
  });
}
