import type { JsonValue } from './types';
import type { ManagedTaskRef } from './managed-tasks';
/** The host resolves and pins the current implementation on the same desktop. */
export interface NoteQueryRequest {
  noteId: string;
  name: string;
  input: JsonValue;
}
export interface NoteCallRequest extends NoteQueryRequest {
  /** Durable identity for one intent. Unknown outcomes are inspected, never blindly rerun. */
  requestId: string;
}
export interface NoteCalls {
  query<T = JsonValue>(request: NoteQueryRequest): Promise<T>;
  call(request: NoteCallRequest): Promise<ManagedTaskRef>;
}
