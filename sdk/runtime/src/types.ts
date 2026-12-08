import type { NativeExecutionContext as importNativeExecutionContext } from './native-data';
import type { NoteCalls } from './note-call';
export interface ExtensionHost { request(extension: string, method: string, input?: Record<string, unknown>, options?: { access?: AccessContext; signal?: AbortSignal; /** Name in this note's config.connections. */ connection?: string }): Promise<any> }
export interface SlackHost {
  request(method: 'bind' | 'status' | 'poll' | 'configure' | 'open' | 'dismiss' | 'messages', input?: Record<string, any>, options?: { access?: AccessContext }): Promise<any>;
}
/** Public, self-contained SDK types. Host-only runtime modules live under src/runtime. */
export interface AgentPrepareRequest {
  noteId?: string; sessionId?: string; cwd?: string;
  /** Allocate a separate conversation, deduplicated by its durable creation intent. */
  newSession?: boolean; creationRequestId?: string;
  /** Seed a new conversation with its task name. Reopening never renames an existing conversation. */
  initialTitle?: string;
  delegationId?: string; delegationStateRef?: string;
  /** Initial route for a new conversation; never switches an existing backend. */
  modelSelection?: { provider: string; model: string; reasoningEffort?: string };
}

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];
export type JsonObject = { [key: string]: JsonValue };
export type NoteId = string;
export type Revision = string;
export type StoreRef = string | { id: string; scope?: string };

/** Host-derived provenance for an action dispatched by a Skill connection. */
export interface SkillConnectionCause { eventId?: string; chain: string[] }

export interface RuntimeCaller {
  /** Host-resolved connection, including the actual desktop for desktop-owned notes and setup sessions. */
  providerConnection?: Readonly<{provider: string; connectionId: string; desktopId?: string}>;
  /** Host-owned durable invocation identity; never accepted from author input. */
  invocationId?: string;
  /** Trusted host-stamped provenance for an admitted scheduled action. */
  /** Host-captured restriction; a note cannot expand its authority. */
  workOrigin?: 'default-follow-up';
  userOrigin?: boolean;
  /** Host-verified original human request time, never a delegated turn's start. */
  userRequestStartedAt?: number;
  originRequestId?: string;
  /** Host-owned lineage for admission and accounting of derived work. */
  invocationCause?: { workId: string; parentId?: string; depth: number };
  /** Trusted exact code version expected by the admitting relation. */
  expectedCodeVersion?: string | null;
  /** Stable command identity supplied by the host, never worker authority. */
  requestId?: string;
  /** Language captured by the initiating request or schedule. */
  locale?: string;
  scheduleModel?: { provider: string; model: string; reasoningEffort?: string };
  scheduleId?: string;
  skillCause?: SkillConnectionCause;
  kind: "user" | "agent" | "schedule" | "iframe" | "system";
  id?: string;
  sessionId?: string;
  /** Trial run: store writes and deliveries are recorded, not applied; other side effects stop the trial. */
  dryRun?: boolean;
  /** Replay copy: writes to the copy apply; anything reaching outside it (processes, agents, external services) is refused. */
  replay?: boolean;
}

/** Host policy context carried with a capability call. */
export interface AccessContext {
  noteId: NoteId;
  version: string;
  caller: RuntimeCaller;
}

export interface NoteRuntimeIdentity {
  access?: import("./note-metadata").SharedNoteAccess;
  icon?: import("./note-metadata").NoteIcon;
  id: NoteId;
  name?: string;
  version?: string;
  stateRef?: StoreRef;
}

export interface StoreSnapshot<T = JsonValue> {
  value: T;
  revision: Revision;
  updatedAt?: string;
  /** Host record provenance, used to avoid waking the relation that wrote a value. */
  origin?: { chain: string[]; deliveryId?: string };
}

export interface StoreUpdateRequest<T = JsonObject> {
  baseRevision: Revision;
  patch: Partial<T>;
}

export interface StoreReadOptions {
  access?: AccessContext;
}
export interface StoreUpdateOptions {
  access?: AccessContext;
}

export interface StoreMutateOptions extends StoreUpdateOptions {
  /** Maximum read-update attempts when the base revision changed mid-flight. Default 8. */
  maxAttempts?: number;
}
export interface StoreSubscribeOptions {
  access?: AccessContext;
  nonReentrant?: boolean;
}
export type Unsubscribe = () => void | Promise<void>;

