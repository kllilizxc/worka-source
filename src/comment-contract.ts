/** Durable, host-owned facts for spatial comments. Geometry is evidence, never routing authority. */
export type CommentRect = { x: number; y: number; width: number; height: number };
export type CommentPoint = { x: number; y: number };
export type UserMessageRef = { commentId: string; userSeq: number };

export interface CapturedSurface {
  surfaceId: string;
  kind: 'note' | 'canvas' | 'host';
  noteId?: string;
  hostSurface?: string;
  mode?: 'compact' | 'expanded';
  frameGeneration?: string;
  objectRevision?: string;
  stateRef?: string;
  stateRevision?: string;
  viewVersion?: string;
  viewport: { width: number; height: number };
  scroll?: CommentPoint;
  localRect?: CommentRect;
  visibleRects?: CommentRect[];
  normalizedRect?: CommentRect;
  semantic?: {
    anchorId?: string;
    itemId?: string;
    role?: string;
    /** DOM id of the nearest identifiable element, when the note has one. */
    elementId?: string;
    /** CSS selector chain from the note body, e.g. "main > section:nth-of-type(2) > ul > li:nth-of-type(3)". */
    structuralPath?: string;
    /** The nested frame src path observed by the note, not its inaccessible document. */
    frameRoute?: string;
    /** React fiber key harvested from the list row (`key={item.id}`), when the note has no data-worka identity. */
    itemKey?: string;
    /** Structural path of the list container holding the keyed row, used to scope the fiber key lookup. */
    listPath?: string;
    /** Best-effort label of the enclosing view/tab at capture time. */
    pageHint?: string;
    /** Generic data-*-id attribute harvested from the nearest identifiable ancestor. */
    dataAttr?: string;
    dataValue?: string;
  };
  text?: { exact: string; prefix?: string; suffix?: string; method: 'selection' | 'region-intersection'; truncated: boolean };
  capture: 'complete' | 'partial' | 'unavailable';
  missing?: string[];
}

export interface CommentContextV1 {
  schemaVersion: 1;
  capturedAt: number;
  desktopId: string;
  selection: {
    kind: 'point' | 'rect';
    screenRect: CommentRect;
    canvasRect?: CommentRect;
    camera?: { x: number; y: number; scale: number };
  };
  surfaces: CapturedSurface[];
  relatedSessionIds: string[];
  relatedRunIds: string[];
  record?: { source: import('./record-resolver').RecordAddress; owner?: import('./record-resolver').RecordAddress; path?: import('./record-resolver').RecordPathStep[]; ownerCount: number };
  preview?: { candidateKey: string; commits: string[]; route: string; candidateRoute: string; elementAccess: 'cross-origin' };
  image?: import('./comment-image-contract').CommentImageRef;
  capture: 'complete' | 'partial' | 'unavailable';
  missing: string[];
}

export interface UserCommentMessage {
  id: string;
  userSeq: number;
  body: string;
  submittedAt: number;
  input: { kind: 'text' };
  context: CommentContextV1;
  /** Hash of client-owned body and context. The server timestamp and sequence are excluded. */
  clientHash: string;
}

export interface AgentCommentMessage {
  id: string;
  body: string;
  createdAt: number;
  source: { batchId: string; assignmentId?: string; runId?: string };
  covers: UserMessageRef[];
  interactionId?: string;
  sessionId?: string;
  outcome?: CommentReportEntry['outcome'];
}

export interface CommentThreadV1 {
  schemaVersion: 1;
  id: string;
  desktopId: string;
  createdAt: number;
  latestUserSeq: number;
  userMessages: UserCommentMessage[];
  agentMessages: AgentCommentMessage[];
  display: { dismissed: boolean; readThroughMessageId?: string };
}

export type CommentStatus = 'pending' | 'working' | 'needs-user' | 'settled' | 'blocked';
export interface CommentSummary {
  id: string;
  desktopId: string;
  revision: string;
  createdAt: number;
  latestUserSeq: number;
  latestText: string;
  anchor: CommentContextV1['selection'];
  surfaces: Array<Pick<CapturedSurface, 'kind' | 'noteId' | 'hostSurface' | 'mode' | 'surfaceId' | 'semantic' | 'text' | 'normalizedRect' | 'capture'>>;
  dismissed: boolean;
  unread: boolean;
  status: CommentStatus;
}

export type ExecutionTarget =
  | { kind: 'note-conversation'; noteId: string }
  | { kind: 'existing-session'; sessionId: string }
  | { kind: 'desktop-conversation'; desktopId: string };
export interface PlannedGroup {
  id: string;
  sources: UserMessageRef[];
  reason: string;
  decision:
    | { kind: 'dispatch'; target: ExecutionTarget; instruction: string; doneWhen: string }
    | { kind: 'defer'; wake: { kind: 'time'; at: number } | { kind: 'run'; runIds: string[]; recheckAt: number } | { kind: 'interaction'; interactionIds: string[]; recheckAt: number } }
    | { kind: 'reply'; needsUser: boolean; replies: Array<{ commentId: string; text: string }> };
}
export interface CommentPlan {
  schemaVersion: 1;
  mode: 'plan';
  batchId: string;
  planId: string;
  groups: PlannedGroup[];
}
export interface CommentReportEntry {
  commentId: string;
  userSeqs: number[];
  outcome: 'applied' | 'answered' | 'needs-user' | 'blocked';
  text: string;
  evidence: Array<{ kind: 'state' | 'code' | 'run' | 'answer'; ref: string; revision?: string; summary?: string }>;
}
export interface CommentReport {
  assignmentId: string;
  reportId: string;
  reportNonce: string;
  entries: CommentReportEntry[];
}
export interface CommentReconcilePlan {
  schemaVersion: 1;
  mode: 'reconcile';
  batchId: string;
  planId: string;
  assignmentId: string;
  entries: CommentReportEntry[];
}
export type CommentPlanCommit = CommentPlan | CommentReconcilePlan;

export interface CommentAssignment {
  id: string;
  groupId: string;
  sourceRefs: UserMessageRef[];
  requestId: string;
  target: ExecutionTarget;
  sessionId?: string;
  noteId?: string;
  frozenSend?: { content: string; desktopId: string; sessionId: string; noteId?: string };
  runId?: string;
  reportNonce: string;
  deliveryState: 'planned' | 'prepared' | 'accepted' | 'ambiguous' | 'failed';
  report?: CommentReport;
  reportHash?: string;
  reconciled?: boolean;
}
export interface CommentBatchV1 {
  schemaVersion: 1;
  id: string;
  desktopId: string;
  inputRefs: UserMessageRef[];
  inputSnapshot: Array<UserCommentMessage & { commentId: string }>;
  plannerRequestId: string;
  plannerSessionId: string;
  status: 'planning' | 'accepted' | 'blocked';
  acceptedPlan?: CommentPlanCommit;
  acceptedPlanHash?: string;
  assignments: CommentAssignment[];
  wakeGeneration: number;
  createdAt: number;
  attempts: number;
  blockedReason?: string;
  reconcileOf?: string;
  continuationOf?: string[];
  wokenAt?: number;
}

export interface CommentPlannerV1 {
  schemaVersion: 1;
  desktopId: string;
  plannerSessionId: string;
  desktopSessionId: string;
  wakeGeneration: number;
  wakeAt?: number;
}
