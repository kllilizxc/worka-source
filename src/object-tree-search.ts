import { Worker } from 'node:worker_threads';

export type ObjectSearchMatch = { path: string; lineNumber: number; line: string };
/** Regex runs off the host event loop. Cancellation/timeout waits for worker termination. */
export async function searchObjectText(pattern: string, files: Array<{ path: string; text: string }>, signal?: AbortSignal, timeoutMs = 5000): Promise<ObjectSearchMatch[]> {
  signal?.throwIfAborted();
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    try {
      const regex = new RegExp(workerData.pattern);
      const matches = [];
      for (const file of workerData.files) {
        file.text.split('\\n').forEach((line, index) => {
          if (regex.test(line)) matches.push({ path: file.path, lineNumber: index + 1, line });
        });
      }
      parentPort.postMessage({ matches });
    } catch (error) { parentPort.postMessage({ error: '虚拟 grep 使用 JavaScript 逐行正则；不支持该表达式：' + error.message }); }
  `, { eval: true, execArgv: [], workerData: { pattern, files } });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    return await new Promise<ObjectSearchMatch[]>((resolve, reject) => {
      abort = () => reject(signal?.reason ?? new Error('对象搜索已取消'));
      signal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => reject(new Error('对象搜索超出正则执行预算；请简化表达式')), timeoutMs);
      worker.once('message', (result: { matches?: ObjectSearchMatch[]; error?: string }) => result.error ? reject(new Error(result.error)) : resolve(result.matches ?? []));
      worker.once('error', reject);
      worker.once('exit', code => { if (code !== 0) reject(new Error('对象搜索进程已终止')); });
      if (signal?.aborted) abort();
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (abort) signal?.removeEventListener('abort', abort);
    await worker.terminate();
  }
}
