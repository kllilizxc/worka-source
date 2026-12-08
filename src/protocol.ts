/**
 * Host ↔ browser protocol contract for the workbench service.
 *
 * The service owns all durable facts.  The browser keeps only view state
 * (selection, open panels, draft text and camera).  A successful mutation
 * returns an acknowledgement and the following SSE invalidation causes the
 * browser to read the current snapshot again.
 */

import type { JsonValue } from "./core/types";
export const WORKA_PROTOCOL_VERSION = 6;

export type { JsonPrimitive, JsonValue } from "./core/types";

/** Maximum refs accepted by one runtime store.readMany call. */

export type NoteId = string;
export type SessionId = string;
export type RunId = string;
export type ScheduleId = string;
export type NotificationId = string;
export type GroupId = string;

export type NoteMode = "compact" | "expanded";
export type NoteActivity = "idle" | "running" | "needs-input" | "failed" | "completed" | "paused" | "unknown";
export type NoteKind = "content" | "view" | "code";

export interface NoteSummary {
  source?: SourceReference;
  icon?: import("@dsh-workbench/runtime/internal").NoteIcon;
  desktopId?: string;
  id: NoteId;
  title: string;
  eyebrow?: string;
  summary?: string;
  /** What the note is for, as the host recorded it when the note was made. */
  purpose?: string;
  presentationLocale?: string;
  body?: string;
  /** Current serialisable state supplied to a generated view. */
  content?: JsonValue;
  state?: JsonValue;
  stateRevision?: string;
  kind?: NoteKind;
  activity?: NoteActivity;
  pinned?: boolean;
  archived?: boolean;
  /** The catalog disabled this installed version; automatic runs are paused. */
  canvasHidden?: boolean;
  /** A note is ready only after an explicit candidate activation. */
  lifecycle: 'building' | 'ready';
  candidateVersion?: string;
  candidatePreview?: string;
  x: number;
  y: number;
  zIndex?: number;
  width?: number;
  height?: number;
  expandedWidth?: number;
  expandedHeight?: number;
  color?: string;
  paletteId?: import('@dsh-workbench/runtime/internal').NotePaletteId;
  updatedAt?: string;
  createdAt?: string;
  revision?: string;
  sessionId?: SessionId;
  storeRef?: string;
  viewUrl?: string;
  viewUnavailable?: true;
  hasCode?: boolean;
  codeVersion?: string;
  runtimePreview?: { key: string; status: string; url?: string; revision?: string; error?: string };
  activeRunId?: RunId;
  activeRun?: RunSummary;
  latestRun?: RunSummary;
  progress?: RunProgress;
  followUp?: FollowUpState;
  tags?: string[];
}

/** Lightweight catalog page. Full state, code and activity are read from the selected note. */
export interface NoteFindPage {
  items: Array<Pick<NoteSummary, 'id' | 'desktopId' | 'title' | 'purpose' | 'archived' | 'storeRef'>>;
  total: number;
  nextOffset: number | null;
}

export interface NoteDetail extends NoteSummary {
  /** Bundled official source identity, when this note was activated from one. */
  officialTemplate?: { key: string; hash: string };
  purpose?: string;
  content?: JsonValue;
  state?: JsonValue;
  stateRevision?: string;
  actions?: ActionDescriptor[];
  source?: SourceReference;
  history?: ChangeRecord[];
  code?: CodeState;
  followUp?: FollowUpState;
  latestRun?: RunSummary;
}

export interface SourceReference {
  toolCallId?: string;
  label?: string;
  sessionId?: SessionId;
  runId?: RunId;
  path?: string;
  revision?: string;
}

export interface ActionDescriptor {
  name: string;
  label?: string;
  description?: string;
  inputHint?: string;
}

export interface ChangeRecord {
  id?: string;
  label?: string;
  field?: string;
  before?: JsonValue;
  after?: JsonValue;
  source?: string;
  createdAt?: string;
  revision?: string;
}