/**
 * A note's private database: durable records it keeps for itself, read and
 * written by key. State is what the note is now, shown to its view, links and
 * Agents whole; the database holds what it remembers (history, bodies of
 * archived items, logs), read only when needed. Only the note's own actions
 * can write it and its queries can read it; others ask through its queries.
 * Records are not exported with a shared note, so a read may find nothing.
 */
export interface DbHost {
  read<T = JsonValue>(key: string): Promise<T | undefined>;
  write<T = JsonValue>(key: string, value: T): Promise<void>;
  /** Read, change and write one record atomically; `fn` runs again if the record changed meanwhile. */
  update<T = JsonValue>(key: string, fn: (current: T | undefined) => T | Promise<T>): Promise<T>;
  delete(key: string): Promise<boolean>;
  /** Bounded page; pass opaque `next` with the same prefix, filters and ordering. Pages are not a snapshot. */
  list<T = JsonValue>(prefix?: string, options?: DbListOptions): Promise<{ items: DbEntry<T>[]; next?: string }>;
  /** Counts indexed records without loading their values. Available on current hosts. */
  stats?(prefix?: string, options?: DbQueryOptions): Promise<{ rows: number; bytes: number; distinct?: number }>;
}
export interface DbEntry<T = JsonValue> { key: string; value: T; /** Included only when requested. */ revision?: Revision }
export interface DbFilter { field: string; op?: 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'in' | 'contains'; value: string | number | boolean | null | readonly (string | number | boolean | null)[] }
export interface DbQueryOptions {
  /** Paths relative to each value; only host-declared indexed fields are accepted. */
  filters?: readonly DbFilter[];
  /** OR groups, intersected with filters. */ anyOf?: readonly (readonly DbFilter[])[];
  /** Statistics only: number of distinct non-null indexed values. */ distinct?: string;
  orderBy?: { field: string; direction: 'asc' | 'desc' };
}
export interface DbListOptions extends DbQueryOptions {
  /** Opaque, bound to this note and query; never interpret as a key. */ cursor?: string;
  limit?: number;
  /** UTF-8 JSON bytes; may lower the host's 4 MiB ceiling. */ maxBytes?: number;
  includeRevision?: boolean;
}

export interface StoreHost {
  /** Returns the current valid resource snapshot. */
  read<T = JsonValue>(ref: StoreRef, options?: StoreReadOptions): Promise<StoreSnapshot<T>>;
  /** Reads several refs through the shared resource cache; failures are reported per ref. */
  readMany<T = JsonValue>(refs: StoreRef[], options?: StoreReadOptions): Promise<StoreReadManyEntry<T>[]>;
  update<T extends JsonObject = JsonObject>(ref: StoreRef, request: StoreUpdateRequest<T>, options?: StoreUpdateOptions): Promise<StoreSnapshot<T>>;
  /** Atomically read-modify-write; re-reads and re-runs the mutation when the base revision changed mid-flight. */
  mutate<T extends JsonObject = JsonObject>(ref: StoreRef, fn: (current: T) => Partial<T> | Promise<Partial<T>>, options?: StoreMutateOptions): Promise<StoreSnapshot<T>>;
  subscribe<T = JsonValue>(ref: StoreRef, listener: (snapshot: StoreSnapshot<T>) => void | Promise<void>, options?: StoreSubscribeOptions): Unsubscribe | Promise<Unsubscribe>;
}

/** One entry of a batched read; a missing ref reports itself. */
export interface StoreReadManyEntry<T = JsonValue> {
  ref: string;
  snapshot?: StoreSnapshot<T>;
  /** Returned when the caller's revision is still current. */
  revision?: Revision;
  unchanged?: boolean;
  error?: string;
}

