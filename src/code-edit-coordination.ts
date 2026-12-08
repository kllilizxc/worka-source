import { AsyncLocalStorage } from 'node:async_hooks';
import { BuildOperation } from './runtime/build-operation';

interface CodeEdit {
  editor: string;
  token: object;
  operation: BuildOperation;
  task: Promise<unknown>;
}

/** One owner covers source writes, compilation, preview and publication for a note. */
export class CodeEditCoordinator {
  private readonly owners = new Map<string, CodeEdit>();
  private readonly context = new AsyncLocalStorage<{ noteId: string; token: object }>();
  private closing = false;
  constructor(private readonly onChange: (noteId: string) => void = () => {}) {}

  get(noteId: string): Readonly<CodeEdit> | undefined { return this.owners.get(noteId); }

  async run<T>(noteId: string, editor: string, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.closing) throw new Error('便笺运行器正在关闭');
    const current = this.owners.get(noteId);
    const inherited = this.context.getStore();
    if (current && inherited?.noteId === noteId && inherited.token === current.token)
      return this.withSignal(current.operation, work, signal);
    // A conversation can submit several independent requests. Only the actual
    // operation token permits reentry; sharing an editor does not share work.
    if (current) throw new Error(`会话 ${current.editor} 正在修改此便笺的代码`);
    const token = {};
    const operation = new BuildOperation(() => this.onChange(noteId));
    const task = Promise.resolve().then(() => this.context.run({ noteId, token }, () => this.withSignal(operation, work, signal)))
      .finally(() => {
        if (this.owners.get(noteId)?.token === token) this.owners.delete(noteId);
        this.onChange(noteId);
      });
    this.owners.set(noteId, { editor, token, operation, task });
    this.onChange(noteId);
    return task;
  }

  private async withSignal<T>(operation: BuildOperation, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const cancel = () => operation.cancel(signal?.reason ?? '调用已取消');
    if (signal?.aborted) cancel();
    else if (signal !== operation.signal) signal?.addEventListener('abort', cancel, { once: true });
    try { operation.signal.throwIfAborted(); return await work(); }
    finally { if (signal !== operation.signal) signal?.removeEventListener('abort', cancel); }
  }

  async cancel(noteId: string, reason?: string): Promise<boolean> {
    const current = this.owners.get(noteId);
    if (!current) return false;
    current.operation.cancel(reason);
    const inherited = this.context.getStore();
    // An inner owner may request cancellation, but cannot wait for itself.
    if (inherited?.noteId !== noteId || inherited.token !== current.token) await current.task.catch(() => {});
    return true;
  }

  beginClose(): void {
    this.closing = true;
    for (const current of this.owners.values()) current.operation.cancel('工作台正在关闭');
  }

  async drain(): Promise<void> {
    const inherited = this.context.getStore();
    if (inherited && this.owners.get(inherited.noteId)?.token === inherited.token)
      throw new Error('代码操作不能等待自己的关闭');
    while (this.owners.size) await Promise.allSettled([...this.owners.values()].map(current => current.task));
  }
}
