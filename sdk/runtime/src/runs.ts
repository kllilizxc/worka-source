/**
 * Run narration shared by the host, the browser and note authors.
 *
 * A run is one execution row. Every run carries an append-only list of
 * events, each a single plain sentence for people plus optional evidence for
 * tools. Six stages make up the narrative; `decide` and `next` may be absent.
 */
export type RunStage = 'trigger' | 'read' | 'decide' | 'act' | 'outcome' | 'next';
export type RunActor = 'engine' | 'scheduler' | 'host' | 'action' | 'model' | 'user' | 'daydream';
export type RunRepairability = 'retryable' | 'diagnose' | 'manual';

export interface RunEvidence {
  state?: { noteId: string; stateRef: string; revision: string; path?: string };
  execution?: { id: string };
  session?: { id: string; messageId?: string };
  connection?: { id: string; version: string };
  file?: { path: string; sha256: string };
  error?: { name: string; message: string; code?: string; status?: number; stage?: string; fingerprint?: string; repairable?: RunRepairability };
  dryRun?: { wouldWrite: Array<{ stateRef: string; path?: string }>; wouldDeliver: Array<{ connectionId: string; action: string }>; stoppedAt?: string };
  /** Present on events synthesized from history by the backfill script. */
  backfilled?: true;
}

export interface RunEventOrigin { device?: string; sessionId?: string }

export interface RunEvent {
  runId: string;
  seq: number;
  stage: RunStage;
  actor: RunActor;
  /** One plain sentence, at most 280 code points. */
  text: string;
  evidence?: RunEvidence;
  at: number;
  origin?: RunEventOrigin;
}

/** An event before the store assigns its sequence number. */
export type RunEventDraft = Omit<RunEvent, 'seq' | 'at' | 'runId'> & { at?: number };

export const RUN_STAGES: readonly RunStage[] = ['trigger', 'read', 'decide', 'act', 'outcome', 'next'];
export const RUN_TEXT_LIMIT = 280;

/** Clamp user-facing narration to 280 code points, marking the cut. */
export function runText(value: string): string {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  const points = [...text];
  return points.length <= RUN_TEXT_LIMIT ? text : points.slice(0, RUN_TEXT_LIMIT - 1).join('') + '…';
}

/** A run is one of these terminal kinds once an outcome event has been written. */
export const RUN_TERMINAL_STATUSES = ['completed', 'failed', 'cancelled', 'ambiguous', 'needs-input', 'unknown'] as const;
export type RunTerminalStatus = typeof RUN_TERMINAL_STATUSES[number];
export function isRunTerminal(status: string): status is RunTerminalStatus {
  return (RUN_TERMINAL_STATUSES as readonly string[]).includes(status);
}

export interface RunSummary {
  id: string;
  kind: string;
  status: string;
  noteId?: string;
  connectionId?: string;
  startedAt: number;
  finishedAt?: number;
  /** Text of the trigger event, or a derived fallback. */
  title: string;
  /** Text of the latest outcome event, when finished. */
  outcome?: string;
}

/** Derived failure card; not stored. */
export interface FailureGroup {
  fingerprint: string;
  count: number;
  firstAt: number;
  lastAt: number;
  latestRunId: string;
  repairable: RunRepairability;
  /** Plain sentence from the latest outcome event. */
  text: string;
  noteId?: string;
  connectionId?: string;
  status: string;
  ignoredUntil?: number;
  /** Only with includeResolved: archived, or closed by a later success. */
  resolved?: boolean;
  /** Closed because the same work later succeeded (as opposed to archived). */
  recovered?: boolean;
}

/** Derived text for stages the model did not write. */
export function derivedStageText(stage: 'decide' | 'next', context: { action?: string; status?: string; repairable?: RunRepairability }): string {
  if (stage === 'decide') return context.action ? `调用接收动作 ${context.action}` : '按约定处理';
  if (context.status === 'completed') return '未记录下一步';
  if (context.repairable === 'retryable') return '可以直接重试';
  if (context.repairable === 'manual') return '需要你手动处理后再重试';
  if (context.status && isRunTerminal(context.status)) return '可以让 Agent 看看原因';
  return '等待运行结束';
}
