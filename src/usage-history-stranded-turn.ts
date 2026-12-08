import type { ExecutionMeta } from './core/execution-store';
import type { UsageEvent } from './usage-history-contract';

/** Reverse-history scan: only a single exactly linked input can establish ownership. */
export class StrandedTurnScan {
  private decided = false;
  private open = false;
  private ended = false;
  private inputs: (ExecutionMeta | null)[] = [];
  constructor(private readonly cutoff: number) {}
  get done(): boolean { return this.ended; }
  observe(event: UsageEvent, run?: ExecutionMeta | null) {
    if (this.ended) return;
    if (event.kind === 'turn.finished') {
      if (!this.decided) this.decided = true;
      this.ended = true;
      return;
    }
    if (event.kind === 'turn.started') {
      if (this.decided) { this.ended = true; return; }
      this.decided = true;
      this.open = true;
      return;
    }
    // Two inputs already disprove exclusive ownership; keep the scan bounded.
    if (event.kind === 'message.background' || event.kind === 'message.user') {
      this.inputs.push(run ?? null);
      if (this.inputs.length === 2) this.ended = true;
    }
  }
  hasClosedRun(): boolean {
    const run = this.inputs.length === 1 ? this.inputs[0] : undefined;
    return !!(this.open && run && ['completed','failed','cancelled','ambiguous','needs-input'].includes(run.status)
      && typeof run.finishedAt === 'number' && run.finishedAt < this.cutoff);
  }
}
