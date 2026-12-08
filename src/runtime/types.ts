/**
 * Host-side runtime types.  Note-facing contracts live in the SDK
 * (`@dsh-workbench/runtime`) and are re-exported here so host modules keep a
 * single import surface; only host-only surfaces (worker protocol, subprocess
 * management, code activation) are defined locally.
 *
 * The runtime deliberately speaks JSON at its boundaries.  A note can keep
 * any business shaped value, but values crossing the iframe or worker bridge
 * must be serialisable so that a browser reload or a process restart cannot
 * leave a half live object behind.
 */

import type {
  AccessContext,
  ActionNoteContext,
  ActionSubprocess,
  AgentHost,
  DbHost,
  ExtensionHost,
  JsonValue,
  ManagedProcessSpec,
  NoteId,
  NoteSummary,
  NotificationHost,
  NotesHost as SdkNotesHost,
  PreviewHost,
  ProcessExit,
  QuipHost as SdkQuipHost,
  RuntimeCaller,
  ScheduleHost,
  SlackHost,
  StoreHost,
  StoreRef,
  Unsubscribe,
} from '@dsh-workbench/runtime/internal';

export type { WeChatProcessRecord } from './wechat-process-inspector';

export type {
  AccessContext,
  ActionNoteContext,
  ActionSubprocess,
  DbEntry,
  DbHost,
  DbListOptions,
  AgentHost,
  AgentResult,
  AgentRunRef,
  AgentRunRequest,
  ExtensionHost,
  JsonObject,
  JsonPrimitive,
  JsonValue,
  ManagedProcessSpec,
  NoteCreateInput,
  NoteId,
  NoteLookupQuery,
  NoteRuntimeIdentity,
  NoteSummary,
  NotificationHost,
  NotificationRecord,
  NotificationSpec,
  PreviewHost,
  PreviewRecord,
  PreviewStartRequest,
  ProcessExit,
  QuipAddCommentInput,
  QuipAddPeopleInput,
  QuipAddToDocumentInput,
  QuipAddToFolderInput,
  QuipCreateDocumentInput,
  QuipFindInDocumentInput,
  QuipFolderInput,
  QuipGetDocumentInput,
  QuipListDocumentsInput,
  QuipReplaceInDocumentInput,
  QuipSearchInput,
  RemoteSubprocess,
  Revision,
  RuntimeCaller,
  ScheduleHost,
  ScheduleRecord,
  ScheduleSpec,
  ScheduleWhen,
  SlackHost,
  StoreHost,
  StoreReadManyEntry,
  StoreReadOptions,
  StoreRef,
  StoreSnapshot,
  StoreSubscribeOptions,
  StoreUpdateOptions,
  StoreUpdateRequest,
  SubprocessExecSpec,
  SubprocessExecResult,
  Unsubscribe,
} from '@dsh-workbench/runtime/internal';

export interface NoteCodeActivation {
  contract?: import("@dsh-workbench/runtime/internal").NoteExecutableContract;
  /** Trusted update publication, never a worker/business capability. */
  dataCommit?: { writes: readonly import('../core/types').RecordCommitWrite[]; options: import('../core/types').RecordCommitOptions; documents?: import('../core/note-documents').NoteDocuments };
  /** Switch the isolated author copy together with the active code pointer. */
  authorDirectory?: string;
  /** Durable installed provenance committed in the same transaction as codeVersion. */
  installedSource?: import('../updates/publication-source').InstalledNoteSource;
  /** Trusted bundled-artifact provenance, published with code, never authored metadata. */
  officialProvenance?: { template: { key: string; hash: string }; source?: import('./official-artifacts').OfficialArtifact['source'] };
  version: string;
  directory: string;
  viewEntry?: string;
  actionsEntry?: string;
}

/** Host notes API adds code activation to the SDK contract. */
export interface NotesHost extends Omit<SdkNotesHost, 'query' | 'call'> {
  query?: import('../note-call').NoteCallHost['query'];
  call?: import('../note-call').NoteCallHost['call'];
  activate?(
    noteId: NoteId,
    code: NoteCodeActivation,
    options?: { access?: AccessContext },
  ): Promise<NoteSummary>;
}

/** Host Quip API can close the shared host; workers cannot. */
export interface QuipHost extends SdkQuipHost {
  close?(): Promise<void>;
}

