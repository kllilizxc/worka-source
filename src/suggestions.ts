import { randomUUID } from 'node:crypto';
import type { CoreStore } from './core/store';
import {
  validNextStepCommand,
  type NextStepCandidate,
  type NextStepScope,
  type NextStepSubmission,
} from './next-step-contract';
import { dependencyKey } from './core/query-dependencies';
import { HomeAttentionLog } from './home-attention-log';

type BoundScope = NextStepScope & { sessionId: string };

export const SUGGESTION_QUEUE_PREFIX = 'suggestion:queue:';
export const QUEUED_IDEA_ID_PREFIX = 'suggestion:queue:';
export const MAX_QUEUE_IGNORES = 3;
export const MAX_QUEUE_ITEMS = 24;
const MAX_RETIRED_QUEUE_ITEMS = 32;
export const QUEUE_SCOPE_COOLDOWN_MS = 4 * 60 * 60_000;

export type SuggestionRejectionReason = 'invalid' | 'unavailable' | 'scope';
export interface SuggestionRecord {
  id: string;
  desktopId: string;
  sessionId: string;
  replyRequestId: string;
  command: string;
  token: string;
  status: 'open' | 'accepted' | 'dismissed' | 'rejected';
  noteId?: string;
  sourceLabel?: string;
  /** Retained only for tolerating historical persisted rows. */
  factFingerprint?: string;
  rejectionReason?: SuggestionRejectionReason;
  submission?: NextStepSubmission;
}

export interface QueuedIdea {
  id: string;
  command: string;
  token: string;
  noteId?: string;
  ignores: number;
  createdAt: number;
  shownAt?: number;
}

export interface QueuedIdeaInput {
  id?: string;
  noteId?: string;
  command: string;
}

interface SuggestionQueueRecord {
  items: QueuedIdea[];
  cooldownUntil?: Record<string, number>;
}

/** A proven candidate/scope rejection, distinct from an unavailable store or receipt. */
export class NextStepClaimRejected extends Error {}

export const isQueuedSuggestionId = (id: string): boolean => id.startsWith(QUEUED_IDEA_ID_PREFIX);

const queueRecordKey = (desktopId: string) => `${SUGGESTION_QUEUE_PREFIX}${desktopId}`;
const scopeBucketKey = (noteId?: string) => noteId ?? '';
const ideaSignature = (noteId: string | undefined, command: string) =>
  `${noteId ?? ''}\0${command.trim().replace(/\s+/gu, ' ').toLocaleLowerCase()}`;

const isCurrentRecord = (row: Partial<SuggestionRecord>): row is SuggestionRecord =>
  typeof row.id === 'string' && typeof row.desktopId === 'string' && typeof row.sessionId === 'string'
  && typeof row.replyRequestId === 'string' && !!row.replyRequestId && typeof row.token === 'string' && !!row.token
  && validNextStepCommand(row.command) && (row.status === 'open' || row.status === 'accepted' || row.status === 'dismissed');

const isValidQueuedIdea = (row: unknown): row is QueuedIdea => {
  if (!row || typeof row !== 'object') return false;
  const item = row as Record<string, unknown>;
  return typeof item.id === 'string' && isQueuedSuggestionId(item.id)
    && typeof item.token === 'string' && item.token.length > 0
    && validNextStepCommand(item.command)
    && (item.noteId === undefined || (typeof item.noteId === 'string' && item.noteId.length > 0 && item.noteId.length <= 1024))
    && typeof item.ignores === 'number' && Number.isInteger(item.ignores) && item.ignores >= 0
    && typeof item.createdAt === 'number' && Number.isFinite(item.createdAt)
    && (item.shownAt === undefined || (typeof item.shownAt === 'number' && Number.isFinite(item.shownAt)));
};

