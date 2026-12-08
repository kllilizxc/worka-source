import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { PERF_JANK_LOG_NAME, PERF_JANK_ROTATED_NAME } from '../src/perf-jank';
import type { PerfJankRecord } from '../src/perf-jank-contract';

export interface PerfJankHotspot {
  key: string;
  source: PerfJankRecord['source'];
  context: string;
  cause: string;
  count: number;
  droppedFrames: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

export interface PerfJankSummary {
  total: number;
  droppedFrames: number;
  from?: string;
  to?: string;
  byClient: Record<string, number>;
  bySource: Record<string, number>;
  refreshRates: Record<string, number>;
  hotspots: PerfJankHotspot[];
  worst: PerfJankRecord[];
}

function percentile(sorted: readonly number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return Math.round(sorted[idx]! * 10) / 10;
}

function describeContext(record: PerfJankRecord): string {
  if (record.activeMotions?.length) return record.activeMotions.join('+');
  if (record.interaction && record.interaction !== 'none') {
    return `${record.interaction}@${record.target ?? 'other'}`;
  }
  return record.target ? `idle@${record.target}` : 'idle';
}

function describeCause(record: PerfJankRecord): string {
  if (record.source === 'loaf') {
    const topScript = record.scripts?.[0];
    const layoutHeavy = (record.styleLayoutMs ?? 0) >= record.durationMs * 0.4;
    if (layoutHeavy) {
      return topScript ? `style+layout (${topScript.source} ${topScript.invoker})` : 'style+layout';
    }
    if (topScript) return `js (${topScript.source} ${topScript.invoker})`;
    return 'main-thread';
  }
  if (record.source === 'worker') {
    const heavyEvent = [...(record.workerEvents ?? [])]
      .sort((a, b) => (b.ms ?? 0) - (a.ms ?? 0))[0];
    if (heavyEvent && ((heavyEvent.ms ?? 0) >= 6 || heavyEvent.kind === 'backdrop' || heavyEvent.kind === 'detail')) {
      return `worker:${heavyEvent.kind}${heavyEvent.detail ? `(${heavyEvent.detail})` : ''}`;
    }
    if ((record.blockingMs ?? 0) >= record.durationMs * 0.4) return 'worker:cpu';
    return 'worker:gpu-or-vsync-stall';
  }
  return record.client === 'ios' ? 'ios-raf' : 'sub-loaf-raf';
}

export function summarizePerfJank(records: readonly PerfJankRecord[], top = 15): PerfJankSummary {
  const byClient: Record<string, number> = {};
  const bySource: Record<string, number> = {};
  const refreshRates: Record<string, number> = {};
  const groups = new Map<string, {
    source: PerfJankRecord['source'];
    context: string;
    cause: string;
    durations: number[];
    droppedFrames: number;
  }>();

  let droppedFrames = 0;
  let minTs = Infinity;
  let maxTs = -Infinity;

  for (const record of records) {
    byClient[record.client] = (byClient[record.client] ?? 0) + 1;
    bySource[record.source] = (bySource[record.source] ?? 0) + 1;
    if (record.refreshHz) {
      const hzKey = `${record.refreshHz}Hz`;
      refreshRates[hzKey] = (refreshRates[hzKey] ?? 0) + 1;
    }
    const dropped = record.droppedFrames ?? 1;
    droppedFrames += dropped;
    if (record.ts < minTs) minTs = record.ts;
    if (record.ts > maxTs) maxTs = record.ts;

    const context = describeContext(record);
    const cause = describeCause(record);
    const key = `${record.source} | ${context} | ${cause}`;
    let group = groups.get(key);
    if (!group) {
      group = { source: record.source, context, cause, durations: [], droppedFrames: 0 };
      groups.set(key, group);
    }
    group.durations.push(record.durationMs);
    group.droppedFrames += dropped;
  }

  const hotspots: PerfJankHotspot[] = [...groups.entries()]
    .map(([key, group]) => {
      const sorted = [...group.durations].sort((a, b) => a - b);
      return {
        key,
        source: group.source,
        context: group.context,
        cause: group.cause,
        count: sorted.length,
        droppedFrames: group.droppedFrames,
        p50Ms: percentile(sorted, 0.5),
        p95Ms: percentile(sorted, 0.95),
        maxMs: sorted[sorted.length - 1] ?? 0,
      };
    })
    .sort((a, b) => b.droppedFrames - a.droppedFrames || b.maxMs - a.maxMs)
    .slice(0, top);

  const worst = [...records]
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, 5);

  return {
    total: records.length,
    droppedFrames,
    ...(Number.isFinite(minTs) ? { from: new Date(minTs).toISOString() } : {}),
    ...(Number.isFinite(maxTs) ? { to: new Date(maxTs).toISOString() } : {}),
    byClient,
    bySource,
    refreshRates,
    hotspots,
    worst,
  };
}

export function parseSinceMs(raw: string): number | undefined {
  const match = /^(\d+)([mhd])$/i.exec(raw.trim());
  if (!match) return undefined;
  const amount = Number(match[1]);
  const unit = match[2]!.toLowerCase();
  const multiplier = unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
  return amount * multiplier;
}

