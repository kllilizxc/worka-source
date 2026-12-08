import { type ActionOptions } from '@dsh-workbench/runtime/view';
import { actionNotExecuted, readActionReceipt, type NoteActionBinding } from './action-binding';

/** One write identity. Observers may stop waiting; submitted business work is never replayed. */
export class CommandIntent<Result = unknown> {
  private submitted: boolean;
  private executionId?: string;
  private result?: { value: Result };
  private pending?: Promise<Result>;
  constructor(readonly requestId: string, private binding: NoteActionBinding, recovered = false) {
    this.submitted = recovered;
  }
  run(action: (input: any, options?: ActionOptions) => Promise<Result>, input: unknown): Promise<Result> {
    if (this.pending) return this.pending;
    if (this.result) return Promise.resolve(this.result.value);
    if (this.submitted) return this.verify();
    this.submitted = true;
    // No observer AbortSignal is forwarded to an accepted write.
    try { return this.track(action(input, { requestId: this.requestId })); }
    catch (cause) { return this.track(Promise.reject(cause)); }
  }
  verify(signal?: AbortSignal): Promise<Result> {
    // Explicit verification is read-only, including after a lost reply or process restart.
    return this.track(readActionReceipt(this.binding.runtime, this.executionId ?? `command:${this.requestId}`, signal));
  }
  private track(promise: Promise<Result>): Promise<Result> {
    const pending = promise.then(value => { this.result = { value }; return value; }, cause => {
      const executionId = cause && typeof cause === 'object' && 'executionId' in cause ? cause.executionId : undefined;
      if (typeof executionId === 'string') this.executionId = executionId;
      if (actionNotExecuted(cause)) this.submitted = false;
      throw cause;
    }).finally(() => { if (this.pending === pending) this.pending = undefined; });
    this.pending = pending;
    return pending;
  }
}
