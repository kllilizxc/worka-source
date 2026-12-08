import type { ComponentType } from 'react';

export interface DisplayAdapterHost {
  decorate<P extends object>(name: string, wrap: (original: ComponentType<P>) => ComponentType<P>): () => void;
}

/** Page-local display registrations. Business state and slot declarations stay with their owners. */
export interface DisplayAdapter<T> {
  readonly id: number;
  readonly wrap: (original: T) => T;
  retire(error: unknown): void;
}
export interface DisplayAdapterSource<T> {
  getSnapshot(): readonly DisplayAdapter<T>[];
  subscribe(listener: () => void): () => void;
}
interface Record<T> {
  rows: readonly DisplayAdapter<T>[];
  listeners: Set<() => void>;
  source: DisplayAdapterSource<T>;
}
export class DisplayAdapters<T> {
  private readonly records = new Map<string, Record<T>>();
  private nextId = 0;
  constructor(private readonly report: (slot: string, error: unknown) => void) {}

  source(slot: string): DisplayAdapterSource<T> { return this.record(slot).source; }

  add(slot: string, wrap: (original: T) => T): () => void {
    const record = this.record(slot);
    let active = true;
    const remove = () => {
      if (!active) return;
      active = false;
      record.rows = record.rows.filter(row => row !== adapter);
      this.publish(record);
    };
    const adapter: DisplayAdapter<T> = {
      id: ++this.nextId, wrap,
      retire: error => {
        if (!active) return;
        remove();
        try { this.report(slot, error); } catch {}
      },
    };
    record.rows = [...record.rows, adapter];
    this.publish(record);
    return remove;
  }

  private record(slot: string): Record<T> {
    let record = this.records.get(slot);
    if (record !== undefined) return record;
    const value: Record<T> = {
      rows: [], listeners: new Set(),
      source: {
        getSnapshot: () => value.rows,
        subscribe: listener => { value.listeners.add(listener); return () => { value.listeners.delete(listener); }; },
      },
    };
    this.records.set(slot, value);
    return value;
  }

  private publish(record: Record<T>): void {
    for (const listener of [...record.listeners]) {
      try { void Promise.resolve(listener()).catch(() => {}); } catch {}
    }
  }
}
