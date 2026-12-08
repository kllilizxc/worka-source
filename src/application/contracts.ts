import type { SkillConnectionCause } from '@dsh-workbench/runtime/internal';
import type { JsonValue } from '../core/types';
import type { CodeMutationResult, CodeState } from '../protocol';
export interface Caller { /** Host-verified original human request time; never supplied by an action body. */ userRequestStartedAt?: number; /** Host-only default-work restriction; never RPC or model input. */ workOrigin?: import('../external-actions').WorkOrigin; /** Host-only prerequisite continuation; never RPC input or a peer message. */ prerequisiteParent?: import('../core/types').PrerequisiteParent; /** Host-stamped user origin for the exact admitted scheduled or queued action. */ userOrigin?: boolean; /** Host-captured originating session request. */ originRequestId?: string; /** Host-authored setup summary; never accepted from RPC input. */ initializationSummary?: string; /** Host-resolved saved provider connection; never accepted from operation input. */ providerConnection?: import('@dsh-workbench/runtime/internal').RuntimeCaller['providerConnection']; /** Host-derived peer message provenance, never an RPC authority claim. */ sessionMessage?: import('../session-communication').SessionMessage; /** Host-derived, user-approved note proposal, never supplied by RPC. */ noteMessage?: {sourceNoteId:string; sourceNoteName:string; userApproved:true}; /** Trusted notification provenance, independent of execution authority. */ replyOrigin?: 'user' | 'background'; expectedCodeVersionIsImplicit?: boolean; expectedCodeVersion?: string | null; /** Request-scoped generation language, never a profile setting. */ locale?: string; /** Trusted native tool invocation; never accepted from RPC input. */ toolCallId?: string; scheduleModel?: import('../core/types').ScheduleModel; scheduleId?: string; sessionScope?: 'workspace'; kind: 'user' | 'agent' | 'schedule' | 'action'; sessionId?: string; noteId?: string; skillCause?: SkillConnectionCause; requestId?: string; approve?: (reason: string, toolName?: string) => Promise<boolean>; /** Native effect prompt distinguishes explicit rejection from an unavailable answerer. */ approveEffect?: (reason: string, toolName?: string) => Promise<boolean | 'unavailable'>; /** Browser device that caused the call; recorded only, never authorized. */ device?: string; /** Trial run: intercept writes and deliveries. */ dryRun?: boolean; /** Replay copy: local writes apply, external side effects are refused. */ replay?: boolean; /** Trusted internal source. Never accepted from RPC input. */ commentSource?: { kind: 'comment'; phase: 'plan' | 'execute' | 'reconcile'; batchId: string; assignmentId?: string } }
/** Verified only at the provider invocation boundary; never accepted from an operation input. */
export interface ProviderCaller extends Caller {
  /** The invoked note when the agent's persisted session is directly bound to it. Absent for other callers. */
  readonly controlNoteId?: string;
}
export interface SessionPrepareInput {
  modelSelection?: import('../core/types').ScheduleModel;
  delegationId?: string;
  delegationStateRef?: string;
  canvasPosition?: { x: number; y: number };
  noteId?: string;
  sessionId?: string;
  parentSessionId?: string;
  childId?: string;
  cwd?: string;
}
export interface SessionPrepareResult {
  accepted: true;
  sessionId: string;
  desktopId?: string;
  paletteId?: import('@dsh-workbench/runtime/internal').NotePaletteId;
  noteId?: string;
  parentSessionId?: string;
  childId?: string;
  cwd: string;
  /** Whether this call had to create the native Session. */
  created: boolean;
  /** The previous native history was confirmed missing and this is its linked replacement. */
  historyUnavailable?: boolean;
}
export interface NoteStructureReplacement { sourceVersion: string; codeVersion: string | null; stateRevision: string; state: JsonValue; config?: JsonValue }
export interface CodeEngine {
  withCodeEdit?<T>(noteId: string, editor: string, operation: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  openPreview?(noteId: string, version: string, mode?: "fixture" | "empty", signal?: AbortSignal): Promise<import("../runtime/preview-fixture").PreviewSession | undefined>;
  providerRestoreError?(noteId: string): string | undefined;
  cancelManagedJob?(noteId: string, jobId: string, caller: Caller): Promise<void>;
  canCancelRunningJob?(): boolean;
  enqueueAction?: import('../note-action-dispatch').NoteActionDispatcher['enqueue'];
  replace?(noteId: string, replacement: NoteStructureReplacement, signal?: AbortSignal): Promise<CodeMutationResult>;
  buildCandidate?(noteId: string, sourceDirectory: string, signal?: AbortSignal, previous?: import('../updates/types').CandidateBuild, purpose?: 'update' | 'author', editor?: string): Promise<import('../updates/types').CandidateBuild>;
  commitCandidate?(noteId: string, candidate: import('../updates/types').CandidateBuild, sourceDirectory: string, sourceVersion: string, signal?: AbortSignal, baseSourceHash?: string, authorize?: () => Promise<void>, publicationChecks?: import('../core/types').RecordCommitOptions['checks'], editor?: string, installedSource?: import('../updates/publication-source').InstalledNoteSource): Promise<CodeMutationResult>;
  executeCommand?(noteId: string, name: string, input: JsonValue | undefined, context: import('../resources/commands').CommandContext): Promise<JsonValue>;
  query?(noteId: string, name: string, input: JsonValue, expectedCodeVersion?: string | null, caller?: import('../runtime/types').RuntimeCaller, options?: { signal?: AbortSignal }): Promise<JsonValue>;
  beginClose?(): void;
  get(noteId: string): Promise<CodeState>;
  /** Observed executable failure of the current published version; never inferred from editor/provider state. */
  publishedFailure?(noteId: string): Promise<{ version: string; message: string } | undefined>;
  recoverOutdatedPublications?(): Promise<void>;
  save(noteId: string, files: { path: string; content: string }[], sourceVersion?: string, deleteFiles?: string[], assets?: { path: string; content?: Uint8Array; expectedHash: string | null }[], signal?: AbortSignal, edits?: import('../runtime/source-edits').SourceTextEdit[]): Promise<CodeMutationResult>;
  activate(noteId: string, signal?: AbortSignal, sourceVersion?: string, retire?: import('../updates/capability-retirement').CapabilityRetirement): Promise<CodeMutationResult>;
  /** Restore a retained build and its author source through the validated switch. */
  rollback?(noteId: string, version: string, signal?: AbortSignal): Promise<CodeMutationResult>;
  versions?(noteId: string): Promise<NonNullable<CodeState['versions']>>;
  /** Validate a built candidate on copies of current data without switching. */
  checkCandidate?(noteId: string, candidate: import('../updates/types').CandidateBuild, signal?: AbortSignal): Promise<{ checks: string[] }>;
  /** How a note's compact view fits, for results that show a note without activating code. */
  compactCheck?: import('../runtime/compact-check').CompactChecker;
  /** Explicit activation includes the compact check result. */
  prepareCandidate(noteId: string, sourceVersion: string, signal?: AbortSignal): Promise<CodeMutationResult>;
  activateChecked(noteId: string, signal?: AbortSignal, version?: string, retire?: import('../updates/capability-retirement').CapabilityRetirement): Promise<CodeMutationResult>;
  activatePublished(noteId: string, signal?: AbortSignal, options?: { allowMissingCapabilities?: boolean }): Promise<CodeMutationResult>;
  activateOfficial(noteId: string, templateKey: string, signal?: AbortSignal): Promise<CodeMutationResult>;
  afterImport?(noteId: string, signal?: AbortSignal): Promise<void>;
  buildProgress?(noteId: string): CodeState["progress"];
  cancel?(noteId: string): Promise<CodeMutationResult>;
  invoke(noteId: string, action: string, input: unknown, caller: Caller): Promise<unknown>;
  stop(noteId: string, options?: { preserveView?: boolean }): Promise<void>;
  pause(noteId: string): Promise<void>;
  resume(noteId: string): Promise<void>;
  runtime(noteId: string, method: string, params: Record<string, unknown>, caller?: Caller): Promise<import("../protocol").NoteRuntimeResult>;
  asset(noteId: string, path: string): Promise<string>;
  close(): Promise<void>;
}


/** Application transport port shared by runtime adapters and command callers. */
export type ApplicationDispatch = (method: string, input: Record<string, unknown>, caller?: Caller, signal?: AbortSignal) => Promise<unknown>;
