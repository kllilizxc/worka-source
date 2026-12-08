import { createHash, randomUUID } from 'node:crypto';
import type { JsonValue } from '../core/types';
import type { CoreStore } from '../core/store';
import { RevisionConflictError } from '../core/store-errors';
import type { NoteDocumentSession } from '../core/note-documents';
import { activeExecutableContract } from '../note-capabilities';
import { capabilityValidator } from './capability-validation';
import type { AccessContext, RuntimeHost } from './types';
import { invocationOrigin, type DurableTriggerEvent } from './triggers';

export type HostDocumentReader = Pick<NoteDocumentSession, 'get' | 'page'>;
export type HostDocumentWriter = HostDocumentReader & Pick<NoteDocumentSession, 'put' | 'patch' | 'delete'> & {
  publish(name: string, payload: JsonValue, key?: string): Promise<{id:string;duplicate:boolean}>;
};
export interface HostDocumentHost {
  read<T>(operation: (db: HostDocumentReader) => Promise<T>): Promise<T>;
  mutate<T>(name: string, input: JsonValue, operation: (db: HostDocumentWriter) => Promise<T>): Promise<T>;
  /** Observational host lifecycle scan; each yielded page is bounded. */
  scan(collection: string, orderBy?: Readonly<Record<string, 'asc' | 'desc'>>): AsyncIterable<Record<string, JsonValue>[]>;
}

/** Trusted native providers share the published schema and the existing SQLite transaction owner. */
export function hostDocumentHost(host: RuntimeHost, core: Pick<CoreStore,'getNote'>, access: AccessContext, namespace: string): HostDocumentHost {
  async function execute<T>(mode: 'query' | 'mutation', name: string, input: JsonValue, operation: (db: HostDocumentWriter) => Promise<T>): Promise<T> {
    const invocationId = `${namespace}:${randomUUID()}`;
    for (let attempt = 0; ; attempt++) {
      const note = await core.getNote(access.noteId);
      if (!note || note.value.codeVersion !== access.version || mode === 'mutation' && note.value.archived && access.caller.kind !== 'user' && access.caller.kind !== 'agent') throw Error('Note publication is no longer admitted');
      const contract = activeExecutableContract(note.value);
      if (!contract) throw Error('Note publication has no admitted native contract');
      if (!host.documents) throw Error('Native note document storage is unavailable');
      const session = await host.documents.begin({noteId: access.noteId, codeVersion: access.version, dataVersion: contract.update!.dataVersion,
        mode, invocationId, operation: {name: `${namespace}.${name}`, input}, collections: contract.model?.collections ?? {},
        ...(['user','iframe'].includes(access.caller.kind) ? {caller:'user' as const} : {}),
        checks: [{table: 'notes', key: note.key, expectedRevision: note.revision}]});
      try {
        if (session.replayed) return session.replayOutput as T;
        const events: DurableTriggerEvent[] = [];
        let ordinal = 0;
        const db: HostDocumentWriter = {
          get: session.get.bind(session), page: session.page.bind(session), put: session.put.bind(session), patch: session.patch.bind(session), delete: session.delete.bind(session),
          async publish(name, payload, key = `${invocationId}:${++ordinal}`) {
            if (mode !== 'mutation') throw Error('Queries cannot publish note events');
            const declaration = contract.events.find(event => event.name === name);
            if (!declaration || !capabilityValidator(declaration.outputSchema!)(payload)) throw Error('Undeclared or invalid note event');
            const id = createHash('sha256').update(JSON.stringify([access.noteId, name, key])).digest('hex');
            let duplicate=false;
            {
              if (!host.stageEvent) throw Error('Durable note event publication is unavailable');
              const staged = await host.stageEvent({noteId: access.noteId, codeVersion: access.version, name, payload: payload as import('@dsh-workbench/runtime/internal').JsonValue, key, cause: access.caller.skillCause, workOrigin:access.caller.workOrigin, ...(['user','iframe'].includes(access.caller.kind) ? {caller:'user' as const} : {}), ...(access.caller.kind === 'user' || access.caller.kind === 'agent' ? {allowArchived:true as const} : {})});
              session.stageRecords(staged.writes, staged.checks);duplicate=staged.duplicate;
            }
            events.push({id, source: {noteId: access.noteId}, name, payload, cause: access.caller.invocationCause ? {...access.caller.invocationCause, parentId:access.caller.invocationId, depth:access.caller.invocationCause.depth+1} : {workId: access.caller.requestId ?? invocationId, depth: 1}});
            return {id,duplicate};
          },
        };
        const result = await operation(db);
        if (mode === 'query') { await session.finishRead(); return result; }
        if (events.length) {
          if (!host.invocations) throw Error('Durable note event scheduling is unavailable');
          const staged = await host.invocations.stageEffects({events},{userOrigin:!!await host.isUserOrigin?.(access),workOrigin:access.caller.workOrigin,origin:invocationOrigin(access.caller)}); session.stageRecords(staged.writes, staged.checks);
        }
        const output = JSON.parse(JSON.stringify(result ?? null)) as JsonValue;
        await session.commit(output); return result;
      } catch (error) {
        if (attempt >= 3 || !(error instanceof RevisionConflictError)) throw error;
      } finally { session.discard(); }
    }
  }
  return {
    read: operation => execute('query', 'read', {}, operation),
    mutate: (name, input, operation) => execute('mutation', name, input, operation),
    async *scan(collection, orderBy) {
      if (!host.documents) throw Error('Native note document storage is unavailable');
      for await (const page of host.documents.scanObserved(access.noteId, collection, orderBy)) {
        const note = await core.getNote(access.noteId);
        if (!note || note.value.codeVersion !== access.version) throw Error('Note publication is no longer admitted');
        yield page;
      }
    },
  };
}
