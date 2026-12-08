import { readFile } from 'node:fs/promises';
import { isExecutionEfficiency } from '../src/execution-efficiency';

/** Consume local exports of run.list/run.get; never contact a host or model. */
export function efficiencyReport(runs: readonly Record<string, any>[]) {
  const turns = new Map<string, Record<string, any>>();
  const unknown: string[] = [];
  for (const run of runs) {
    if (!isExecutionEfficiency(run.efficiency) || typeof run.sessionId !== 'string') { unknown.push(String(run.id)); continue; }
    const key = JSON.stringify([run.sessionId, run.efficiency.turn]);
    const previous = turns.get(key);
    const requestIds = [...new Set([...(previous?.requestIds ?? []), run.id])];
    if (previous && previous.streamAttempts > run.efficiency.streamAttempts) { previous.requestIds = requestIds; continue; }
    turns.set(key, { sessionId: run.sessionId, requestIds, modelSelection: run.modelSelection ?? null,
      status: run.status, ...run.efficiency });
  }
  const rows = [...turns.values()];
  const starts = runs.map(run => Date.parse(run.startedAt));
  const ends = runs.map(run => Date.parse(run.finishedAt));
  const completeTiming = runs.length > 0 && starts.every(Number.isFinite) && ends.every(Number.isFinite);
  const totals: Record<string, number> = {};
  for (const key of ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']) {
    const values = rows.map(row => row.usage?.[key]);
    if (values.length && values.every(value => Number.isSafeInteger(value))) totals[key] = values.reduce((sum, value) => sum + value, 0);
  }
  return { task: { requestCount: runs.length, measuredTurns: rows.length,
      wallClockMs: completeTiming ? Math.max(...ends) - Math.min(...starts) : null,
      usageStatus: unknown.length || rows.some(row => row.usageStatus !== 'complete') ? 'incomplete' : rows.length ? 'complete' : 'unknown',
      reportedUsage: totals }, scope: 'native turns, deduplicated by sessionId + turn',
    limitations: ['The supplied runs must cover the entire task, including followups and retries.',
      'Context sizes measure newly assembled Worka sections, not total model input.',
      'Stream attempts are DSH calls; a provider may perform multiple model steps internally.',
      'Partial usage is only the reported portion; absent usage is unknown, not zero.',
      'Title generation and other auxiliary calls outside the task turn are not included.'],
    unknownRequestIds: [...new Set(unknown)], turns: rows };
}

if (import.meta.main) {
  const path = process.argv[2];
  if (!path) throw new Error('Usage: bun scripts/report-efficiency.ts <local-run-export.json>');
  const input = JSON.parse(await readFile(path, 'utf8'));
  const runs = Array.isArray(input) ? input : Array.isArray(input.items) ? input.items : [input];
  console.log(JSON.stringify(efficiencyReport(runs), null, 2));
}
