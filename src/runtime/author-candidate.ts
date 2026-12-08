import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { CandidateBuild } from '../updates/types';
import type { CompactCheckResult } from './compact-check';

export interface AuthorCandidate {
  candidate: CandidateBuild;
  check?: CompactCheckResult;
  /** Prior active publication, retained while newer unactivated candidates are reviewed. */
  previousVersion?: string;
}
const RECEIPT = '.build/author-candidate.json';
export function candidateDirectory(dataRoot: string, noteId: string, version: string): string {
  if (!/^[\w.-]+$/.test(version) || version === '.' || version === '..' || version === 'package-cache') throw new Error('无效的候选版本');
  return resolve(dataRoot, 'builds', noteId, version);
}
export async function writeAuthorCandidate(value: AuthorCandidate): Promise<void> {
  const path = resolve(value.candidate.directory, RECEIPT);
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(value));
  await rename(temporary, path);
}
export async function readAuthorCandidate(directory: string): Promise<AuthorCandidate | undefined> {
  let raw: string;
  try { raw = await readFile(resolve(directory, RECEIPT), 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  const value = JSON.parse(raw) as AuthorCandidate;
  if (!value.candidate || value.candidate.directory !== directory || value.candidate.outputDirectory !== resolve(directory, 'output')
    || typeof value.candidate.authorVersion !== 'string' || typeof value.candidate.sourceVersion !== 'string')
    throw new Error('候选版本记录无效，请重新保存');
  return value;
}
