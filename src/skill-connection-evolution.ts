import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { CoreStore } from './core/store';
import type { SkillConnectionInboxItem } from './skill-connection-inbox';
import type { SkillConnectionRegistry } from './skill-connection-model';
import { errorCode } from './execution/receipts';

/**
 * How a connection Agent gets better over time. Its memory goes through the
 * shared event log and nightly organizer (see memory-space.ts).
 * Right after a rule or a member changes, Worka double-checks the script's work.
 */

/** Runs the Agent double-checks after connection.ts or a member's code changes. */
export const SUPERVISED_RUNS = 3;

const reviewKey = (connectionId: string) => `skill-script-review:${connectionId}`;
interface ReviewState { schemaVersion: 1; connectionId: string; fingerprint: string; completedRequestIds: string[]; updatedAt: number }
export interface ScriptReview { fingerprint: string }

/**
 * A script is most likely to go quietly wrong right after it or a member note
 * changes. For the next few runs after such a change, the Agent reviews what
 * the script did, even when it reported success.
 */
export class ScriptSupervision {
  constructor(private readonly core: CoreStore, private readonly registry: Pick<SkillConnectionRegistry, 'get'>) {}

  /** Bind the observation before execution. Only a completed native review consumes it. */
  async supervise(connectionId: string, path: string): Promise<ScriptReview | undefined> {
    const source = await readFile(path, 'utf8');
    const relation = await this.registry.get(connectionId);
    const versions = relation.nodes.map(node => [node.noteId, node.codeVersion ?? null] as const).sort(([a], [b]) => a.localeCompare(b));
    const fingerprint = createHash('sha256').update(JSON.stringify([source, versions])).digest('hex');
    const key = reviewKey(connectionId);
    for (;;) {
      const saved = await this.core.readRecord<ReviewState>('records', key);
      if (saved?.value.fingerprint === fingerprint && Array.isArray(saved.value.completedRequestIds))
        return saved.value.completedRequestIds.length >= SUPERVISED_RUNS ? undefined : { fingerprint };
      try {
        await this.core.writeRecord<ReviewState>('records', key,
          { schemaVersion: 1, connectionId, fingerprint, completedRequestIds: [], updatedAt: Date.now() },
          { expectedRevision: saved?.revision ?? null });
        return { fingerprint };
      } catch (error) { if (errorCode(error) !== 'revision-conflict') throw error; }
    }
  }

  /** Exact native batches use direct reads. Only startup recovery scans historical receipts. */
  private async *reviewItems(connectionId: string, fingerprint: string, requestId?: string) {
    if (requestId === undefined) {
      yield* this.core.scanRecords<SkillConnectionInboxItem>('records', {
        prefix: 'skill-inbox:', filters: [{ field: 'connectionId', value: connectionId }, { field: 'status', value: 'delivered' },
          { field: 'scriptReviewFingerprint', value: fingerprint }],
      });
      return;
    }
    if (!requestId.startsWith('connection-event:')) return;
    const leaderId = requestId.slice('connection-event:'.length);
    const leader = await this.core.readRecord<SkillConnectionInboxItem>('records', `skill-inbox:${leaderId}`);
    if (!leader || leader.value.id !== leaderId || leader.value.connectionId !== connectionId || leader.value.requestId !== requestId) return;
    for (const id of new Set(leader.value.delivery?.inboxIds ?? [leaderId])) {
      const row = id === leaderId ? leader : await this.core.readRecord<SkillConnectionInboxItem>('records', `skill-inbox:${id}`);
      if (row?.value.connectionId === connectionId && row.value.requestId === requestId
        && row.value.status === 'delivered' && row.value.scriptReviewFingerprint === fingerprint) yield row;
    }
  }

  /** Existing inbox → request → native outcome is the receipt; one batch counts once. */
  async reconcile(connectionId: string, requestId?: string): Promise<void> {
    const key = reviewKey(connectionId), state = (await this.core.readRecord<ReviewState>('records', key))?.value;
    if (!state || !Array.isArray(state.completedRequestIds) || state.completedRequestIds.length >= SUPERVISED_RUNS
      || requestId !== undefined && state.completedRequestIds.includes(requestId)) return;
    const completed = new Set(state.completedRequestIds);
    for await (const { value: item } of this.reviewItems(connectionId, state.fingerprint, requestId)) {
      if (!item.scriptSourceTurnId || !item.requestId || !item.sessionId || completed.has(item.requestId)) continue;
      const run = (await this.core.getExecutionMeta(item.requestId))?.value;
      if (run?.kind === 'agent' && run.status === 'completed' && run.connectionId === connectionId && run.sessionId === item.sessionId)
        completed.add(item.requestId);
      if (completed.size >= SUPERVISED_RUNS) break;
    }
    for (;;) {
      const saved = await this.core.readRecord<ReviewState>('records', key);
      if (!saved || saved.value.fingerprint !== state.fingerprint) return;
      const ids = [...new Set([...saved.value.completedRequestIds, ...completed])].slice(0, SUPERVISED_RUNS);
      if (ids.length === saved.value.completedRequestIds.length) return;
      try {
        await this.core.writeRecord('records', key, { ...saved.value, completedRequestIds: ids, updatedAt: Date.now() }, { expectedRevision: saved.revision });
        return;
      } catch (error) { if (errorCode(error) !== 'revision-conflict') throw error; }
    }
  }
}
