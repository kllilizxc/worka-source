import type { JsonValue, StepHost, StepRecord } from './types';

export const STEP_LIMITS = Object.freeze({ scopeLength: 256, nameLength: 128 });

export interface StepRecovery<T> {
  /** Declare only when repeating the entire callback is read-only or durably deduplicated. */
  retry?: 'read-only' | 'idempotent';
  /** Read the original operation's receipt. Undefined means the result is still unknown. Never repeat effects here. */
  recover?: () => { value: T } | undefined | Promise<{ value: T } | undefined>;
}

/**
 * Completed steps replay their JSON result. Before calling fn the host saves a
 * started marker in the same record. An interrupted or throwing callback has an
 * unknown outcome: it is never repeated by default. Supply a read-only receipt
 * lookup, or explicitly declare the callback read-only/idempotent, to recover.
 * Names must be unique within one run. This is not a business-completion receipt.
 */
export interface NoteSteps {
  run<T extends JsonValue | void>(name: string, fn: () => T | Promise<T>, recovery?: StepRecovery<T>): Promise<T>;
}

export interface StepRun {
  readonly step: NoteSteps;
  /** A finished action can clear only confirmed results, never unresolved steps. */
  finish(): Promise<void>;
}

export class StepOutcomeUnknownError extends Error {
  readonly code = 'step-outcome-unknown';
  constructor(readonly scope: string, readonly stepName: string) {
    super(`Step "${stepName}" has an unknown outcome; check the original operation's receipt or ask for a decision before retrying`);
    this.name = 'StepOutcomeUnknownError';
  }
}

const memory = new Map<string, Map<string, StepRecord>>();
/** Tests without a persistence host retain markers only for this process. */
const volatileHost: StepHost = {
  async claim() { return { supportsStarted: true }; },
  async read(scope, name) { return memory.get(scope)?.get(name); },
  async write(scope, name, record) { let rows = memory.get(scope); if (!rows) memory.set(scope, rows = new Map()); rows.set(name, record); },
  async clear(scope) {
    for (const [name, record] of memory.get(scope) ?? []) if (record.started) throw new StepOutcomeUnknownError(scope, name);
    memory.delete(scope);
  },
};

export function checkStepScope(scope: unknown): string {
  if (typeof scope !== 'string' || !scope.trim() || scope.length > STEP_LIMITS.scopeLength || /[\0\n]/.test(scope))
    throw new Error(`A step key must be a nonempty string of at most ${STEP_LIMITS.scopeLength} characters`);
  return scope;
}

export function createStepRun(host: StepHost | undefined, scope: string, assertJson: (value: unknown) => void): StepRun {
  const steps = host ?? volatileHost;
  checkStepScope(scope);
  const used = new Set<string>();
  let claimed: Promise<void> | undefined;
  const claim = () => claimed ??= steps.claim(scope).then(support => {
    if (support?.supportsStarted !== true) throw Object.assign(new Error('This step host cannot preserve unknown outcomes; update the host before running durable steps'), { code: 'step-host-unsupported' });
  });
  const save = async <T extends JsonValue | void>(name: string, value: T): Promise<T> => {
    const record: StepRecord = value === undefined ? { value: null, empty: true } : { value: value as JsonValue };
    try { assertJson(record.value); }
    catch (cause) { throw new Error(`Step "${name}" must return plain JSON (or nothing)`, { cause }); }
    await steps.write(scope, name, record);
    return value;
  };
  const step: NoteSteps = {
    async run<T extends JsonValue | void>(name: string, fn: () => T | Promise<T>, recovery?: StepRecovery<T>): Promise<T> {
      if (typeof name !== 'string' || !name.trim() || name.length > STEP_LIMITS.nameLength || /[\0\n]/.test(name)) throw new Error(`A step name must be a nonempty string of at most ${STEP_LIMITS.nameLength} characters`);
      if (typeof fn !== 'function') throw new Error('ctx.step.run needs a function');
      if (recovery?.retry !== undefined && recovery.retry !== 'read-only' && recovery.retry !== 'idempotent') throw new Error('Invalid step retry contract');
      if (used.has(name)) throw new Error(`Step "${name}" already ran in this action; give each step a unique name`);
      used.add(name);
      await claim();
      const saved = await steps.read(scope, name, { supportsStarted: true });
      if (saved && !saved.started) return (saved.empty ? undefined : saved.value) as T;
      if (saved?.started) {
        const receipt = await recovery?.recover?.();
        if (receipt !== undefined) {
          if (!receipt || typeof receipt !== 'object' || !('value' in receipt)) throw new Error('A step receipt must contain a confirmed value');
          return save(name, receipt.value);
        }
        if (!recovery?.retry) throw new StepOutcomeUnknownError(scope, name);
      }
      // Persist intent before invoking fn. Throws, non-JSON returns and lost
      // result writes all retain this marker; none proves the effect did not run.
      await steps.write(scope, name, { value: null, started: true });
      return save(name, await fn());
    },
  };
  return { step: Object.freeze(step), finish: async () => { if (claimed) { await claimed; await steps.clear(scope); } } };
}