export interface AgentRunRequest {
  /** An automatic follow-up consumes the host trigger budget; never grants extra authority. */
  automatic?: boolean;
  locale?: string;
  /** Deliver at the next model step, preserving the same native agent. */
  delivery?: "queue" | "steer";
  delegationId?: string;
  delegationStateRef?: string;
  /** Persist before dispatch; reuse only for the same logical request. */
  requestId?: string;
  prompt: string;
  cwd?: string;
  input?: JsonValue;
  sessionId?: string;
  noteId?: NoteId;
}
export interface AgentRunRef {
  id: string;
  sessionId?: string;
  status?: string;
}
export interface AgentResult<T = JsonValue> {
  runId: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled" | "needs-input" | "unknown";
  value?: T;
  text?: string;
  error?: string;
  /** Host restart interrupted this turn; distinct from a user's native stop. */
  interrupted?: boolean;
  /** A bounded detail chunk when the stored result does not fit one response. */
  detail?: string;
  detailNextOffset?: number;
  detailTruncated?: boolean;
  detailExpired?: boolean;
}
export interface AgentHost {
  /** Read host-owned guidance for this note session; replay overlays remain session-scoped. */
  guidance?(request: { name: "execution"; sessionId: string }, options?: { access?: AccessContext }): Promise<{path: string; text: string} | undefined>;
  /** One-shot inference: no session, history, or tools; use result/stop for lifecycle. */
  infer?(request: Pick<AgentRunRequest,"prompt"|"requestId"|"noteId"|"locale">, options?: {access?:AccessContext}): Promise<AgentRunRef>;
  prepare?(request: AgentPrepareRequest, options?: { access?: AccessContext }): Promise<{ sessionId: string }>;
  run(request: AgentRunRequest, options?: { access?: AccessContext }): Promise<AgentRunRef>;
  followup(runId: string, input: string | JsonValue, options?: { requestId?: string; sessionId?: string; access?: AccessContext }): Promise<AgentRunRef>;
  result<T = JsonValue>(runId: string, options?: { wait?: boolean; access?: AccessContext }): Promise<AgentResult<T>>;
  stop?(runId: string, options?: { access?: AccessContext }): Promise<{ accepted: boolean }>;
}

export interface NoteLookupQuery {
  desktopId?: string;
  text?: string;
  id?: NoteId;
  stateRef?: StoreRef;
  limit?: number;
}
export interface NoteSummary extends NoteRuntimeIdentity {
  desktopId?: string;
  purpose?: string;
  actions?: string[];
  archived?: boolean;
  activeVersion?: string;
  codeDirectory?: string;
}
export interface NoteCreateInput {
  desktopId?: string;
  name: string;
  purpose?: string;
  state?: JsonValue;
  stateRef?: StoreRef;
  sourceSessionId?: string;
}
export interface NotesHost extends NoteCalls {
  lookup(query: NoteLookupQuery, options?: { access?: AccessContext }): Promise<NoteSummary[]>;
  read(noteId: NoteId, options?: { access?: AccessContext }): Promise<NoteSummary>;
  create(input: NoteCreateInput, options?: { access?: AccessContext }): Promise<NoteSummary>;
  archive?(noteId: NoteId, options?: { access?: AccessContext }): Promise<{ archived: boolean }>;
  restore?(noteId: NoteId, options?: { access?: AccessContext }): Promise<{ archived: boolean }>;
}

export interface QuipGetDocumentInput {
  id: string;
  includeIds?: boolean;
}
export interface QuipCreateDocumentInput {
  title: string;
  content: string;
  folderId?: string;
}
export interface QuipAddToDocumentInput {
  id: string;
  content: string;
  where?: string;
}
export interface QuipReplaceInDocumentInput {
  id: string;
  content: string;
  toReplace?: string;
  sectionId?: string;
}
export interface QuipAddCommentInput {
  id: string;
  sectionId: string;
  content: string;
}
export interface QuipSearchInput {
  query: string;
  folderId?: string;
}
export interface QuipFindInDocumentInput {
  query: string;
  id: string;
}
export interface QuipListDocumentsInput {
  folderId: string;
  limit?: number;
}
export interface QuipFolderInput {
  folderId: string;
}
export interface QuipAddPeopleInput {
  id: string;
  people: string[];
}
export interface QuipAddToFolderInput {
  id: string;
  folderIds: string[];
}
export interface QuipHost {
  getDocument(input: QuipGetDocumentInput, options?: { access?: AccessContext }): Promise<JsonValue>;
  createDocument(input: QuipCreateDocumentInput, options?: { access?: AccessContext }): Promise<JsonValue>;
  addToDocument(input: QuipAddToDocumentInput, options?: { access?: AccessContext }): Promise<JsonValue>;
  replaceInDocument(input: QuipReplaceInDocumentInput, options?: { access?: AccessContext }): Promise<JsonValue>;
  addComment(input: QuipAddCommentInput, options?: { access?: AccessContext }): Promise<JsonValue>;
  search(input: QuipSearchInput, options?: { access?: AccessContext }): Promise<JsonValue>;
  findInDocument(input: QuipFindInDocumentInput, options?: { access?: AccessContext }): Promise<JsonValue>;
  listDocuments(input: QuipListDocumentsInput, options?: { access?: AccessContext }): Promise<JsonValue>;
  getDocumentsInFolder(input: QuipFolderInput, options?: { access?: AccessContext }): Promise<JsonValue>;
  addPeople(input: QuipAddPeopleInput, options?: { access?: AccessContext }): Promise<JsonValue>;
  addToFolder(input: QuipAddToFolderInput, options?: { access?: AccessContext }): Promise<JsonValue>;
}

