/** Transient observations, never a persisted installation or completion receipt. */
export interface AppUpdateProgress {
  stage: 'checking' | 'downloading' | 'verifying' | 'preparing';
  /** Percentage of downloaded bytes only, not of the complete installation. */
  percent?: number;
}

export function progressPercent(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? value : undefined;
}

/** Accept native download-progress events and the custom updater's phase events. */
export function readDownloadProgress(event: unknown): AppUpdateProgress | undefined {
  if (!event || typeof event !== 'object') return;
  const value = event as Record<string, unknown>;
  const stage = value.stage ?? 'downloading';
  if (stage === 'verifying' || stage === 'preparing') return { stage };
  if (stage !== 'downloading') return;
  const { transferred, total } = value;
  const percent = typeof transferred === 'number' && Number.isFinite(transferred) && transferred >= 0
    && typeof total === 'number' && Number.isFinite(total) && total > 0 && transferred <= total
    ? transferred / total * 100 : progressPercent(value.percent);
  return percent === undefined ? undefined : { stage, percent };
}