export function normalizeQueuedIdeaInputs(raw: unknown): QueuedIdeaInput[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const result: QueuedIdeaInput[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const rawCommand = typeof item.command === 'string' ? item.command.trim() : '';
    if (!validNextStepCommand(rawCommand)) continue;
    const noteId = typeof item.noteId === 'string' && item.noteId.trim() && item.noteId.trim().length <= 1024
      ? item.noteId.trim()
      : undefined;
    const id = typeof item.id === 'string' && isQueuedSuggestionId(item.id.trim()) && item.id.trim().length <= 1024
      ? item.id.trim()
      : undefined;
    const sig = ideaSignature(noteId, rawCommand);
    if (seen.has(sig)) continue;
    seen.add(sig);
    result.push({ ...(id ? { id } : {}), ...(noteId ? { noteId } : {}), command: rawCommand });
    if (result.length >= MAX_QUEUE_ITEMS) break;
  }
  return result;
}

function isEditedQueueAcceptance(command: string, submittedText: string | undefined): boolean {
  if (!submittedText) return false;
  const normCmd = command.trim().replace(/\s+/gu, ' ').toLocaleLowerCase();
  const normSub = submittedText.trim().replace(/\s+/gu, ' ').toLocaleLowerCase();
  if (!normCmd || !normSub) return false;
  if (normCmd === normSub) return true;
  const cmdChars = [...normCmd];
  const subChars = [...normSub];
  if (cmdChars.length >= 6 && normSub.includes(normCmd)) return true;
  const minPrefix = Math.max(6, Math.ceil(cmdChars.length * 0.6));
  if (subChars.length < minPrefix) return false;
  let shared = 0;
  const limit = Math.min(cmdChars.length, subChars.length);
  while (shared < limit && cmdChars[shared] === subChars[shared]) shared++;
  return shared >= minPrefix;
}

function parseQueueRecord(raw: unknown): SuggestionQueueRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { items: [] };
  const record = raw as Record<string, unknown>;
  const items = Array.isArray(record.items) ? record.items.filter(isValidQueuedIdea) : [];
  let cooldownUntil: Record<string, number> | undefined;
  if (record.cooldownUntil && typeof record.cooldownUntil === 'object' && !Array.isArray(record.cooldownUntil)) {
    for (const [key, val] of Object.entries(record.cooldownUntil as Record<string, unknown>)) {
      if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
        (cooldownUntil ??= {})[key] = val;
      }
    }
  }
  return { items, ...(cooldownUntil ? { cooldownUntil } : {}) };
}

function pruneRetired(items: QueuedIdea[]): QueuedIdea[] {
  const active = items.filter(item => item.ignores < MAX_QUEUE_IGNORES);
  const retired = items.filter(item => item.ignores >= MAX_QUEUE_IGNORES).slice(-MAX_RETIRED_QUEUE_ITEMS);
  return [...active, ...retired];
}

export class Suggestions {
  constructor(private readonly core: CoreStore, private readonly now: () => number = Date.now) {}
  /** Optional host capability checks, not a second recommendation service or profile. */
  runtime?: {
    available(): boolean;
    busy(sessionId: string): boolean;
  };
  private creating: Promise<unknown> = Promise.resolve();
  private inFlight = 0;

  get isIdle(): boolean {
    return this.inFlight === 0;
  }

  private track<T>(operation: () => Promise<T>): Promise<T> {
    this.inFlight++;
    let promise: Promise<T>;
    try {
      promise = operation();
    } catch (error) {
      this.inFlight--;
      throw error;
    }
    const dec = () => { this.inFlight--; };
    void promise.then(dec, dec);
    return promise;
  }

  list(desktopId: string) {
    return this.core.listRecords<SuggestionRecord>('suggestions', {
      where: row => row.desktopId === desktopId && isCurrentRecord(row),
    });
  }

  async readQueue(desktopId: string): Promise<{ active: QueuedIdea[]; retired: QueuedIdea[]; cooldownUntil: Record<string, number> }> {
    const raw = (await this.core.readRecord<SuggestionQueueRecord>('records', queueRecordKey(desktopId)))?.value;
    const parsed = parseQueueRecord(raw);
    return {
      active: parsed.items.filter(item => item.ignores < MAX_QUEUE_IGNORES),
      retired: parsed.items.filter(item => item.ignores >= MAX_QUEUE_IGNORES),
      cooldownUntil: parsed.cooldownUntil ?? {},
    };
  }

