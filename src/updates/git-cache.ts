import { createHash } from 'node:crypto';
import { access, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { SerialLanes } from '../execution/serial-lanes';

const repositories = new SerialLanes();

/** Keep one owner from clone/fetch through the last read of a shared bare cache. */
export function withRepositoryCache<T>(root: string, repository: string, revisions: string[], git: (args: string[]) => Promise<string>, operation: (repo: string) => Promise<T>): Promise<T> {
  const repo = resolve(root, 'repos', createHash('sha256').update(repository).digest('hex'));
  return repositories.run(repo, async () => {
    await mkdir(dirname(repo), {recursive: true});
    try { await access(resolve(repo, 'HEAD')); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await git(['-c', 'http.followRedirects=false', 'clone', '--bare', '--filter=blob:none', '--', repository, repo]);
    }
    if (await git(['-C', repo, 'config', '--get', 'remote.origin.url']) !== repository) throw new Error('缓存仓库来源不一致');
    for (const revision of new Set(revisions)) {
      try { await git(['-c', 'http.followRedirects=false', '-C', repo, 'cat-file', '-e', `${revision}^{commit}`]); }
      catch { await git(['-c', 'http.followRedirects=false', '-C', repo, 'fetch', '--no-tags', '--filter=blob:none', 'origin', revision]); }
    }
    return operation(repo);
  });
}
