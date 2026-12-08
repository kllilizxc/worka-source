import { closeSync, fsyncSync, lstatSync, openSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const recoveryFiles = new Set(['transaction.json', 'app-update-swap', 'state.json', 'staging-owner.json']);

/** Electron treats .asar files as virtual directories unless noAsar is set. */
export async function removeStagingDirectory(directory: string) {
  const electronProcess = process as Omit<NodeJS.Process, 'noAsar'> & { noAsar?: boolean };
  const previous = electronProcess.noAsar;
  electronProcess.noAsar = true;
  // noAsar is process-wide; do not yield while unrelated App work could run.
  try {
    let info;
    try { info = lstatSync(directory); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    if (!info.isDirectory() || info.isSymbolicLink()) { rmSync(directory, { recursive: true, force: true }); return; }
    const names = readdirSync(directory);
    if (!names.includes('transaction.json')) { rmSync(directory, { recursive: true, force: true }); return; }
    // A partial bulk deletion must still leave the transaction, native guard
    // and terminal state available for the next launch to verify its decision.
    for (const name of names) if (!recoveryFiles.has(name))
      rmSync(join(directory, name), { recursive: true, force: true });
    rmSync(join(directory, 'transaction.json'), { force: true });
    // Persist retirement before deleting the recovery executable. If a crash
    // occurs now, cleanOrphanStaging can finish using the retained owner marker.
    const handle = openSync(directory, 'r');
    try { fsyncSync(handle); } finally { closeSync(handle); }
    for (const name of ['app-update-swap', 'state.json', 'staging-owner.json'])
      rmSync(join(directory, name), { recursive: true, force: true });
    rmSync(directory, { recursive: true, force: true });
  }
  finally { if (previous === undefined) delete electronProcess.noAsar; else electronProcess.noAsar = previous; }
}
