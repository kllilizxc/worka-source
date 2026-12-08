/** Run with Node 24+. Consume and verify the entire gzip before publishing a timeline. */
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { allowsUsageText, usageHistorySources, type UsageSource } from '../src/usage-history-contract.ts';
import { triageUsageHistory } from './usage-history-triage.ts';

interface Options {
  validate?: boolean;
  triage?: boolean;
  ref?: string;
  write(line: string): Promise<void> | void;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function scalarMap(value: unknown, stringsOnly: boolean): value is Record<string, string | number | boolean> {
  return object(value) && Object.values(value).every(v =>
    typeof v === 'string' || !stringsOnly && (typeof v === 'boolean' || Number.isFinite(v)));
}
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export async function readUsageHistory(path: string, options: Options) {
  const counts = new Map(usageHistorySources.map(s => [s, { count: 0, first: null as number | null, last: null as number | null }]));
  // An empty SQLite filename creates a private, temporary disk database, removed on close.
  const db = options.validate ? undefined : new DatabaseSync('');
  try {
    db?.exec('CREATE TABLE timeline (at INTEGER, source INTEGER, owner TEXT, seq INTEGER, attentionKind TEXT, line TEXT); BEGIN');
    const insert = db?.prepare('INSERT INTO timeline VALUES (?,?,?,?,?,?)');
    let lineNo = 0, lastSource = -1;
    let header: { from: number | null; cutoff: number; includeText: boolean } | undefined;
    let summary: Record<string, unknown> | undefined;
    await pipeline(createReadStream(path), createGunzip(), async input => {
      const lines = createInterface({ input, crlfDelay: Infinity });
      try {
        for await (const line of lines) {
          lineNo++;
          let row: unknown;
          try { row = JSON.parse(line); } catch { throw new Error(`Invalid JSON at line ${lineNo}`); }
          check(object(row) && !summary, `Unexpected row at line ${lineNo}`);
          if (!header) {
            check(row.type === 'header' && row.format === 'worka-usage-history' && row.version === 6, 'Expected a Worka usage history v6 header');
            check(typeof row.includeText === 'boolean' && Number.isSafeInteger(row.cutoff) && (row.cutoff as number) > 0, 'Invalid cutoff or text setting');
            const cutoff = row.cutoff as number;
            check(row.range === 'all' && row.from === null || row.range === 'week' && row.from === cutoff - 7 * 24 * 60 * 60 * 1000, 'Invalid time range');
            header = { from: row.from as number | null, cutoff, includeText: row.includeText };
            continue;
          }
          if (row.type === 'summary') {
            const sources = row.sources;
            check(object(sources) && Object.keys(sources).length === counts.size, 'Invalid summary sources');
            for (const [source, stats] of counts) {
              const reported = sources[source];
              check(object(reported) && reported.count === stats.count && reported.first === stats.first && reported.last === stats.last
                && Array.isArray(reported.gaps) && reported.gaps.every(reason => typeof reason === 'string')
                && (reported.omittedIdleSessions === undefined || source === 'conversations'
                  && typeof reported.omittedIdleSessions === 'number' && Number.isSafeInteger(reported.omittedIdleSessions) && reported.omittedIdleSessions >= 0)
                && (reported.missingSessionHistories === undefined || source === 'conversations'
                  && typeof reported.missingSessionHistories === 'number' && Number.isSafeInteger(reported.missingSessionHistories) && reported.missingSessionHistories >= 0)
                && (reported.earliestRetainedHostAt === undefined || source === 'host'
                  && typeof reported.earliestRetainedHostAt === 'number' && Number.isSafeInteger(reported.earliestRetainedHostAt)
                  && reported.earliestRetainedHostAt >= 0 && reported.earliestRetainedHostAt < header!.cutoff),
                `Invalid summary for ${source}`);
            }
            summary = row;
            continue;
          }
          const source = row.source as UsageSource, index = usageHistorySources.indexOf(source);
          check(row.type === 'event' && index >= 0 && index >= lastSource && typeof row.kind === 'string' && !!row.kind, `Invalid event at line ${lineNo}`);
          lastSource = index;
          const at = row.at;
          check(typeof at === 'number' && Number.isSafeInteger(at) && (header.from === null || at >= header.from) && at < header.cutoff, `Event outside selected range at line ${lineNo}`);
          check(row.recordedAt === undefined || typeof row.recordedAt === 'number' && Number.isSafeInteger(row.recordedAt) && row.recordedAt >= at && row.recordedAt < header.cutoff, `Invalid recording time at line ${lineNo}`);
          check((row.refs === undefined || scalarMap(row.refs, true)) && (row.facts === undefined || scalarMap(row.facts, false)), `Invalid event data at line ${lineNo}`);
          check(row.text === undefined || header.includeText && allowsUsageText(row.kind) && typeof row.text === 'string', `Unexpected text at line ${lineNo}`);
          const stats = counts.get(source)!;
          stats.count++;
          stats.first = stats.first === null ? at : Math.min(at, stats.first);
          stats.last = stats.last === null ? at : Math.max(at, stats.last);
          if (insert && (!options.ref || Object.values(row.refs ?? {}).includes(options.ref))) {
            const owner = row.refs?.session ?? row.refs?.execution;
            const seq = row.facts?.seq;
            insert.run(at, index, typeof owner === 'string' ? owner : '', typeof seq === 'number' ? seq : null,
              source === 'attention' ? row.kind : '', line);
          }
        }
      } finally { lines.close(); }
    });
    check(header && summary, 'Incomplete archive: header or terminal summary missing');
    db?.exec('COMMIT');
    if (db && options.triage) {
      function* timeline() {
        for (const { line } of db!.prepare('SELECT line FROM timeline ORDER BY at, source, owner, seq, attentionKind, rowid').iterate()) {
          yield JSON.parse(line as string);
        }
      }
      return { ...summary, triage: triageUsageHistory(timeline(), header.cutoff) };
    }
    if (db) {
      for (const { line } of db.prepare('SELECT line FROM timeline ORDER BY at, source, owner, seq, attentionKind, rowid').iterate()) {
        await options.write(line as string);
      }
    }
    return summary;
  } finally { db?.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [file, flag, alias, ...rest] = process.argv.slice(2);
    const flags: Record<string, string> = { '--desktop': 'desktop-', '--note': 'note-', '--run': 'execution-' };
    check(file && !file.startsWith('-') && !rest.length && (
      !flag && !alias || (flag === '--validate' || flag === '--triage') && !alias || flag && Object.hasOwn(flags, flag) && alias?.startsWith(flags[flag]!)
    ), 'Usage: node scripts/usage-history-read.ts FILE [--validate | --triage | --desktop ALIAS | --note ALIAS | --run ALIAS]');
    const summary = await readUsageHistory(file, { validate: flag === '--validate', triage: flag === '--triage', ref: alias,
      write: async line => { if (!process.stdout.write(line + '\n')) await once(process.stdout, 'drain'); } });
    (flag === '--validate' || flag === '--triage' ? process.stdout : process.stderr).write(JSON.stringify(summary) + '\n');
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Could not read archive');
    process.exitCode = 1;
  }
}
