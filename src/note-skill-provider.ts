import { resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-skill';
import type { CoreStore } from './core/store';
import type { DesktopRecord, NoteRecord } from './core/types';
import { isInsideDirectory } from './external-fs';
import { NoteContracts, noteSkillName } from './note-contract';

function skillRelevantNoteChange(before: NoteRecord | undefined, after: NoteRecord | undefined): boolean {
  if (!before || !after) return true;
  return before.name !== after.name
    || Boolean(before.archived) !== Boolean(after.archived)
    || Boolean(before.canvasHidden) !== Boolean(after.canvasHidden)
    || before.codeVersion !== after.codeVersion
    || before.activeOutput !== after.activeOutput
    || before.desktopId !== after.desktopId;
}

/** A provider, not one global prompt body per note. Registry loads bodies on demand. */
export function registerNoteSkills(ctx: Context, core: CoreStore, contracts: NoteContracts, dataRoot?: string) {
  let unsubscribe: (() => void) | undefined;
  const nonSkillWorkspaces = dataRoot ? [resolve(dataRoot, 'home-sessions'), resolve(dataRoot, 'skill-connections')] : [];
  const dispose = ctx.skills.registerProvider(control => {
    unsubscribe = core.subscribe(event => {
      if (event.changes.some(change =>
        (change.table === 'records' && change.key.startsWith('note-contract:'))
        || (change.table === 'desktops' && Boolean((change.previous?.value as DesktopRecord | undefined)?.archived) !== Boolean((change.current?.value as DesktopRecord | undefined)?.archived))
        || (change.table === 'notes' && skillRelevantNoteChange(change.previous?.value as NoteRecord | undefined, change.current?.value as NoteRecord | undefined)),
      )) control.invalidate();
    });
    return {
      name: 'worka-notes',
      async list(options) {
        if (options.cwd && nonSkillWorkspaces.some(root => isInsideDirectory(root, options.cwd!))) {
          return [];
        }
        const desktops = await core.listRecords<DesktopRecord>('desktops').catch(() => []);
        const archivedDesktops = new Set(desktops.filter(row => row.value.archived).map(row => row.key));
        const candidates = [];
        for (const row of await core.listNotes()) {
          options.signal?.throwIfAborted();
          if (!row.value.codeVersion || row.value.canvasHidden) continue;
          if (row.value.desktopId && archivedDesktops.has(row.value.desktopId)) continue;
          const description = await contracts.describe(row.key);
          if (!description.skill) continue;
          candidates.push({ name: noteSkillName(row.key), description: `${row.value.name}: ${description.skill.description}`, source: 'worka-note', provider: 'worka-notes', invocation: { modelInvocable: true, userInvocable: true }, rank: 600, locator: row.key });
        }
        return candidates;
      },
      async get(candidate, options) {
        options.signal?.throwIfAborted();
        const id = String(candidate.locator);
        const note = (await core.getNote(id))?.value;
        if (note?.archived || !note?.codeVersion) return undefined;
        return contracts.skill(id);
      },
    };
  });
  return () => { unsubscribe?.(); dispose(); };
}
