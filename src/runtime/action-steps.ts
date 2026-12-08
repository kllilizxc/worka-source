import type { AccessContext, JsonValue, RuntimeDbHost } from './types';
import { RpcError } from './rpc';

const SCOPE_LIMIT = 256, NAME_LIMIT = 128, STEPS_PER_SCOPE = 256;
type StepRecord = { value: JsonValue | null; empty?: true; started?: true };

function text(value: unknown, label: string, limit: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || /[\0\n]/.test(value)) throw new RpcError(`Invalid step ${label}`, 'invalid-step');
  return value;
}
function record(value: unknown): StepRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('value' in value)) throw new RpcError('Invalid step record', 'invalid-step');
  const { value: saved, empty, started } = value as StepRecord;
  if (started === true) return { value: null, started: true };
  return empty === true ? { value: null, empty: true } : { value: saved ?? null };
}
const indexKey = (scope: string) => `__worka:step:${scope}`;
const stepKey = (scope: string, name: string) => `__worka:step:${scope}\u0001${name}`;

/**
 * Durable results of `ctx.step.run`, kept in the note's reserved database
 * namespace that author code cannot read or write directly. One execution at
 * a time may own a scope, so a parallel retry cannot repeat a running step.
 */
export class ActionSteps {
  private owners = new Map<string, string>();
  constructor(private db: () => RuntimeDbHost) {}

  release(executionId: string) {
    for (const [scope, owner] of this.owners) if (owner === executionId) this.owners.delete(scope);
  }

  async handle(capability: string, args: Record<string, unknown>, executionId: string, access: AccessContext): Promise<unknown> {
    const scope = text(args.scope, 'key', SCOPE_LIMIT);
    if (capability === 'steps.claim') {
      const owner = this.owners.get(scope);
      if (owner && owner !== executionId) throw new RpcError('This work is already running; wait for it to finish before retrying', 'step-scope-busy');
      this.owners.set(scope, executionId);
      return { claimed: true, supportsStarted: true };
    }
    if (this.owners.get(scope) !== executionId) throw new RpcError('Steps need a claimed scope', 'step-scope-unclaimed');
    const db = this.db();
    if (capability === 'steps.read') {
      const saved = await db.read(stepKey(scope, text(args.name, 'name', NAME_LIMIT)), { access });
      const result = saved ? record(saved.value) : undefined;
      if (result?.started && args.supportsStarted !== true) throw new RpcError('Step has an unknown outcome; this SDK cannot read it as a completed result. Check the original receipt with a current SDK.', 'step-outcome-unknown');
      return result;
    }
    if (capability === 'steps.write') {
      const name = text(args.name, 'name', NAME_LIMIT);
      const index = await db.read(indexKey(scope), { access });
      const names = Array.isArray((index?.value as { names?: unknown } | undefined)?.names) ? (index!.value as { names: string[] }).names : [];
      if (!names.includes(name)) {
        if (names.length >= STEPS_PER_SCOPE) throw new RpcError(`One run keeps at most ${STEPS_PER_SCOPE} steps`, 'step-limit');
        // Index first: a crash between the two writes leaves a harmless name, never an orphan result.
        await db.write(indexKey(scope), { names: [...names, name] }, { access, baseRevision: index?.revision ?? null });
      }
      await db.write(stepKey(scope, name), record(args.record) as JsonValue, { access });
      return { saved: true };
    }
    if (capability === 'steps.clear') {
      const index = await db.read(indexKey(scope), { access });
      const names = Array.isArray((index?.value as { names?: unknown } | undefined)?.names) ? (index!.value as { names: string[] }).names : [];
      // A caught error must not make finish erase an unresolved external effect.
      for (const name of names) {
        const saved = await db.read(stepKey(scope, name), { access });
        if (saved && record(saved.value).started) throw new RpcError(`Step "${name}" has an unknown outcome; check its receipt before finishing`, 'step-outcome-unknown');
      }
      for (const name of names) await db.delete(stepKey(scope, name), { access });
      if (index) await db.delete(indexKey(scope), { access });
      return { cleared: names.length };
    }
    throw new RpcError(`Unknown step capability: ${capability}`, 'method-not-found');
  }
}

/** Trials keep steps in memory: nothing they run is saved for a later real run. */
export class TrialSteps {
  private rows = new Map<string, StepRecord>();
  handle(capability: string, args: Record<string, unknown>): unknown {
    const scope = text(args.scope, 'key', SCOPE_LIMIT);
    if (capability === 'steps.claim') return { claimed: true, supportsStarted: true };
    if (capability === 'steps.clear') { for (const key of [...this.rows.keys()]) if (key.startsWith(`${scope}\u0001`)) this.rows.delete(key); return { cleared: 0 }; }
    const name = text(args.name, 'name', NAME_LIMIT);
    if (capability === 'steps.read') {
      const result = this.rows.get(`${scope}\u0001${name}`);
      if (result?.started && args.supportsStarted !== true) throw new RpcError('Step has an unknown outcome; this SDK cannot read it as a completed result', 'step-outcome-unknown');
      return result;
    }
    if (capability === 'steps.write') { this.rows.set(`${scope}\u0001${name}`, record(args.record)); return { saved: true }; }
    throw new RpcError(`Unknown step capability: ${capability}`, 'method-not-found');
  }
}
