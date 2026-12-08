/** Breaking note-definition ABI; bundled artifacts must be rebuilt together. */
export const NOTE_ABI = 4;
/** Existing publication metadata uses the same ABI number. */
export const NOTE_CAPABILITY_ABI = NOTE_ABI;
import type { JsonValue } from './types';
export type JsonSchema = { [key: string]: JsonValue };
export interface CapabilitySelector { kind: 'actions' | 'queries' | 'events'; name: string }
/** Discovery metadata; a skill is documentation, not additional execution authority. */
export interface ActionContract {
  name: string;
  /** Bounded first-level input outline from the active executable definition. */
  input?: string;
}
export interface NoteCapability {
  executionKind?: import("./native-data").ExecutionKind;
  name: string;
  description: string;
  /** Bounded discovery outlines, not complete validation rules. */
  input?: string;
  output?: string;
  /** Structural JSON projections; worker Zod schemas also enforce runtime refinements. */
  inputSchema?: JsonSchema;
  outputSchema?: JsonSchema;
  visibility?: 'private';
  read?: { method: 'note.interface'; input: { noteId: string; kind: CapabilitySelector['kind']; name: string } };
  /** JSON pointer to the stable object ID in the result or event payload. */
  objectRef?: string;
  /** JSON pointer to a short user-facing object name in an event payload. */
  objectLabel?: string;
  /** Quiet period in milliseconds for automatic events on the same object. Event-only. */
  settleMs?: number;
  /** JSON pointer to the object's revision in the result or event payload. */
  revision?: string;
  /** What the node can prove about an operation after an interrupted call. */
  receipt?: 'none' | 'idempotent' | 'queryable';
  /** External bindings required before running this action (never blocks queries or views). */
  requiresBindings?: readonly string[];
}
export interface NoteCapabilities {
  queries: NoteCapability[];
  actions: NoteCapability[];
  events: NoteCapability[];
}
/** Immutable metadata returned by the exact worker being activated. */
export interface NoteExecutableContract extends NoteCapabilities {
  schemaVersion: typeof NOTE_ABI;
  model?: {
    collections?: Record<string, import("./collections").CollectionContract>;
    config?: {
      schema: JsonSchema;
      defaults: Record<string, JsonValue>;
      scope?: 'portable' | 'local';
      localFields?: string[];
      /** @deprecated Derived from schema.required; ignored by the host. */
      required?: string[];
    };
    bindings?: Record<string, import("./bindings").BindingContract>;
  };
  update?: { dataVersion: string; checks: string[]; hasAfterImport?: boolean };
  records?: readonly import('./record-routing').RecordRoutingDeclaration[];
  resources?: readonly import('./resources').ResourceRequest[];
  triggers?: import('./triggers').NoteTriggerContract[];
}
export interface NoteDescription {
  noteId: string;
  name: string;
  stateRef: string;
  codeVersion: string | null;
  archived: boolean;
  followingPaused: boolean;
  status: 'ready' | 'partial' | 'missing';
  actions: string[];
  diagnostics: string[];
  skill?: { name: string; description: string; authoredName: string };
  files: string[];
  read: { method: 'note.contract.read'; input: { noteId: string } };
  /** Public, versioned node capabilities. Absent means the node has not declared any. */
  capabilities?: NoteCapabilities;
  /** Whether the note works right now: an open failure is reported before anyone promises its output. */
  health?: { state: 'ok' } | { state: 'failing'; reason: string; runId?: string };
}
export interface NoteContractRead {
  noteId: string;
  codeVersion: string | null;
  path: string;
  content: string;
  nextOffset: number | null;
}

/** Model-facing two-level interface discovery. */
export interface NoteInterfaceDirectory { noteId: string; name: string; description?: string; codeVersion: string | null; capabilities: NoteCapabilities; href?: string; routeSource?: { directory: string; path: string } }
export interface NoteInterfaceDetail { noteId: string; codeVersion: string | null; capability: NoteCapability & CapabilitySelector }