export interface CodeState {
  /** Loaded host ABI and the ABI bound to the current published code version. */
  sdk?: ReturnType<typeof import('./note-sdk-guidance').noteSdkStatus>;
  /** Compiled source can be updated even while an optional backend is unavailable. */
  sourceReady?: boolean;
  progress?: { stage: string; startedAt: number; stageStartedAt: number; elapsedMs: number; logTail: string };
  sourceVersion?: string;
  candidateVersion?: string;
  /** Durable published code pointer, not proof that the worker has switched. */
  activeVersion?: string;
  status?: "none" | "building" | "ready" | "failed";
  files?: CodeFile[];
  /** Explicit relative path requested via code.get. */
  file?: CodeFile & { offset: number; offsetUnit: 'unicode-code-points'; totalCharacters: number; nextOffset?: number };
  /** Author directory for reading large or binary files without losing the complete draft identity. */
  directory?: string;
  omittedFiles?: import('./updates/source-tree').OmittedSourceFile[];
  diagnostics?: CodeDiagnostic[];
  updatedAt?: string;
  /** Retained builds that `code.rollback` can restore, newest first. */
  versions?: Array<{ version: string; active: boolean; builtAt: number; candidate?: boolean; check?: import('./runtime/compact-check').CompactCheckResult }>;
}

export interface CodeFile {
  path: string;
  content: string;
  language?: string;
}

export interface CodeDiagnostic {
  level?: "error" | "warning" | "info";
  message: string;
  file?: string;
  line?: number;
  column?: number;
}

export interface FollowUpState {
  enabled?: boolean;
  label?: string;
  scheduleIds?: ScheduleId[];
  lastRunAt?: string;
  nextRunAt?: string;
}

export interface CanvasGroup {
  id: GroupId;
  name: string;
  x: number;
  y: number;
  zIndex?: number;
  width: number;
  height: number;
  color?: string;
  noteIds?: NoteId[];
}

export interface WorkspaceSnapshot {
  id?: string;
  name?: string;
  subtitle?: string;
  autoHideChatIcons?: boolean;
  homeEnabled?: boolean;
  mobileGestureHintSeen?: boolean;
  updatedAt?: string;
}

export type HostInterruptedConversation = import('./host-interrupted-conversations').HostInterruptedConversation;

export interface SessionSummary {
  notificationOwner?: 'self' | 'home' | 'none';
  homeAttentionSessionId?: string;
  homeAttentionPending?: boolean;
  homeAttentionNativePending?: boolean;
  /** Mixed native ownership requires opening the worker instead of borrowing its current carrier. */
  homeAttentionNativeLinkOnly?: boolean;
  homeUnblocks?: import('./session-notification-policy').SessionTaskUnblock[];
  /** Current authoritative record and the relationship path used for ownership lookup. */
  recordReference?: {source: import('./record-resolver').RecordAddress; owner: import('./record-resolver').RecordAddress; path: import('./record-resolver').RecordPathStep[]};
  /** Evidence for a references-filtered session.list result. */
  reference?: { matchedSessionId: SessionId; matchedCount: number; firstAt: number };
  /** Durable handoff progress, including waiting while the native agent is still running. */
  modelSwitch?: import('./session-switch-contract').SessionSwitch;
  conversationId?: SessionId;
  continuedFromSessionId?: SessionId;
  continuedToSessionId?: SessionId;
  paletteId?: import('@dsh-workbench/runtime/internal').NotePaletteId;
  desktopId?: string;
  /** Computed by the server; excludes note, connection, delegated, child and maintenance sessions. */
  desktopConversation?: boolean;
  /** Background coordination belongs to this connection's history. */
  skillConnectionId?: string;
  canvasPosition?: { x: number; y: number } | null;
  seenReplyAt?: number;
  lastReplyAt?: number;
  /** Existing durable completion identity, distinct from the latest admitted request. */
  lastReplyRequestId?: string;
  /** Server-authorized reply reminder; background turns remain in history. */
  replyNotification?: boolean;
  hasMessages?: boolean;
  /** Most recently admitted request, used to correlate its terminal UI state. */
  lastRequestId?: string;
  id: SessionId;
  title?: string;
  previousTitles?: string[];
  preview?: string;
  noteId?: NoteId;
  /** Parent native session when this is a registered child session. */
  parentId?: SessionId;
  /** Child delivery mode. One-shot children are inspectable but cannot receive follow-ups. */
  mode?: "continuable" | "one-shot";
  continuable?: boolean;
  status?: "idle" | "running" | "queued" | "needs-input" | "failed" | "completed" | "stopped" | "unknown";
  updatedAt?: string;
  createdAt?: string;
  messageCount?: number;
  accepted?: boolean;
}

