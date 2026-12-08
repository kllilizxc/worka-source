export interface TrackerSummary {
  serverUrl?: string;
  status: 'error' | 'running';
  totalCount: number;
  activeCount: number;
  archivedCount: number;
  errors: unknown[];
  features: Array<{
    id: string; title: string; summary: string; next: string; archived: false;
    totalPrs: number; mergedPrs: number;
    links: Array<{repo: string; repoName: string}>;
    execution?: {noteId?: string; delegationId?: string};
  }>;
}
/** Shared JS projection accepts the provider's full per-feature view. */
export function compactTrackerState(data: {
  features: Iterable<any>; serverUrl?: string; runtimeError?: string | null; errors?: unknown[];
}): TrackerSummary;
