import { spawn } from 'node:child_process';

const MAX_LINE = 1024 * 1024;
const MAX_DIAGNOSTIC = 64 * 1024;

/** Consume compiler traces with pipe backpressure, never retaining the complete dependency graph. */
export async function readCompilerLines(command: string, args: readonly string[], options: { cwd: string; timeout: number; signal?: AbortSignal }, consume: (line: string) => Promise<void>): Promise<void> {
  const child = spawn(command, [...args], { ...options, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] });
  let processError: Error | undefined;
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(done => {
    child.once('error', error => { processError = error; });
    child.once('close', (code, signal) => done({ code, signal }));
  });
  let diagnostic = Buffer.alloc(0);
  const stderr = (async () => {
    for await (const chunk of child.stderr) diagnostic = Buffer.concat([diagnostic, chunk]).subarray(-MAX_DIAGNOSTIC);
  })().catch(error => { processError ??= error; });
  child.stdout.setEncoding('utf8'); // StringDecoder preserves characters split across pipe chunks.
  let pending = '';
  const line = async (value: string) => {
    if (value.length > MAX_LINE) throw new Error('源码解析编译器输出单行过长');
    await consume(value.endsWith('\r') ? value.slice(0, -1) : value);
  };
  try {
    for await (const chunk of child.stdout) {
      pending += chunk;
      let start = 0, end: number;
      while ((end = pending.indexOf('\n', start)) !== -1) {
        await line(pending.slice(start, end));
        start = end + 1;
      }
      pending = pending.slice(start);
      if (pending.length > MAX_LINE) throw new Error('源码解析编译器输出单行过长');
    }
    if (pending) await line(pending);
    const result = await closed;
    await stderr;
    if (processError) throw processError;
    if (result.code !== 0) throw new Error(`源码解析编译器失败（${result.signal ?? result.code}）${diagnostic.length ? ': ' + diagnostic.toString('utf8') : ''}`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
    await stderr;
  }
}