export interface TranscriptMessage {
  id?: string;
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  createdAt?: string;
  status?: string;
  runId?: RunId;
  noteId?: NoteId;
  metadata?: Record<string, unknown>;
}

export interface SessionDetail extends SessionSummary {
  /** Omitted by the existing raw contract; use view to distinguish compact conversation results. */
  view?: 'raw';
  messages: TranscriptMessage[];
  /** Original event boundaries; keep the requested direction when continuing with nextCursor. */
  messagePage?: { cursor: number; nextCursor: number | null; hasMore: boolean };
  noteId?: NoteId;
  context?: ContextReference[];
  activeRun?: RunSummary;
  interactions?: SessionInteraction[];
  children?: RunSummary[];
}

export interface ConversationMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  createdAt: string;
  source: {
    kind: 'user' | 'user-question-reply' | 'assistant' | 'home-notice' | 'worker-reply';
    sessionId?: string;
    requestId?: string;
    sourceRequestId?: string;
    replyToRequestId?: string;
  };
  status?: 'complete' | 'failed';
  truncated?: true;
  /** UTF-8 bytes in the original public message body, before preview truncation. */
  originalBytes?: number;
}

export interface SessionConversation {
  id: SessionId;
  view: 'conversation';
  messages: ConversationMessage[];
  messagePage: { cursor: number; nextCursor: number | null; hasMore: boolean };
}

export type SessionGetResult = SessionDetail | SessionConversation;

export interface SessionInteraction {
  notificationOwner?: 'self' | 'home' | 'none';
  notificationSessionId?: string;
  createdAt?: number;
  id: string;
  sessionId?: SessionId;
  kind: "approval" | "question" | "input" | "control";
  prompt: string;
  options?: Array<{ value: string; label: string }>;
  questions?: Array<{ id: string; question: string; detail?: string; options?: Array<{ value: string; label: string }>; multiSelect?: boolean }>;
  status?: "pending" | "answered" | "expired" | "failed";
  runId?: RunId;
}

export interface ContextReference {
  label: string;
  kind?: "workspace" | "note" | "store" | "file" | "run";
  href?: string;
  noteId?: NoteId;
  revision?: string;
}

export interface RunProgress {
  current?: number;
  total?: number;
  label?: string;
  detail?: string;
}

export type RunStatus = "interrupted" | "stopping" | "queued" | "running" | "needs-input" | "completed" | "failed" | "stopped" | "idle" | "unknown";

export interface RunSummary {
  efficiency?: import('./execution-efficiency').ExecutionEfficiency;
  modelSelection?: import("./core/types").ScheduleModel;
  id: RunId;
  label?: string;
  status: RunStatus;
  source?: "user" | "action" | "schedule" | "agent";
  noteId?: NoteId;
  sessionId?: SessionId;
  parentId?: SessionId;
  mode?: "continuable" | "one-shot";
  continuable?: boolean;
  progress?: RunProgress;
  startedAt?: string;
  updatedAt?: string;
  finishedAt?: string;
  homeReplyPending?: boolean;
  detail?: string;
  /** The stored detail was bounded for this response. */
  detailTruncated?: boolean;
  /** The run metadata remains, but its separately stored detail has expired. */
  detailExpired?: boolean;
  /** A separately stored result can be fetched through run.detail. */
  detailAvailable?: boolean;
  error?: string;
  stoppable?: boolean;
}

/** Maximum payload size of one `run.detail` chunk. */
export const RUN_DETAIL_CHUNK_LIMIT = 16 * 1024;

/** A bounded slice of a run detail payload. */
export interface RunDetailChunk {
  runId: RunId;
  offset: number;
  limit: number;
  detail?: string;
  nextOffset?: number;
  done: boolean;
  expired: boolean;
}

