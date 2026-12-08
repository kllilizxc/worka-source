import { randomUUID } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { RpcError, RpcPeer, createLineRpcTransport, waitWithSignal } from './runtime/rpc';
import { spawnIsolatedWorkerProcess, type IsolatedChildProcess } from './runtime/process-tree';
import type { ProcessReadable, ProcessWritable } from './runtime/types';

export interface ExternalStatInfo {
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly isSymbolicLink: boolean;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly ino: number;
}

export class ExternalFsTimeoutError extends Error {
  readonly code = 'ETIMEDOUT';
  constructor(operation: string, timeoutMs: number) {
    super(`外部文件系统操作超时（${operation} > ${timeoutMs}ms）`);
    this.name = 'ExternalFsTimeoutError';
  }
}

export function isInsideDirectory(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

interface ActiveWorker {
  child: IsolatedChildProcess;
  peer: RpcPeer;
  watches: Map<string, { lexicalRoot: string; recursive: boolean; onEvent: (path: string | null, error?: Error) => void }>;
}

/**
 * Runs untrusted/external filesystem syscalls (`realpath`, `stat`, media staging,
 * reference-document reads and directory watches) in a replaceable child OS process.
 * A hung UNC/SMB mount can wedge the child's libuv threads, never Worka's host pool;
 * any timed-out syscall kills and replaces the child process tree immediately.
 */
export class ExternalFsIsolation {
  private current?: ActiveWorker;
  private closed = false;

  constructor(private readonly options: { packageRoot?: string; defaultTimeoutMs?: number } = {}) {}

  private ensureWorker(): ActiveWorker {
    if (this.closed) throw new Error('External filesystem isolation is closed');
    if (this.current) return this.current;
    const child = spawnIsolatedWorkerProcess(['--fs'], { packageRoot: this.options.packageRoot });
    const peer = new RpcPeer(createLineRpcTransport(
      child.stdout as unknown as ProcessReadable,
      child.stdin as unknown as ProcessWritable,
    ));
    const watches = new Map<string, { lexicalRoot: string; recursive: boolean; onEvent: (path: string | null, error?: Error) => void }>();
    const active: ActiveWorker = { child, peer, watches };
    peer.setRequestHandler((method, params) => {
      if (method !== 'fs.watchEvent' || !params || typeof params !== 'object') return;
      const event = params as { watchId?: string; path?: string | null; error?: string };
      const watch = event.watchId ? watches.get(event.watchId) : undefined;
      if (!watch) return;
      if (event.error) watch.onEvent(null, new Error(event.error));
      else watch.onEvent(event.path ?? null);
    });
    void child.exited.then(() => {
      if (this.current === active) this.current = undefined;
      void peer.close(new Error('External filesystem worker exited')).catch(() => {});
      for (const watch of [...watches.values()]) {
        watches.clear();
        watch.onEvent(null, new Error('External filesystem watcher exited'));
      }
    });
    this.current = active;
    return active;
  }

  private async evictWorker(target: ActiveWorker, reason: Error): Promise<void> {
    if (this.current === target) this.current = undefined;
    const watches = [...target.watches.values()];
    target.watches.clear();
    await Promise.allSettled([
      target.peer.close(reason),
      target.child.killTree(),
    ]);
    for (const watch of watches) {
      try { watch.onEvent(null, reason); } catch {}
    }
  }

  async call<T>(method: string, params: Record<string, unknown>, timeoutMs = this.options.defaultTimeoutMs ?? 5_000, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const worker = this.ensureWorker();
    // Aborting the caller's wait cannot interrupt a filesystem syscall in the worker.
    const operation = worker.peer.request<T>(method, params, { timeoutMs }).catch(error => {
      if (!(error instanceof RpcError) || error.code !== 'request-timeout') throw error;
      const timeoutError = new ExternalFsTimeoutError(method, timeoutMs);
      if (this.current === worker) void this.evictWorker(worker, timeoutError);
      throw timeoutError;
    });
    return waitWithSignal(operation, signal);
  }

  async realpath(path: string, timeoutMs = 1_500, signal?: AbortSignal): Promise<string> {
    const result = await this.call<{ path: string }>('fs.realpath', { path }, timeoutMs, signal);
    return result.path;
  }

  async realpathAll(paths: readonly string[], timeoutMs = 3_000, signal?: AbortSignal): Promise<string[]> {
    const result = await this.call<{ paths: string[] }>('fs.realpathAll', { paths }, timeoutMs, signal);
    return result.paths;
  }

  async stat(path: string, timeoutMs = 3_000, signal?: AbortSignal): Promise<ExternalStatInfo> {
    return this.call<ExternalStatInfo>('fs.stat', { path }, timeoutMs, signal);
  }

  async readTextFile(path: string, maxBytes = 2 * 1024 * 1024, timeoutMs = 5_000, signal?: AbortSignal): Promise<{ content: string; byteLength: number; sha256: string }> {
    return this.call<{ content: string; byteLength: number; sha256: string }>('fs.readTextFile', { path, maxBytes }, timeoutMs, signal);
  }

  async stageMediaFile(sourcePath: string, cacheDir: string, options: { maxBytes?: number; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<string> {
    const result = await this.call<{ path: string }>(
      'fs.stageMedia',
      { sourcePath, cacheDir, maxBytes: options.maxBytes ?? 64 * 1024 * 1024 },
      options.timeoutMs ?? 5_000,
      options.signal,
    );
    return result.path;
  }

  async watchDirectory(
    lexicalRoot: string,
    recursive: boolean,
    onEvent: (path: string | null, error?: Error) => void,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<{ root: string; close: () => void }> {
    const worker = this.ensureWorker();
    const watchId = randomUUID();
    worker.watches.set(watchId, { lexicalRoot, recursive, onEvent });
    try {
      const result = await this.call<{ root: string }>(
        'fs.watch',
        { watchId, lexicalRoot, recursive },
        options.timeoutMs ?? 5_000,
        options.signal,
      );
      let closed = false;
      return {
        root: result.root,
        close: () => {
          if (closed) return;
          closed = true;
          worker.watches.delete(watchId);
          if (this.current === worker) {
            void worker.peer.request('fs.unwatch', { watchId }).catch(() => {});
          }
        },
      };
    } catch (error) {
      worker.watches.delete(watchId);
      throw error;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const worker = this.current;
    this.current = undefined;
    if (worker) await this.evictWorker(worker, new Error('External filesystem isolation closed'));
  }
}

let sharedExternalFs: ExternalFsIsolation | undefined;

export function defaultExternalFs(): ExternalFsIsolation {
  return sharedExternalFs ??= new ExternalFsIsolation();
}
