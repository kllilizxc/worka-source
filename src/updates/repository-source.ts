import type { RepositorySource } from './types';

/** Split only an @ after the repository path, never SSH user@host. */
export function parseRepositorySource(source: RepositorySource): RepositorySource {
  let repository = source.repository.trim();
  const pathStart = repository.includes('://')
    ? repository.indexOf('/', repository.indexOf('://') + 3)
    : repository.indexOf(':');
  const at = repository.lastIndexOf('@');
  const hasSuffix = pathStart >= 0 && at > pathStart;
  const ref = hasSuffix ? repository.slice(at + 1) : source.ref || 'main';
  if (hasSuffix) repository = repository.slice(0, at);
  if (!ref || !/^[\w./-]+$/.test(ref) || ref.startsWith('-') || ref.startsWith('/') || ref.endsWith('/') || ref.endsWith('.') || ref.includes('..') || ref.includes('//') || ref.split('/').some(part => part.startsWith('.') || part.endsWith('.lock'))) throw new Error('无效跟踪分支');
  return { repository, ref, ...(source.pinned ? { pinned: true } : {}) };
}

export function formatRepositorySource(source?: RepositorySource): string {
  if (!source) return '';
  return source.repository + (source.ref && source.ref !== 'main' ? `@${source.ref}` : '');
}

/** An explicit edit chooses a branch or immutable commit; never inherit an old pin. */
export function editedRepositorySource(repository: string): RepositorySource {
  const source = parseRepositorySource({ repository });
  return { ...source, ...(/^[a-f0-9]{40,64}$/i.test(source.ref!) ? { pinned: true } : {}) };
}

export function repositoryIdentity(url: string) {
  if (/[?#]/.test(url)) throw new Error('Repository URL cannot contain query parameters or fragments');
  const scp = /^(?:[^@/]+@)([^:/]+):(.+)$/.exec(url);
  const parsed = scp ? { hostname: scp[1]!, pathname: scp[2]! } : new URL(url);
  if ('protocol' in parsed && (!['https:', 'ssh:'].includes(parsed.protocol) || parsed.password || (parsed.protocol === 'https:' && parsed.username))) throw new Error('Repository requires credential-free HTTPS or SSH');
  return `${('host' in parsed ? parsed.host : parsed.hostname).toLowerCase()}/${parsed.pathname.replace(/^\//, '').replace(/\.git$/, '').replace(/\/$/, '')}`;
}
