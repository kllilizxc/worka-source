/** Capture only bounded shutdown causes without taking ownership of DSH's shutdown. */
import type { UsageHostRecord } from './usage-history-host';

type SignalSource = Pick<NodeJS.Process, 'prependListener' | 'off' | 'listenerCount'>;
export class UsageHostStopReason {
  value: NonNullable<UsageHostRecord['reason']> = 'unknown';
  private readonly observed: NodeJS.Signals[] = [];
  private readonly signal = () => { if (this.value !== 'update') this.value = 'signal'; };
  constructor(private readonly source: SignalSource) {
    for (const name of ['SIGINT', 'SIGTERM'] as const) {
      // Adding the only signal listener would suppress Node's default exit.
      // DSH installs its own handlers before mounting the Worka plugin.
      if (source.listenerCount(name) === 0) continue;
      source.prependListener(name, this.signal);
      this.observed.push(name);
    }
  }
  setDesktop(reason: unknown) {
    if (reason === 'quit' || reason === 'restart' || reason === 'update') this.value = reason;
  }
  close() { for (const name of this.observed) this.source.off(name, this.signal); this.observed.length = 0; }
}