export function parseJsonlRecords(text: string): PerfJankRecord[] {
  const out: PerfJankRecord[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as PerfJankRecord;
      if (parsed && typeof parsed.ts === 'number' && typeof parsed.durationMs === 'number' && typeof parsed.source === 'string') {
        out.push(parsed);
      }
    } catch {
      // Ignore partial or malformed lines.
    }
  }
  return out;
}

async function discoverLogPath(explicit?: string): Promise<{ path?: string; checked: string[] }> {
  if (explicit) {
    const resolved = resolve(explicit);
    const asFile = resolved.endsWith('.jsonl') ? resolved : resolve(resolved, PERF_JANK_LOG_NAME);
    return { path: existsSync(asFile) ? asFile : undefined, checked: [asFile] };
  }
  const home = homedir();
  const candidates = [
    ...(process.env.WORKA_DATA_ROOT ? [resolve(process.env.WORKA_DATA_ROOT, PERF_JANK_LOG_NAME)] : []),
    resolve(home, 'Library/Application Support/Worka/dsh/workbench', PERF_JANK_LOG_NAME),
    resolve(process.cwd(), 'apps/desktop/.development/dsh/workbench', PERF_JANK_LOG_NAME),
    resolve(process.cwd(), '.workbench', PERF_JANK_LOG_NAME),
  ];
  const existing: Array<{ path: string; mtimeMs: number }> = [];
  for (const candidate of candidates) {
    try {
      const info = await stat(candidate);
      if (info.isFile()) existing.push({ path: candidate, mtimeMs: info.mtimeMs });
    } catch {}
  }
  existing.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { path: existing[0]?.path, checked: candidates };
}

async function main() {
  const args = process.argv.slice(2);
  let targetArg: string | undefined;
  let sinceMs: number | undefined;
  let top = 15;
  let asJson = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json') asJson = true;
    else if (arg === '--since' && args[i + 1]) {
      sinceMs = parseSinceMs(args[++i]!);
      if (sinceMs === undefined) {
        console.error('Invalid --since value (use e.g. 30m, 24h, 7d)');
        process.exit(2);
      }
    } else if (arg === '--top' && args[i + 1]) {
      top = Math.max(1, Number(args[++i]) || 15);
    } else if (!arg.startsWith('-')) {
      targetArg = arg;
    }
  }

  const found = await discoverLogPath(targetArg);
  if (!found.path) {
    console.log('No perf-jank.jsonl found yet. Checked:');
    for (const candidate of found.checked) console.log(`  - ${candidate}`);
    return;
  }

  const rotated = resolve(dirname(found.path), PERF_JANK_ROTATED_NAME);
  const rawChunks: string[] = [];
  if (existsSync(rotated)) rawChunks.push(await readFile(rotated, 'utf8'));
  rawChunks.push(await readFile(found.path, 'utf8'));

  let records = parseJsonlRecords(rawChunks.join('\n'));
  if (sinceMs !== undefined) {
    const cutoff = Date.now() - sinceMs;
    records = records.filter(row => row.ts >= cutoff);
  }

  const summary = summarizePerfJank(records, top);
  if (asJson) {
    console.log(JSON.stringify({ file: found.path, ...summary }, null, 2));
    return;
  }

  console.log(`Log: ${found.path}`);
  console.log(`Events: ${summary.total}  Dropped frames (est): ${summary.droppedFrames}`);
  if (summary.from && summary.to) console.log(`Range:  ${summary.from} -> ${summary.to}`);
  console.log(`Client: ${JSON.stringify(summary.byClient)}  Source: ${JSON.stringify(summary.bySource)}  Refresh: ${JSON.stringify(summary.refreshRates)}`);

  if (!summary.hotspots.length) {
    console.log('\nNo frame drops recorded in the selected range.');
    return;
  }

  console.log('\nTop hotspots (sorted by estimated dropped frames):');
  for (const [index, row] of summary.hotspots.entries()) {
    console.log(
      `${String(index + 1).padStart(2)}. [${row.source}] ${row.context} -> ${row.cause}\n` +
      `    count=${row.count}  dropped=${row.droppedFrames}  p50=${row.p50Ms}ms  p95=${row.p95Ms}ms  max=${row.maxMs}ms`,
    );
  }

  console.log('\nWorst individual frames:');
  for (const sample of summary.worst) {
    const parts = [
      sample.at,
      `[${sample.client}/${sample.source}]`,
      `${sample.durationMs}ms`,
      sample.blockingMs !== undefined ? `cpu/block=${sample.blockingMs}ms` : '',
      sample.styleLayoutMs !== undefined ? `layout=${sample.styleLayoutMs}ms` : '',
      `ctx=${describeContext(sample)}`,
      `cause=${describeCause(sample)}`,
    ].filter(Boolean);
    console.log(`  - ${parts.join('  ')}`);
  }
}

if (import.meta.main) {
  await main();
}
