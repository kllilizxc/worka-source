import type { NoteInterfaceDirectory, NoteInterfaceDetail } from './contracts';
import type { ManagedTaskRef } from './managed-tasks';
import type { JsonValue } from './types';

/** The existing public note interface, addressed through a current record link. */
export interface LinkInterface {
  describe(): Promise<NoteInterfaceDirectory>;
  read(input: { kind: 'actions' | 'queries' | 'events'; name: string }): Promise<NoteInterfaceDetail>;
  query<T = JsonValue>(input: { name: string; input: JsonValue }): Promise<T>;
  /** Keep requestId for one intent, including receipt recovery after a lost reply. */
  action(input: { name: string; input: JsonValue; requestId: string }): Promise<ManagedTaskRef>;
}

export type LinkInterfaceOperation =
  | { operation: 'describe' }
  | { operation: 'read'; kind: 'actions' | 'queries' | 'events'; name: string }
  | { operation: 'query'; name: string; input: JsonValue }
  | { operation: 'action'; name: string; input: JsonValue; requestId: string };

/** No schema copies, method aliases, record-id injection or writable link state. */
export function linkInterfaceClient(request: <T>(operation: LinkInterfaceOperation) => Promise<T>): LinkInterface {
  return Object.freeze({
    describe: () => request<NoteInterfaceDirectory>({ operation: 'describe' }),
    read: (input: Parameters<LinkInterface['read']>[0]) => request<NoteInterfaceDetail>({ ...input, operation: 'read' }),
    query: <T = JsonValue>(input: Parameters<LinkInterface['query']>[0]) => request<T>({ ...input, operation: 'query' }),
    action: (input: Parameters<LinkInterface['action']>[0]) => request<ManagedTaskRef>({ ...input, operation: 'action' }),
  });
}
