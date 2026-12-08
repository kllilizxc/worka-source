import { existsSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync, chmodSync } from 'node:fs';
import { dirname, basename, resolve } from 'node:path';

export interface ManagedBackupManifest {
  format: 'worka-managed-backup-v1'; source: string; file: string;
  createdAt: number; verified: true; pinned?: boolean;
}
export interface BackupRetention { maxCopies?: number; maxAgeMs?: number; maxBytes?: number }
export const DEFAULT_BACKUP_RETENTION = {maxCopies: 3, maxAgeMs: 30 * 86400_000, maxBytes: 24 * 1024 ** 3};

/** Only explicitly owned, verified snapshots can be retired; unrelated/legacy files are untouched. */
export function registerManagedBackup(source: string, file: string, now = Date.now(), pinned = false): void {
  if (resolve(source) === resolve(file)) throw new TypeError('A live database cannot own itself as a backup');
  const manifest: ManagedBackupManifest = {format:'worka-managed-backup-v1',source:resolve(source),file:basename(file),createdAt:now,verified:true,...(pinned?{pinned:true}:{})};
  const path = `${file}.manifest.json`;
  writeFileSync(path, JSON.stringify(manifest, null, 2), {mode:0o600}); chmodSync(path,0o600);
}

export function pruneManagedBackups(source: string, directory: string, options: BackupRetention = {}, now = Date.now()): string[] {
  const policy = {...DEFAULT_BACKUP_RETENTION,...options};
  if (!Number.isSafeInteger(policy.maxCopies) || policy.maxCopies < 1 || policy.maxAgeMs <= 0 || policy.maxBytes <= 0) throw new TypeError('Invalid backup retention');
  const rows: {manifest:ManagedBackupManifest; file:string; metadata:string; bytes:number}[] = [];
  for (const name of readdirSync(directory)) {
    if (!name.endsWith('.manifest.json')) continue;
    const metadata=resolve(directory,name); let m:ManagedBackupManifest;
    try { m=JSON.parse(readFileSync(metadata,'utf8')); } catch { continue; }
    if (m.format!=='worka-managed-backup-v1' || m.verified!==true || m.source!==resolve(source)
      || !Number.isFinite(m.createdAt) || m.createdAt>now || typeof m.file!=='string' || basename(m.file)!==m.file) continue;
    const file=resolve(directory,m.file);
    if (file===resolve(source) || dirname(file)!==resolve(directory) || metadata!==`${file}.manifest.json` || !existsSync(file)) continue;
    rows.push({manifest:m,file,metadata,bytes:statSync(file).size});
  }
  rows.sort((a,b)=>b.manifest.createdAt-a.manifest.createdAt || a.file.localeCompare(b.file));
  let kept=0,bytes=0;const removed:string[]=[];
  for (const row of rows) {
    const keep=row.manifest.pinned || kept===0 || kept<policy.maxCopies && bytes+row.bytes<=policy.maxBytes && now-row.manifest.createdAt<=policy.maxAgeMs;
    if (keep) {kept++;bytes+=row.bytes;continue;}
    unlinkSync(row.file);unlinkSync(row.metadata);removed.push(row.file);
  }
  return removed;
}