  async enqueueIdea(desktopId: string, input: QueuedIdeaInput, at = this.now()): Promise<QueuedIdea[]> {
    const existing = await this.readQueue(desktopId);
    return this.replaceQueue(desktopId, [input, ...existing.active.map(({ id, noteId, command }) => ({ id, ...(noteId ? { noteId } : {}), command }))], at);
  }

  replaceQueue(desktopId: string, inputs: readonly QueuedIdeaInput[], at = this.now()): Promise<QueuedIdea[]> {
    return this.track(() => {
    const frozen = structuredClone(inputs);
    const work = this.creating.then(async () => {
      if (!desktopId) return [];
      const notes = await this.core.listRecords<import('./core/types').NoteRecord>('notes', {
        where: row => row.desktopId === desktopId && !row.archived,
      }).catch(() => []);
      const validNoteIds = new Set(notes.map(n => n.key));
      let nextActive: QueuedIdea[] = [];
      await this.core.updateRecord<SuggestionQueueRecord>('records', queueRecordKey(desktopId), current => {
        const parsed = parseQueueRecord(current);
        const byId = new Map(parsed.items.map(item => [item.id, item]));
        const bySig = new Map(parsed.items.map(item => [ideaSignature(item.noteId, item.command), item]));
        const nextItems: QueuedIdea[] = [];
        const seenSig = new Set<string>();
        for (const raw of frozen) {
          const command = typeof raw.command === 'string' ? raw.command.trim() : '';
          if (!validNextStepCommand(command)) continue;
          const noteId = raw.noteId?.trim() || undefined;
          if (noteId && !validNoteIds.has(noteId)) continue;
          const sig = ideaSignature(noteId, command);
          if (seenSig.has(sig)) continue;
          seenSig.add(sig);
          const existing = (raw.id ? byId.get(raw.id) : undefined) ?? bySig.get(sig);
          if (existing && (existing.noteId ?? undefined) === noteId) {
            nextItems.push({ ...existing, command });
          } else {
            nextItems.push({
              id: `${QUEUED_IDEA_ID_PREFIX}${randomUUID()}`,
              command,
              token: randomUUID(),
              ...(noteId ? { noteId } : {}),
              ignores: 0,
              createdAt: at,
            });
          }
        }
        const active = nextItems
          .filter(item => item.ignores < MAX_QUEUE_IGNORES)
          .sort((a, b) => a.ignores - b.ignores)
          .slice(0, MAX_QUEUE_ITEMS);
        const keptRetiredSigs = new Set(nextItems.filter(item => item.ignores >= MAX_QUEUE_IGNORES).map(item => ideaSignature(item.noteId, item.command)));
        const carriedRetired = [
          ...parsed.items.filter(item => item.ignores >= MAX_QUEUE_IGNORES && !keptRetiredSigs.has(ideaSignature(item.noteId, item.command))),
          ...nextItems.filter(item => item.ignores >= MAX_QUEUE_IGNORES),
        ].slice(-MAX_RETIRED_QUEUE_ITEMS);
        nextActive = active;
        const cooldownUntil = parsed.cooldownUntil
          ? Object.fromEntries(Object.entries(parsed.cooldownUntil).filter(([, until]) => until > at))
          : undefined;
        return {
          items: [...active, ...carriedRetired],
          ...(cooldownUntil && Object.keys(cooldownUntil).length ? { cooldownUntil } : {}),
        };
      });
      return nextActive;
    });
    this.creating = work.catch(() => undefined);
    return work;
    });
  }