export interface RunListPage {
  items: RunSummary[];
  nextCursor?: string;
}

export type DeliveryField = 'instruction' | 'source' | 'previous' | 'payload' | 'result' | 'prompt';
export interface DeliverySection {
  field: DeliveryField;
  text: string;
  nextOffset?: number;
}
/** Facts from one retained receipt, never reconstructed from current configuration. */
export interface DeliveryInspection {
  runId: string;
  subject?: string;
  status: string;
  trigger: string;
  source?: { noteId: string; name?: string; path?: string; revision?: string };
  target?: { noteId: string; name?: string; action?: string };
  version?: string;
  sourceSessionId?: string;
  sessionId?: string;
  agentRunId?: string;
  delegationId?: string;
  effect: string;
  snapshotMissing: boolean;
  sections: DeliverySection[];
}

/** Read-only summaries of note-code triggers and host-managed jobs. */
export interface TriggerSummary {
  id: string;
  name?: string;
  noteId: NoteId;
  source: 'note-code' | 'managed-job';
  kind: string;
  paused?: boolean;
  nextFireAt?: string;
  lastOutcome?: string;
  lastError?: string;
  canCancel?: boolean;
}

export interface ScheduleSummary {
  reminder?: { content: string; href: string };
  /** Prepared but not enabled yet: waits for the user in Activity. */
  draft?: boolean;
  /** The Activity card holding this prepared draft. */
  offered?: string;
  /** Wake-policy row for an agent follow-up or connection event, not a user plan. */
  internal?: boolean;
  /** Revalidated on schedule instead of calling an action. */
  query?: string;
  /** A scheduled link. */
  connectionId?: string;
  modelSelection?: import("./core/types").ScheduleModel | null;
  action?: string;
  executionId?: string;
  executionStatus?: string;
  id: ScheduleId;
  name: string;
  desktopId?: string;
  noteId?: NoteId;
  status: "active" | "paused" | "completed" | "failed" | "unknown";
  pausedReason?: "note-paused";
  rule?: string;
  timeZone?: string;
  nextRunAt?: string;
  lastRunAt?: string;
  lastResult?: string;
  prompt?: string;
  updatedAt?: string;
}

export type { NotificationKind } from "./notification-semantics";
import type { NotificationKind } from "./notification-semantics";

export type NotificationTarget = NonNullable<import("@dsh-workbench/runtime/internal").NotificationSpec["target"]>;

export interface NotificationSummary {
  /** Successfully published native Home row for this exact notification occurrence. */
  homeMessage?: import('./home-attention-message').HomeMessageReference;
  source?: 'schedule' | 'note' | 'connection' | 'conversation' | 'system';
  id: NotificationId;
  key?: string;
  kind: NotificationKind;
  /** Read-only status of the linked task or execution; never a notification category. */
  sourceStatus?: string;
  occurrenceId?: string;
  occurredAt?: string;
  summary?: string;
  archivedAt?: string;
  clearedAt?: string;
  rawTarget?: JsonValue;
  title: string;
  body?: string;
  /** Whether the full body has been loaded; false means detail must be fetched. */
  bodyLoaded: boolean;
  createdAt?: string;
  readAt?: string;
  resolvedAt?: string;
  noteId?: NoteId;
  scheduleId?: ScheduleId;
  sessionId?: SessionId;
  runId?: RunId;
  href?: string;
  target?: NotificationTarget;
}

/** Bounded notification history page returned by notification.page. */
export interface NotificationListPage {
  items: NotificationSummary[];
  nextCursor?: string;
}

export interface SkillConnectionSummary {
  id: string;
  name: string;
  goal: string;
  nodeIds: string[];
  subscribedNodeIds?: string[];
  activeSourceNodeIds?: string[];
  activeTargetNodeIds?: string[];
  activeFlow?: boolean;
  enabled: boolean;
  archived: boolean;
  revision: string;
  status: 'idle' | 'running' | 'needs-input' | 'failed';
  latestTitle?: string;
}

