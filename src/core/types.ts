import type { ExecutionEfficiency } from '../execution-efficiency';
import type { NotificationKind } from '../notification-semantics';
/**
 * Types shared by the persistent workbench core.
 *
 * The core deliberately keeps business data opaque.  A note can point at any
 * JSON value and the platform only owns the small records needed to find,
 * render, schedule, and resume that note.
 */

/** Values accepted by the durable store. */
export type JsonPrimitive = string | number | boolean | null

export type JsonValue =
  | JsonPrimitive
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue }

/** Worka's indexed transactional storage contract; legacy KV mocks belong in tests. */
export type KvUnitLike = import('./record-storage').RecordStorage
/** Short alias for embedders implementing the same indexed contract. */
export type KvUnit = KvUnitLike

/** A value together with the optimistic revision of its persisted record. */
export interface RecordSnapshot<T = unknown> {
  /** Host-only creation provenance; an ordinary write consumes this marker. */
  readonly provisionalFor?: string
  readonly origin?: { chain: readonly string[]; deliveryId?: string; device?: string };
  readonly table: string
  readonly key: string
  readonly value: T
  readonly revision: string
  readonly createdAt: number
  readonly updatedAt: number
}

export interface RecordWriteOptions {
  /** Host-only provenance at creation or target change; never accepted from schedule input. */
  readonly scheduleUserOrigin?: boolean
  /** Re-evaluate provenance when the caller explicitly edits the target. */
  readonly reevaluateScheduleOrigin?: boolean
  /** Host-only alternate identity for execution receipts; never populated from RPC input. */
  readonly executionIdentity?: Pick<ExecutionRef, 'id' | 'kind'> & Partial<Pick<ExecutionRef, 'noteId' | 'componentId' | 'scheduleId' | 'sessionId' | 'parentExecutionId' | 'connectionId' | 'input' | 'retainReceipt'>>
  /** Host-only, used for an untouched provisional model record at creation. */
  readonly provisionalFor?: string
  /** Loop-suppression chain and, when known, the device that caused the write. Recorded only, never authorized. */
  readonly origin?: { chain: readonly string[]; deliveryId?: string; device?: string };
  /** Execution writes only: sentences for the trigger/outcome events the store writes with this row. */
  readonly narration?: import('./run-event-rules').RunNarration;
  /**
   * The revision the caller read. `null` means that the record must be absent;
   * omitting the field permits an unconditional write.
   */
  readonly expectedRevision?: string | number | null
  /**
   * updateRecord only: the updater reads the frozen current value instead of a
   * private draft, and the store takes ownership of the value it returns
   * without copying it. For callers whose inputs are already private JSON,
   * such as values just parsed from another process; unchanged parts may be
   * shared from the current version.
   */
  readonly adopt?: boolean
}

/** A host-owned multi-record publication. All revisions are checked under its write barrier. */
export interface RecordCommitWrite {
  readonly provisionalFor?: string
  readonly origin?: RecordWriteOptions['origin']
  /** Preserve an existing revision when this write would not change its value. */
  readonly skipUnchanged?: boolean
  readonly table: string
  readonly key: string
  readonly expectedRevision: string | number | null
  readonly value?: unknown
  readonly delete?: true
}
export interface RecordCommitScope {
  readonly table: string
  readonly key?: string
  readonly prefix?: string
}
export interface RecordCommitOptions {
  readonly checks?: readonly Omit<RecordCommitWrite, 'value' | 'delete'>[]
  /** Include the whole private DB prefix to exclude insertions as well as existing-row edits. */
  readonly scopes?: readonly RecordCommitScope[]
  /** Read-only checks after earlier writers drain and while new writes are excluded. */
  readonly verify?: () => void | Promise<void>
}

export interface RecordChange<T = unknown> {
  readonly table: string
  readonly key: string
  readonly revision: string
  readonly previous: RecordSnapshot<T> | undefined
  readonly current: RecordSnapshot<T> | undefined
  /** Trusted direct UI origin captured on the committed write. */
  readonly caller?: 'user'
}