export interface ProcessWritable {
  write(chunk: string | Uint8Array): void | Promise<void>;
  end?(): void | Promise<void>;
}

export interface ProcessReadable {
  /** Preferred small adapter used by the Harness subprocess integration. */
  onData?(listener: (chunk: string | Uint8Array) => void): Unsubscribe;
  /** Node ChildProcess streams are accepted by the runtime adapter as well. */
  on?(event: "data" | "error" | "close", listener: (...args: any[]) => void): unknown;
  off?(event: "data" | "error" | "close", listener: (...args: any[]) => void): unknown;
  removeListener?(event: "data" | "error" | "close", listener: (...args: any[]) => void): unknown;
}

export interface ManagedProcess {
  stdin: ProcessWritable;
  stdout: ProcessReadable;
  stderr?: ProcessReadable;
  wait(): Promise<ProcessExit>;
  kill(signal?: string): void | Promise<void>;
}

export interface SubprocessHost {
  spawn(spec: ManagedProcessSpec, options?: { access?: AccessContext }): Promise<ManagedProcess>;
}

/**
 * The sole host dependency of the note runtime.  The DSH adapter supplies
 * these methods from its own storage, agent, schedule and subprocess
 * implementations; generated note code never receives this object directly.
 */
export interface RuntimeHost {
  /** Host-only decision for a direct outbound capability; absent means deny. */
  isUserOrigin?(access: AccessContext): Promise<boolean>;
  authorizeEffect?(access: AccessContext, proposal?: {method:string; input:unknown; label:string}): Promise<void>;
  decide?(request: unknown, options: { access: AccessContext; requestId: string; signal?: AbortSignal }): Promise<JsonValue>;
  jobs?: { result(id:string, options:{access:AccessContext}):Promise<import('../../sdk/runtime/src/managed-tasks').ManagedTaskSnapshot>; cancel(id:string, options:{access:AccessContext}):Promise<void>; runAgent(request: import('../../sdk/runtime/src/managed-tasks').NativeAgentTaskRequest, options: {access: AccessContext; requestId: string; sourceAction?: string}): Promise<import('../../sdk/runtime/src/managed-tasks').ManagedTaskRef> };
  admitNative?(access: AccessContext, mode: 'query'|'mutation'): Promise<readonly import('../core/record-storage').RecordStorageCheck[]>;
  documents?: import('../core/note-documents').NoteDocuments;
  invocations?: import('./triggers').NoteTriggerRuntime;
  triggers?: Pick<import('./triggers').NoteTriggerRuntime, 'register'>;
  /** Prepare a durable public event; commit only through the current mutation. */
  stageEvent?(input: {noteId: string; codeVersion: string; name: string; payload: JsonValue; key: string; cause?: RuntimeCaller['skillCause']; workOrigin?: RuntimeCaller['workOrigin']; caller?: 'user'; allowArchived?: true}): Promise<{id: string; duplicate: boolean; writes: import('../core/types').RecordCommitWrite[]; checks: import('../core/record-storage').RecordStorageCheck[]}>;

  events?: { publish(name: string, payload: JsonValue, options: { access: AccessContext; key?: string; cause?: { chain: readonly string[]; eventId?: string }; exclusive?: boolean }): Promise<{ id: string; duplicate: boolean }> };
  resources?: { readPublished?(request: import('@dsh-workbench/runtime/internal').ResourceRequest, options: {access: AccessContext; signal?: AbortSignal}): Promise<import('@dsh-workbench/runtime/internal').ResourceSnapshot>; read(request: import('@dsh-workbench/runtime/internal').ResourceRequest, options?: { access?: AccessContext; revalidate?: boolean; signal?: AbortSignal }): Promise<import('@dsh-workbench/runtime/internal').ResourceSnapshot>; hold?(request:import('@dsh-workbench/runtime/internal').ResourceRequest,options?:{access?:AccessContext}):Promise<Unsubscribe> };
  store: StoreHost & {
    /** Internal finite read optimization; only an existing mirror may use unchanged. */
    readIfRevision?<T = JsonValue>(ref: StoreRef, known: string, options?: import('@dsh-workbench/runtime/internal').StoreReadOptions): Promise<{ unchanged: true } | { snapshot: import('./types').StoreSnapshot<T> }>;
  };
  /** Each note's private database; the note is always the caller named by `access`. */
  db?: RuntimeDbHost;
  files?: import('../note-files').NoteFileHost;
  agent: AgentHost;
  notes: NotesHost;
  schedules: ScheduleHost;
  notifications: NotificationHost;
  /** Optional managed preview capability, available to backend actions. */
  previews?: PreviewHost;
  /** Optional Quip MCP capability; the plugin supplies it when configured. */
  extensions?: ExtensionHost;
  quip?: QuipHost;
  slack?: SlackHost;
  subprocess: SubprocessHost;
  /** Optional lifecycle hooks used while replacing a note's active code. */
  lifecycle?: {
    /** Enqueue reconciliation after a committed own-config write; must not block the writer. */
    configurationChanged?(noteId: NoteId): void;
    pauseNoteTriggers?(noteId: NoteId): void | Promise<void>;
    resumeNoteTriggers?(noteId: NoteId): void | Promise<void>;
  };
}

