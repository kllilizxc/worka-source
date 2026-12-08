import { isDeepStrictEqual } from 'node:util';

export interface NativeQuestion {
  callId: string;
  questions: readonly {
    id: string;
    question: string;
    detail?: string;
    options?: readonly { label: string }[];
    multiSelect?: boolean;
  }[];
}

export interface NativeQuestionInteraction {
  id: string;
  sessionId: string;
  callId: string;
  kind: 'question';
  title: string;
  questions: {
    id: string;
    question: string;
    detail?: string;
    options?: { label: string }[];
    multiSelect?: boolean;
  }[];
}

type Snapshot = { seq: number; ready: boolean; rows: Map<string, NativeQuestionInteraction> };
const callKey = (sessionId: string, callId: string) => `${encodeURIComponent(sessionId)}:${encodeURIComponent(callId)}`;

/** A read cache of whole native snapshots, not another question lifecycle. */
export class NativeQuestionInteractions {
  private readonly sessions = new Map<string, Snapshot>();
  private readonly identities = new Map<string, string>();

  /** Old notification identities may be reused, but never prove an active question. */
  remember(items: Iterable<{ id: string; sessionId: string; callId: string }>): void {
    for (const item of items) this.identities.set(callKey(item.sessionId, item.callId), item.id);
  }

  checkpoint(sessionId: string): unknown { return this.sessions.get(sessionId); }
  ready(sessionId: string): boolean { return this.sessions.get(sessionId)?.ready === true; }
  isUnavailable(sessionId: string): boolean { return this.sessions.get(sessionId)?.ready === false; }
  unavailable(sessionId: string, checkpoint: unknown): boolean {
    const current = this.sessions.get(sessionId);
    if (current !== checkpoint || current && !current.ready) return false;
    this.sessions.set(sessionId, current ? { ...current, ready: false } : { seq: -1, ready: false, rows: new Map() });
    return true;
  }

  /** Replace this session's entire view. An old read cannot resurrect an answered question. */
  apply(sessionId: string, seq: number, active: readonly NativeQuestion[]): string[] {
    if (!Number.isSafeInteger(seq) || seq < -1) throw new Error('Invalid native question projection cursor');
    const previous = this.sessions.get(sessionId);
    if (previous && seq < previous.seq) return [];
    const rows = new Map<string, NativeQuestionInteraction>();
    for (const question of active) {
      const key = callKey(sessionId, question.callId);
      const id = this.identities.get(key) ?? `question:${key}`;
      rows.set(id, {
        id, sessionId, callId: String(question.callId), kind: 'question', title: '需要回答问题',
        questions: question.questions.map(item => ({
          id: item.id, question: item.question,
          ...(item.detail === undefined ? {} : { detail: item.detail }),
          ...(item.options === undefined ? {} : { options: item.options.map(option => ({ label: option.label })) }),
          ...(item.multiSelect === undefined ? {} : { multiSelect: item.multiSelect }),
        })),
      });
    }
    this.sessions.set(sessionId, { seq, ready: true, rows });
    const changed: string[] = [];
    for (const id of previous?.rows.keys() ?? []) if (!rows.has(id)) changed.push(id);
    for (const [id, row] of rows) if (!isDeepStrictEqual(previous?.rows.get(id), row)) changed.push(id);
    return changed;
  }

  /** Undefined is an unobserved/unavailable projection, not an empty active set. */
  pending(sessionId: string, callId?: string): boolean | undefined {
    const snapshot = this.sessions.get(sessionId);
    if (!snapshot?.ready) return undefined;
    return callId === undefined ? snapshot.rows.size > 0 : [...snapshot.rows.values()].some(row => row.callId === callId);
  }

  list(sessionId?: string): NativeQuestionInteraction[] {
    const selected = sessionId === undefined ? this.sessions.values() : [this.sessions.get(sessionId)];
    return [...selected].flatMap(snapshot => snapshot ? [...snapshot.rows.values()].map(row => ({
      ...row, questions: row.questions.map(item => ({ ...item, ...(item.options ? { options: item.options.map(option => ({ ...option })) } : {}) })),
    })) : []);
  }

  clear(): void { this.sessions.clear(); this.identities.clear(); }
}