export interface SubscriptionEvent<T = unknown> {
  /** All writes coalesced into this callback turn. */
  readonly changes: readonly RecordChange[]
  /** The latest value for an exact-record subscription, if it still exists. */
  readonly snapshot: RecordSnapshot<T> | undefined
  readonly table?: string
  readonly key?: string
}

export type SubscriptionCallback<T = unknown> =
  (event: SubscriptionEvent<T>) => void | Promise<void>

export interface SubscriptionOptions {
  readonly table?: string
  readonly key?: string
}

/** Stable note registration owned by the workbench host. */
export interface DesktopRecord {
  id: string
  name: string
  archived: boolean
  /** Stable conversation used by the optional desktop Home agent. */
  homeSessionId?: string
  /** Complete appearance of this desktop. Absent only on legacy records. */
  appearance?: import('../shared/desktop-appearance').DesktopAppearance
  /** Compatibility with the first desktop mascot preference format. */
  mascotAppearance?: import('../shared/mascot/appearance').MascotShape
  installing?: boolean
  importRequestId?: string
  importAddress?: string
  importPath?: string
  importReview?: string
  camera?: { x: number; y: number; scale: number }
  /** Phone feed order; never changes canvas coordinates or stacking. */
  mobileNoteOrder?: string[]
  source?: { repository: string; commit: string; path: string; ref?: string; pinned?: boolean; trackTags?: true; market?: {id: string; version: string} }
  createdAt?: number
}

export interface NoteRecord extends Record<string, JsonValue | undefined> {
  readonly paletteId?: import('@dsh-workbench/runtime/internal').NotePaletteId;
  readonly color?: string;
  readonly icon?: import("@dsh-workbench/runtime/internal").NoteIcon | null;
  readonly sessionModel?: { provider: string; model: string; reasoningEffort?: string } | null;
  readonly desktopId?: string
  readonly id: string
  readonly name: string
  readonly purpose?: string
  readonly presentationLocale?: string
  readonly stateRef: string
  readonly sourceSessionId?: string
  readonly sourceToolCallId?: string
  readonly mainSessionId?: string
  readonly conversationRole?: 'note' | 'task'
  readonly canvasHidden?: boolean
  readonly candidateVersion?: string
  /** Checked live compact screenshot exists for the latest candidate. */
  readonly candidatePreview?: boolean
  readonly codePath?: string
  readonly codeVersion?: string
  /** Canonical content hash of the active build's authored source. */
  readonly activeSourceHash?: string
  /** Durable installed provenance (official template or Git publication), updated atomically on activation. */
  readonly installedSource?: import('../updates/publication-source').InstalledNoteSource
  /** Durable identity of a bundled official note, independent of source receipts. */
  readonly officialTemplate?: { readonly key: string; readonly hash: string }
  readonly viewEntry?: string
  readonly workspaceId?: string
  readonly archived: boolean
  readonly followingPaused: boolean
  /** Changes only when background-running intent is explicitly written. */
  readonly followingRevision?: number
  readonly createdAt: number
  readonly updatedAt: number
}

export interface NoteInput {
  readonly paletteId?: import('@dsh-workbench/runtime/internal').NotePaletteId;
  readonly color?: string;
  readonly desktopId?: string
  readonly skills?: readonly string[];
  /** Business workspace, independent from the generated note code directory. */
  readonly cwd?: string;
  readonly id?: string
  readonly name: string
  readonly purpose?: string
  readonly presentationLocale?: string
  readonly stateRef?: string
  readonly sourceSessionId?: string
  readonly sourceToolCallId?: string
  readonly mainSessionId?: string
  readonly conversationRole?: 'note' | 'task'
  readonly canvasHidden?: boolean
  readonly codePath?: string
  readonly codeVersion?: string
  readonly viewEntry?: string
  /** @deprecated Ignored; activation publishes the executable contract. */
  readonly actions?: readonly string[]
  readonly workspaceId?: string
  readonly archived?: boolean
  readonly followingPaused?: boolean
  readonly createdAt?: number
  readonly updatedAt?: number
}