export interface ScheduleWhen {
  every: "day" | "week" | "interval";
  /** Sunday = 0 through Saturday = 6 for weekly schedules. */
  weekday?: number;
  at?: string;
  timeZone?: string;
  intervalMs?: number;
}
export interface ScheduleSpec {
  modelSelection?: { provider: string; model: string; reasoningEffort?: string } | null;
  when: ScheduleWhen;
  prompt?: string;
  noteId?: NoteId;
  action?: { name: string; input?: JsonValue };
  notify?: Array<"changed" | "completed" | "needs-input" | "failed">;
  paused?: boolean;
}
export interface ScheduleRecord extends ScheduleSpec {
  key: string;
  nextRunAt?: string;
  lastRunAt?: string;
  runId?: string;
  dispatchStatus?: string;
}
export interface ScheduleHost {
  upsert(key: string, spec: ScheduleSpec, options?: { access?: AccessContext }): Promise<ScheduleRecord>;
  get(key: string, options?: { access?: AccessContext }): Promise<ScheduleRecord | undefined>;
  list(options?: { noteId?: NoteId; access?: AccessContext }): Promise<ScheduleRecord[]>;
  pause(key: string, options?: { access?: AccessContext }): Promise<ScheduleRecord>;
  resume(key: string, options?: { access?: AccessContext }): Promise<ScheduleRecord>;
  /** Explicitly retry an ambiguous dispatch after its effects have been checked. */
  retry?(key: string, options?: { access?: AccessContext }): Promise<ScheduleRecord>;
  remove(key: string, options?: { access?: AccessContext }): Promise<{ removed: boolean }>;
}

export type NotificationKind = "action" | "info";
export interface NotificationSendInput { content: string; href: string }
export interface NotificationSendResult { id: string; href: string }
export interface NotificationSpec {
  href?: string;
  kind?: NotificationKind;
  occurrenceId?: string;
  summary?: string;
  key: string;
  title: string;
  body?: string;
  noteId?: NoteId;
  runId?: string;
  target?: { type: "note" | "conversation" | "execution" | "file" | "connection" | "comment" | "schedule"; id: string; path?: string };
  status?: "unread" | "read" | "resolved";
}
export interface NotificationRecord extends NotificationSpec {
  /** Read-only status from the linked task/execution. */
  sourceStatus?: string;
  occurredAt?: string;
  readAt?: string;
  archivedAt?: string;
  clearedAt?: string;
  updatedAt?: string;
}
export interface NotificationHost {
  /** Host entry for the single author-facing ctx.notify operation. */
  send?(input: NotificationSendInput, options?: { access?: AccessContext; requestId?: string }): Promise<NotificationSendResult>;
  upsert(spec: NotificationSpec, options?: { access?: AccessContext; occurrenceId?: string }): Promise<NotificationRecord>;
  markRead(key: string, options?: { access?: AccessContext; occurrenceId?: string }): Promise<NotificationRecord>;
  resolve(key: string, options?: { access?: AccessContext; occurrenceId?: string }): Promise<NotificationRecord>;
  list(options?: { includeResolved?: boolean; noteId?: NoteId; access?: AccessContext; occurrenceId?: string }): Promise<NotificationRecord[]>;
  archive?(key: string, options?: { access?: AccessContext; occurrenceId?: string }): Promise<NotificationRecord>;
  clear?(key: string, options?: { access?: AccessContext; occurrenceId?: string }): Promise<NotificationRecord>;
}

export interface PreviewStartRequest {
  key: string;
  noteId?: NoteId;
  cwd: string;
  argv: string[];
  url: string;
  revision: Revision;
  readinessPath?: string;
  readinessTimeoutMs?: number;
}
export interface PreviewRecord {
  progress?:import("./preview-progress").PreviewProgress;
  key: string;
  noteId?: NoteId;
  cwd?: string;
  argv?: string[];
  status: "starting" | "ready" | "stopping" | "stopped" | "failed" | "unknown";
  url: string;
  revision: Revision;
  executionId: string;
  error?: string;
}
export interface PreviewHost {
  /** Submit a durable preview command; long operations return before readiness. */
  command?(name:string,input:JsonValue,options?:{access?:AccessContext}):Promise<any>;
  start(request: PreviewStartRequest, options?: { access?: AccessContext }): Promise<PreviewRecord>;
  get(key: string, options?: { access?: AccessContext }): Promise<PreviewRecord | undefined>;
  list(options?: { noteId?: NoteId; access?: AccessContext }): Promise<PreviewRecord[]>;
  stop(key: string, options?: { access?: AccessContext }): Promise<{ accepted: boolean }>;
  /** Stop if live, then delete the durable record. Use for pruning stale or orphaned previews. */
  remove(key: string, options?: { access?: AccessContext }): Promise<{ removed: boolean }>;
}

