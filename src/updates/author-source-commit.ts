import { createHash } from 'node:crypto';
import { readFile, readdir, readlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { saveDraftFiles, type DraftFileChange } from '../runtime/draft-save';
import { authorFile, sourceFingerprint } from './source-tree';

/** Keep a bound author's stable root; use the existing guarded, compensating batch save. */
export async function commitAuthorSource<T>(input: {
  directory: string; candidate: string; baseHash: string; candidateHash: string;
  signal?: AbortSignal;
}, finish: () => Promise<T>): Promise<T> {
  const { directory, candidate, baseHash, candidateHash } = input;
  const verify = async () => {
    if (await sourceFingerprint(directory) !== baseHash || await sourceFingerprint(candidate) !== candidateHash)
      throw new Error('作者源码或候选已变化，请重新准备更新');
  };
  await verify();
  const files = async (root: string) => {
    const result = new Map<string, { content?: Buffer; symlink?: string }>();
    const visit = async (path = '') => {
      for (const entry of await readdir(resolve(root, path), { withFileTypes: true })) {
        const name = path ? `${path}/${entry.name}` : entry.name;
        if (!authorFile(root, resolve(root, name))) continue;
        if (entry.isDirectory()) await visit(name);
        else if (entry.isFile()) result.set(name, { content: await readFile(resolve(root, name)) });
        else if (entry.isSymbolicLink()) result.set(name, { symlink: await readlink(resolve(root, name)) });
        else throw new Error(`源码包含不支持的文件类型：${name}`);
      }
    };
    await visit(); return result;
  };
  const before = await files(directory), after = await files(candidate);
  await verify();
  const changes: DraftFileChange[] = [];
  for (const name of new Set([...before.keys(), ...after.keys()])) {
    const previous = before.get(name), next = after.get(name);
    if (previous && next && previous.symlink === next.symlink && (previous.content ? next.content && previous.content.equals(next.content) : !next.content)) continue;
    changes.push({ path: name, ...next, expectedHash: previous ? createHash('sha256').update(previous.content ?? Buffer.from(previous.symlink!)).digest('hex') : null });
  }
  return saveDraftFiles(directory, changes, async () => {
    if (await sourceFingerprint(directory) !== candidateHash || await sourceFingerprint(candidate) !== candidateHash)
      throw new Error('切换前作者源码或候选已变化');
    return finish();
  }, input.signal, { publishedArtifacts: true, symbolicLinks: true });
}
