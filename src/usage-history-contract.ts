/** Every field crossing this boundary has already been projected by its source. */
export interface UsageEvent {
  at: number;
  /** Native session admission time, when `at` is a separately observed activity time. */
  recordedAt?: number;
  kind: string;
  refs?: Record<string, string>;
  facts?: Record<string, string | number | boolean>;
  text?: string;
}

export interface UsageHistoryContext {
  from: number | null;
  cutoff: number;
  includeText: boolean;
  signal: AbortSignal;
  alias(type: string, id: string): string;
  gap(reason: string): void;
  oldestRetainedRun(at: number): void;
  omittedIdleSession?(): void;
  missingSessionHistory?(): void;
  earliestRetainedHostAt?(at: number): void;
}

export interface UsageHistoryOptions { range: 'week' | 'all'; includeText: boolean }

export const usageHistorySources = ['observations', 'executions', 'conversations', 'frontend', 'host', 'attention'] as const;
export type UsageSource = typeof usageHistorySources[number];

export const usageHistoryTextKinds = [
  'message.user',
  'message.assistant',
  'message.background',
  'message.skipped',
  'tool.called',
  'tool.finished',
  'turn.finished',
  'execution.outcome',
  'attention.decision',
  'attention.alert',
  'attention.suggestion.created',
  'attention.suggestion.accepted',
  'attention.suggestion.dismissed',
  'attention.suggestion.rejected',
] as const;
const textKindSet: ReadonlySet<string> = new Set(usageHistoryTextKinds);
export function allowsUsageText(kind: string): boolean {
  return textKindSet.has(kind);
}
export interface UsageSourceSummary {
  count: number;
  first: number | null;
  last: number | null;
  gaps: string[];
  oldestRetainedRun?: number;
  omittedIdleSessions?: number;
  missingSessionHistories?: number;
  earliestRetainedHostAt?: number;
}

/** Export-stage progress is independent of compressed bytes and never contains user text. */
export interface UsageExportProgress {
  source: UsageSource | null;
  completedSources: number;
  sourceEvents: number;
}
export interface UsageExportStatus extends UsageExportProgress {
  state: 'running' | 'completed' | 'failed' | 'cancelled';
}
