import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { HISTORY_READ_CHUNK, isHistoryNotFound } from '../vendor/dsh-session-controller/src/history-source';
import { historicalMessage } from './memory-transcript';
import type { HarnessAdapter } from './harness';
import type { CoreStore } from './core/store';

import { extractSessionUris } from './session-uri-extraction';
export { extractSessionUris } from './session-uri-extraction';

const hash = (uri: string) => createHash('sha256').update(uri).digest();
export interface ReferenceMatch { sessionId: string; matchedCount: number; firstAt: number }

/** Disposable projection of native original messages; rows and progress commit together. */
export class SessionReferences {
  private readonly db: DatabaseSync;
  private readonly lanes = new Map<string, Promise<void>>();
  private readonly abort = new AbortController();
  private dispose?: () => void;
  private backfill?: Promise<void>;
  private backfillPending = false;
  private closing = false;
  get isIdle(): boolean { return !this.backfillPending && this.lanes.size === 0; }
  constructor(dataRoot: string, private readonly core: Pick<CoreStore, 'listSessions'>,
    private readonly native: Pick<HarnessAdapter, 'openDurableHistory' | 'onTurnEnd' | 'logger'>,
    private readonly beforeCommit?: () => void) {
    this.db = new DatabaseSync(resolve(dataRoot, 'session-refs.sqlite'));
    this.db.exec(`CREATE TABLE IF NOT EXISTS refs (uri_hash BLOB NOT NULL, session_id TEXT NOT NULL, first_at INTEGER NOT NULL,
      PRIMARY KEY (uri_hash, session_id)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS refs_session ON refs(session_id);
      CREATE TABLE IF NOT EXISTS cursors (session_id TEXT PRIMARY KEY, after_seq INTEGER NOT NULL) STRICT;`);
  }
  start(): void {
    if (this.dispose || this.closing) return;
    this.dispose = this.native.onTurnEnd(id => { void this.enqueue(id); });
    this.backfillPending = true;
    this.backfill = this.fill().finally(() => { this.backfillPending = false; });
  }
  private async fill(): Promise<void> {
    try {
      for (const session of await this.core.listSessions()) {
        if (this.closing) break;
        await this.enqueue(session.value.id);
        await new Promise<void>(resolve => setImmediate(resolve));
      }
    } catch (error) { if (!this.closing) this.native.logger.warn(`Session reference backfill failed: ${String(error)}`); }
  }
  enqueue(sessionId: string): Promise<void> {
    if (this.closing) return Promise.resolve();
    const previous = this.lanes.get(sessionId) ?? Promise.resolve();
    const next = previous.then(() => this.fold(sessionId)).catch(error => {
      if (!this.closing && !isHistoryNotFound(error)) this.native.logger.warn(`Session reference indexing failed: ${String(error)}`);
    });
    this.lanes.set(sessionId, next);
    void next.then(() => { if (this.lanes.get(sessionId) === next) this.lanes.delete(sessionId); });
    return next;
  }
  async fold(sessionId: string): Promise<void> {
    if (this.closing) return;
    const cursor = this.db.prepare('SELECT after_seq AS afterSeq FROM cursors WHERE session_id = ?').get(sessionId) as { afterSeq: number } | undefined;
    using source = await this.native.openDurableHistory(sessionId, this.abort.signal, cursor?.afterSeq);
    const initial = Number(source.inheritedEventCount) - 1;
    // Cold sources can append synthetic recovery events; only physical rows are durable.
    const through = source.physicalEventCount === undefined ? Number(source.cursor) : source.physicalEventCount - 1;
    if (initial > through) throw new Error('Inherited prefix exceeds durable session history');
    const reset = !!cursor && cursor.afterSeq > through;
    let after = reset ? initial : cursor?.afterSeq ?? initial;
    if (!reset && after >= through) {
      if (!cursor) this.db.prepare('INSERT INTO cursors (session_id, after_seq) VALUES (?, ?)').run(sessionId, after);
      return;
    }
    const entries = new Map<string, { key: Buffer; at: number }>();
    for (let offset = after + 1; offset <= through;) {
      const events = await source.read(offset, Math.min(HISTORY_READ_CHUNK, through + 1 - offset));
      if (!events.length) throw new Error('Empty history page before cursor');
      for (const event of events) {
        const message = historicalMessage(sessionId, event, source.homeTextContext);
        if (message) for (const uri of extractSessionUris(message.text)) {
          const key = hash(uri), hex = key.toString('hex');
          if (!entries.has(hex)) entries.set(hex, { key, at: message.time });
        }
        after = Number(event.seq);
      }
      offset += events.length;
    }
    if (this.closing) return;
    this.db.exec('BEGIN');
    try {
      if (reset) {
        this.db.prepare('DELETE FROM refs WHERE session_id = ?').run(sessionId);
        this.db.prepare('DELETE FROM cursors WHERE session_id = ?').run(sessionId);
      }
      const insert = this.db.prepare('INSERT OR IGNORE INTO refs (uri_hash, session_id, first_at) VALUES (?, ?, ?)');
      for (const { key, at } of entries.values()) insert.run(key, sessionId, at);
      this.beforeCommit?.();
      this.db.prepare('INSERT INTO cursors (session_id, after_seq) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET after_seq=excluded.after_seq').run(sessionId, after);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  lookup(references: string[]): ReferenceMatch[] {
    const unique = [...new Set(references.map(value => extractSessionUris(value)[0]).filter((value): value is string => !!value))];
    if (!unique.length || this.closing) return [];
    const rows = this.db.prepare(`SELECT session_id AS sessionId, count(*) AS matchedCount, min(first_at) AS firstAt FROM refs
      WHERE uri_hash IN (${unique.map(() => '?').join(',')}) GROUP BY session_id`).all(...unique.map(hash));
    return (rows as unknown as ReferenceMatch[]).map(row => ({ ...row }));
  }
  async stop(): Promise<void> {
    if (this.closing) return;
    this.closing = true; this.dispose?.(); this.abort.abort();
    await this.backfill;
    await Promise.allSettled(this.lanes.values());
    this.db.close();
  }
}
