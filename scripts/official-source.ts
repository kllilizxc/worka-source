import { completePublicationSource } from '../src/publication-source-files';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, mkdir, mkdtemp, rm, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseRepository } from '../src/desktop-template';
import { officialSourceHash } from '../src/runtime/official-artifacts';
import { copyPublication, parseNotePublication } from '../src/note-publication';

const execute = promisify(execFile);

/** Pin an already-published checkout; unpushed changes still need matching remote bytes. */
export async function publishedOfficialSources(root: string, stage: string, publication = false) {
  let repository: string, commit: string;
  try {
    const remote = (await execute('git', ['remote', 'get-url', 'origin'], { cwd: root })).stdout.trim();
    repository = parseRepository(remote.replace(/^git@([^:]+):/, 'https://$1/').replace(/\.git$/, '')).repository;
    commit = (await execute('git', ['rev-parse', '--verify', 'refs/remotes/origin/main^{commit}'], { cwd: root })).stdout.trim();
    const head = (await execute('git', ['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: root })).stdout.trim();
    const publishedHead = await execute('git', ['merge-base', '--is-ancestor', head, commit], { cwd: root })
      .then(() => true, error => { if (error.code === 1) return false; throw error; });
    if (publishedHead) commit = head;
  } catch {
    // Source archives and local-only repositories remain portable by bundling source.
    return async (_path: string, _hash: string) => undefined;
  }
  const published = resolve(stage, 'published');
  await mkdir(published);
  const archive = resolve(stage, 'published.tar');
  await execute('git', ['archive', '--format=tar', '--output', archive, commit, 'templates'], { cwd: root });
  await execute('tar', ['-xf', archive, '-C', published]);
  return async (path: string, hash: string) => {
    const normalized = publication ? await mkdtemp(resolve(stage, 'publication-')) : undefined;
    try {
      const source = resolve(published, 'templates', path);
      if (normalized) {
        await access(resolve(source, 'worka-note.json'));
        const manifest = await readFile(resolve(source, 'worka-note.json'), 'utf8');
        let definition;
        try { definition = parseNotePublication(JSON.parse(manifest)); }
        catch {
          // A fetched tree may use a newer manifest contract. It cannot prove
          // this source's origin; local publication validation still applies.
          return undefined;
        }
        await copyPublication(source, normalized, await completePublicationSource(source, definition));
      }
      if (await officialSourceHash(normalized ?? source) === hash)
        return { repository, commit, path: `templates/${path}` };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    finally { if (normalized) await rm(normalized, { recursive: true, force: true }); }
    return undefined;
  };
}