  /** Record user-present exposure of a queued suggestion; never called while the user is away. */
  markShown(input: { desktopId: string; sessionId: string; candidateId: string; token: string }, at = this.now()): Promise<{ accepted: boolean }> {
    if (!isQueuedSuggestionId(input.candidateId)) return Promise.resolve({ accepted: false });
    return this.track(() => {
    const work = this.creating.then(async () => {
      const session = (await this.core.getSession(input.sessionId))?.value;
      if (!session || session.desktopId !== input.desktopId || session.scope === 'workspace' || session.parentSessionId || session.parentId) {
        return { accepted: false };
      }
      let accepted = false;
      const missing = new Error('queue missing');
      try {
        await this.core.updateRecord<SuggestionQueueRecord>('records', queueRecordKey(input.desktopId), current => {
          if (!current) throw missing;
          const parsed = parseQueueRecord(current);
          const idx = parsed.items.findIndex(item =>
            item.id === input.candidateId
            && item.token === input.token
            && item.ignores < MAX_QUEUE_IGNORES
            && (item.noteId ?? undefined) === (session.noteId ?? undefined));
          if (idx < 0) return current;
          accepted = true;
          const target = parsed.items[idx]!;
          if (target.shownAt !== undefined) return current;
          const updated = [...parsed.items];
          updated[idx] = { ...target, shownAt: at };
          return { ...parsed, items: updated };
        });
      } catch (error) { if (error !== missing) throw error; }
      return { accepted };
    });
    this.creating = work.catch(() => undefined);
    return work;
    });
  }

  private available() { return this.runtime?.available() ?? true; }

  dismissNext(input: { desktopId: string; sessionId: string; candidateId: string; token: string }, at = this.now()): Promise<{ accepted: boolean }> {
    return this.track(async () => {
    if (isQueuedSuggestionId(input.candidateId)) {
      const work = this.creating.then(async () => {
        const session = (await this.core.getSession(input.sessionId))?.value;
        if (!session || session.desktopId !== input.desktopId || session.scope === 'workspace' || session.parentSessionId || session.parentId) {
          return { accepted: false };
        }
        let accepted = false;
        const missing = new Error('queue missing');
        try {
          await this.core.updateRecord<SuggestionQueueRecord>('records', queueRecordKey(input.desktopId), current => {
            if (!current) throw missing;
            const parsed = parseQueueRecord(current);
            const idx = parsed.items.findIndex(item =>
              item.id === input.candidateId
              && item.token === input.token
              && item.ignores < MAX_QUEUE_IGNORES
              && (item.noteId ?? undefined) === (session.noteId ?? undefined));
            if (idx < 0) return current;
            accepted = true;
            const target = parsed.items[idx]!;
            const demoted: QueuedIdea = {
              ...target,
              ignores: target.ignores + 1,
              token: randomUUID(),
              shownAt: undefined,
            };
            const rest = [...parsed.items.slice(0, idx), ...parsed.items.slice(idx + 1)];
            const cooldownUntil = {
              ...(parsed.cooldownUntil ?? {}),
              [scopeBucketKey(target.noteId)]: at + QUEUE_SCOPE_COOLDOWN_MS,
            };
            return { items: pruneRetired([...rest, demoted]), cooldownUntil };
          });
        } catch (error) { if (error !== missing) throw error; }
        return { accepted };
      });
      this.creating = work.catch(() => undefined);
      return work;
    }

    const session = (await this.core.getSession(input.sessionId))?.value;
    if (!session || session.desktopId !== input.desktopId || session.scope === 'workspace') return { accepted: false };
    let accepted = false;
    let dismissedReplyRequestId: string | undefined;
    const missing = new Error('candidate missing');
    try {
      await this.core.updateRecord<SuggestionRecord>('suggestions', input.candidateId, current => {
        if (!current || !isCurrentRecord(current)) throw missing;
        if (current.token !== input.token || current.desktopId !== input.desktopId
          || current.sessionId !== input.sessionId || current.factFingerprint
          || current.submission || !['open', 'dismissed'].includes(current.status)) return current;
        accepted = true;
        dismissedReplyRequestId = current.replyRequestId;
        return current.status === 'dismissed' ? current : { ...current, status: 'dismissed' };
      });
    } catch (error) { if (error !== missing) throw error; }
    if (accepted && dismissedReplyRequestId) {
      await new HomeAttentionLog(this.core).recordReactionByRequest(dismissedReplyRequestId, { kind: 'dismissed', at }).catch(() => {});
    }
    return { accepted };
    });
  }

