import { existsSync } from 'node:fs';

/**
 * The state database is created by the storage package without auto-vacuum,
 * so every rewritten note state leaves its old pages behind as free space.
 * The mode lives in the file itself: after one conversion (a VACUUM, which
 * copies only live rows) SQLite returns freed pages on every commit, with no
 * further maintenance. Housekeeping only: a busy file or a runtime without
 * node:sqlite leaves the database as it is.
 */
export async function enableStateAutoVacuum(path: string): Promise<'converted' | 'already' | 'skipped'> {
  if (!existsSync(path)) return 'skipped';
  let sqlite: typeof import('node:sqlite');
  try { sqlite = await import('node:sqlite'); } catch { return 'skipped'; }
  const db = new sqlite.DatabaseSync(path, { timeout: 5_000 });
  try {
    if ((db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum !== 0) return 'already';
    db.exec('PRAGMA auto_vacuum = FULL; VACUUM;');
    return 'converted';
  } catch {
    return 'skipped';
  } finally {
    db.close();
  }
}
