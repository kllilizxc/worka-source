import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface IsolatedChildProcess {
  readonly pid: number | undefined;
  readonly stdin: NodeJS.WritableStream;
  readonly stdout: NodeJS.ReadableStream;
  readonly stderr: NodeJS.ReadableStream;
  readonly exited: Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>;
  killTree(): Promise<void>;
}

/** Built hosts ship dist/provider-worker.js; a Bun source checkout runs the TypeScript entry directly. */
export function providerWorkerEntry(packageRoot?: string): string {
  const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';
  if (packageRoot) {
    const sourceFromRoot = resolve(packageRoot, 'src/provider-worker-entry.ts');
    const builtFromRoot = resolve(packageRoot, 'dist/provider-worker.js');
    if (isBun && existsSync(sourceFromRoot)) return sourceFromRoot;
    if (existsSync(builtFromRoot)) return builtFromRoot;
    if (existsSync(sourceFromRoot)) return sourceFromRoot;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const sibling = resolve(here, 'provider-worker.js');
  if (!isBun && existsSync(sibling)) return sibling;
  const repoRoot = resolve(here, '../..');
  const source = resolve(repoRoot, 'src/provider-worker-entry.ts');
  const built = resolve(repoRoot, 'dist/provider-worker.js');
  if (isBun && existsSync(source)) return source;
  if (existsSync(sibling)) return sibling;
  return existsSync(built) ? built : source;
}

function workerRuntimeCommand(entry: string): { command: string; prefixArgs: string[]; env: NodeJS.ProcessEnv } {
  const baseEnv: NodeJS.ProcessEnv = { ...process.env, NODE_OPTIONS: '', PYTHONDONTWRITEBYTECODE: '1' };
  if (entry.endsWith('.ts') && typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined') {
    return { command: process.execPath, prefixArgs: [], env: baseEnv };
  }
  const selfSpawn = (globalThis as Record<symbol, unknown>)[Symbol.for('worka.electronSelfSpawnEnvironment')] as
    | ((command: string, env?: Record<string, string | undefined>) => Record<string, string | undefined>)
    | undefined;
  const env = selfSpawn ? selfSpawn(process.execPath, baseEnv) : {
    ...baseEnv,
    ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
  };
  return { command: process.execPath, prefixArgs: [], env };
}

export async function killChildProcessTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>(resolveDone => {
      const killer = spawn('taskkill', ['/T', '/F', '/PID', String(pid)], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.once('error', () => {
        try { child.kill('SIGKILL'); } catch {}
        resolveDone();
      });
      killer.once('close', () => resolveDone());
    });
    return;
  }
  // Detached POSIX workers lead process group `-pid`; descendants can outlive an exited leader.
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch {}
    }
  }
}

export function spawnIsolatedWorkerProcess(args: readonly string[], options: { cwd?: string; packageRoot?: string } = {}): IsolatedChildProcess {
  const entry = providerWorkerEntry(options.packageRoot);
  const runtime = workerRuntimeCommand(entry);
  const child = spawn(runtime.command, [...runtime.prefixArgs, entry, ...args], {
    cwd: options.cwd,
    env: runtime.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
  // Keep child lifecycle tied to explicit host awaits rather than holding the parent event loop open forever after unref.
  let killed = false;
  const exited = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>(resolveExit => {
    child.once('exit', (exitCode, signal) => resolveExit({ exitCode, signal }));
    child.once('error', () => resolveExit({ exitCode: 1, signal: null }));
  });
  return {
    get pid() { return child.pid; },
    stdin: child.stdin!,
    stdout: child.stdout!,
    stderr: child.stderr!,
    exited,
    async killTree() {
      if (killed) {
        await Promise.race([exited, new Promise<void>(r => { const t = setTimeout(r, 500); t.unref?.(); })]);
        return;
      }
      killed = true;
      try { child.stdin?.end(); } catch {}
      await killChildProcessTree(child);
      await Promise.race([exited, new Promise<void>(r => { const t = setTimeout(r, 1_000); t.unref?.(); })]);
      try { child.stdin?.destroy(); } catch {}
      try { child.stdout?.destroy(); } catch {}
      try { child.stderr?.destroy(); } catch {}
    },
  };
}
