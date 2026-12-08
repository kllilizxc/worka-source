import { randomUUID } from 'node:crypto';
import { cp, mkdir, readFile, rename, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { officialSourceHash, type OfficialArtifact } from '../runtime/official-artifacts';

export function officialCache(dataRoot: string, hash: string) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('无效官方便笺版本');
  return resolve(dataRoot, 'updates/official-sources', hash);
}
/** Content-addressed snapshots survive a host replacement and never include instance data. */
export async function cacheOfficialSource(dataRoot: string, source: string, hash: string) {
  const target = officialCache(dataRoot, hash);
  try { if (await officialSourceHash(target) === hash) return target; throw new Error('官方便笺基线损坏'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (await officialSourceHash(source) !== hash) throw new Error('官方便笺源码与发行指纹不一致');
  await mkdir(dirname(target), { recursive: true });
  const stage = `${target}-${randomUUID()}`;
  try {
    await cp(source, stage, { recursive: true });
    if (await officialSourceHash(stage) !== hash) throw new Error('官方便笺复制期间源码发生变化');
    try { await rename(stage, target); }
    catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '') || await officialSourceHash(target) !== hash) throw error;
    }
  } finally { await rm(stage, { recursive: true, force: true }); }
  return target;
}
export async function bundledOfficial(packageRoot: string, dataRoot: string, key: string) {
  if (!/^[\w-]+$/.test(key)) throw new Error('无效官方便笺身份');
  const root = resolve(packageRoot, 'dist/official', key);
  const artifact: OfficialArtifact = JSON.parse(await readFile(resolve(root, 'artifact.json'), 'utf8'));
  const directory = await cacheOfficialSource(dataRoot, resolve(root, 'source'), artifact.sourceHash);
  return { hash: artifact.sourceHash, directory };
}
