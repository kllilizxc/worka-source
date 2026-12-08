/** A live activation has one owner, cancellable commands and a small progress snapshot. */
export class BuildOperation {
  constructor(private readonly onChange: () => void = () => {}) {}
  changed() { this.onChange(); }
  readonly controller = new AbortController();
  readonly startedAt = Date.now();
  stage = '准备文件';
  stageStartedAt = this.startedAt;
  private readonly outputs = new Map<symbol, () => string>();
  private tail = '';
  get signal() { return this.controller.signal; }
  cancel(reason: unknown = '构建已取消') { this.controller.abort(reason instanceof Error ? reason : new Error(String(reason))); this.changed(); }
  progress() { return { stage: this.stage, startedAt: this.startedAt, stageStartedAt: this.stageStartedAt, elapsedMs: Date.now() - this.startedAt, logTail: (this.outputs.size ? [...this.outputs.values()].map(read => read()).filter(Boolean).join('\n') : this.tail).slice(-6000) }; }
  async run<T>(stage: string, timeoutMs: number, work: (signal: AbortSignal, output: (read: () => string) => void) => Promise<T>): Promise<T> {
    this.signal.throwIfAborted();
    if (!this.outputs.size || this.stage !== stage) { this.stage = stage; this.stageStartedAt = Date.now(); this.tail = ''; }
    const id = Symbol(stage);
    let readOutput = () => '';
    this.outputs.set(id, () => readOutput()); this.changed();
    const timeout = new AbortController();
    const signal = AbortSignal.any([this.signal, timeout.signal]);
    const timer = setTimeout(() => timeout.abort(new Error(`${stage}超时（${Math.round(timeoutMs / 1000)} 秒）`)), timeoutMs);
    try {
      const result = await work(signal, read => { readOutput = read; });
      signal.throwIfAborted();
      return result;
    } catch (error) {
      // A classified failure already carries its complete diagnostic, deadline included.
      if (!this.signal.aborted && error instanceof Error && 'repairable' in error) throw error;
      const reason = signal.aborted ? signal.reason : error;
      const log = readOutput().slice(-6000);
      throw new Error(`${reason instanceof Error ? reason.message : String(reason)}${log ? `\n${log}` : ''}`);
    } finally {
      clearTimeout(timer); this.tail = readOutput().slice(-6000); this.outputs.delete(id); this.changed();
    }
  }
}
