import { lstat, readdir, readFile, rm } from 'node:fs/promises';
import { resolve, relative, isAbsolute, sep } from 'node:path';
import { assertBackupSpace as ensureBackupSpace } from '../../scripts/update-safety.mjs';
import { readAppBackupManifest, removeUnpinnedNoteBuilds } from '../../scripts/app-backup.mjs';
import type { CoreStore } from '../core/store';
import type { UpdateRound } from './types';

export async function assertBackupSpace(destination: string, sources: { path: string; exclude?: string[]; excludeRoot?: string[] }[]) {
  return ensureBackupSpace(destination, sources);
}

const DAY = 86_400_000;
const RETENTION = 'updates:retention';
export const ARCHIVE_CACHE_LIMIT = 512 * 1024 * 1024;
export interface RetainedRound { id: string; createdAt: number; finishedAt?: number }
type RoundStore = Pick<CoreStore, 'readRecord' | 'writeRecord'>;
const roundId = (id: unknown): id is string => typeof id === 'string' && /^[\w-]+$/.test(id);
async function json(path: string): Promise<any> {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}
/** One small index replaces per-directory markers; unfinished retries invalidate their old finish time. */
export async function recordFinishedRound(core: RoundStore, round: Pick<UpdateRound, 'id' | 'createdAt' | 'phase'>, now = Date.now()) {
  if (!roundId(round.id)) return;
  const rows = (await core.readRecord<RetainedRound[]>('records', RETENTION))?.value ?? [];
  const previous = rows.find(row => row.id === round.id);
  const next: RetainedRound = { id: round.id, createdAt: previous?.createdAt ?? round.createdAt,
    ...(round.phase === 'finished' ? { finishedAt: previous?.finishedAt ?? now } : {}) };
  if (JSON.stringify(previous) === JSON.stringify(next)) return;
  await core.writeRecord('records', RETENTION, [...rows.filter(row => row.id !== round.id), next]);
}
async function entries(path: string) {
  return readdir(path, { withFileTypes: true }).catch(error => { if (error.code !== 'ENOENT') throw error; return []; });
}
/** Adopt a shell-written recovery receipt even if an older profile host skipped IPC. */
async function indexRecoveredAppBackups(root:string, core:RoundStore, now:number, currentRoundId?:string) {
  const indexed=new Set(((await core.readRecord<RetainedRound[]>('records',RETENTION))?.value ?? []).map(row=>row.id));
  for (const entry of await entries(root)) {
    // An existing or active retry owns its own lifecycle. A stale receipt must
    // never turn that unfinished round into an eligible finished round.
    if (!entry.isDirectory() || entry.isSymbolicLink() || !/^[a-f0-9-]{36}$/.test(entry.name) || indexed.has(entry.name) || entry.name===currentRoundId) continue;
    const directory=resolve(root,entry.name), path=resolve(directory,'.app-recovery-retention.json');
    const info=await lstat(path).catch(error=>{if(error.code==='ENOENT')return undefined;throw error;});
    if (!info?.isFile() || info.isSymbolicLink() || info.size>4096) continue;
    let receipt:any;try {receipt=JSON.parse(await readFile(path,'utf8'));} catch(error) {if((error as NodeJS.ErrnoException).code==='ENOENT' || error instanceof SyntaxError)continue;throw error;}
    if (!receipt || Object.keys(receipt).sort().join(',')!=='backup,createdAt,format,roundId' || receipt.format!==1 || receipt.roundId!==entry.name
      || !Number.isFinite(receipt.createdAt) || receipt.createdAt<0 || typeof receipt.backup!=='string' || !/^app-backup-\d+$/.test(receipt.backup)) continue;
    const backup=await lstat(resolve(directory,receipt.backup)).catch(error=>{if(error.code==='ENOENT')return undefined;throw error;});
    if (!backup?.isDirectory() || backup.isSymbolicLink()) continue;
    await recordFinishedRound(core,{id:entry.name,createdAt:receipt.createdAt,phase:'finished'},now);
    indexed.add(entry.name);
  }
}
/** Startup-only cleanup: finished rounds are one unit; private runtime state is never scanned. */
export async function retainUpdateArtifacts(input: { dataRoot: string; core: RoundStore; currentRoundId?: string; now?: number; archiveLimit?: number }) {
  const root = resolve(input.dataRoot, 'updates'), now = input.now ?? Date.now();
  const rootInfo = await lstat(root).catch(error => { if (error.code !== 'ENOENT') throw error; return undefined; });
  if (!rootInfo?.isDirectory() || rootInfo.isSymbolicLink()) return;
  await indexRecoveredAppBackups(root,input.core,now,input.currentRoundId);
  const rows = (await input.core.readRecord<RetainedRound[]>('records', RETENTION))?.value ?? [];
  const known = rows.filter(row => roundId(row.id) && Number.isFinite(row.createdAt));
  const protectedIds = new Set(known.toSorted((a, b) => b.createdAt - a.createdAt).slice(0, 2).map(row => row.id));
  if (input.currentRoundId) protectedIds.add(input.currentRoundId);
  const desktopRoot = resolve(input.dataRoot, '../..');
  const journal = await json(resolve(desktopRoot, 'worka-maintenance.json'));
  if (roundId(journal?.roundId)) protectedIds.add(journal.roundId);
  const checkpoint = await json(resolve(desktopRoot, 'worka-maintenance-backup.json'));
  if (typeof checkpoint?.backup === 'string' && isAbsolute(checkpoint.backup)) {
    const path = relative(root, checkpoint.backup), id = path.split(sep)[0];
    if (path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path) && roundId(id)) protectedIds.add(id);
  }
  const deleted = new Set<string>(), retiredNoteBuilds = new Set<string>();
  for (const row of known) {
    const eligibleAt = row.finishedAt;
    if (['archives', 'repos', 'official-sources', 'plugin-runtimes'].includes(row.id) || protectedIds.has(row.id) || !Number.isFinite(eligibleAt) || now - eligibleAt! <= 7 * DAY) continue;
    const path = resolve(root, row.id), info = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; return undefined; });
    if (info && (!info.isDirectory() || info.isSymbolicLink())) continue;
    for (const backup of await entries(path)) {
      if (!backup.isDirectory() || backup.isSymbolicLink() || !/^app-backup-\d+$/.test(backup.name)) continue;
      const manifest = await readAppBackupManifest(resolve(path, backup.name));
      for (const reference of manifest?.references ?? []) retiredNoteBuilds.add(reference.path.split('/')[1]!);
    }
    await rm(path, { recursive: true, force: true }); deleted.add(row.id);
  }
  if (deleted.size) await input.core.writeRecord('records', RETENTION, rows.filter(row => !deleted.has(row.id)));
  // A note deleted during the retention window has no later ordinary prune.
  // Once its last App backup expires, release only versions with no remaining
  // pins, and only if no live/recreated note owns this identity.
  for (const noteId of retiredNoteBuilds) if (!await input.core.readRecord('notes', noteId)) await removeUnpinnedNoteBuilds(input.dataRoot, noteId);
  // Completed commit archives can be downloaded again.
  // Live/uncommitted extractions and unknown material remain owned by their existing lifecycle.
  const archives = resolve(root, 'archives');
  const archiveInfo = await lstat(archives).catch(error => { if (error.code !== 'ENOENT') throw error; return undefined; });
  if (!archiveInfo?.isDirectory() || archiveInfo.isSymbolicLink()) return;
  const size = async (path: string): Promise<number> => {
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink()) return info.size;
    return (await Promise.all((await entries(path)).map(entry => size(resolve(path, entry.name))))).reduce((a, b) => a + b, 0);
  };
  const candidates: { path: string; bytes: number; used: number }[] = [];
  for (const entry of await entries(archives)) {
    if (entry.isSymbolicLink() || !/^[a-f0-9]{64}(?:\.tgz)?$/.test(entry.name)) continue;
    const path = resolve(archives, entry.name), info = await lstat(path);
    if (entry.isDirectory()) {
      const complete = await lstat(resolve(path, '.complete')).catch(error => { if (error.code !== 'ENOENT') throw error; return undefined; });
      if (!complete?.isFile() || complete.isSymbolicLink()) continue;
    } else if (!entry.isFile()) continue;
    candidates.push({ path, bytes: await size(path), used: info.mtimeMs });
  }
  let bytes = candidates.reduce((total, row) => total + row.bytes, 0);
  for (const row of candidates.sort((a, b) => a.used - b.used || a.path.localeCompare(b.path))) {
    if (bytes <= (input.archiveLimit ?? ARCHIVE_CACHE_LIMIT)) break;
    await rm(row.path, { recursive: true, force: true }); bytes -= row.bytes;
  }
}