export interface NoteSearchOptions {
  readonly desktopId?: string
  readonly includeArchived?: boolean
  readonly workspaceId?: string
  readonly query?: string
}

/** User-controlled canvas grouping and placement. */
export interface CanvasBounds {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface CanvasGroupRecord {
  readonly desktopId?: string
  readonly id: string
  readonly name: string
  readonly bounds: CanvasBounds
  readonly createdAt: number
  readonly updatedAt: number
}

export interface CanvasGroupInput {
  readonly desktopId?: string
  readonly id?: string
  readonly name: string
  readonly bounds: CanvasBounds
}

export interface CanvasLayout {
  readonly x: number
  readonly y: number
  readonly width?: number
  readonly height?: number
  readonly expandedWidth?: number
  readonly expandedHeight?: number
  readonly zIndex?: number
  readonly groupId?: string
  readonly pinned?: boolean
  readonly collapsed?: boolean
}

export interface CanvasLayoutRecord extends CanvasLayout {
  readonly noteId: string
  readonly updatedAt: number
}

export interface CanvasSnapshot {
  readonly groups: readonly RecordSnapshot<CanvasGroupRecord>[]
  readonly layouts: readonly RecordSnapshot<CanvasLayoutRecord>[]
}

/**
 * Schedule rules accepted by the public convenience API.  The shape mirrors
 * the author-facing `when` object in AUTHORING.md.
 */
export type ScheduleRule =
  | { readonly every: 'once'; readonly at: string; readonly timeZone: string }
  | {
      readonly every: 'interval'
      readonly intervalMs: number
    }
  | {
      readonly every: 'day'
      readonly at: string
      readonly timeZone: string
    }
  | {
      readonly every: 'week'
      /** Gregorian weekday in the schedule's zone, Sunday = 0 through Saturday = 6. */
      readonly weekday: number
      readonly at: string
      readonly timeZone: string
    }

export interface ScheduleTarget extends Record<string, JsonValue | undefined> {
  /** Host-captured source restriction, never a scheduler authorization. */
  readonly workOrigin?: import('../external-actions').WorkOrigin
  /** Fixed user-approved delivery; never invokes a model. */
  readonly reminder?: { content: string; href: string }
  /** Wake the desktop's active Home conversation directly (with prehydrated desktop snapshot and silent-skip support). */
  readonly home?: boolean
  /** Owner for an unbound scheduled conversation. Notes, connections and bound sessions carry their own owner. */
  readonly desktopId?: string
  readonly locale?: string
  /** Original request text used solely to infer the user's language in later runs. */
  readonly languageContext?: string
  readonly name?: string
  /** Fire this connection on schedule; `input` becomes the delivery payload. */
  readonly connectionId?: string
  readonly noteId?: string
  readonly action?: string
  /** Revalidate this public query of the note on schedule (its data refreshes; no action code runs). */
  readonly query?: string
  readonly input?: JsonValue
  readonly prompt?: string
  readonly sessionId?: string
}

export type ScheduleNotificationKind = 'changed' | 'needs-input' | 'failed' | 'completed' | 'ambiguous'

export type ScheduleModel = { provider: string; model: string; reasoningEffort?: string };

/** Persisted trigger data shared by the host and client schedule contracts. */
/** null removes only the local daily count limit; zero disables admission. */
export type TriggerLimits = { minIntervalMs: number; maxRunsPerDay: number | null };
export type TriggerDeclaration = {
  kind: 'schedule' | 'event' | 'follow-up' | 'volume' | 'user-message';
  event?: string;
  minIntervalMs?: number;
  maxRunsPerDay?: number | null;
  minSources?: number;
};
export type AgentTrigger = {
  declaration: TriggerDeclaration;
  limits: TriggerLimits;
  userAuthorized?: boolean;
  pending?: boolean;
  usage?: { day: string; count: number; lastAt: number };
};
export interface ScheduleRecord {
  /** Host-issued fingerprint binding user origin to one exact target action/input. */
  readonly userOriginTarget?: string
  readonly trigger?: AgentTrigger;
  readonly modelSelection?: ScheduleModel | null
  readonly id: string
  readonly when: ScheduleRule
  readonly target: ScheduleTarget
  readonly paused: boolean
  readonly pauseReason?: 'manual' | 'owner'
  readonly dueAt: number
  readonly createdAt: number
  readonly updatedAt: number
  readonly lastDueAt?: number
  /** A one-time occurrence was claimed; reset only for a new rule or explicit recovery. */
  readonly consumedAt?: number
  readonly notify?: readonly ScheduleNotificationKind[]
  readonly dispatch?: ScheduleDispatch
  /** Prepared draft: paused until the user explicitly enables it. */
  readonly draft?: boolean
}

export interface ScheduleInput {
  readonly modelSelection?: ScheduleModel | null
  readonly id?: string
  readonly when: ScheduleRule
  readonly target?: ScheduleTarget
  readonly home?: boolean
  readonly noteId?: string
  readonly action?: string
  readonly input?: JsonValue
  readonly prompt?: string
  readonly sessionId?: string
  readonly paused?: boolean
  readonly dueAt?: number
  readonly notify?: readonly ScheduleNotificationKind[]
  readonly draft?: boolean
}

export type ScheduleDispatchStatus =
  | 'started'
  | 'accepted'
  | 'completed'
  | 'failed'
  | 'needs-input'
  | 'cancelled'
  | 'ambiguous'

export interface ScheduleDispatch {
  readonly executionId: string
  readonly status: ScheduleDispatchStatus
  readonly startedAt: number
  readonly retryAttempt?: number
  readonly retryAt?: number
  readonly finishedAt?: number
  readonly error?: string
  readonly result?: JsonValue
}

/** Host-only continuation of a prerequisite requested by this ordinary conversation. */
export type PrerequisiteParent = {sessionId:string;requestId:string};

export interface ExecutionRef extends Record<string, JsonValue | undefined> {
  /** Host-captured default-work restriction survives handoff and payload expiry. */
  readonly workOrigin?: import('../external-actions').WorkOrigin;
  readonly prerequisiteParent?: PrerequisiteParent;
  /** Exact host-recorded peer lineage, resident without loading the input body. */
  readonly sessionMessage?: import('../session-communication').SessionMessage;
  /** A direct human conversation input, independent of inherited reply origin. */
  readonly humanInput?: boolean;
  readonly replyOrigin?: 'user' | 'background';
  /** Fallback next-step suggestion staged only when this execution finishes with a visible reply. */
  readonly fallbackSuggestion?: string;
  /** Active host-continuation execution owning native control for this resumed request. */
  readonly activeContinuationId?: string;
  /** True while session reply cursor / notification projection has not yet durably completed. */
  readonly replyProjectionPending?: boolean;
  /** Preserves <worka:silent/> classification across restarts when replaying reply projection. */
  readonly silentReply?: boolean;
  /** Preserves extracted <worka:suggestion> across restarts when replaying reply projection. */
  readonly suggestedNext?: string;
  /** Host-authored provenance for URI hints; independent of request identity. */
  readonly referenceHintEligible?: boolean;
  /** Captured output language, independent of durable request identity. */
  readonly locale?: string;
  readonly efficiency?: ExecutionEfficiency;
  /** Private host-generated invocation IDs need history only. Explicit replayable requests retain receipts by default. Immutable after admission. */
  readonly retainReceipt?: boolean
  readonly id: string
  readonly hostInterrupted?: boolean
  readonly kind: 'schedule' | 'action' | 'agent' | 'subagent' | 'other'
  readonly status:
    | 'queued'
    | 'started'
    | 'accepted'
    | 'running'
    | 'completed'
    | 'failed'
    | 'needs-input'
    | 'cancel-requested'
    | 'cancelled'
    | 'ambiguous'
    | 'unknown'
  readonly componentId?: string
  readonly noteId?: string
  readonly scheduleId?: string
  readonly sessionId?: string
  readonly parentExecutionId?: string
  readonly externalId?: string
  readonly connectionId?: string
  readonly messageId?: string
  /** Recovery is a new attempt of this same input/receipt, scoped past the old native log. */
  readonly recoveredFromTurn?: number
  readonly nativeRecoveryAfterSeq?: number
  /** One durable claim for automatic recovery after a host interruption. */
  readonly shutdownResumeUsed?: boolean
  readonly startedAt: number
  readonly finishedAt?: number
  readonly input?: JsonValue
  readonly result?: JsonValue
  readonly error?: string
  readonly summary?: string
  readonly detailTruncated?: boolean
  readonly detailExpired?: boolean
  /** Number of UTF-8 bytes persisted for the detached input payload. */
  readonly inputBytes?: number
  /** Number of UTF-8 bytes persisted for the detached result payload. */
  readonly resultBytes?: number
  /** True when a configured payload budget prevented retaining a payload. */
  readonly payloadDropped?: boolean
}

export interface SessionRef extends Record<string, JsonValue | undefined> {
  /** Host-authored restriction. Never derived from tool arguments or model files. */
  readonly agentGrant?: import('../agent-grants').AgentGrant;
  /** Host-issued connection for this ordinary desktop setup conversation. Never supplied by RPC. */
  readonly setupConnection?: { readonly desktopId: string; readonly provider: string; readonly connectionId: string };
  /** Host-issued desktop handoff coordinator marker allowing notes on this desktop to share one import setup session. */
  readonly handoffDesktopId?: string;
  readonly agentAttachment?: { readonly key: string; readonly revision: string };
  readonly agentObject?: { readonly kind: 'note' | 'connection'; readonly id: string };
  readonly conversationId?: string;
  readonly continuedFromSessionId?: string;
  readonly continuedToSessionId?: string;
  /** This session replaces a native conversation whose message history was confirmed missing. */
  readonly historyUnavailable?: boolean;
  readonly continuationPending?: boolean;
  /** A Home handoff stays private until native prompt admission. */
  readonly handoffPending?: boolean;
  /** Durable marker for worker sessions delegated by Super Agent, surviving execution pruning. */
  readonly homeOwned?: boolean;
  /** Recorded Codex thread baseInstructions baseline ('default' or SHA-256 of Home baseInstructions). */
  readonly codexBaseInstructionsBaseline?: string;
  readonly modelSwitch?: import('../session-switch-contract').SessionSwitch;
  readonly paletteId?: import('@dsh-workbench/runtime/internal').NotePaletteId;
  /** Language for newly generated user-facing content; never rewrites history. */
  readonly locale?: string;
  /** Immutable identity of an idempotent session creation request. */
  readonly creationRequestHash?: string;
  /** Explicit task label awaiting durable acceptance by the native session. */
  readonly pendingNativeTitle?: string;
  /** Creation intent retained across native-create retries. */
  readonly initialModelSelection?: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string };
  readonly contextMode?: 'direct' | 'task';
  /** Explicit workspace maintenance sessions have no desktop owner. */
  readonly scope?: 'workspace'
  readonly desktopId?: string
  readonly canvasPosition?: { x: number; y: number } | null
  readonly lastRequestId?: string
  readonly lastRequestAt?: number
  readonly lastUserRequestId?: string
  readonly lastUserRequestAt?: number
  readonly lastTurnStatus?: 'completed' | 'failed'
  readonly lastReplyRequestId?: string
  readonly seenReplyAt?: number
  /** Last host-interrupted turn explicitly dismissed by the user; lives and expires with this session. */
  readonly dismissedHostInterruption?: string;
  readonly lastReplyAt?: number
  readonly lastReplyPreview?: string
  /** Reply whose evidence has already been considered for an automatic topic. */
  readonly conversationTitleCheckedAt?: number
  readonly nativeTitleSource?: 'fallback' | 'provider' | 'user'
  /** Whether the latest reply answers a user-originated input. */
  readonly lastReplyOrigin?: 'user' | 'background'
  readonly hasMessages?: boolean
  readonly archived?: boolean
  readonly ephemeralAuto?: boolean
  readonly id: string
  readonly title?: string
  readonly previousTitles?: string[]
  readonly cwd?: string
  readonly provider?: string
  readonly status?: 'active' | 'paused' | 'completed' | 'failed' | 'unknown'
  readonly noteId?: string
  /** Explicit host-user transfers; retained only to recover original request identities. */
  readonly noteMoves?: readonly { readonly fromNoteId: string; readonly toNoteId: string; readonly fromStateRef: string; readonly toStateRef: string }[]
  /** Native conversation owned by one connection. */
  readonly skillConnectionId?: string
  /** A native child's originating input, captured from its parent for causal tracing. */
  readonly skillConnectionOriginRequestId?: string
  /** Frozen host request address for a native child; later parent input cannot replace it. */
  readonly nativeRequestSource?: { readonly sourceSessionId: string; readonly sourceRequestId: string; readonly workOrigin?: import('../external-actions').WorkOrigin }
  readonly skillRelationRevision?: string
  readonly skillVersion?: string
  readonly parentSessionId?: string
  readonly externalId?: string
  /** Set by session.prepare: the link, relation or run this conversation was opened about. */
  readonly openContext?: { readonly linkFrom?: string; readonly linkTo?: string; readonly connectionId?: string; readonly runId?: string; readonly failureFingerprint?: string }
  /** Immutable creation provenance authored by the Worka host, never by the caller's input. */
  readonly usageOrigin?: 'user' | 'schedule' | 'object-agent' | 'memory' | 'relay' | 'system'
  /** Session provenance. */
  readonly purpose?: 'recommendation' | 'daydream'
  /** Host-selected desktop whose public queries a recommendation may inspect. */
  readonly recommendationDesktopId?: string
  readonly updatedAt: number
}

