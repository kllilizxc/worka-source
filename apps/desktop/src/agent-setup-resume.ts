export interface AgentSetupResult { provider: string; error?: string }

/** Native state survives the renderer replacement caused by a host restart. */
export class AgentSetupResume {
  private pending?: Promise<AgentSetupResult>;
  run<T>(provider: string, operation: () => Promise<T>): Promise<T> {
    if (this.pending) throw new Error('已有模型接入操作尚未结束');
    const result = operation();
    this.pending = result.then(() => ({ provider }), error => ({ provider, error: String(error instanceof Error ? error.message : error) }));
    return result;
  }
  async take(): Promise<AgentSetupResult | undefined> {
    const pending = this.pending;
    if (!pending) return;
    const result = await pending;
    if (this.pending !== pending) return;
    this.pending = undefined;
    return result;
  }
}