export interface ActionStore extends StoreHost {}
export interface ActionAgent extends AgentHost {}
/** Worker facing notes API deliberately omits code activation. */
export interface ActionNotes {
  query: SdkNotesHost["query"];
  call: SdkNotesHost["call"];
  lookup: NotesHost["lookup"];
  read: NotesHost["read"];
  create: NotesHost["create"];
  archive?: NotesHost["archive"];
  restore?: NotesHost["restore"];
}
export interface ActionSchedules extends ScheduleHost {}
export interface ActionNotifications extends NotificationHost {}
export interface ActionPreviews extends PreviewHost {}
/** Worker actions can use Quip operations, but cannot close the shared host. */
export type ActionQuip = Omit<QuipHost, "close">;

export interface ActionContext {
  notify(input: import('@dsh-workbench/runtime/internal').NotificationSendInput): Promise<import('@dsh-workbench/runtime/internal').NotificationSendResult>;
  resources: import("@dsh-workbench/runtime/internal").BackendResources;
  readonly signal?: AbortSignal;
  progress?(value: JsonValue): Promise<void>;
  events: { publish(name: string, payload: JsonValue, options?: { key?: string; cause?: { chain: readonly string[]; eventId?: string }; exclusive?: boolean }): Promise<{ id: string; duplicate: boolean }> };
  note: ActionNoteContext;
  caller: RuntimeCaller;
  store: ActionStore;
  db: DbHost;
  steps?: import("@dsh-workbench/runtime/internal").StepHost;
  files: import("@dsh-workbench/runtime/internal").NoteFiles;
  agent: ActionAgent;
  notes: ActionNotes;
  schedules: ActionSchedules;
  notifications: ActionNotifications;
  previews: ActionPreviews;
  extensions: ExtensionHost;
  quip: ActionQuip;
  slack: SlackHost;
  subprocess: ActionSubprocess;
}

export type PublicAction = (input: JsonValue, ctx: ActionContext) => unknown | Promise<unknown>;
export type ActionModule = Record<string, unknown> & {
  default?: unknown;
};

export interface RuntimeActionRequest {
  name: string;
  input?: JsonValue;
  caller?: RuntimeCaller;
}

export interface ActionWorkerLaunch {
  /** Command supplied by the host, commonly its configured Bun executable. */
  command: string;
  /** The worker entry is a built standard ESM file. */
  workerEntry: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
}

/**
 * Host side of `ctx.db`, scoped to `options.access.noteId`. Writes compare
 * revisions so the worker can offer an atomic `update(key, fn)`:
 * `baseRevision: null` means the record must not exist yet.
 */
export interface RuntimeDbHost {
  read(key: string, options: { access: AccessContext }): Promise<{ value: JsonValue; revision: string } | undefined>;
  write(key: string, value: JsonValue, options: { access: AccessContext; baseRevision?: string | null }): Promise<{ revision: string }>;
  delete(key: string, options: { access: AccessContext; baseRevision?: string }): Promise<boolean>;
  list(prefix: string, options: import("../../sdk/runtime/src/types").DbListOptions & { access: AccessContext }): Promise<{ items: { key: string; value: JsonValue; revision?: string }[]; next?: string }>;
  /** Host-bound invalidation only; never sends record values to an extension. */
  subscribe?(prefix: string, listener: () => void, options: { access: AccessContext }): () => void;
  stats?(prefix: string, options: import("../../sdk/runtime/src/types").DbQueryOptions & { access: AccessContext }): Promise<{ rows: number; bytes: number; distinct?: number }>;
}
