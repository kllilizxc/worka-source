import { ui } from './ui-copy';
import { SerialLanes } from '../execution/serial-lanes';

type SaveOwner = { keys: Set<string>; removal?: Promise<unknown> };
/** Serializes writes to the same record without replaying failed requests. */
export class SaveCoordinator {
  private readonly lanes = new SerialLanes();
  private pending = new Set<Promise<unknown>>();
  private owners = new Map<string, SaveOwner>();
  /** An idle-only hint must not interrupt pending layout work. */
  get busy(): boolean { return this.pending.size > 0; }
  enqueue<T>(key: string, save: () => Promise<T>, owner?: string): Promise<T> {
    if (owner !== undefined) {
      if (this.owners.get(owner)?.removal) return Promise.reject(new Error(ui("对象正在删除，请稍后重试")));
      const state = this.owners.get(owner) ?? { keys: new Set<string>() };
      state.keys.add(key);
      this.owners.set(owner, state);
    }
    const task = this.lanes.run(key, save);
    this.pending.add(task);
    // The lane releases its tail before these reactions run, so a settled
    // task with no successor is still the latest intent for its key.
    const settled = () => {
      if (!this.lanes.has(key)) {
        if (owner !== undefined) {
          const state = this.owners.get(owner);
          state?.keys.delete(key);
          if (state && !state.keys.size && !state.removal) this.owners.delete(owner);
        }
      }
      this.pending.delete(task);
    };
    void task.then(settled, settled);
    return task;
  }
  /** A delete waits for accepted writes, but need not retry edits it will remove.
   * The barrier is scoped to this attempt; idle/deleted owners are not retained. */
  deleteOwner<T>(owner: string, remove: () => Promise<T>): Promise<T> {
    const state = this.owners.get(owner) ?? { keys: new Set<string>() };
    if (state.removal) return state.removal as Promise<T>;
    this.owners.set(owner, state);
    const task = Promise.allSettled([...state.keys].map(key => this.lanes.peek(key))).then(remove).then(result => {
      this.owners.delete(owner);
      return result;
    }, cause => {
      delete state.removal;
      if (!state.keys.size) this.owners.delete(owner);
      throw cause;
    });
    state.removal = task;
    this.pending.add(task);
    void task.then(() => this.pending.delete(task), () => this.pending.delete(task));
    return task;
  }
  /** A shared transport, with ordering kept per record. */
  enqueueBatch<T>(items: { key: string; value: T; owner?: string }[], send: (values: T[]) => Promise<(string | undefined)[]>): Promise<void> {
    if (new Set(items.map(item => item.key)).size !== items.length) throw new Error('Duplicate save key in batch');
    // Do this before starting the shared transport: a rejected owner must not
    // still be written by an otherwise admitted member of the same batch.
    if (items.some(item => item.owner !== undefined && this.owners.get(item.owner)?.removal)) return Promise.reject(new Error(ui("对象正在删除，请稍后重试")));
    const previous = items.map(item => this.lanes.peek(item.key) ?? Promise.resolve());
    const batch = Promise.allSettled(previous).then(() => send(items.map(item => item.value)));
    const tasks = items.map((item, index) => {
      return this.enqueue(item.key, async () => {
        const errors = await batch;
        if (index >= errors.length) throw new Error(ui("布局保存结果缺失"));
        if (errors[index]) throw new Error(errors[index]);
      }, item.owner);
    });
    return Promise.allSettled(tasks).then(results => {
      const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
      if (failures.length) throw new Error(ui("{p0} 项布局保存失败：{p1}", { p0: failures.length, p1: String(failures[0]!.reason instanceof Error ? failures[0]!.reason.message : failures[0]!.reason) }));
    });
  }
  async flush(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }
}
