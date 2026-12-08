import { chmodSync, constants, copyFileSync, existsSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { parse } from 'yaml';

/** Refresh an instance-owned credential file; never write through an old link. */
export function refreshPersonaCredential(source: string, target: string): void {
  let targetExists = false;
  try {
    const prior = lstatSync(target); targetExists = true;
    if (!prior.isSymbolicLink() && !prior.isFile()) throw new Error(`Instance credential is not a file: ${target}`);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (!existsSync(source)) {
    if (targetExists) throw new Error('The instance has stale credentials but the source profile has none');
    return;
  }
  const temporary = `${target}.${randomUUID()}.tmp`;
  copyFileSync(source, temporary, constants.COPYFILE_EXCL); chmodSync(temporary, 0o600);
  renameSync(temporary, target);
}

/** Remove only an instance-owned credential entry, never its symlink target. */
export function clearPersonaCredential(target:string):void {
  try {
    const prior = lstatSync(target);
    if (!prior.isFile() && !prior.isSymbolicLink()) throw new Error(`Instance credential is not a file: ${target}`);
    unlinkSync(target);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

/** Seed only the explicitly selected test site's shared credential, never the whole source store. */
export function writePersonaGitHubCredential(target: string, origin: string, token: string): void {
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.origin !== origin || !/^[\x21-\x7e]+$/.test(token)) throw new Error('Invalid isolated GitHub credential input');
  const key = 'WORKA_GITHUB_' + createHash('sha256').update(origin).digest('hex');
  if (existsSync(target) && !lstatSync(target).isFile()) throw new Error('Isolated credential store must be a regular file');
  const existing = existsSync(target) ? parse(readFileSync(target, 'utf8')) : {version: 1, refs: {}};
  if (!existing || existing.version !== 1 || !existing.refs || typeof existing.refs !== 'object' || Array.isArray(existing.refs)) throw new Error('Invalid isolated credential store');
  const temporary = `${target}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify({...existing, refs: {...existing.refs, [key]: token}}, null, 2) + '\n', {mode: 0o600, flag: 'wx'});
  renameSync(temporary, target);
}