  private candidate(row: SuggestionRecord): NextStepCandidate {
    return {
      id: row.id,
      desktopId: row.desktopId,
      sessionId: row.sessionId,
      command: row.command,
      token: row.token,
      ...(row.noteId ? { noteId: row.noteId } : {}),
      ...(row.sourceLabel ? { sourceLabel: row.sourceLabel } : {}),
    };
  }

  createNext(input: {
    desktopId: string;
    sessionId: string;
    command: string;
    replyRequestId: string;
    noteId?: string;
    sourceLabel?: string;
  }): Promise<SuggestionRecord | string> {
    return this.track(() => {
      const frozen = structuredClone(input);
      const work = this.creating.then(() => this.createNextOnce(frozen));
      this.creating = work.catch(() => undefined);
      return work;
    });
  }

  /** Expire unclaimed open suggestions and demote any viewed queued suggestion once the user starts a newer turn. */
  clearOpenForSession(sessionId: string, submittedText?: string, at = this.now()): Promise<void> {
    if (!sessionId) return Promise.resolve();
    return this.track(() => {
    const work = this.creating.then(async () => {
      const openRows = await this.core.listRecords<SuggestionRecord>('suggestions', {
        where: row => row.sessionId === sessionId && row.status === 'open' && !row.submission,
      });
      for (const existing of openRows) {
        await this.core.deleteRecord('suggestions', existing.key);
      }
      if (submittedText === undefined) return;
      const session = (await this.core.getSession(sessionId))?.value;
      if (!session?.desktopId || session.scope === 'workspace' || session.parentSessionId || session.parentId) return;
      const queueRow = await this.core.readRecord<SuggestionQueueRecord>('records', queueRecordKey(session.desktopId));
      if (!queueRow) return;
      const parsed = parseQueueRecord(queueRow.value);
      const hasShownInScope = parsed.items.some(item =>
        item.ignores < MAX_QUEUE_IGNORES
        && item.shownAt !== undefined
        && (item.noteId ?? undefined) === (session.noteId ?? undefined));
      if (!hasShownInScope) return;
      const missing = new Error('queue missing');
      try {
        await this.core.updateRecord<SuggestionQueueRecord>('records', queueRecordKey(session.desktopId), current => {
          if (!current) throw missing;
          const state = parseQueueRecord(current);
          const kept: QueuedIdea[] = [];
          const demoted: QueuedIdea[] = [];
          let cooled = false;
          for (const item of state.items) {
            if (item.ignores < MAX_QUEUE_IGNORES && item.shownAt !== undefined && (item.noteId ?? undefined) === (session.noteId ?? undefined)) {
              if (isEditedQueueAcceptance(item.command, submittedText)) {
                continue;
              }
              cooled = true;
              demoted.push({
                ...item,
                ignores: item.ignores + 1,
                token: randomUUID(),
                shownAt: undefined,
              });
              continue;
            }
            kept.push(item);
          }
          const cooldownUntil = cooled
            ? { ...(state.cooldownUntil ?? {}), [scopeBucketKey(session.noteId)]: at + QUEUE_SCOPE_COOLDOWN_MS }
            : state.cooldownUntil;
          return {
            items: pruneRetired([...kept, ...demoted]),
            ...(cooldownUntil && Object.keys(cooldownUntil).length ? { cooldownUntil } : {}),
          };
        });
      } catch (error) { if (error !== missing) throw error; }
    });
    this.creating = work.catch(() => undefined);
    return work;
    });
  }

