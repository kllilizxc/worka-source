import { appendFile, mkdir, rename, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parsePerfJankBatch, type PerfJankEvent, type PerfJankRecord } from './perf-jank-contract';

export const PERF_JANK_LOG_NAME = 'perf-jank.jsonl';
export const PERF_JANK_ROTATED_NAME = 'perf-jank.1.jsonl';
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;

export class PerfJankLog {
  readonly path: string;
  readonly rotatedPath: string;
  private queue: Promise<void> = Promise.resolve();

  constructor(dataRoot: string, private readonly maxBytes = DEFAULT_MAX_BYTES) {
    this.path = resolve(dataRoot, PERF_JANK_LOG_NAME);
    this.rotatedPath = resolve(dataRoot, PERF_JANK_ROTATED_NAME);
  }

  record(input: unknown, remote: boolean): Promise<boolean> {
    const events = parsePerfJankBatch(input);
    if (!events) return Promise.resolve(false);
    return this.append(events, remote).then(() => true);
  }

  append(events: readonly PerfJankEvent[], remote: boolean): Promise<void> {
    if (!events.length) return Promise.resolve();
    const lines = events.map(event => {
      const record: PerfJankRecord = { at: new Date(event.ts).toISOString(), remote, ...event };
      return JSON.stringify(record);
    }).join('\n') + '\n';
    const bytes = Buffer.byteLength(lines, 'utf8');
    const task = this.queue.then(() => this.writeChunk(lines, bytes));
    // Keep the write queue alive even if one write fails (e.g. transient disk full).
    this.queue = task.catch(() => {});
    return task;
  }

  private async writeChunk(chunk: string, chunkBytes: number): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const currentSize = await stat(this.path).then(info => info.size, () => 0);
    if (currentSize > 0 && currentSize + chunkBytes > this.maxBytes) {
      await rename(this.path, this.rotatedPath).catch(() => {});
    }
    await appendFile(this.path, chunk, { encoding: 'utf8', mode: 0o600 });
  }
}
