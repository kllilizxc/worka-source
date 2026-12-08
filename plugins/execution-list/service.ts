import { hostDocumentHost } from '../../src/runtime/host-documents';
import { listProgress } from './session-progress';
import type { SessionTaskProgress } from '../../src/session-notification-policy';
import { activeExecutableContract } from '../../src/note-capabilities';
import type { Workbench } from '../../src/service';
import type { RuntimeHost } from '../../src/runtime/types';

/** Read task facts from the published execution list. */
export class ExecutionDesk {
  constructor(private readonly core: Pick<Workbench['core'], 'getNote'>, private readonly runtime: RuntimeHost) {}
  async progress(noteId: string): Promise<SessionTaskProgress[]> {
    const note = (await this.core.getNote(noteId))?.value;
    if (!note?.codeVersion || activeExecutableContract(note)?.update?.dataVersion !== 'execution-list-note@3') return [];
    const documents = hostDocumentHost(this.runtime, this.core, {noteId, version: note.codeVersion, caller: {kind: 'system'}}, 'execution');
    const facts: SessionTaskProgress[] = [];
    for await (const items of documents.scan('tasks', {registeredAt: 'asc'})) facts.push(...listProgress({tasks: items}));
    return facts;
  }
}
