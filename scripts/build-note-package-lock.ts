import type { NoteBuildLock } from '../src/note-build-lock';
import { assertPortableLock } from '../src/note-portable-lock';

/** Worka's public release boundary; ordinary note locks may use configured private registries. */
export function assertPublicReleaseLock(lock: NoteBuildLock): void {
  assertPortableLock(lock);
  const visit = (value: unknown): void => {
    if (typeof value === 'string' && /https?:\/\//i.test(value)) {
      const url = new URL(value);
      if (!['registry.npmjs.org', 'registry.yarnpkg.com'].includes(url.hostname) || url.port)
        throw new Error('Worka 公共发布依赖锁含非公共包源，停止发布');
    } else if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === 'object') { Object.keys(value).forEach(visit); Object.values(value).forEach(visit); }
  };
  visit(lock);
}