  private async createNextOnce(input: {
    desktopId: string;
    sessionId: string;
    command: string;
    replyRequestId: string;
    noteId?: string;
    sourceLabel?: string;
  }): Promise<SuggestionRecord | string> {
    const session = input.sessionId ? (await this.core.getSession(input.sessionId))?.value : undefined;
    const replyRequestId = input.replyRequestId;
    const noteScopeOk = input.noteId !== undefined
      ? session?.noteId === input.noteId
      : !session?.noteId;
    const replyScopeOk = Boolean(replyRequestId && session?.lastReplyRequestId === replyRequestId);
    const rejectionReason: SuggestionRejectionReason | undefined = !validNextStepCommand(input.command) ? 'invalid'
      : !this.available() ? 'unavailable'
      : !input.desktopId || !input.sessionId || !await this.core.desktopRunnable(input.desktopId)
        || !session || session.scope === 'workspace' || session.desktopId !== input.desktopId || !noteScopeOk || session.parentSessionId || session.parentId
        || !replyRequestId || !replyScopeOk ? 'scope'
      : undefined;

    for (const existing of await this.core.listRecords<SuggestionRecord>('suggestions', { where: row => row.desktopId === input.desktopId })) {
      if (existing.value.status === 'rejected') {
        await this.core.deleteRecord('suggestions', existing.key);
        continue;
      }
      if (existing.value.status === 'open' && !existing.value.submission) {
        const sameTarget = (existing.value.noteId ?? undefined) === (input.noteId ?? undefined);
        if (sameTarget || existing.value.factFingerprint) {
          await this.core.deleteRecord('suggestions', existing.key);
        }
      }
    }

    const id = `suggestion:${randomUUID()}`;
    const token = randomUUID();
    const command = typeof input.command === 'string' ? input.command.trim() : '';
    const record: SuggestionRecord = {
      id,
      desktopId: input.desktopId,
      sessionId: input.sessionId,
      replyRequestId,
      command,
      token,
      status: rejectionReason ? 'rejected' : 'open',
      ...(input.noteId ? { noteId: input.noteId } : {}),
      ...(input.sourceLabel ? { sourceLabel: input.sourceLabel.trim().slice(0, 80) } : {}),
      ...(rejectionReason ? { rejectionReason } : {}),
    };
    await this.core.writeRecord('suggestions', record.id, record, { expectedRevision: null });
    return rejectionReason ?? record;
  }

  private async validNext(record: SuggestionRecord): Promise<boolean> {
    if (!isCurrentRecord(record) || record.status !== 'open' || record.submission || record.factFingerprint || !this.available()) return false;
    if (!await this.core.desktopRunnable(record.desktopId)) return false;
    const session = (await this.core.getSession(record.sessionId))?.value;
    if (!session || session.scope === 'workspace' || session.desktopId !== record.desktopId || session.parentSessionId || session.parentId) return false;
    if (record.noteId !== undefined ? session.noteId !== record.noteId : Boolean(session.noteId)) return false;
    if (this.runtime?.busy(record.sessionId)) return false;
    if (session.lastReplyRequestId !== record.replyRequestId) return false;
    if (session.lastUserRequestId && session.lastUserRequestId !== record.replyRequestId
      && (session.lastUserRequestAt ?? 0) > (session.lastReplyAt ?? 0)) return false;
    return true;
  }

  /** Read-only single-candidate projection for immediate turn suggestions. */
  async next(scope: NextStepScope): Promise<NextStepCandidate | null> {
    if (!scope.desktopId || !await this.core.desktopRunnable(scope.desktopId)) return null;
    this.core.dependencies.read(dependencyKey('source', 'native'));
    const rows = (await this.list(scope.desktopId)).filter(row =>
      row.value.status === 'open' && !row.value.submission && !row.value.factFingerprint
      && (scope.noteId !== undefined ? row.value.noteId === scope.noteId : !row.value.noteId)
      && (scope.sessionId === undefined || row.value.sessionId === scope.sessionId));
    for (const row of rows) {
      if (await this.validNext(row.value)) return this.candidate(row.value);
    }
    return null;
  }

