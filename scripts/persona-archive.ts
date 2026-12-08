/** Extract a checksum-verified public Desktop package without links or traversal. */
import { existsSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { x as extract } from 'tar';

export async function extractPersonaArchive(archive: string, target: string, digest: string): Promise<void> {
  if (existsSync(target) && lstatSync(target).isSymbolicLink()) throw new Error('Persona provider directory must not be a symlink');
  if (!existsSync(join(target, '.worka-extracted'))) {
    mkdirSync(target, { recursive: true, mode: 0o700 });
    let unsafe: string | undefined;
    await extract({ file: archive, cwd: target, strip: 1, strict: true, preservePaths: false,
      filter: (path, entry) => {
        if (!path.startsWith('package/') || path.split('/').some(part => part === '..') || !('type' in entry) || !['File', 'Directory'].includes(entry.type)) {
          unsafe ??= path;
          return false;
        }
        return true;
      } });
    if (unsafe) throw new Error(`Unsafe Desktop Relay archive entry: ${unsafe}`);
    writeFileSync(join(target, '.worka-extracted'), digest + '\n');
  }
}