export interface WorkbenchSnapshot {
  desktopId?: string;
  workspace?: WorkspaceSnapshot;
  /** Absent on a partial refresh that found this section unchanged. */
  notes?: NoteSummary[];
  groups?: CanvasGroup[];
  sessions?: SessionSummary[];
  sessionsNextCursor?: string;
  sessionsRemoved?: string[];
  schedules?: ScheduleSummary[];
  triggers?: TriggerSummary[];
  notifications?: NotificationSummary[];
  runs?: RunSummary[];
  skillConnections?: SkillConnectionSummary[];
  interactions?: SessionInteraction[];
  serverTime?: string;
}

export type SnapshotSection = 'notes' | 'groups' | 'sessions' | 'schedules' | 'triggers' | 'notifications' | 'runs' | 'skillConnections';

export interface QueryStamp { epoch: string; dependencies: Record<string, number> }
export interface ReactiveChanges { epoch: string; changes: Record<string, number> }
export interface ReactiveRead extends ReactiveChanges { dependencies?: Record<string, number>; unchanged?: boolean }

export interface RpcErrorBody {
  code?: string;
  message: string;
  details?: JsonValue;
}

export type RpcEnvelope<T> =
  | { ok: true; data: T; revision?: string }
  | { ok: false; error: RpcErrorBody; revision?: string };

export interface MutationAck {
  accepted: boolean;
  id?: string;
  sessionId?: SessionId;
  revision?: string;
  runId?: RunId;
  message?: string;
}

export interface CodeMutationResult extends MutationAck {
  sourceVersion?: string;
  candidateVersion?: string;
  design?: import('./runtime/compact-check').CompactCheckResult['design'];
  accepted: boolean;
  version?: string;
  cancelled?: boolean;
  actions?: string[];
  /** Host capabilities still missing when a desktop import activates a note in dormant mode. */
  missingCapabilities?: string[];
  /** Strict source diagnostics; informational and never an activation gate. */
  typeErrors?: string[];
  /** Compact-size render check after a successful activation (`code.activate`). */
  check?: import('./runtime/compact-check').CompactCheckResult;
  /** Where the note's state goes and what its writes do to it, after a successful activation (`code.activate`). */
  performance?: import('./state-profile').StateProfile;
}

export type SessionPrepareInput = import('./rpc-methods').RpcInput<'session.prepare'>;

export interface SessionPrepareResult {
  sessionId: SessionId;
  desktopId?: string;
  noteId?: string;
  paletteId?: import('@dsh-workbench/runtime/internal').NotePaletteId;
  historyUnavailable?: boolean;
}

export type SessionSendInput = import('./rpc-methods').RpcInput<'session.send'>;

export type ScheduleUpsertInput = import('./rpc-methods').RpcInput<'schedule.upsert'>;

export type CodeDraftInput = Omit<import('./rpc-methods').RpcInput<'code.save'>, 'activate'>;

export type { RpcMethod, RpcInput, RpcOutput } from './rpc-methods';
export type WorkbenchRpcMap = { [M in import('./rpc-methods').RpcMethod]: { input: import('./rpc-methods').RpcInput<M>; output: import('./rpc-methods').RpcOutput<M> } };

/** Known host results are already JSON data; HTTP performs their serialization. */
export type NoteRuntimeResult =
  | import('@dsh-workbench/runtime/internal').JsonValue
  | import('@dsh-workbench/runtime/internal').StoreSnapshot<import('@dsh-workbench/runtime/internal').JsonValue>
  | import('@dsh-workbench/runtime/internal').StoreReadManyEntry[]
  | import('@dsh-workbench/runtime/internal').NoteSummary
  | import('@dsh-workbench/runtime/internal').NoteSummary[];

/** Structural wire shape of the typed host interfaces, without a normalization copy. */
type JsonWire<T> = T extends string | number | boolean | null | undefined ? T
  : T extends readonly (infer Item)[] ? JsonWire<Item>[]
  : T extends object ? { [Key in keyof T]: JsonWire<T[Key]> } : never;
export type NoteRuntimeWire = JsonWire<NoteRuntimeResult>;
