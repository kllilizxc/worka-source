/** Owns one surface's reads; cancellation also invalidates already-resolved work. */
export class ReadLifetime {
  private requests = new Map<string, AbortController>();
  start(key: string): AbortSignal {
    this.requests.get(key)?.abort();
    const controller = new AbortController();
    this.requests.set(key, controller);
    return controller.signal;
  }
  cancel(key?: string): void {
    if (key !== undefined) {
      this.requests.get(key)?.abort();
      this.requests.delete(key);
      return;
    }
    for (const controller of this.requests.values()) controller.abort();
    this.requests.clear();
  }
}
