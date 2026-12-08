import { createHash } from 'node:crypto';
import { createStepRun } from '../../sdk/runtime/src/steps';
import type { StepHost, StepRecord } from '../../sdk/runtime/src/types';
import type { CoreStore } from '../core/store';
import type { ExecutionRef, JsonValue } from '../core/types';

const owners = new WeakMap<CoreStore, Set<string>>();
export const executionStepId = (scope: string, name: string) => `step:${createHash('sha256').update(JSON.stringify([scope, name])).digest('hex')}`;
/** Storage/ownership adapter only: SDK ctx.step.run owns the recovery state machine. */
export function executionSteps(core: CoreStore, scope: string, metadata: Pick<ExecutionRef, 'connectionId' | 'input'> = {}) {
  let owned = false;
  const host: StepHost = {
    async claim() {
      let active = owners.get(core); if (!active) owners.set(core, active = new Set());
      if (active.has(scope)) throw Object.assign(new Error('This step scope is already running'), { code: 'step-scope-busy' });
      active.add(scope); owned = true;
      return { supportsStarted: true };
    },
    async read(scope, name) {
      const id = executionStepId(scope, name), row = await core.getExecution(id);
      if (row?.value.result) return row.value.result as StepRecord;
      // Payload retention is not permission to repeat a completed external effect.
      return row || await core.getExecutionReceipt(id) ? { value: null, started: true } : undefined;
    },
    async write(scope, name, record) {
      const id = executionStepId(scope, name), row = await core.getExecution(id);
      const patch = { result: record as JsonValue, status: record.started ? 'running' as const : 'completed' as const,
        ...(record.started ? {} : { finishedAt: Date.now() }) };
      if (row) await core.updateExecution(id, patch, { expectedRevision: row.revision });
      else await core.saveExecution({ id, kind: 'other', startedAt: Date.now(), retainReceipt: true, ...metadata, ...patch }, { expectedRevision: null });
    },
    async clear() { throw new Error('Host operation receipts cannot be cleared for replay'); },
  };
  const run = createStepRun(host, scope, value => { JSON.stringify(value); });
  return { step: run.step, release() { if (owned) { owners.get(core)?.delete(scope); owned = false; } } };
}