/** Resident notification identity/status; full report text is read separately. */
export interface NotificationMetadata {
  /** Exact native Home notice confirmed by publication for this occurrence. */
  readonly homeMessage?: import('../home-attention-message').HomeMessageReference;
  /** Host-only quiet delivery receipt; excluded from notification projections and retained with cleared notices. */
  readonly quietDelivery?: true;
  readonly nativeQuestionCallId?: string;
  readonly notificationSessionId?: string;
  readonly sourceTaskId?: string
  readonly sourceSessionId?: string
  readonly sourceConnectionId?: string
  readonly href?: string
  readonly bodyPreview?: string
  readonly kind?: NotificationKind
  readonly occurrenceId?: string
  readonly occurredAt?: number
  readonly summary?: string
  readonly archivedAt?: number
  readonly clearedAt?: number
  readonly key: string
  readonly title?: string
  readonly sourceNoteId?: string
  readonly sourceScheduleId?: string
  readonly sourceExecutionId?: string
  readonly target?: JsonValue
  readonly unread: boolean
  readonly resolved: boolean
  readonly createdAt: number
  readonly updatedAt: number
  readonly readAt?: number
  readonly resolvedAt?: number
}

export interface NotificationRecord extends NotificationMetadata, Record<string, JsonValue | undefined> {
  readonly body: string
}

export interface NotificationInput {
  readonly homeMessage?: import('../home-attention-message').HomeMessageReference;
  readonly nativeQuestionCallId?: string;
  readonly notificationSessionId?: string;
  readonly sourceTaskId?: string
  readonly sourceSessionId?: string
  readonly sourceConnectionId?: string
  readonly href?: string
  readonly kind?: NotificationKind
  readonly occurrenceId?: string
  readonly summary?: string

  readonly key: string
  readonly title?: string
  readonly body: string
  readonly sourceNoteId?: string
  readonly sourceScheduleId?: string
  readonly sourceExecutionId?: string
  readonly target?: JsonValue
  readonly unread?: boolean
  readonly resolved?: boolean
}
