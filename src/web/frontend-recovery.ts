/** Lightweight evidence only. No note bodies, URLs, credentials or raw stacks. */
export const FRONTEND_JOURNAL_LIMITS = Object.freeze({ records: 48, bytes: 16_384, windowMs: 10 * 60_000 });
export type FrontendFaultPhase = 'module' | 'render' | 'protocol' | 'startup' | 'unresponsive' | 'load';
export type FrontendFault = { generation: string; occurrenceId: string; fingerprint: string; phase: FrontendFaultPhase; message: string; version: string; at: number };
/** Why a cautious light startup was chosen; shown next to the light-startup entry. */
export type LightStartupCause = 'startup' | 'crash' | 'manual';
export type StartupRecord = { boot: string; generation: string; note: string; version: string; phase: 'start' | 'ready' | 'branch-fault' | 'fault' | 'reopen' | 'cancelled'; at: number; fault?: FrontendFaultPhase; attempts?: number; mode?: 'compact' | 'expanded'; fingerprint?: string };
type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem'>;
const STORAGE_KEY = 'worka:frontend-startup:v1';
const field = (value: unknown) => typeof value === 'string' ? value.slice(0, 160) : '';
const phases = new Set(['start', 'ready', 'branch-fault', 'fault', 'reopen', 'cancelled']);
const faultPhases = new Set(['module', 'render', 'protocol', 'startup', 'unresponsive', 'load']);
function unfinishedStart(records: StartupRecord[], boot: string, generation: string) {
  const last = records.findLast(row => row.boot === boot && row.generation === generation
    && row.phase !== 'branch-fault' && row.phase !== 'reopen');
  return last?.phase === 'start' ? last : undefined;
}
/** A non-cryptographic grouping key; not an authentication credential. */
export function frontendFingerprint(value: string) { let hash = 2166136261; for (const char of value) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619); return (hash >>> 0).toString(16); }
export { safeFrontendMessage } from '../frontend-fault';
export class FrontendStartupJournal {
  private records: StartupRecord[] = [];
  readonly lightStartup: boolean;
  readonly lightStartupCause?: LightStartupCause;
  constructor(private storage?: Storage, readonly boot: string = crypto.randomUUID(), private now = Date.now, manualLight = false) {
    try {
      const raw = storage?.getItem(STORAGE_KEY);
      if (raw && new TextEncoder().encode(raw).byteLength <= FRONTEND_JOURNAL_LIMITS.bytes) {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) this.records = parsed.slice(-FRONTEND_JOURNAL_LIMITS.records).flatMap(value => {
          if (!value || typeof value !== 'object' || !phases.has(value.phase) || !Number.isFinite(value.at) || value.at > now() || value.at < now() - FRONTEND_JOURNAL_LIMITS.windowMs) return [];
          return [{ boot: field(value.boot), generation: field(value.generation), note: field(value.note), version: field(value.version), phase: value.phase, at: value.at,
            ...(faultPhases.has(value.fault) ? { fault: value.fault } : {}), ...(Number.isSafeInteger(value.attempts) ? { attempts: Math.min(100, Math.max(0, value.attempts)) } : {}),
            ...(value.mode === 'compact' || value.mode === 'expanded' ? { mode: value.mode } : {}), ...(typeof value.fingerprint === 'string' ? { fingerprint: field(value.fingerprint) } : {}) }];
        });
      }
    } catch { /* Storage availability never gates basic admission or recovery. */ }
    const incompleteBoots = new Set(this.records
      .filter(row => row.phase === 'start' && unfinishedStart(this.records, row.boot, row.generation) === row)
      .map(row => row.boot));
    const confirmed = this.records.some(row => row.phase === 'fault' && (row.fault === 'module' || row.fault === 'render'));
    // One unfinished visit is normal. Even combined evidence only opts into a
    // cautious start; it does not name a culprit or diagnose a browser crash.
    this.lightStartup = manualLight || incompleteBoots.size >= 2 && confirmed;
    this.lightStartupCause = !this.lightStartup ? undefined : manualLight ? 'manual' : confirmed ? 'crash' : 'startup';
  }
  record(input: Omit<StartupRecord, 'boot' | 'at'>) {
    const row: StartupRecord = { ...input, boot: this.boot, at: this.now(), note: field(input.note), generation: field(input.generation), version: field(input.version) };
    this.records = [...this.records.filter(item => item.at >= this.now() - FRONTEND_JOURNAL_LIMITS.windowMs), row].slice(-FRONTEND_JOURNAL_LIMITS.records);
    let encoded = JSON.stringify(this.records);
    while (new TextEncoder().encode(encoded).byteLength > FRONTEND_JOURNAL_LIMITS.bytes && this.records.length) { this.records.shift(); encoded = JSON.stringify(this.records); }
    try { this.storage?.setItem(STORAGE_KEY, encoded); } catch { /* Best effort: never delay retirement. */ }
  }
  cancelStartup(generation: string) {
    const start = unfinishedStart(this.records, this.boot, generation);
    if (start) this.record({ ...start, phase: 'cancelled' });
  }
  snapshot() { return this.records.map(row => ({ ...row })); }
}
let journal: FrontendStartupJournal | undefined;
export function frontendStartupJournal() {
  if (!journal) {
    let storage: Storage | undefined;
    try { storage = window.sessionStorage; } catch { /* privacy mode */ }
    journal = new FrontendStartupJournal(storage, crypto.randomUUID(), Date.now, new URLSearchParams(location.search).get('lightNotes') === '1');
  }
  return journal;
}
export const FRONTEND_REOPEN_LIMIT = 1;
/** One silent retry per note + code version; a fault that survives it is shown. */
export class FrontendReopenBudget {
  private spent = new Map<string, number>();
  constructor(private limit: number = FRONTEND_REOPEN_LIMIT) {}
  /** Spend the retry once. Later faults of the same note + version surface normally. */
  spend(note: string, version: string): boolean {
    const key = `${note}\n${version}`;
    const used = this.spent.get(key) ?? 0;
    if (used >= this.limit) return false;
    this.spent.set(key, used + 1);
    return true;
  }
}
export const frontendReopenBudget = new FrontendReopenBudget();
