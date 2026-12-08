/** Shutdown follows ownership dependencies, even when a resource fails to close. */
const phases = [
  "stop",
  "ingress",
  "grace",
  "extensions",
  "cancel",
  "scheduler",
  "runtime",
  "setup",
  "connections",
  "previews",
  "native",
  "work",
  "observers",
  "storage",
  "execution",
] as const;
export type ShutdownPhase = (typeof phases)[number];
export class ResourceScope {
  private entries: {
    phase: ShutdownPhase;
    name: string;
    close: () => unknown | Promise<unknown>;
  }[] = [];
  private closing?: Promise<void>;
  defer(
    phase: ShutdownPhase,
    name: string,
    close: () => unknown | Promise<unknown>,
  ) {
    if (this.closing) throw new Error("Resources are closing");
    this.entries.push({ phase, name, close });
  }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    // Publish the shared promise before any disposer can reenter close().
    this.closing = Promise.resolve().then(() => this.dispose());
    return this.closing;
  }
  private async dispose() {
    const failures: Error[] = [];
    for (const phase of phases) {
      for (const entry of this.entries
        .filter((entry) => entry.phase === phase)
        .reverse()) {
        try {
          const result = entry.close();
          // A disposer may return the close it just reentered. That promise
          // already owns this callback and must not be awaited by itself.
          if (result !== this.closing) await result;
        } catch (cause) {
          failures.push(new Error(`Failed to close ${entry.name}`, { cause }));
        }
      }
    }
    this.entries = [];
    if (failures.length)
      throw new AggregateError(failures, "Workbench resource cleanup failed");
  }
}
