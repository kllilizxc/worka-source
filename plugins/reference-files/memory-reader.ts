import { resolve } from 'node:path';
import type { CoreStore } from '../../src/core/store';
import type { Workbench } from '../../src/service';
import { noteConfigRef } from '@dsh-workbench/runtime/internal';
import type { RecordCollection } from '../../src/core/record-collection';
import { MEMORY_NOTE_PURPOSE } from '../../src/memory-note';
import type { MemoryReaderEntry } from '../../src/domain-ports/memory-reader';
import { isEnglish } from '../../src/generation-locale';
import { resolveWorkaLocale } from '../../src/worka-locale';

const NOTE_KEY = 'reference-note';
interface ReaderRecord { noteId: string; resourcePaths?: string[] }
export interface MemoryReaderHost {
  memoryRecords: RecordCollection;
  core: Pick<CoreStore, 'readRecord' | 'getNote' | 'listNotes' | 'updateRecord'>;
  dispatch: Workbench['dispatch'];
  requireEngine(): Pick<NonNullable<Workbench['engine']>, 'activateOfficial'>;
  components?: Pick<Workbench['components'], 'memoryDocuments'>;
}

/** The reference-note package owns the current knowledge reader and its managed resources. */
export async function ensureMemoryReader(app: MemoryReaderHost, memoryRoot: string, entries: readonly MemoryReaderEntry[] = []): Promise<boolean> {
    const prior = await app.memoryRecords.read<ReaderRecord>(NOTE_KEY);
    let noteId = prior?.value.noteId;
    if (!noteId) {
      const candidates = (await app.core.listNotes()).filter(row => row.value.purpose === MEMORY_NOTE_PURPOSE);
      if (candidates.length > 1) throw new Error('有多个知识库资料便笺，无法确定记忆入口的归属');
      noteId = candidates[0]?.key;
    }
    if (!noteId) return false;
    const row = await app.core.getNote(noteId);
    if (!row || row.value.archived) return false;
    // Reference extensions cannot read the host's cold profile record directly.
    const profile = await app.dispatch('profile.get', {}) as { locale?: string };
    const english = isEnglish(resolveWorkaLocale(profile.locale ?? 'system', []));
    const resource = { title: english ? 'Memory' : '记忆', path: resolve(memoryRoot, 'core.md'), root: memoryRoot, linkBase: memoryRoot };
    const memories = [...entries]
      .sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id))
      .map(entry => ({ title: entry.label, path: resolve(entry.root, 'core.md'), root: entry.root, linkBase: entry.root }));
    const config = await app.core.readRecord<Record<string, unknown>>('states', noteConfigRef(noteId));
    const resources = Array.isArray(config?.value.resources) ? config.value.resources : [];
    const componentResources = app.components?.memoryDocuments() ?? [];
    const managed = [...new Map([resource, ...memories, ...componentResources].map(item => [item.path, item])).values()];
    const resourcePaths = managed.map(item => item.path);
    const paths = new Set([...(prior?.value.resourcePaths ?? []), ...resourcePaths]);
    const mergeResources = (resources: unknown) => [...(Array.isArray(resources) ? resources : []).filter(item => !paths.has(item?.path)), ...managed];
    const merged = mergeResources(resources);
    // Merge under the record queue so concurrent project additions survive.
    if (JSON.stringify(resources) !== JSON.stringify(merged))
      await app.core.updateRecord<Record<string, unknown>>('states', noteConfigRef(noteId), value => ({ ...value, resources: mergeResources(value?.resources) }));
    if (prior?.value.noteId !== noteId || JSON.stringify(prior.value.resourcePaths) !== JSON.stringify(resourcePaths)) {
      await app.memoryRecords.update<ReaderRecord>(NOTE_KEY, value => ({ ...value, noteId: row.key, resourcePaths }));
    }
    if (row.value.codeVersion) return true;
    // A failed bootstrap must not compile or replace an edited draft on restart.
    // The official loader verifies the existing source before activating; changed
    // drafts remain intact and require an explicit repair.
    await app.requireEngine().activateOfficial(noteId, 'knowledge');
    return true;
  }