export interface ManagedProcessSpec {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** Further restrict the host's file sandbox; unsupported network enforcement fails closed. */
  network?: 'deny';
}
export interface ProcessExit {
  code: number | null;
  signal?: string;
}
export interface RemoteSubprocess {
  id: string;
  wait(): Promise<ProcessExit>;
  stop(signal?: string): Promise<{ accepted: boolean }>;
}

/** A one-shot command run to completion by `ctx.host.subprocess.exec`. */
export interface SubprocessExecSpec extends ManagedProcessSpec {
  /** Kill the process after this many milliseconds. Defaults to and is capped at 30_000. */
  timeoutMs?: number;
  /** Per-stream UTF-8 output budget; excess is dropped and flagged. Capped at 64 KiB by the host. */
  maxBytes?: number;
  /** Text piped to stdin, which is then closed. */
  stdin?: string;
}

export interface SubprocessExecResult {
  exitCode: number | null;
  signal?: string;
  stdout: string;
  stderr: string;
  /** True when the process was killed because `timeoutMs` elapsed. */
  timedOut: boolean;
  /** True when output hit `maxBytes` and the rest was dropped. */
  truncated: boolean;
}

export interface ActionSubprocess {
  spawn(spec: ManagedProcessSpec): Promise<RemoteSubprocess>;
  /**
   * Run a command to completion and collect its output.
   *
   * Resolves the working directory and applies the same confinement as
   * `spawn`. It deliberately does NOT reject on a non-zero exit code, so a
   * caller can tell "the command ran and found nothing" from "the command
   * could not run" instead of collapsing both into an empty result.
   */
  exec(spec: SubprocessExecSpec): Promise<SubprocessExecResult>;
}

export interface ActionNoteContext {
  id: NoteId;
  version: string;
  stateRef?: StoreRef;
}
/** A started step has no confirmed result; absence of a result never permits replay. */
export type StepRecord = { value: JsonValue | null; empty?: true; started?: true };
/** Host persistence for durable action steps; keys live in the host's reserved namespace. */
export interface StepHost {
  /** Reserve a step scope for this execution; a concurrent run of the same scope is refused. */
  claim(scope: string): Promise<{ supportsStarted: true } | void>;
  /** Old callers omit support and are refused unknown records instead of receiving a fake null result. */
  read(scope: string, name: string, options?: { supportsStarted: true }): Promise<StepRecord | undefined>;
  write(scope: string, name: string, record: StepRecord): Promise<void>;
  /** Forget a finished scope so the same business key can run again. */
  clear(scope: string): Promise<void>;
}
export interface ActionContext extends importNativeExecutionContext {
  /** Save a notification and attempt delivery through enabled channels. */
  notify(input: NotificationSendInput): Promise<NotificationSendResult>;
  /** Present during trial runs, including `scripts/replay.ts` evaluation: skip external writes. */
  replay?: true;
  resources: import("./resources").BackendResources;
  readonly signal?: AbortSignal;
  progress?(value: JsonValue): Promise<void>;
  /** Publish this node's declared business event with a stable identity. */
  events: { publish(name: string, payload: JsonValue, options?: { key?: string; cause?: { chain: readonly string[]; eventId?: string }; exclusive?: boolean }): Promise<{ id: string; duplicate: boolean }> };
  note: ActionNoteContext;
  caller: RuntimeCaller;
  store: StoreHost;
  db: DbHost;
  /** Absent on hosts without durable steps; the SDK then runs steps without persistence. */
  steps?: StepHost;
  files: import("./note-files").NoteFiles;
  agent: AgentHost;
  notes: NotesHost;
  schedules: ScheduleHost;
  notifications: NotificationHost;
  previews: PreviewHost;
  extensions: ExtensionHost;
  quip: QuipHost;
  slack: SlackHost;
  subprocess: ActionSubprocess;
}