  /** Read-only projection for the resident composer: current reply suggestion first, then top queued habit idea. */
  async chips(scope: BoundScope): Promise<NextStepCandidate[]> {
    if (!scope.desktopId || !scope.sessionId) return [];
    const immediate = await this.next(scope);
    if (immediate) return [immediate];
    if (!this.available() || this.runtime?.busy(scope.sessionId)) return [];
    const session = (await this.core.getSession(scope.sessionId))?.value;
    if (!session || session.desktopId !== scope.desktopId || session.scope === 'workspace' || session.parentSessionId || session.parentId
      || (session.noteId ?? undefined) !== (scope.noteId ?? undefined)) return [];
    let sourceLabel: string | undefined;
    if (scope.noteId) {
      const note = (await this.core.getNote(scope.noteId))?.value;
      if (!note || note.archived || note.desktopId !== scope.desktopId) return [];
      sourceLabel = note.name.trim().slice(0, 80) || undefined;
    }
    const queue = await this.readQueue(scope.desktopId);
    const until = queue.cooldownUntil[scopeBucketKey(scope.noteId)] ?? 0;
    if (until > this.now()) return [];
    const eligible = queue.active
      .filter(item => (item.noteId ?? undefined) === (scope.noteId ?? undefined))
      .sort((a, b) => a.ignores - b.ignores);
    const head = eligible[0];
    if (!head) return [];
    return [{
      id: head.id,
      desktopId: scope.desktopId,
      sessionId: scope.sessionId,
      command: head.command,
      token: head.token,
      ...(scope.noteId ? { noteId: scope.noteId } : {}),
      ...(sourceLabel ? { sourceLabel } : {}),
    }];
  }

  /** Freeze the command before native admission; `allowEdited` records user tweaks as positive edited acceptances. */
  claimNext(
    scope: { desktopId: string; sessionId: string },
    candidate: { id: string; command: string; token: string },
    requestId: string,
    text: string,
    allowEdited = false,
  ): Promise<SuggestionRecord> {
    return this.track(async () => {
    const trimmed = text.trim();
    const textMatches = allowEdited ? validNextStepCommand(trimmed) : text === candidate.command;
    const row = textMatches ? await this.core.readRecord<SuggestionRecord>('suggestions', candidate.id) : undefined;
    if (!row && textMatches && isQueuedSuggestionId(candidate.id)) {
      return this.claimQueued(scope, candidate, requestId, trimmed);
    }
    if (!row || !isCurrentRecord(row.value) || row.value.desktopId !== scope.desktopId || row.value.sessionId !== scope.sessionId
      || row.value.factFingerprint || candidate.token !== row.value.token || candidate.command !== row.value.command)
      throw new NextStepClaimRejected('显示与发送的下一步不一致，请重新查看');
    const record = row.value;
    if (record.submission) {
      if (record.submission.requestId !== requestId || record.submission.sessionId !== scope.sessionId)
        throw new NextStepClaimRejected('这条下一步已经发送或正在核对，请查看原会话');
      return record;
    }
    if (!await this.validNext(record)) throw new NextStepClaimRejected('这条下一步已失效，请重新查看当前工作');
    const edited = trimmed !== record.command;
    try {
      const updated = (await this.core.updateRecord<SuggestionRecord>('suggestions', record.id,
        current => ({
          ...current!,
          status: 'accepted',
          submission: {
            requestId,
            sessionId: scope.sessionId,
            ...(edited ? { edited: true, submittedText: trimmed } : {}),
          },
        }),
        { expectedRevision: row.revision })).value;
      if (record.replyRequestId) {
        await new HomeAttentionLog(this.core).recordReactionByRequest(record.replyRequestId, { kind: 'opened', at: this.now() }).catch(() => 0);
      }
      return updated;
    } catch (error) {
      const latest = (await this.core.readRecord<SuggestionRecord>('suggestions', record.id))?.value;
      if (latest && isCurrentRecord(latest) && latest.submission?.requestId === requestId && latest.submission.sessionId === scope.sessionId) return latest;
      throw error;
    }
    });
  }

