import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { PUBLICATION_SOURCE_FILE } from '../note-publication';

/** Fingerprint the portable source, independent of the release machine's paths. */
export async function officialSourceHash(root: string): Promise<string> {
  const hash = createHash('sha256');
  async function visit(directory: string, prefix = '') {
    const entries = (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const name = `${prefix}${entry.name}`;
      if (name === PUBLICATION_SOURCE_FILE) continue;
      if (entry.isDirectory()) await visit(resolve(directory, entry.name), `${name}/`);
      else if (entry.isFile()) {
        const bytes = await readFile(resolve(directory, entry.name));
        hash.update(JSON.stringify([name, bytes.length]));
        hash.update(bytes);
      } else throw new Error(`官方模板不支持链接：${name}`);
    }
  }
  await visit(root);
  return hash.digest('hex');
}
export interface OfficialArtifact {
  /** Packaged template directory, independent of optional upstream provenance. */
  templatePath: string;
  /** Worker-observed build metadata; source manifests are never a second model authority. */
  contract?: import('@dsh-workbench/runtime/internal').NoteExecutableContract;
  /** Resolved business graph from the locked release toolchain, not authored source. */
  buildLock?: import('../note-build-lock').NoteBuildLock;
  capabilityAbi: typeof import("@dsh-workbench/runtime/internal").NOTE_CAPABILITY_ABI;
  sourceHash: string;
  source?: { repository: string; commit: string; path: string };
  viewEntry?: string;
  actionsEntry?: string;
}
