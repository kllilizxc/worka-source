import type { CoreStore } from './core/store';
import type { NoteContracts } from './note-contract';
import type { SkillConnectionChange, SkillConnectionRegistry, SkillConnectionEventSelection, SkillConnectionCreateOptions, SkillConnectionUpdateOptions } from './skill-connection-model';
import type { SkillConnectionSources } from './skill-connection-source';
import { normalizeConnectionRecordLinks } from '../sdk/runtime/src/connection';

/** Creates the ordinary workspace and applies changes to the agreement. */
export class SkillConnectionLifecycle {
  constructor(
    private readonly core: CoreStore,
    private readonly contracts: NoteContracts,
    private readonly relations: SkillConnectionRegistry,
    private readonly sources: SkillConnectionSources,
    private readonly ready?: (id: string) => Promise<unknown>,
    private readonly registerSource?: (id: string) => Promise<void>,
    private readonly unregisterSource?: (id: string) => Promise<void>,
  ) {}

  async create(input: { id?: string; nodeIds: string[]; name: string; goal: string; languageContext?: string; constraints?: string[]; subscriptions?: SkillConnectionEventSelection[] }, options?: SkillConnectionCreateOptions) {
    const relation = await this.relations.create(input, options);
    try {
      await this.registerSource?.(relation.id);
      await this.sources.ensureWorkspace(relation.id);
    } catch (error) {
      try {
        const current = await this.core.readRecord('connections', relation.id);
        if (current && String(current.revision) !== relation.revision) throw new Error('新连线已被修改，保留其来源与授权');
        await this.unregisterSource?.(relation.id);
        if (current) await this.core.commitRecords([{ table: 'connections', key: relation.id, expectedRevision: current.revision, delete: true }]);
      } catch (recoveryError) {
        // If another writer won the row CAS, restore its source binding rather than
        // leave a live agreement detached by this creation's compensation.
        const failures = [error, recoveryError];
        try { if (await this.core.readRecord('connections', relation.id)) await this.registerSource?.(relation.id); }
        catch (restoreError) { failures.push(restoreError); }
        throw new AggregateError(failures, `连线创建未完成，已保留恢复信息：${relation.id}`);
      }
      throw error;
    }
    return relation;
  }

  async candidates(id: string) {
    const relation = await this.relations.get(id);
    const notes = await this.core.listNotes({ desktopId: relation.desktopId });
    const entries = await Promise.all(notes.filter(row => !row.value.archived && !!row.value.codeVersion && !relation.nodeIds.includes(row.key)).map(async row => {
      try {
        const description = await this.contracts.describe(row.key);
        const capabilities = description.capabilities;
        return { noteId: row.key, name: description.name, codeVersion: description.codeVersion,
          queries: capabilities?.queries.map(item => item.name) ?? [], actions: capabilities?.actions.map(item => item.name) ?? [], events: capabilities?.events.map(item => item.name) ?? [] };
      } catch { return null; }
    }));
    return entries.filter((entry): entry is NonNullable<typeof entry> => Boolean(entry && (entry.queries.length || entry.actions.length || entry.events.length)));
  }

  private resolveLinks(id: string, change: SkillConnectionChange): SkillConnectionChange {
    if (change.links === undefined) return change;
    return { ...change, links: normalizeConnectionRecordLinks(change.links).map(link => ({ ...link,
      source: { ...link.source, noteId: this.sources.resolveNoteId?.(id, link.source.noteId) ?? link.source.noteId },
      target: { ...link.target, noteId: this.sources.resolveNoteId?.(id, link.target.noteId) ?? link.target.noteId },
    })) };
  }

  async update(id: string, revision: string, change: SkillConnectionChange, options?: SkillConnectionUpdateOptions) {
    const updated = await this.relations.update(id, revision, this.resolveLinks(id, change), options);
    if (updated.enabled && !options?.defaultFollowUpSync) await this.ready?.(id);
    return updated;
  }

  async activate(id: string, revision: string, change: SkillConnectionChange = {}, options: { ready?: boolean } = {}) {
    const active = await this.relations.activate(id, revision, this.resolveLinks(id, change));
    if (options.ready !== false) await this.ready?.(id);
    return active;
  }
}