  private claimQueued(
    scope: { desktopId: string; sessionId: string },
    candidate: { id: string; command: string; token: string },
    requestId: string,
    trimmed: string,
  ): Promise<SuggestionRecord> {
    return this.track(() => {
    const work = this.creating.then(async () => {
      const already = (await this.core.readRecord<SuggestionRecord>('suggestions', candidate.id))?.value;
      if (already && isCurrentRecord(already) && already.desktopId === scope.desktopId && already.sessionId === scope.sessionId && already.token === candidate.token) {
        if (already.submission?.requestId === requestId && already.submission.sessionId === scope.sessionId) return already;
        throw new NextStepClaimRejected('这条下一步已经发送或正在核对，请查看原会话');
      }
      if (!this.available() || this.runtime?.busy(scope.sessionId) || !await this.core.desktopRunnable(scope.desktopId)) {
        throw new NextStepClaimRejected('这条下一步已失效，请重新查看当前工作');
      }
      const session = (await this.core.getSession(scope.sessionId))?.value;
      if (!session || session.scope === 'workspace' || session.desktopId !== scope.desktopId || session.parentSessionId || session.parentId) {
        throw new NextStepClaimRejected('显示与发送的下一步不一致，请重新查看');
      }
      const note = session.noteId ? (await this.core.getNote(session.noteId))?.value : undefined;
      if (session.noteId && (!note || note.archived || note.desktopId !== scope.desktopId)) {
        throw new NextStepClaimRejected('这条下一步已失效，请重新查看当前工作');
      }
      let matched: QueuedIdea | undefined;
      const missing = new Error('queue missing');
      try {
        await this.core.updateRecord<SuggestionQueueRecord>('records', queueRecordKey(scope.desktopId), current => {
          if (!current) throw missing;
          const parsed = parseQueueRecord(current);
          const found = parsed.items.find(item =>
            item.id === candidate.id
            && item.token === candidate.token
            && item.command === candidate.command
            && item.ignores < MAX_QUEUE_IGNORES
            && (item.noteId ?? undefined) === (session.noteId ?? undefined));
          if (!found) return current;
          matched = found;
          return {
            ...parsed,
            items: parsed.items.filter(item => item.id !== found.id),
          };
        });
      } catch (error) { if (error !== missing) throw error; }

      if (!matched) {
        const existing = (await this.core.readRecord<SuggestionRecord>('suggestions', candidate.id))?.value;
        if (existing && isCurrentRecord(existing) && existing.desktopId === scope.desktopId && existing.sessionId === scope.sessionId && existing.token === candidate.token) {
          if (existing.submission?.requestId === requestId && existing.submission.sessionId === scope.sessionId) return existing;
          throw new NextStepClaimRejected('这条下一步已经发送或正在核对，请查看原会话');
        }
        throw new NextStepClaimRejected('显示与发送的下一步不一致，请重新查看');
      }

      const edited = trimmed !== matched.command;
      const acceptedRecord: SuggestionRecord = {
        id: matched.id,
        desktopId: scope.desktopId,
        sessionId: scope.sessionId,
        replyRequestId: matched.id,
        command: matched.command,
        token: matched.token,
        status: 'accepted',
        ...(matched.noteId ? { noteId: matched.noteId } : {}),
        ...(note ? { sourceLabel: note.name.trim().slice(0, 80) } : {}),
        submission: {
          requestId,
          sessionId: scope.sessionId,
          ...(edited ? { edited: true, submittedText: trimmed } : {}),
        },
      };
      await this.core.writeRecord('suggestions', acceptedRecord.id, acceptedRecord, { expectedRevision: null });
      return acceptedRecord;
    });
    this.creating = work.catch(() => undefined);
    return work;
    });
  }
}
