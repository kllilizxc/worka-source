import { createHash } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { resolve } from 'node:path';

/** An ordinary persistent workspace inside dataRoot. Existing drafts, versions and memory stay in place. */
export class SkillConnectionSources {
  private readonly aliases = new Map<string, Record<string, string>>();
  constructor(private readonly dataRoot: string) {}
  bind(id: string, _directory?: string, aliases: Record<string, string> = {}) {
    if (Object.keys(aliases).length) this.aliases.set(id, { ...aliases });
    else this.aliases.delete(id);
  }
  resolveNoteId(id: string, noteId: string) {
    const aliases = this.aliases.get(id);
    return aliases && Object.hasOwn(aliases, noteId) ? aliases[noteId]! : noteId;
  }
  sessionDirectory(id: string) { return resolve(this.dataRoot, 'skill-connections', createHash('sha256').update(id).digest('hex')); }
  workspaceDirectory(id: string) { return this.sessionDirectory(id); }
  draftDirectory(id: string) { return resolve(this.workspaceDirectory(id), 'draft'); }
  authoringPath() { return resolve(this.dataRoot, 'authoring.md'); }
  async ensureSessionWorkspace(id: string) {
    const directory = this.sessionDirectory(id);
    await mkdir(directory, { recursive: true });
    return directory;
  }
  async ensureWorkspace(id: string) {
    const directory = this.workspaceDirectory(id);
    await mkdir(directory, { recursive: true });
    return directory;
  }
  /** Existing importers can keep their optional files in draft/. There is no draft lifecycle. */
  async createDraft(id: string) {
    const directory = this.draftDirectory(id);
    await mkdir(directory, { recursive: true });
    return directory;
  }
  async remove(id: string) {
    this.aliases.delete(id);
    await rm(this.sessionDirectory(id), { recursive: true, force: true });
  }
}
